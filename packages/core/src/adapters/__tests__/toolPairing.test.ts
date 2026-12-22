/**
 * The canonical tool call / result repair (adapters/toolPairing.ts): every way a stored or selected history can show a provider a
 * result that does not answer a call of the assistant message before it. All content here is invented.
 */
import { describe, it, expect } from 'vitest';
import { repairToolPairing, orphanResultNote, ORPHAN_RESULT_PREFIX, ORPHAN_RESULT_MAX_CHARS } from '../toolPairing.js';

let n = 0;
const msg = (role: 'user' | 'assistant' | 'system', content: any[]): any => ({
  uuid: `m${++n}`, timestamp: '2026-01-01T00:00:00.000Z', role, type: 'text', content,
  timeline: { sessionId: 's', conversationId: 'c', turnNumber: 1 }, model: { id: 'x', provider: 'deepseek', apiPattern: 'chat/completions' },
});
const text = (t: string) => ({ type: 'text', text: t });
const use = (id: string) => ({ type: 'tool_use', toolUse: { id, name: 'Bash', input: {} } });
const res = (id: string, content = `out ${id}`) => ({ type: 'tool_result', toolResult: { tool_use_id: id, content, is_error: false, metadata: { functionName: 'Bash' } } });
const user = (t: string) => msg('user', [text(t)]);
const calls = (...ids: string[]) => msg('assistant', ids.map(use));
const answer = (id: string, content?: string) => msg('user', [res(id, content)]);

const run = (history: any[], external?: (id: string, after: boolean) => boolean) =>
  repairToolPairing(history, {
    syntheticResult: (c) => ({ type: 'tool_result', toolResult: { tool_use_id: c.id, content: 'interrupted', is_error: true } }),
    isExternalCall: external,
  });

/** One line per message: role, then u:<id> / r:<id> (r:<id>! = synthetic) / note / text. */
const shape = (ms: any[]) => ms.map((m) => `${m.role}:` + m.content.map((b: any) =>
  b.type === 'tool_use' ? `u:${b.toolUse.id}`
    : b.type === 'tool_result' ? `r:${b.toolResult.tool_use_id}${b.toolResult.content === 'interrupted' ? '!' : ''}`
      : b.type === 'text' && b.text.startsWith(ORPHAN_RESULT_PREFIX) ? 'note' : b.type).join('+'));

describe('a healthy history is returned untouched (same array, same objects)', () => {
  it.each<[string, () => any[]]>([
    ['one call', () => [user('go'), calls('a'), answer('a'), msg('assistant', [text('done')]), user('next')]],
    ['parallel calls, one record per result, in another order than the calls', () => [user('go'), calls('a', 'b', 'c'), answer('c'), answer('a'), answer('b')]],
    ['several results in one message, then a text block', () => [calls('a', 'b'), msg('user', [res('a'), res('b'), text('status')])]],
    ['an image message and a reminder after the results', () => [calls('a'), answer('a'), msg('user', [text('here'), { type: 'image', image: { mediaType: 'image/png', data: 'AA' } }]), user('<system-reminder>x</system-reminder>')]],
    ['thinking before the calls and between turns', () => [msg('assistant', [{ type: 'thinking', thinking: 't', signature: 's' }, use('a')]), answer('a'), msg('assistant', [{ type: 'thinking', thinking: 'u' }, use('b')]), answer('b')]],
    ['two assistant messages in a row without calls before them', () => [user('go'), msg('assistant', [text('one')]), msg('assistant', [text('two')])]],
    ['a provider that reuses one call id in every turn', () => [calls('call_0'), answer('call_0'), calls('call_0'), answer('call_0')]],
    ['a system record between a call and its result (the gateway drops it)', () => [calls('a'), msg('system', []), answer('a')]],
    ['no tools at all', () => [user('hello'), msg('assistant', [text('hi')])]],
  ])('%s', (_name, build) => {
    const history = build();
    const { messages, stats } = run(history);
    expect(messages).toBe(history);
    expect(stats).toEqual({ synthetic: 0, moved: 0, orphaned: 0, duplicates: 0, merged: 0 });
  });
});

describe('(a) writes cut or doubled by a crash', () => {
  it('a result whose assistant record is missing goes as a note; its text is kept', () => {
    const { messages, stats } = run([user('go'), answer('gone', 'the file has 3 lines'), user('next')]);
    expect(shape(messages)).toEqual(['user:text', 'user:note', 'user:text']);
    expect((messages[1] as any).content[0].text).toBe(`${ORPHAN_RESULT_PREFIX} (Bash)\nthe file has 3 lines`);
    expect(stats.orphaned).toBe(1);
  });

  it('a second result for one call is dropped; the first stays', () => {
    const { messages, stats } = run([calls('a'), answer('a', 'first'), answer('a', 'second'), user('next')]);
    expect(shape(messages)).toEqual(['assistant:u:a', 'user:r:a', 'user:text']);
    expect((messages[1] as any).content[0].toolResult.content).toBe('first');
    expect(stats.duplicates).toBe(1);
  });
});

describe('(b) a record lost on load (torn line)', () => {
  it('a call whose result is gone gets the synthetic result, in front of the next prompt', () => {
    const { messages, stats } = run([calls('a'), user('next')]);
    expect(shape(messages)).toEqual(['assistant:u:a', 'user:r:a!+text']);
    expect(stats.synthetic).toBe(1);
  });

  it('calls at the very end get their results in a message of their own, and are not counted: they are still running', () => {
    const { messages, stats } = run([calls('a', 'b')]);
    expect(shape(messages)).toEqual(['assistant:u:a+u:b', 'user:r:a!+r:b!']);
    expect(stats.synthetic).toBe(0);
  });
});

describe('(c) a window or compaction cut', () => {
  it('results left at the front without their assistant message become notes, behind a reminder too', () => {
    const { messages, stats } = run([user('[reminder]'), answer('a'), answer('b'), msg('assistant', [text('so')])]);
    expect(shape(messages)).toEqual(['user:text', 'user:note', 'user:note', 'assistant:text']);
    expect(stats.orphaned).toBe(2);
  });

  it('a kept assistant message whose other results were dropped gets synthetic ones, in call order', () => {
    const { messages } = run([calls('a', 'b', 'c'), answer('b'), msg('assistant', [text('so')])]);
    expect(shape(messages)).toEqual(['assistant:u:a+u:b+u:c', 'user:r:a!', 'user:r:b', 'user:r:c!', 'assistant:text']);
  });
});

describe('(d) a result that does not directly follow its assistant message', () => {
  it('a message injected between the results of one round moves behind them', () => {
    const { messages, stats } = run([calls('a', 'b'), answer('a'), user('<system-reminder>mentor</system-reminder>'), answer('b')]);
    expect(shape(messages)).toEqual(['assistant:u:a+u:b', 'user:r:a', 'user:r:b', 'user:text']);
    expect(stats).toMatchObject({ moved: 1, synthetic: 0, duplicates: 0 });
  });

  it('a result stored after the next prompt is put back behind its call', () => {
    const { messages } = run([calls('a'), user('stop, do this instead'), answer('a')]);
    expect(shape(messages)).toEqual(['assistant:u:a', 'user:r:a', 'user:text']);
  });

  it('a result stored after the model has already replied stays where it is, as a note', () => {
    const { messages, stats } = run([calls('a'), user('next'), msg('assistant', [text('ok')]), answer('a', 'late')]);
    expect(shape(messages)).toEqual(['assistant:u:a', 'user:r:a!+text', 'assistant:text', 'user:note']);
    expect(stats).toMatchObject({ synthetic: 1, orphaned: 1 });
  });

  it('assistant records written one per block are joined when their results come after them; thinking is not touched', () => {
    const thinking = { type: 'thinking', thinking: 'why', signature: 'sig' };
    const history = [msg('assistant', [thinking]), calls('a'), calls('b'), answer('a'), answer('b')];
    const { messages, stats } = run(history);
    expect(shape(messages)).toEqual(['assistant:thinking+u:a+u:b', 'user:r:a', 'user:r:b']);
    expect((messages[0] as any).content[0]).toBe(thinking);
    expect(stats.merged).toBe(1);
  });
});

describe('(e) text and results in one user message', () => {
  it('results come first', () => {
    const { messages } = run([calls('a'), msg('user', [text('note'), res('a')])]);
    expect(shape(messages)).toEqual(['assistant:u:a', 'user:r:a', 'user:text']);
  });

  it('text written beside an earlier result of a round moves behind the last result', () => {
    const { messages } = run([calls('a', 'b'), msg('user', [res('a'), text('status')]), answer('b')]);
    expect(shape(messages)).toEqual(['assistant:u:a+u:b', 'user:r:a', 'user:r:b', 'user:text']);
  });
});

describe('(f) part of a round, or another order', () => {
  it('missing results are added and the whole round follows the call order', () => {
    const { messages } = run([calls('a', 'b', 'c'), answer('c'), answer('a'), user('next')]);
    expect(shape(messages)).toEqual(['assistant:u:a+u:b+u:c', 'user:r:a', 'user:r:b!', 'user:r:c', 'user:text']);
  });
});

describe('results whose call is elsewhere (a chained request, a part of the history)', () => {
  it('are left as they are, once', () => {
    const history = [answer('held'), user('next')];
    expect(run(history, () => true).messages).toBe(history);
    expect(shape(run([answer('held'), answer('held')], () => true).messages)).toEqual(['user:r:held']);
  });
});

describe('the request prefix stays the same as the history grows', () => {
  it('each repair starts with the bytes of the one before (provider prompt cache)', () => {
    const snap = msg('system', []);
    const history: any[] = [user('go'), answer('lost'), calls('a', 'b'), snap, answer('a'), user('mentor'), answer('b'), answer('b')];
    const steps: any[][] = [
      [calls('c'), user('interrupted, go on')],
      [msg('assistant', [text('ok')]), answer('c', 'late')],
      [calls('d', 'e'), answer('e'), answer('d')],
      [msg('assistant', [text('done')]), user('more')],
    ];
    const wire = () => run(history).messages.filter((m) => m.role !== 'system').map((m) => JSON.stringify([m.role, m.content]));
    let before = wire();
    for (const step of steps) {
      history.push(...step);
      const after = wire();
      expect(after.slice(0, before.length)).toEqual(before);
      expect(wire()).toEqual(after); // the same stored history, the same request
      before = after;
    }
  });

  it('never changes its input', () => {
    const history = [calls('a', 'b'), msg('user', [res('a'), text('status')]), user('next')];
    const copy = JSON.stringify(history);
    run(history);
    expect(JSON.stringify(history)).toBe(copy);
  });
});

describe('the note', () => {
  it('cuts a long result without splitting a character pair, and names an error', () => {
    const long = 'x'.repeat(ORPHAN_RESULT_MAX_CHARS - 1) + '\u{1F600}' + 'tail';
    const note = orphanResultNote(long, true, 'Read');
    expect(note.startsWith(`${ORPHAN_RESULT_PREFIX} (Read, error)\n`)).toBe(true);
    expect(note).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(note).toContain(`[cut: ${long.length} characters in all]`);
    expect(orphanResultNote([{ type: 'text', text: 'a' }, { type: 'image', source: {} }])).toContain('a\n[image]');
  });
});
