/**
 * Claude engine: pure mapper from the SDK message stream to harness records and chunks.
 *
 * A Claude Code run (through the Claude Agent SDK) yields a sequence of plain
 * objects. This module turns that sequence into
 *   - canonical session records (what the harness writes to its session file),
 *   - stream chunks (what the UI / agent mode consume),
 *   - sidecar events (retries, rate limits, mismatches: for an `.events.jsonl` file).
 *
 * It is a pure state machine: no I/O, no clock, no randomness. Ids and times that
 * the SDK does not provide come from the `newId` / `now` functions the caller passes.
 * It never throws on input: an unknown message type is counted and ignored, a
 * malformed known one is counted as `malformed`.
 *
 * Rules (see the engine plan, section 3.1):
 *  - fragments of one model response share `message.id` and are merged into ONE
 *    assistant record, flushed when the id changes, a `user` message arrives, a
 *    `compact_boundary` arrives, a `result` arrives, or `finish()` is called;
 *  - the MCP prefix is stripped from tool names (`mcp__<server>__X` -> `X`);
 *  - usage is taken once per `message.id`; input side from the fragments, output from the
 *    `message_delta` stream event when partial events are on (else 0 on the record); the
 *    turn's output total comes from `result` (a per-fragment output count is a placeholder);
 *  - a tool result may arrive BETWEEN the fragments of one response (seen in real runs);
 *    it does not close the open response;
 *  - tool RESULT records are NOT built here (the engine's tool bridge writes them);
 *    the mapper only reports which `tool_use_id`s it saw results for.
 */

import type { CanonicalContentBlock } from '@nexus-cortex/types';
import type { StreamChunk } from '../../orchestrator/APIClient.js';
import type { CompactBoundary } from '../../session/MessageTypes.js';
import type {
  SdkContentBlockLike,
  SdkUsageLike,
} from './sdkTypes.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ClaudeMapperContext {
  sessionId: string;
  conversationId: string;
  turnNumber: number;
  /** Fallback model identity; `id` is replaced by `message.model` of each response. */
  model: { id: string; provider: string; apiPattern: string };
  /** Name of the in-process MCP server whose prefix is stripped. Default `cortex`. */
  toolServerName?: string;
  /** Id source for records the SDK gave no uuid for. */
  newId: () => string;
  /** ISO 8601 time source for records the SDK gave no timestamp for. */
  now: () => string;
}

/** Input-side usage of one model response, in the harness's metric shape. */
export interface ClaudeRecordUsage {
  inputTokens: number;
  /**
   * 0 unless partial events were on (then the response's real output count from `message_delta`).
   * The per-fragment `usage.output_tokens` is a placeholder, so it is never used.
   */
  outputTokens: number;
  totalTokens: number;
  cache?: {
    cacheCreationTokens: number;
    cacheReadTokens: number;
    uncachedInputTokens: number;
    cacheHitRate: number;
  };
}

/** The canonical assistant record: one per model response, fragments merged. */
export interface ClaudeAssistantRecord {
  uuid: string;
  timestamp: string;
  type: 'assistant';
  message: { role: 'assistant'; content: CanonicalContentBlock[] };
  timeline: { sessionId: string; conversationId: string; turnNumber: number };
  model: { id: string; provider: string; apiPattern: string };
  usage?: ClaudeRecordUsage;
  /** uuids of the later fragments absorbed into this record (same convention as canon). */
  mergedFrom?: string[];
}

/** A record the mapper emits: an assistant record or a compaction boundary. */
export type ClaudeMapperRecord = ClaudeAssistantRecord | ClaudeBoundaryRecord;

export interface ClaudeBoundaryRecord extends CompactBoundary {
  timeline: { sessionId: string; conversationId: string; turnNumber: number };
}

/** A line for the events sidecar. */
export interface ClaudeEngineEvent {
  kind: string;
  at: string;
  data: Record<string, unknown>;
}

/** What `push` / `finish` return: everything newly produced, in order. */
export interface ClaudeMapperOutput {
  records: ClaudeMapperRecord[];
  chunks: StreamChunk[];
  events: ClaudeEngineEvent[];
}

/** What the `init` message told us (for the engine's gate and metadata). */
export interface ClaudeInitInfo {
  sessionId?: string;
  model?: string;
  claudeCodeVersion?: string;
  /** Raw word reported by the binary, e.g. "none" or "ANTHROPIC_API_KEY". Never a credential. */
  apiKeySource?: string;
  permissionMode?: string;
  tools: string[];
  mcpServers: Array<{ name: string; status: string }>;
  /** Tools listed by the binary that are NOT `mcp__<server>__*`: the engine aborts on any. */
  unexpectedTools: string[];
}

export interface ClaudeMapperStats {
  messages: number;
  assistantFragments: number;
  assistantRecords: number;
  /** Placeholders the binary writes for an API error (model "<synthetic>" + error code). Not persisted. */
  syntheticErrors: number;
  /** Message types the mapper has no rule for, counted by `type` or `type/subtype`. */
  unknown: Record<string, number>;
  /** Known message types deliberately ignored, counted the same way. */
  ignored: Record<string, number>;
  /** Known types whose shape did not match what was needed. */
  malformed: number;
  /** `tool_use` ids seen in assistant messages, in order. */
  toolUseIds: string[];
  /** `tool_use_id`s the stream carried results for, in order. */
  toolResultIds: string[];
  sawResult: boolean;
}

// ---------------------------------------------------------------------------
// Small pure helpers (exported for the tests)
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** `mcp__cortex__Read` -> `Read` for the configured server; any other name is returned unchanged. */
export function stripToolPrefix(name: string, serverName = 'cortex'): string {
  const prefix = `mcp__${serverName}__`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/**
 * Input-side usage of a Messages API usage object. The three input fields are
 * disjoint (non-cached remainder, cache writes, cache reads), so the true input is
 * their sum; the cache block mirrors the harness's own extraction.
 */
export function usageFromSdk(u: SdkUsageLike | undefined): ClaudeRecordUsage | undefined {
  if (!isRec(u)) return undefined;
  const base = num(u.input_tokens) ?? 0;
  const created = num(u.cache_creation_input_tokens) ?? 0;
  const read = num(u.cache_read_input_tokens) ?? 0;
  const inputTokens = base + created + read;
  const out: ClaudeRecordUsage = { inputTokens, outputTokens: 0, totalTokens: inputTokens };
  if (created > 0 || read > 0) {
    out.cache = {
      cacheCreationTokens: created,
      cacheReadTokens: read,
      uncachedInputTokens: base,
      cacheHitRate: inputTokens > 0 ? read / inputTokens : 0,
    };
  }
  return out;
}

/** Text of a tool_result `content` (a string, or an array of text blocks). */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (isRec(c) && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n');
  return '';
}

// Message types whose content is a sidecar event, not a record.
const EVENT_TYPES = new Set([
  'rate_limit_event',
  'auth_status',
  'notification',
  'mirror_error',
  'information',
  'conversation_reset',
  'session_writes_lost',
  'model_refusal_fallback',
  'model_refusal_no_fallback',
]);
const EVENT_SYSTEM_SUBTYPES = new Set([
  'api_retry',
  'status',
  'notification',
  'model_refusal_fallback',
  'model_refusal_no_fallback',
  'mirror_error',
  'information',
  'informational',
  'conversation_reset',
  'session_writes_lost',
  'auth_status',
]);
// Known message types that are deliberately ignored (counted).
const IGNORED_TYPES = new Set([
  'tool_progress',
  'prompt_suggestion',
  'tool_use_summary',
  'memory_recall',
  'files_persisted',
  'plugin_install',
  'thinking_tokens',
  'control_request_progress',
  'active_goal',
  'keep_alive',
]);
const IGNORED_SYSTEM_PREFIXES = ['task_', 'hook_', 'plugin_', 'background_tasks', 'session_state', 'worker_', 'commands_', 'elicitation', 'memory_', 'files_persisted', 'local_command', 'thinking_tokens', 'control_request_progress'];

// ---------------------------------------------------------------------------
// The mapper
// ---------------------------------------------------------------------------

interface Fragment {
  id: string;
  firstUuid: string;
  timestamp: string;
  model: string;
  blocks: CanonicalContentBlock[];
  mergedFrom: string[];
  usage?: ClaudeRecordUsage;
}

interface Counter {
  text: number;
  thinking: number;
}

export class ClaudeMessageMapper {
  private readonly ctx: ClaudeMapperContext;
  private readonly server: string;
  private frag: Fragment | null = null;
  private currentStreamId: string | null = null;
  private streamed = new Map<string, Counter>();
  private consumed = new Map<string, Counter>();
  private usageSeen = new Map<string, ClaudeRecordUsage>();
  private streamOutput = new Map<string, number>();
  private lastUsage: ClaudeRecordUsage | undefined;
  private readonly toolUses: string[] = [];
  private readonly toolResults: string[] = [];
  private initInfo: ClaudeInitInfo | undefined;
  private readonly st: ClaudeMapperStats = {
    messages: 0,
    assistantFragments: 0,
    assistantRecords: 0,
    syntheticErrors: 0,
    unknown: {},
    ignored: {},
    malformed: 0,
    toolUseIds: [],
    toolResultIds: [],
    sawResult: false,
  };

  constructor(ctx: ClaudeMapperContext) {
    this.ctx = ctx;
    this.server = ctx.toolServerName ?? 'cortex';
  }

  /** The `init` information, once seen. */
  get init(): ClaudeInitInfo | undefined {
    return this.initInfo;
  }

  /** A snapshot of the counters. */
  get stats(): ClaudeMapperStats {
    return {
      ...this.st,
      unknown: { ...this.st.unknown },
      ignored: { ...this.st.ignored },
      toolUseIds: [...this.st.toolUseIds],
      toolResultIds: [...this.st.toolResultIds],
    };
  }

  /** Feed one SDK message. Never throws. */
  push(message: unknown): ClaudeMapperOutput {
    const out: ClaudeMapperOutput = { records: [], chunks: [], events: [] };
    this.st.messages++;
    try {
      this.dispatch(message, out);
    } catch {
      this.st.malformed++;
    }
    return out;
  }

  /** The stream ended: flush a buffered response. Emits no final chunk (the engine owns that case). */
  finish(): ClaudeMapperOutput {
    const out: ClaudeMapperOutput = { records: [], chunks: [], events: [] };
    this.flush(out);
    this.reportUnmatchedToolUses(out);
    return out;
  }

  // ---- dispatch ----------------------------------------------------------

  private dispatch(message: unknown, out: ClaudeMapperOutput): void {
    if (!isRec(message) || typeof message.type !== 'string') {
      this.count(this.st.unknown, '<not-a-message>');
      return;
    }
    const type = message.type;
    const subtype = str(message.subtype);
    switch (type) {
      case 'system':
        return this.onSystem(message, subtype, out);
      case 'assistant':
        return this.onAssistant(message, out);
      case 'user':
        return this.onUser(message, out);
      case 'stream_event':
        return this.onStreamEvent(message, out);
      case 'result':
        return this.onResult(message, out);
      default:
        break;
    }
    if (type === 'rate_limit_event') {
      // Keep only the status word; the rest of the record describes quota windows.
      const info = isRec(message.rate_limit_info) ? message.rate_limit_info : {};
      out.events.push(this.event(type, { status: str(info.status) }));
      return;
    }
    if (EVENT_TYPES.has(type)) {
      out.events.push(this.event(type, message));
      return;
    }
    if (IGNORED_TYPES.has(type)) {
      this.count(this.st.ignored, type);
      return;
    }
    this.count(this.st.unknown, subtype ? `${type}/${subtype}` : type);
  }

  private onSystem(m: Rec, subtype: string | undefined, out: ClaudeMapperOutput): void {
    if (subtype === 'init') return this.onInit(m, out);
    if (subtype === 'compact_boundary') return this.onCompactBoundary(m, out);
    if (subtype === 'permission_denied') {
      // Claude Code refused a tool call (e.g. dontAsk mode, or a tool outside the allow list).
      out.events.push(
        this.event('permission_denied', {
          tool_name: typeof m.tool_name === 'string' ? stripToolPrefix(m.tool_name, this.server) : undefined,
          tool_use_id: str(m.tool_use_id),
          decision_reason_type: str(m.decision_reason_type),
          message: str(m.message),
        }),
      );
      return;
    }
    if (subtype && EVENT_SYSTEM_SUBTYPES.has(subtype)) {
      out.events.push(this.event(`system/${subtype}`, m));
      return;
    }
    if (subtype && IGNORED_SYSTEM_PREFIXES.some((p) => subtype.startsWith(p))) {
      this.count(this.st.ignored, `system/${subtype}`);
      return;
    }
    this.count(this.st.unknown, subtype ? `system/${subtype}` : 'system');
  }

  private onInit(m: Rec, out: ClaudeMapperOutput): void {
    const tools = Array.isArray(m.tools) ? m.tools.filter((t): t is string => typeof t === 'string') : [];
    const prefix = `mcp__${this.server}__`;
    const servers = Array.isArray(m.mcp_servers) ? m.mcp_servers : [];
    this.initInfo = {
      sessionId: str(m.session_id),
      model: str(m.model),
      claudeCodeVersion: str(m.claude_code_version),
      apiKeySource: str(m.apiKeySource),
      permissionMode: str(m.permissionMode),
      tools,
      mcpServers: servers.filter(isRec).map((s) => ({ name: str(s.name) ?? '', status: str(s.status) ?? '' })),
      // With the no-prefix switch the binary lists bare names; the engine decides what it expects.
      unexpectedTools: tools.filter((t) => !t.startsWith(prefix)),
    };
    out.chunks.push({
      type: 'message_start',
      data: { engine: 'claude-code', sessionId: this.initInfo.sessionId, model: this.initInfo.model, claudeCodeVersion: this.initInfo.claudeCodeVersion },
    });
  }

  private onCompactBoundary(m: Rec, out: ClaudeMapperOutput): void {
    this.flush(out);
    const meta = isRec(m.compact_metadata) ? m.compact_metadata : {};
    const trigger = meta.trigger === 'manual' ? 'manual' : 'auto';
    const record: ClaudeBoundaryRecord = {
      uuid: str(m.uuid) ?? this.ctx.newId(),
      timestamp: str(m.timestamp) ?? this.ctx.now(),
      type: 'system',
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      compactMetadata: { trigger, preTokens: num(meta.pre_tokens) ?? 0 },
      timeline: this.timeline(),
    };
    out.records.push(record);
  }

  // ---- assistant ---------------------------------------------------------

  private onAssistant(m: Rec, out: ClaudeMapperOutput): void {
    this.st.assistantFragments++;
    if (m.parent_tool_use_id != null) {
      // A sub-agent inside Claude Code: not part of this session's record.
      this.count(this.st.ignored, 'assistant/sub-agent');
      return;
    }
    const msg = m.message;
    if (!isRec(msg)) {
      this.st.malformed++;
      return;
    }
    const model = str(msg.model) ?? this.ctx.model.id;
    if (model === '<synthetic>' && typeof m.error === 'string') {
      // The binary's own placeholder for an API error. The error is reported by `result`.
      this.flush(out);
      this.st.syntheticErrors++;
      return;
    }
    const id = str(msg.id) ?? str(m.uuid) ?? this.ctx.newId();
    const uuid = str(m.uuid) ?? this.ctx.newId();
    if (this.frag && this.frag.id !== id) this.flush(out);

    const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
    if (!this.frag) {
      this.frag = { id, firstUuid: uuid, timestamp: str(m.timestamp) ?? this.ctx.now(), model, blocks: [], mergedFrom: [], usage: undefined };
    } else if (uuid !== this.frag.firstUuid) {
      this.frag.mergedFrom.push(uuid);
    }

    // Usage: once per message id; keep the largest input seen across fragments.
    const usage = usageFromSdk(msg.usage as SdkUsageLike | undefined);
    if (usage) {
      const prev = this.usageSeen.get(id);
      if (!prev || usage.inputTokens > prev.inputTokens) this.usageSeen.set(id, usage);
      this.frag.usage = this.usageSeen.get(id);
      this.lastUsage = this.frag.usage;
    }

    for (const raw of content) {
      if (!isRec(raw) || typeof raw.type !== 'string') continue;
      this.addBlock(this.frag, raw as SdkContentBlockLike, out);
    }
  }

  private addBlock(frag: Fragment, b: SdkContentBlockLike, out: ClaudeMapperOutput): void {
    switch (b.type) {
      case 'text': {
        const text = typeof b.text === 'string' ? b.text : '';
        frag.blocks.push({ type: 'text', text });
        if (text && !this.skipStreamed(frag.id, 'text')) out.chunks.push({ type: 'text_delta', delta: text, snapshot: text });
        return;
      }
      case 'thinking': {
        const thinking = typeof b.thinking === 'string' ? b.thinking : '';
        const block: CanonicalContentBlock = { type: 'thinking', thinking };
        if (typeof b.signature === 'string' && b.signature) block.signature = b.signature;
        frag.blocks.push(block);
        if (thinking && !this.skipStreamed(frag.id, 'thinking')) out.chunks.push({ type: 'thinking_delta', delta: thinking, data: { reasoning: true } });
        return;
      }
      case 'redacted_thinking': {
        frag.blocks.push({ type: 'redacted_thinking', data: typeof b.data === 'string' ? b.data : '' });
        return;
      }
      case 'tool_use': {
        const id = str(b.id);
        const name = str(b.name);
        if (!id || !name) {
          this.st.malformed++;
          return;
        }
        // The same block may be delivered twice; keep one.
        if (this.toolUses.includes(id)) return;
        const input = isRec(b.input) ? b.input : {};
        const toolUse = { id, name: stripToolPrefix(name, this.server), input };
        this.toolUses.push(id);
        this.st.toolUseIds.push(id);
        frag.blocks.push({ type: 'tool_use', toolUse });
        out.chunks.push({ type: 'tool_use_complete', toolUse });
        return;
      }
      default:
        // server_tool_use, image, ...: kept verbatim; the harness record type admits them.
        frag.blocks.push(b as unknown as CanonicalContentBlock);
    }
  }

  /** True when partial events already streamed this (text|thinking) block of message `id`. */
  private skipStreamed(id: string, kind: 'text' | 'thinking'): boolean {
    const s = this.streamed.get(id)?.[kind] ?? 0;
    const c = this.consumed.get(id) ?? { text: 0, thinking: 0 };
    this.consumed.set(id, c);
    if (c[kind] < s) {
      c[kind]++;
      return true;
    }
    c[kind]++;
    return false;
  }

  private flush(out: ClaudeMapperOutput): void {
    const f = this.frag;
    if (!f) return;
    this.frag = null;
    const record: ClaudeAssistantRecord = {
      uuid: f.firstUuid,
      timestamp: f.timestamp,
      type: 'assistant',
      message: { role: 'assistant', content: f.blocks },
      timeline: this.timeline(),
      model: { id: f.model, provider: this.ctx.model.provider, apiPattern: this.ctx.model.apiPattern },
    };
    if (f.usage) {
      // With partial events the real output count of this response is known by now; without them it is 0.
      const out = this.streamOutput.get(f.id);
      record.usage = out === undefined ? f.usage : { ...f.usage, outputTokens: out, totalTokens: f.usage.inputTokens + out };
    }
    if (f.mergedFrom.length) record.mergedFrom = f.mergedFrom;
    this.st.assistantRecords++;
    out.records.push(record);
  }

  // ---- user (tool results) ----------------------------------------------

  private onUser(m: Rec, out: ClaudeMapperOutput): void {
    // Seen in a real run: a tool result is delivered BETWEEN the fragments of one model response
    // (assistant[tool_use A], user[result A], assistant[tool_use B] with the same message.id, user[result B]).
    // Such a result must not close the open response; any other user message does.
    const resultIds = this.toolResultIdsOf(m);
    const open = this.frag;
    const belongsToOpen = open !== null && resultIds.length > 0 && resultIds.every((id) => open.blocks.some((b) => b.type === 'tool_use' && b.toolUse?.id === id));
    if (!belongsToOpen) this.flush(out);
    if (m.parent_tool_use_id != null) {
      this.count(this.st.ignored, 'user/sub-agent');
      return;
    }
    if (m.isReplay === true) {
      this.count(this.st.ignored, 'user/replay');
      return;
    }
    const msg = m.message;
    const content = isRec(msg) && Array.isArray(msg.content) ? msg.content : [];
    let sawResult = false;
    for (const b of content) {
      if (isRec(b) && b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        sawResult = true;
        const id = b.tool_use_id;
        if (b.is_error === true) {
          // Results the bridge never produced: a denial, an interruption (abort), a schema refusal.
          // The engine writes a tool_result record from this if its bridge did not.
          out.events.push(this.event('tool_result_error', { tool_use_id: id, text: resultText(b.content).slice(0, 2000) }));
        }
        this.toolResults.push(id);
        this.st.toolResultIds.push(id);
        if (!this.toolUses.includes(id)) out.events.push(this.event('tool_result_unmatched', { tool_use_id: id }));
      }
    }
    if (!sawResult && m.isSynthetic === true) out.events.push(this.event('user_synthetic', { uuid: str(m.uuid) }));
    else if (!sawResult) this.count(this.st.ignored, 'user/no-tool-result');
  }

  private toolResultIdsOf(m: Rec): string[] {
    const msg = m.message;
    const content = isRec(msg) && Array.isArray(msg.content) ? msg.content : [];
    const ids: string[] = [];
    for (const b of content) if (isRec(b) && b.type === 'tool_result' && typeof b.tool_use_id === 'string') ids.push(b.tool_use_id);
    return ids;
  }

  // ---- partial stream events --------------------------------------------

  private onStreamEvent(m: Rec, out: ClaudeMapperOutput): void {
    if (m.parent_tool_use_id != null) {
      this.count(this.st.ignored, 'stream_event/sub-agent');
      return;
    }
    const ev = m.event;
    if (!isRec(ev) || typeof ev.type !== 'string') {
      this.st.malformed++;
      return;
    }
    switch (ev.type) {
      case 'message_start': {
        const id = isRec(ev.message) ? str(ev.message.id) : undefined;
        this.currentStreamId = id ?? null;
        return;
      }
      case 'content_block_start': {
        const id = this.currentStreamId;
        const kind = isRec(ev.content_block) ? str(ev.content_block.type) : undefined;
        if (id && (kind === 'text' || kind === 'thinking')) {
          const c = this.streamed.get(id) ?? { text: 0, thinking: 0 };
          c[kind]++;
          this.streamed.set(id, c);
        }
        return;
      }
      case 'content_block_delta': {
        const d = isRec(ev.delta) ? ev.delta : {};
        if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
          out.chunks.push({ type: 'text_delta', delta: d.text });
        } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
          out.chunks.push({ type: 'thinking_delta', delta: d.thinking, data: { reasoning: true } });
        } // input_json_delta / signature_delta: the complete block arrives in the assistant message
        return;
      }
      case 'message_delta': {
        // The only per-response OUTPUT count that is real (the one on assistant fragments is a placeholder).
        const id = this.currentStreamId;
        const u = isRec(ev.usage) ? ev.usage : undefined;
        const outTokens = num(u?.output_tokens);
        if (id && outTokens !== undefined) this.streamOutput.set(id, outTokens);
        return;
      }
      default:
        // content_block_stop, message_stop, ping
        return;
    }
  }

  // ---- result ------------------------------------------------------------

  private onResult(m: Rec, out: ClaudeMapperOutput): void {
    this.flush(out);
    this.reportUnmatchedToolUses(out);
    this.st.sawResult = true;

    const subtype = str(m.subtype) ?? 'success';
    const isError = m.is_error === true || subtype !== 'success';
    const ru = isRec(m.usage) ? (m.usage as SdkUsageLike) : undefined;
    const outputTokens = num(ru?.output_tokens) ?? 0;
    const fromResult = usageFromSdk(ru);
    const lastInput = this.lastUsage ?? fromResult;
    const inputTokens = lastInput?.inputTokens ?? 0;
    let totalInputTokens = 0;
    for (const u of this.usageSeen.values()) totalInputTokens += u.inputTokens;
    if (this.usageSeen.size === 0) totalInputTokens = inputTokens;
    const cost = num(m.total_cost_usd);

    const usage: Record<string, unknown> = {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    };
    if (lastInput?.cache) usage.cache = lastInput.cache;
    if (cost !== undefined) {
      usage.costUsd = cost;
      // Claude Code's figure is a client-side estimate, not billing.
      usage.costEstimated = true;
    }

    const data: Record<string, unknown> = {
      usage,
      durationMs: num(m.duration_ms) ?? 0,
      toolCallIterations: num(m.num_turns) ?? 0,
      engine: {
        name: 'claude-code',
        sessionId: str(m.session_id),
        resultSubtype: subtype,
        terminalReason: str(m.terminal_reason),
        stopReason: typeof m.stop_reason === 'string' ? m.stop_reason : null,
        durationApiMs: num(m.duration_api_ms),
        requests: this.usageSeen.size,
        ...(Array.isArray(m.permission_denials) && m.permission_denials.length
          ? {
              permissionDenials: m.permission_denials.filter(isRec).map((d) => ({
                tool_name: typeof d.tool_name === 'string' ? stripToolPrefix(d.tool_name, this.server) : undefined,
                tool_use_id: str(d.tool_use_id),
              })),
            }
          : {}),
        totalInputTokens,
        ...(isRec(m.modelUsage) ? { modelUsage: m.modelUsage } : {}),
      },
    };

    if (isError) {
      const errors = Array.isArray(m.errors) ? m.errors.filter((e): e is string => typeof e === 'string') : [];
      const message = subtype === 'success' ? str(m.result) ?? 'The Claude Code run ended with an error.' : errors.join('; ') || subtype;
      data.error = { subtype, message, ...(errors.length ? { errors } : {}) };
      if (subtype === 'success') {
        // An error delivered as a "success" result carries its text in `result`; it is not an answer.
        out.chunks.push({ type: 'error', error: { type: str(m.terminal_reason) ?? 'engine_error', message } });
      }
    }
    out.chunks.push({ type: 'message_stop', data });

    // The next turn of a streaming session starts clean.
    this.usageSeen.clear();
    this.lastUsage = undefined;
    this.streamed.clear();
    this.consumed.clear();
    this.streamOutput.clear();
    this.currentStreamId = null;
    this.toolUses.length = 0;
    this.toolResults.length = 0;
  }

  // ---- misc --------------------------------------------------------------

  private reportUnmatchedToolUses(out: ClaudeMapperOutput): void {
    for (const id of this.toolUses) {
      if (!this.toolResults.includes(id)) out.events.push(this.event('tool_result_missing', { tool_use_id: id }));
    }
  }

  private timeline() {
    return { sessionId: this.ctx.sessionId, conversationId: this.ctx.conversationId, turnNumber: this.ctx.turnNumber };
  }

  private event(kind: string, data: Rec): ClaudeEngineEvent {
    return { kind, at: str(data.timestamp) ?? this.ctx.now(), data };
  }

  private count(into: Record<string, number>, key: string): void {
    into[key] = (into[key] ?? 0) + 1;
  }
}

/** Run a whole message sequence through a fresh mapper (test and replay helper). */
export function mapClaudeMessages(
  messages: unknown[],
  ctx: ClaudeMapperContext,
): ClaudeMapperOutput & { stats: ClaudeMapperStats; init: ClaudeInitInfo | undefined } {
  const mapper = new ClaudeMessageMapper(ctx);
  const all: ClaudeMapperOutput = { records: [], chunks: [], events: [] };
  const add = (o: ClaudeMapperOutput): void => {
    all.records.push(...o.records);
    all.chunks.push(...o.chunks);
    all.events.push(...o.events);
  };
  for (const m of messages) add(mapper.push(m));
  add(mapper.finish());
  return { ...all, stats: mapper.stats, init: mapper.init };
}
