/**
 * Tool call / tool result pairing. Every provider refuses a request in which a tool result does not answer a call of the
 * assistant message before it ("Messages with role 'tool' must be a response to a preceding message with 'tool_calls'"), or a
 * call has no result, or a call is answered twice. `repairToolPairing` is the one canonical pass every request goes through
 * (CortexOrchestrator.convertToCanonicalMessages); it guarantees on the REQUEST copy:
 *   - every tool result directly follows the assistant message that holds its call, before any other user content;
 *   - a result with no such call is sent as a plain note in a user message, never as a tool result;
 *   - a call with no result gets a synthetic one;
 *   - a second result for the same call is dropped.
 * It is pure (the stored history is never touched), it returns the SAME array and message objects when nothing is wrong, and
 * what it produces up to an assistant message never depends on anything stored after that message's reply, so the provider
 * prompt cache keeps its prefix from one request to the next.
 */
import type { CanonicalContentBlock, CanonicalMessage } from './FormatAdapter.interface.js';

export const ORPHAN_RESULT_PREFIX = '[result of an earlier tool call that is no longer in this conversation]';
export const ORPHAN_RESULT_MAX_CHARS = 4000;

export interface ToolPairingStats {
  /** calls that had no result (a synthetic one was added) */
  synthetic: number;
  /** results that were stored away from their call and were put back behind it */
  moved: number;
  /** results with no call before them (sent as a note) */
  orphaned: number;
  /** second results for one call (dropped) */
  duplicates: number;
  /** runs of assistant messages joined so that their results can follow them */
  merged: number;
}

export interface ToolPairingOptions {
  /** The result block for a call that has none. */
  syntheticResult: (call: { id: string; name: string }) => any;
  /**
   * True for a result whose call is not in `messages` and yet exists: the provider holds it (a chained Responses request sends
   * only what came after it), or `messages` is a part of a larger history. Such a result is left as it is.
   */
  isExternalCall?: (toolUseId: string, afterAssistant: boolean) => boolean;
}

/** The plain-text form of a tool result that cannot be sent as one. */
export function orphanResultNote(content: unknown, isError?: boolean, toolName?: string): string {
  let text: string;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content.map((b: any) => (typeof b?.text === 'string' ? b.text : b?.type === 'image' ? '[image]' : JSON.stringify(b))).join('\n');
  } else text = JSON.stringify(content) ?? '';
  if (text.length > ORPHAN_RESULT_MAX_CHARS) {
    // never cut a surrogate pair in half: a lone surrogate is not valid JSON text for every provider
    const head = text.slice(0, ORPHAN_RESULT_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '');
    text = `${head}\n[cut: ${text.length} characters in all]`;
  }
  const label = [toolName, isError ? 'error' : ''].filter(Boolean).join(', ');
  return `${ORPHAN_RESULT_PREFIX}${label ? ` (${label})` : ''}\n${text}`;
}

const callOf = (b: any): { id: string; name: string } => b.toolUse ?? b;
const resultOf = (b: any): any => b.toolResult ?? b;
const hasBlock = (m: CanonicalMessage, type: string): boolean => Array.isArray(m.content) && m.content.some((b: any) => b?.type === type);

const noteBlock = (b: any): CanonicalContentBlock => {
  const r = resultOf(b);
  return { type: 'text', text: orphanResultNote(r.content, r.is_error, r.metadata?.functionName) };
};

interface Turn {
  /** the assistant message (or the joined run); null for what comes before the first one */
  assistant: CanonicalMessage | null;
  /** everything up to the next assistant message */
  gap: CanonicalMessage[];
}

/**
 * Split the history into assistant turns. Consecutive assistant messages (one record per block, as some stores write them) are
 * joined only when a result for an earlier one of them comes after the run; otherwise each keeps its own turn.
 */
function splitTurns(messages: CanonicalMessage[], stats: ToolPairingStats): Turn[] {
  const turns: Turn[] = [{ assistant: null, gap: [] }];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (msg.role !== 'assistant') { turns[turns.length - 1]!.gap.push(msg); i++; continue; }

    const run: CanonicalMessage[] = [msg];
    const between: CanonicalMessage[] = []; // system records inside the run (never sent in place)
    let j = i + 1;
    let k = j;
    while (k < messages.length && messages[k]!.role !== 'user') {
      if (messages[k]!.role === 'assistant') { run.push(messages[k]!); between.push(...messages.slice(j, k)); j = k + 1; }
      k++;
    }
    let join = false;
    if (run.length > 1) {
      const early = new Set<string>();
      for (const a of run.slice(0, -1)) for (const b of a.content) if ((b as any).type === 'tool_use') early.add(callOf(b).id);
      for (let n = j; early.size > 0 && !join && n < messages.length && messages[n]!.role !== 'assistant'; n++) {
        join = messages[n]!.content.some((b: any) => b.type === 'tool_result' && early.has(resultOf(b).tool_use_id));
      }
    }
    if (join) {
      stats.merged++;
      turns.push({ assistant: { ...run[0]!, content: run.flatMap((a) => a.content) }, gap: between });
    } else {
      turns.push({ assistant: run[0]!, gap: [] });
      for (let n = i + 1; n < j; n++) {
        const next = messages[n]!;
        if (next.role === 'assistant') turns.push({ assistant: next, gap: [] });
        else turns[turns.length - 1]!.gap.push(next);
      }
    }
    i = j;
  }
  return turns;
}

export function repairToolPairing(
  messages: CanonicalMessage[],
  options: ToolPairingOptions,
): { messages: CanonicalMessage[]; stats: ToolPairingStats } {
  const stats: ToolPairingStats = { synthetic: 0, moved: 0, orphaned: 0, duplicates: 0, merged: 0 };

  const declared = new Set<string>();
  for (const m of messages) for (const b of m.content) if ((b as any).type === 'tool_use') declared.add(callOf(b).id);

  const out: CanonicalMessage[] = [];
  let changed = false;

  const turns = splitTurns(messages, stats);
  for (const [t, { assistant, gap }] of turns.entries()) {
    // the calls of this turn, in order, and which of them still wait for a result
    const calls = assistant ? assistant.content.filter((b: any) => b.type === 'tool_use').map(callOf) : [];
    const waiting = new Map<string, number[]>(); // id → indexes into `calls`
    calls.forEach((c, n) => { const a = waiting.get(c.id); if (a) a.push(n); else waiting.set(c.id, [n]); });
    for (const b of assistant?.content ?? []) if ((b as any).type === 'tool_result') waiting.get(resultOf(b).tool_use_id)?.shift();

    const results: Array<{ block: any; from: CanonicalMessage } | undefined> = new Array(calls.length);
    const rest: CanonicalMessage[] = []; // the gap without the answers of this turn
    const external = new Set<string>();
    let otherSeen = false;
    let misplaced = false;
    let dropped = false;

    for (const msg of gap) {
      if (msg.role !== 'user') { rest.push(msg); continue; } // system records are not sent in place
      const kept: CanonicalContentBlock[] = [];
      let touched = false;
      for (const block of msg.content) {
        if ((block as any).type !== 'tool_result') { otherSeen = true; kept.push(block); continue; }
        const id: string = resultOf(block).tool_use_id;
        const slot = waiting.get(id)?.shift();
        if (slot !== undefined) {
          results[slot] = { block, from: msg };
          if (otherSeen) misplaced = true;
          touched = true;
        } else if (waiting.has(id) || external.has(id)) {
          stats.duplicates++; dropped = true; touched = true;
        } else if (!declared.has(id) && options.isExternalCall?.(id, assistant !== null)) {
          external.add(id); kept.push(block);
        } else {
          stats.orphaned++; dropped = true; touched = true; otherSeen = true;
          kept.push(noteBlock(block));
        }
      }
      if (!touched) rest.push(msg);
      else if (kept.length > 0) rest.push({ ...msg, content: kept });
    }

    if (assistant) out.push(assistant);
    const missing = [...waiting.values()].reduce((sum, a) => sum + a.length, 0);

    if (missing === 0 && !misplaced && !dropped) { // nothing wrong: the stored messages as they are
      for (const msg of gap) out.push(msg);
      continue;
    }
    changed = true;
    // calls at the very end are still running (the size estimate converts the history right after a reply): answered all the
    // same, but not counted as a fault
    if (t < turns.length - 1 || gap.some((m) => m.role === 'user')) stats.synthetic += missing;
    if (misplaced) stats.moved++;

    const unanswered = new Set([...waiting.values()].flat());
    const found = results.some(Boolean);
    let synthetic: any[] = [];
    let syntheticCount = 0;
    const flush = () => {
      if (synthetic.length === 0) return;
      out.push({
        uuid: `synthetic_repair_${assistant!.uuid}_${syntheticCount++}`,
        timestamp: assistant!.timestamp,
        timeline: assistant!.timeline,
        role: 'user',
        type: 'tool_response',
        content: synthetic,
        model: assistant!.model,
      } as CanonicalMessage);
      synthetic = [];
    };
    calls.forEach((call, n) => {
      const r = results[n];
      if (r) {
        flush();
        out.push(r.from.content.length === 1 ? r.from : { ...r.from, content: [r.block] });
      } else if (unanswered.has(n)) {
        synthetic.push(options.syntheticResult(call));
      }
    });
    // An interrupted round with no result at all: the synthetic results lead the user message that follows (one message).
    const next = rest.findIndex((m) => m.role === 'user');
    if (!found && synthetic.length > 0 && next >= 0 && !hasBlock(rest[next]!, 'tool_result')) {
      rest[next] = { ...rest[next]!, content: [...synthetic, ...rest[next]!.content] };
      synthetic = [];
    }
    flush();
    for (const msg of rest) out.push(msg);
  }

  // Inside one message the results come first (the Messages API refuses text before a tool_result).
  for (let i = 0; i < out.length; i++) {
    const msg = out[i]!;
    if (msg.role !== 'user') continue;
    const firstOther = msg.content.findIndex((b: any) => b.type !== 'tool_result');
    if (firstOther < 0 || !msg.content.slice(firstOther + 1).some((b: any) => b.type === 'tool_result')) continue;
    out[i] = { ...msg, content: [...msg.content.filter((b: any) => b.type === 'tool_result'), ...msg.content.filter((b: any) => b.type !== 'tool_result')] };
    stats.moved++;
    changed = true;
  }

  return { messages: changed || stats.merged > 0 ? out : messages, stats };
}
