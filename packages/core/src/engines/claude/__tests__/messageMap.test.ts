/**
 * Replay tests for the Claude engine message mapper.
 *
 * Fixtures (fixtures/*.jsonl, one SDK message per line):
 *  - captured-*.jsonl : real runs of Claude Agent SDK 0.3.353 / Claude Code 2.1.353 (haiku 5.5), reduced to
 *    the fields the mapper reads and scrubbed (paths and ids replaced by fakes, identity, rate-limit and
 *    machine-configuration fields removed). Equal ids stay equal, so merge-by-id keeps its meaning.
 *  - built-*.jsonl    : HAND-BUILT streams for what no capture covers yet (compaction boundary, garbage
 *    message types, thinking deltas in partial streaming). They follow the SDK type definitions and prove
 *    the mapper's rules, not the binary's behaviour.
 *
 * Goldens (fixtures/*.golden.json) hold the full mapper output and are compared exactly.
 * Set UPDATE_GOLDEN=1 to rewrite them (review the diff before committing).
 *
 * The test imports only the mapper (pure, no I/O) and writes nothing unless UPDATE_GOLDEN is set,
 * and then only beside the fixtures.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClaudeMessageMapper,
  mapClaudeMessages,
  stripToolPrefix,
  usageFromSdk,
  type ClaudeMapperContext,
} from '../messageMap.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, 'fixtures');

function load(name: string): unknown[] {
  return readFileSync(path.join(fixtureDir, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

function makeCtx(overrides: Partial<ClaudeMapperContext> = {}): ClaudeMapperContext {
  let n = 0;
  return {
    sessionId: 'session-test',
    conversationId: 'conversation-test',
    turnNumber: 3,
    model: { id: 'fallback-model', provider: 'anthropic', apiPattern: 'claude-code' },
    newId: () => `generated-${++n}`,
    now: () => '2000-01-02T00:00:00.000Z',
    ...overrides,
  };
}

function replay(name: string, overrides: Partial<ClaudeMapperContext> = {}) {
  return mapClaudeMessages(load(name), makeCtx(overrides));
}

/** Compare a replay with its golden file, byte for byte (JSON text). */
function expectGolden(name: string): ReturnType<typeof replay> {
  const result = replay(name);
  const text = JSON.stringify(result, null, 2) + '\n';
  const goldenPath = path.join(fixtureDir, `${name}.golden.json`);
  if (process.env.UPDATE_GOLDEN === '1') writeFileSync(goldenPath, text);
  expect(text).toBe(readFileSync(goldenPath, 'utf8'));
  return result;
}

const kinds = (chunks: Array<{ type: string }>) => chunks.map((c) => c.type);

describe('stripToolPrefix / usageFromSdk', () => {
  it('strips only the configured server prefix', () => {
    expect(stripToolPrefix('mcp__cortex__Read')).toBe('Read');
    expect(stripToolPrefix('mcp__cortex__a__b')).toBe('a__b');
    expect(stripToolPrefix('mcp__other__Read')).toBe('mcp__other__Read');
    expect(stripToolPrefix('Read')).toBe('Read');
    expect(stripToolPrefix('mcp__tools__Read', 'tools')).toBe('Read');
  });

  it('recombines the three disjoint input fields and derives cache metrics', () => {
    expect(usageFromSdk({ input_tokens: 10, cache_creation_input_tokens: 30, cache_read_input_tokens: 60, output_tokens: 99 })).toEqual({
      inputTokens: 100,
      outputTokens: 0,
      totalTokens: 100,
      cache: { cacheCreationTokens: 30, cacheReadTokens: 60, uncachedInputTokens: 10, cacheHitRate: 0.6 },
    });
    expect(usageFromSdk({ input_tokens: 7 })).toEqual({ inputTokens: 7, outputTokens: 0, totalTokens: 7 });
    expect(usageFromSdk(undefined)).toBeUndefined();
  });
});

describe('plain text answer (captured)', () => {
  it('writes one assistant record and a final chunk with an estimated cost', () => {
    const r = expectGolden('captured-text-answer');
    expect(r.records).toHaveLength(1);
    const rec = r.records[0] as unknown as { type: string; message: { content: unknown }; model: unknown; usage: Record<string, unknown> };
    expect(rec.type).toBe('assistant');
    expect(rec.message.content).toEqual([{ type: 'text', text: "Got it, your word is pineapple. I'll keep that in mind for this session." }]);
    expect(rec.model).toEqual({ id: 'claude-haiku-5-5', provider: 'anthropic', apiPattern: 'claude-code' });
    // input side only: 2 + 10767 cache creation; the per-response output count is a placeholder and is not recorded
    expect(rec.usage).toMatchObject({ inputTokens: 10769, outputTokens: 0 });
    expect(kinds(r.chunks)).toEqual(['message_start', 'text_delta', 'message_stop']);
    const stop = r.chunks[2]!.data as { usage: Record<string, unknown>; toolCallIterations: number };
    expect(stop.usage).toMatchObject({ inputTokens: 10769, outputTokens: 27, costUsd: 0.0022971000000000003, costEstimated: true });
    expect(stop.toolCallIterations).toBe(1);
    // rate_limit_event keeps only its status word
    expect(r.events.filter((e) => e.kind === 'rate_limit_event').map((e) => e.data)).toEqual([{ status: 'allowed' }]);
    expect(r.init?.unexpectedTools).toEqual([]);
    expect(r.init?.tools).toEqual([]); // this run had no tool server at all
    expect(r.stats.sawResult).toBe(true);
  });
});

describe('two tool calls in one response (captured, no partial events)', () => {
  it('delivers a tool result between the fragments and still merges them into ONE record', () => {
    const r = expectGolden('captured-two-tools');
    // assistant[tool_use A] user[result A] assistant[tool_use B] user[result B] assistant[text]: 2 responses, 2 records
    expect(r.records).toHaveLength(2);
    const first = r.records[0] as unknown as {
      uuid: string;
      mergedFrom?: string[];
      message: { content: Array<{ type: string; toolUse?: { id: string; name: string; input: unknown } }> };
      usage?: { inputTokens: number };
    };
    expect(first.message.content.map((b) => b.type)).toEqual(['tool_use', 'tool_use']);
    expect(first.message.content.map((b) => b.toolUse?.name)).toEqual(['echo_text', 'add_numbers']);
    expect(first.message.content[1]!.toolUse!.input).toEqual({ a: 2, b: 3 });
    expect(first.mergedFrom).toHaveLength(1);
    expect(first.mergedFrom).not.toContain(first.uuid);
    // both fragments repeat the same usage; it counts once: 2 + 11354 cache read
    expect(first.usage?.inputTokens).toBe(11356);
    expect(kinds(r.chunks)).toEqual(['message_start', 'tool_use_complete', 'tool_use_complete', 'text_delta', 'message_stop']);
    expect(r.chunks[1]!.toolUse).toMatchObject({ name: 'echo_text', input: { text: 'hi' } });
  });

  it('reports the tool results it saw but writes no tool_result record', () => {
    const r = replay('captured-two-tools');
    expect(r.stats.toolUseIds).toHaveLength(2);
    expect(r.stats.toolResultIds).toEqual(r.stats.toolUseIds);
    expect(r.records.every((rec) => rec.type === 'assistant')).toBe(true);
    expect(r.events.map((e) => e.kind)).toEqual(['rate_limit_event']);
  });

  it('final usage: last response input, total over responses, output and cost from result', () => {
    const r = replay('captured-two-tools');
    const data = r.chunks[r.chunks.length - 1]!.data as { usage: { inputTokens: number; outputTokens: number; costUsd: number }; engine: { requests: number; totalInputTokens: number } };
    expect(data.usage).toMatchObject({ inputTokens: 11590, outputTokens: 135, costUsd: 0.00043112 });
    expect(data.engine.requests).toBe(2);
    expect(data.engine.totalInputTokens).toBe(11356 + 11590);
  });
});

describe('thinking (captured)', () => {
  it('keeps the thinking block with its signature and emits one reasoning chunk', () => {
    const r = expectGolden('captured-thinking');
    expect(r.records).toHaveLength(1);
    const content = (r.records[0] as unknown as { message: { content: Array<Record<string, unknown>> } }).message.content;
    expect(content.map((b) => b.type)).toEqual(['thinking', 'text']);
    expect(content[0]!.signature).toBe('c2lnbmF0dXJlLWZha2U=');
    expect(String(content[0]!.thinking)).toContain('17');
    const thinking = r.chunks.filter((c) => c.type === 'thinking_delta');
    expect(thinking).toHaveLength(1);
    expect(thinking[0]).toMatchObject({ data: { reasoning: true } });
    // system/thinking_tokens estimates are counted, not recorded
    expect(r.stats.ignored['system/thinking_tokens']).toBe(2);
  });

  it('a thinking block with empty text (display omitted, the default) keeps its signature and streams nothing', () => {
    const r = replay('captured-permission-denied');
    const last = r.records[r.records.length - 1] as unknown as { message: { content: Array<Record<string, unknown>> } };
    expect(last.message.content[0]).toEqual({ type: 'thinking', thinking: '', signature: 'c2lnbmF0dXJlLWZha2U=' });
    expect(r.chunks.filter((c) => c.type === 'thinking_delta')).toEqual([]);
  });
});

describe('error results', () => {
  it('error_max_turns (captured): is_error, errors[], no answer text, cost kept, record kept', () => {
    const r = expectGolden('captured-max-turns');
    expect(kinds(r.chunks)).toEqual(['message_start', 'tool_use_complete', 'message_stop']);
    const data = r.chunks[2]!.data as { error: { subtype: string; message: string; errors: string[] }; usage: { costUsd: number; costEstimated: boolean }; engine: { terminalReason: string } };
    expect(data.error).toEqual({ subtype: 'error_max_turns', message: 'Reached maximum number of turns (1)', errors: ['Reached maximum number of turns (1)'] });
    expect(data.engine.terminalReason).toBe('max_turns');
    expect(data.usage).toMatchObject({ costUsd: 0.0023180299999999996, costEstimated: true });
    expect(r.records).toHaveLength(1);
  });

  it('a failure delivered as a "success" result with is_error is an error chunk, not an answer (captured)', () => {
    const r = expectGolden('captured-not-logged-in');
    expect(r.init?.apiKeySource).toBe('none');
    // the binary's own placeholder message is not a session record
    expect(r.records).toEqual([]);
    expect(r.stats.syntheticErrors).toBe(1);
    expect(kinds(r.chunks)).toEqual(['message_start', 'error', 'message_stop']);
    expect(r.chunks[1]!.error).toMatchObject({ type: 'api_error' });
    const data = r.chunks[2]!.data as { error: { subtype: string }; usage: { inputTokens: number; costUsd: number } };
    expect(data.error.subtype).toBe('success');
    expect(data.usage).toMatchObject({ inputTokens: 0, costUsd: 0 });
    // system/status goes to the events sidecar
    expect(r.events.map((e) => e.kind)).toEqual(['system/status']);
  });
});

describe('permission denial (captured)', () => {
  it('surfaces each denial as an event, keeps the error results as events and lists the denials in the final data', () => {
    const r = expectGolden('captured-permission-denied');
    const denied = r.events.filter((e) => e.kind === 'permission_denied');
    expect(denied.map((e) => [e.data.tool_name, e.data.decision_reason_type])).toEqual([
      ['echo_text', 'mode'],
      ['add_numbers', 'mode'],
    ]);
    expect(denied[0]!.data.tool_use_id).toBe(r.stats.toolUseIds[0]);
    const errors = r.events.filter((e) => e.kind === 'tool_result_error');
    expect(errors.map((e) => e.data.tool_use_id)).toEqual(r.stats.toolUseIds);
    expect(String(errors[0]!.data.text)).toContain('denied');
    // the two denied calls still form ONE response record, then the answer
    expect(r.records.map((x) => (x as unknown as { message: { content: Array<{ type: string }> } }).message.content.map((b) => b.type))).toEqual([
      ['tool_use', 'tool_use'],
      ['thinking', 'text'],
    ]);
    const data = r.chunks[r.chunks.length - 1]!.data as { engine: { permissionDenials: Array<{ tool_name: string }> } };
    expect(data.engine.permissionDenials.map((d) => d.tool_name)).toEqual(['echo_text', 'add_numbers']);
  });
});

describe('slow tool (captured)', () => {
  it('counts tool_progress heartbeats as ignored and finishes normally', () => {
    const r = expectGolden('captured-slow-tool-progress');
    expect(r.stats.ignored.tool_progress).toBe(2);
    expect(r.records).toHaveLength(2);
    expect(kinds(r.chunks)).toEqual(['message_start', 'tool_use_complete', 'text_delta', 'message_stop']);
  });
});

describe('compaction boundary', () => {
  it('writes a boundary record between the two responses, without any harness compaction marker', () => {
    const r = expectGolden('built-compact-boundary');
    expect(r.records.map((x) => x.type)).toEqual(['assistant', 'system', 'assistant']);
    const boundary = r.records[1] as unknown as Record<string, unknown>;
    expect(boundary).toMatchObject({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 150000 } });
    expect(boundary.cortexCompaction).toBeUndefined();
    expect(boundary.timeline).toEqual({ sessionId: 'session-test', conversationId: 'conversation-test', turnNumber: 3 });
  });
});

describe('unknown and ignored message types', () => {
  it('counts them, routes the event-like ones to the sidecar and never throws', () => {
    const r = expectGolden('built-unknown-types');
    expect(r.stats.unknown).toEqual({ future_widget: 1, 'system/future_thing': 1, '<not-a-message>': 1 });
    expect(r.stats.ignored).toMatchObject({ tool_progress: 1, 'system/task_started': 1, 'assistant/sub-agent': 1 });
    expect(r.events.map((e) => e.kind)).toEqual(['system/api_retry', 'rate_limit_event']);
    // the sub-agent fragment never became a record
    expect(r.records).toHaveLength(1);
    expect((r.records[0] as { message: { content: unknown } }).message.content).toEqual([{ type: 'text', text: 'Fine.' }]);
  });

  it('survives garbage input of every kind', () => {
    const mapper = new ClaudeMessageMapper(makeCtx());
    const garbage: unknown[] = [
      null,
      undefined,
      42,
      'x',
      [],
      {},
      { type: 5 },
      { type: 'assistant' },
      { type: 'assistant', message: 'oops' },
      { type: 'assistant', message: { id: 'm', content: [null, 3, { type: 'tool_use' }, { type: 'text' }] } },
      { type: 'user', message: null },
      { type: 'stream_event' },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: null } },
      { type: 'system', subtype: 'init', tools: 'nope', mcp_servers: [null, 7] },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'result' },
      { type: 'result', usage: 'bad', modelUsage: 5, errors: 'bad' },
    ];
    for (const g of garbage) expect(() => mapper.push(g)).not.toThrow();
    expect(() => mapper.finish()).not.toThrow();
    expect(mapper.stats.messages).toBe(garbage.length);
  });
});

describe('partial stream events', () => {
  it('captured: tool_use deltas are not chunks, the final text streams once, records stay whole', () => {
    const r = expectGolden('captured-two-tools-partial');
    expect(r.chunks.filter((c) => c.type === 'text_delta').map((c) => c.delta)).toEqual(['done']);
    expect(r.chunks.filter((c) => c.type === 'tool_use_complete')).toHaveLength(2);
    expect(r.records).toHaveLength(2);
    // with partial events the real output count of a response is known (message_delta), without them it is 0
    expect((r.records[0] as unknown as { usage: { inputTokens: number; outputTokens: number } }).usage).toMatchObject({ inputTokens: 11356, outputTokens: 132 });
    expect((replay('captured-two-tools').records[0] as unknown as { usage: { outputTokens: number } }).usage.outputTokens).toBe(0);
    expect(kinds(r.chunks)[kinds(r.chunks).length - 1]).toBe('message_stop');
  });

  it('built: thinking and text deltas stream once; the complete blocks add no second chunk', () => {
    const r = expectGolden('built-partial-thinking-stream');
    const chunks = r.chunks;
    expect(chunks.filter((c) => c.type === 'text_delta').map((c) => c.delta)).toEqual(['Calling', ' the tool.', 'All ', 'done.']);
    expect(chunks.filter((c) => c.type === 'thinking_delta').map((c) => c.delta)).toEqual(['Plan: ', 'echo it.']);
    expect(chunks.filter((c) => c.type === 'thinking_delta').every((c) => (c.data as { reasoning?: boolean }).reasoning === true)).toBe(true);
    const tool = chunks.filter((c) => c.type === 'tool_use_complete');
    expect(tool).toHaveLength(1);
    expect(tool[0]!.toolUse).toEqual({ id: 'toolu_0000000000000000000001', name: 'echo_text', input: { text: 'hi' } });
    expect(r.records).toHaveLength(2);
    expect((r.records[0] as unknown as { message: { content: Array<{ type: string }> } }).message.content.map((b) => b.type)).toEqual(['thinking', 'text', 'tool_use']);
  });

  it('non-streamed text (no partial events) is emitted from the complete block', () => {
    const r = replay('captured-text-answer');
    expect(r.chunks.filter((c) => c.type === 'text_delta')).toHaveLength(1);
  });
});

describe('record flushing and turn state', () => {
  const asst = (id: string, uuid: string, content: unknown[], usage?: unknown) => ({ type: 'assistant', uuid, message: { id, model: 'm1', content, usage }, parent_tool_use_id: null });

  it('flushes on id change, on a user message, on result and on finish', () => {
    const mapper = new ClaudeMessageMapper(makeCtx());
    expect(mapper.push(asst('a', 'u1', [{ type: 'text', text: 'one' }])).records).toHaveLength(0);
    const changed = mapper.push(asst('b', 'u2', [{ type: 'text', text: 'two' }]));
    expect(changed.records.map((x) => x.uuid)).toEqual(['u1']);
    const viaUser = mapper.push({ type: 'user', message: { role: 'user', content: [] }, parent_tool_use_id: null });
    expect(viaUser.records.map((x) => x.uuid)).toEqual(['u2']);
    mapper.push(asst('c', 'u3', [{ type: 'text', text: 'three' }]));
    const viaResult = mapper.push({ type: 'result', subtype: 'success', usage: { output_tokens: 1 } });
    expect(viaResult.records.map((x) => x.uuid)).toEqual(['u3']);
    mapper.push(asst('d', 'u4', [{ type: 'text', text: 'four' }]));
    expect(mapper.finish().records.map((x) => x.uuid)).toEqual(['u4']);
    expect(mapper.finish().records).toEqual([]);
  });

  it('uses ctx.newId / ctx.now for records the SDK gave no uuid or time for', () => {
    const mapper = new ClaudeMessageMapper(makeCtx());
    mapper.push({ type: 'assistant', message: { id: 'a', content: [{ type: 'text', text: 'x' }] } });
    const rec = mapper.finish().records[0] as { uuid: string; timestamp: string };
    expect(rec.uuid).toMatch(/^generated-/);
    expect(rec.timestamp).toBe('2000-01-02T00:00:00.000Z');
  });

  it('takes the usage of a response once even when every fragment repeats it', () => {
    const mapper = new ClaudeMessageMapper(makeCtx());
    const usage = { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 };
    mapper.push(asst('a', 'u1', [{ type: 'text', text: 'x' }], usage));
    mapper.push(asst('a', 'u2', [{ type: 'tool_use', id: 't1', name: 'mcp__cortex__Read', input: {} }], usage));
    mapper.push(asst('a', 'u3', [{ type: 'tool_use', id: 't2', name: 'mcp__cortex__Read', input: {} }], usage));
    const out = mapper.push({ type: 'result', subtype: 'success', usage: { output_tokens: 5 }, num_turns: 1 });
    const data = out.chunks[out.chunks.length - 1]!.data as { engine: { requests: number; totalInputTokens: number } };
    expect(data.engine).toMatchObject({ requests: 1, totalInputTokens: 100 });
  });

  it('reports a tool use that never got a result, and a result for an unknown tool use', () => {
    const mapper = new ClaudeMessageMapper(makeCtx());
    mapper.push(asst('a', 'u1', [{ type: 'tool_use', id: 't1', name: 'mcp__cortex__Read', input: {} }]));
    const user = mapper.push({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'zzz', content: 'x' }] } });
    expect(user.events.map((e) => [e.kind, e.data])).toEqual([['tool_result_unmatched', { tool_use_id: 'zzz' }]]);
    const done = mapper.push({ type: 'result', subtype: 'success' });
    expect(done.events.map((e) => [e.kind, e.data])).toEqual([['tool_result_missing', { tool_use_id: 't1' }]]);
  });

  it('a second turn on the same mapper starts clean', () => {
    const mapper = new ClaudeMessageMapper(makeCtx());
    mapper.push(asst('a', 'u1', [{ type: 'tool_use', id: 't1', name: 'mcp__cortex__Read', input: {} }], { input_tokens: 5 }));
    mapper.push({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } });
    mapper.push({ type: 'result', subtype: 'success', usage: { output_tokens: 1 } });
    mapper.push(asst('b', 'u2', [{ type: 'text', text: 'second' }], { input_tokens: 7 }));
    const out = mapper.push({ type: 'result', subtype: 'success', usage: { output_tokens: 2 } });
    const data = out.chunks[out.chunks.length - 1]!.data as { usage: { inputTokens: number }; engine: { requests: number } };
    expect(data.usage.inputTokens).toBe(7);
    expect(data.engine.requests).toBe(1);
    expect(out.events).toEqual([]);
  });

  it('flags tools other than the cortex server in init, and honours another server name', () => {
    const init = { type: 'system', subtype: 'init', tools: ['Bash', 'mcp__tools__Read', 'mcp__cortex__Read'], mcp_servers: [{ name: 'tools', status: 'connected' }] };
    const a = new ClaudeMessageMapper(makeCtx());
    a.push(init);
    expect(a.init?.unexpectedTools).toEqual(['Bash', 'mcp__tools__Read']);
    const b = new ClaudeMessageMapper(makeCtx({ toolServerName: 'tools' }));
    b.push(init);
    expect(b.init?.unexpectedTools).toEqual(['Bash', 'mcp__cortex__Read']);
    b.push(asst('a', 'u1', [{ type: 'tool_use', id: 't1', name: 'mcp__tools__Read', input: { p: 1 } }]));
    expect((b.finish().records[0] as { message: { content: Array<{ toolUse: { name: string } }> } }).message.content[0]!.toolUse.name).toBe('Read');
  });
});
