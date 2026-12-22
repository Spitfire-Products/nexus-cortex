/**
 * What each request format sends for a repaired history, and the chat/completions renderer's own last check: it never emits
 * `role: "tool"` except behind the assistant message that holds the call. All content here is invented.
 */
import { describe, it, expect } from 'vitest';
import { repairToolPairing, ORPHAN_RESULT_PREFIX } from '../toolPairing.js';
import { ChatCompletionsAPIAdapter } from '../ChatCompletionsAPIAdapter.js';
import { MessagesAPIAdapter } from '../MessagesAPIAdapter.js';
import { ResponsesAPIAdapter } from '../ResponsesAPIAdapter.js';
import { GenerateContentAPIAdapter } from '../GenerateContentAPIAdapter.js';

let n = 0;
const msg = (role: 'user' | 'assistant', content: any[]): any => ({ uuid: `m${++n}`, timestamp: '2026-01-01T00:00:00.000Z', role, type: 'text', content });
const text = (t: string) => ({ type: 'text', text: t });
const use = (id: string) => ({ type: 'tool_use', toolUse: { id, name: 'Bash', input: {} } });
const res = (id: string) => ({ type: 'tool_result', toolResult: { tool_use_id: id, content: `out ${id}`, is_error: false, metadata: { functionName: 'Bash' } } });
const card = (provider: string): any => ({ id: 'm', provider, reasoning: { supported: true }, vision: false, tools: { supported: true } });

/** A history with every fault at once: a lost call, a message between two results, a doubled result, a call never answered. */
const damaged = (): any[] => [
  msg('user', [text('go')]),
  msg('user', [res('call_lost')]),
  msg('assistant', [{ type: 'thinking', thinking: 'why', signature: 'sig' }, use('call_a'), use('call_b')]),
  msg('user', [res('call_a')]),
  msg('user', [text('in between')]),
  msg('user', [res('call_b')]),
  msg('user', [res('call_b')]),
  msg('assistant', [use('call_c')]),
  msg('user', [text('next')]),
];
const repaired = () => repairToolPairing(damaged(), {
  syntheticResult: (c) => ({ type: 'tool_result', toolResult: { tool_use_id: c.id, content: 'interrupted', is_error: true, metadata: { functionName: c.name } } }),
}).messages;

describe('chat/completions', () => {
  const adapter = new ChatCompletionsAPIAdapter();
  const lines = (out: any[]) => out.map((m) => m.role === 'tool' ? `tool:${m.tool_call_id}`
    : m.tool_calls ? `assistant:${m.tool_calls.map((t: any) => t.id).join(',')}`
      : typeof m.content === 'string' && m.content.startsWith(ORPHAN_RESULT_PREFIX) ? 'note' : m.role);
  const expected = ['user', 'note', 'assistant:call_a,call_b', 'tool:call_a', 'tool:call_b', 'user', 'assistant:call_c', 'tool:call_c', 'user'];

  it('renders the repaired history with every tool message behind its call', () => {
    expect(lines(adapter.toProviderMessages(repaired(), card('deepseek')) as any[])).toEqual(expected);
  });

  it('by itself never emits a tool message without its call: a note instead, after the tool block; a double is dropped', () => {
    const out = adapter.toProviderMessages([
      msg('user', [res('call_lost')]),
      msg('assistant', [use('call_a'), use('call_b')]),
      msg('user', [res('call_a')]),
      msg('user', [res('call_other')]),
      msg('user', [res('call_a')]),
      msg('user', [res('call_b')]),
      msg('user', [text('late')]),
      msg('user', [res('call_a')]),
    ], card('openai')) as any[];
    expect(lines(out)).toEqual(['note', 'assistant:call_a,call_b', 'tool:call_a', 'tool:call_b', 'note', 'user', 'note']);
  });

  it('leaves a healthy history exactly as before', () => {
    const out = adapter.toProviderMessages([
      msg('user', [text('go')]), msg('assistant', [use('call_a'), use('call_b')]), msg('user', [res('call_b')]), msg('user', [res('call_a')]),
    ], card('openai'));
    expect(out).toEqual([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'Bash', arguments: '{}' } },
        { id: 'call_b', type: 'function', function: { name: 'Bash', arguments: '{}' } },
      ] },
      { role: 'tool', content: 'out call_b', tool_call_id: 'call_b' },
      { role: 'tool', content: 'out call_a', tool_call_id: 'call_a' },
    ]);
  });
});

describe('Messages API', () => {
  it('every tool_result answers a tool_use of the assistant turn before it; thinking and signature are unchanged', () => {
    const out = new MessagesAPIAdapter().toProviderMessages(repaired(), card('anthropic')) as any[];
    let open: string[] = [];
    for (const m of out) {
      if (m.role === 'assistant') { expect(open).toEqual([]); open = m.content.filter((b: any) => b.type === 'tool_use').map((b: any) => b.id); continue; }
      const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text' }];
      for (const b of blocks) {
        if (b.type === 'tool_result') { expect(open).toContain(b.tool_use_id); open = open.filter((id) => id !== b.tool_use_id); }
        else expect(open).toEqual([]); // no other content before the last result of a round
      }
    }
    expect(out[2].content[0]).toEqual({ type: 'thinking', thinking: 'why', signature: 'sig' });
  });
});

describe('Responses API', () => {
  it('every function_call_output follows its function_call, once', () => {
    const items = new ResponsesAPIAdapter().toProviderMessages(repaired(), card('openai')) as any[];
    const seen = new Set<string>(); const answered: string[] = [];
    for (const item of items) {
      if (item.type === 'function_call') seen.add(item.call_id);
      if (item.type === 'function_call_output') { expect(seen.has(item.call_id)).toBe(true); answered.push(item.call_id); }
    }
    expect(answered).toEqual(['call_a', 'call_b', 'call_c']);
  });
});

describe('GenerateContent API', () => {
  it('every functionResponse follows the model turn with its functionCall', () => {
    const out = new GenerateContentAPIAdapter().toProviderMessages(repaired(), card('google')) as any[];
    const parts = out.map((m) => `${m.role}:${m.parts.map((p: any) => (p.functionCall ? 'call' : p.functionResponse ? `response(${p.functionResponse.name})` : 'text')).join('+')}`);
    expect(parts).toEqual([
      'user:text', 'user:text', 'model:call+call', 'user:response(Bash)', 'user:response(Bash)', 'user:text',
      'model:call', 'user:response(Bash)+text',
    ]);
  });
});
