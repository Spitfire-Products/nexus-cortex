/**
 * A scheduled job may run over a draft left in the box (core scheduleDraft.ts decides when). fuzzycortex keeps the draft across the job's turn:
 * the open question reports it (text + cursor, pastes expanded), inject() resolves the box with the job's prompt, and the NEXT box opens with
 * the draft again (initialValue + initialCursor) and keeps counting the person's quiet time (initialLastKeyMs).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { restoreDraftAfterTurn } from '@nexus-cortex/core';
import { rawQuestion, activeRawQuestion } from './RawInput.js';

const theme = { colors: { info: (t: string) => t }, dimmed: (t: string) => t };
const options = (extra: Record<string, unknown> = {}) => ({ getStatusState: () => ({} as any), theme, ...extra });

function quietTty() {
  const realWrite = process.stdout.write;
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  (process.stdout as any).write = () => true;
  vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  return () => { process.stdout.write = realWrite; if (tty) Object.defineProperty(process.stdout, 'isTTY', tty); else delete (process.stdout as any).isTTY; };
}
const type = (s: string) => process.stdin.emit('data', Buffer.from(s));

let restoreFn: (() => void) | null = null;
afterEach(() => { restoreFn?.(); restoreFn = null; vi.useRealTimers(); vi.restoreAllMocks(); });

/** Close the open box without sending anything (Enter on whatever it holds is fine for a test: the promise just needs to settle). */
const closeOpen = async (p: Promise<string>) => { activeRawQuestion()?.inject('done'); await p; };

describe('the open fuzzycortex box reports its draft', () => {
  it('text and cursor as they are now, and isEmpty follows the text', async () => {
    restoreFn = quietTty();
    const p = rawQuestion(options());
    const q = activeRawQuestion()!;
    expect(q.isEmpty()).toBe(true); expect(q.draft()).toEqual({ text: '', cursor: 0 });
    type('ab'); type('\x1b[D');   // two letters, then the Left arrow
    expect(q.isEmpty()).toBe(false);
    expect(q.draft()).toEqual({ text: 'ab', cursor: 1 });
    await closeOpen(p);
  });
  it('whitespace only is not a draft (isEmpty, as before)', async () => {
    restoreFn = quietTty();
    const p = rawQuestion(options({ initialValue: '   ' }));
    expect(activeRawQuestion()!.isEmpty()).toBe(true);
    await closeOpen(p);
  });
  it('a collapsed paste is reported expanded (the draft must survive as what the person pasted), cursor at its end', async () => {
    restoreFn = quietTty();
    const p = rawQuestion(options());
    const big = 'line\n'.repeat(30).trimEnd();
    type(`x\x1b[200~${big}\x1b[201~`);
    const d = activeRawQuestion()!.draft();
    expect(d.text).toBe(`x${big}`); expect(d.cursor).toBe(d.text.length);
    await closeOpen(p);
  });
});

describe('a box opened with a draft', () => {
  it('puts the cursor where it was (and clamps one outside the text)', async () => {
    restoreFn = quietTty();
    const p = rawQuestion(options({ initialValue: 'ab', initialCursor: 1 }));
    expect(activeRawQuestion()!.draft()).toEqual({ text: 'ab', cursor: 1 });
    type('X');   // typing continues at the cursor
    expect(activeRawQuestion()!.draft()).toEqual({ text: 'aXb', cursor: 2 });
    await closeOpen(p);
    const p2 = rawQuestion(options({ initialValue: 'ab', initialCursor: 99 }));
    expect(activeRawQuestion()!.draft().cursor).toBe(2);
    await closeOpen(p2);
    const p3 = rawQuestion(options({ initialValue: 'ab' }));   // no cursor given: the end, as for text typed during a turn
    expect(activeRawQuestion()!.draft().cursor).toBe(2);
    await closeOpen(p3);
  });
  it('keeps the person\'s last keystroke time (a draft left alone keeps counting its quiet time); default = now', async () => {
    restoreFn = quietTty();
    const long = Date.now() - 3 * 60 * 60_000;
    const p = rawQuestion(options({ initialValue: 'ab', initialLastKeyMs: long }));
    expect(activeRawQuestion()!.lastKeyMs).toBe(long);
    type('c');   // a real key moves it
    expect(activeRawQuestion()!.lastKeyMs).toBeGreaterThan(long + 60_000);
    await closeOpen(p);
    const before = Date.now();
    const p2 = rawQuestion(options());
    expect(activeRawQuestion()!.lastKeyMs).toBeGreaterThanOrEqual(before);
    await closeOpen(p2);
  });
});

describe('save and restore across a scheduled turn (what interactive.ts does)', () => {
  it('draft saved before inject(), the job\'s prompt resolves the box, the next box opens with the draft, typing continues', async () => {
    restoreFn = quietTty();
    const quietSince = Date.now() - 20 * 60_000;
    // box 1: the stray draft
    const p1 = rawQuestion(options({ initialValue: 'ab', initialCursor: 1, initialLastKeyMs: quietSince }));
    const q1 = activeRawQuestion()!;
    const saved = { ...q1.draft(), lastKeyMs: q1.lastKeyMs };
    q1.inject('[scheduled [mail poll]] read your mail');
    expect(await p1).toBe('[scheduled [mail poll]] read your mail');      // the job's prompt is what the box returned, never the draft
    expect(activeRawQuestion()).toBeNull();
    // the person types something in the mid-turn composer meanwhile; then box 2 opens
    const back = restoreDraftAfterTurn(saved, '');
    const p2 = rawQuestion(options({ initialValue: back.text, initialCursor: back.cursor, initialLastKeyMs: saved.lastKeyMs }));
    const q2 = activeRawQuestion()!;
    expect(q2.draft()).toEqual({ text: 'ab', cursor: 1 });
    expect(q2.lastKeyMs).toBe(quietSince);
    type('X');
    expect(q2.draft()).toEqual({ text: 'aXb', cursor: 2 });
    type('\r');
    expect(await p2).toBe('aXb');
  });
  it('text typed during the job\'s turn follows the draft', async () => {
    restoreFn = quietTty();
    const p1 = rawQuestion(options({ initialValue: 'ab', initialCursor: 1 }));
    const q1 = activeRawQuestion()!; const saved = { ...q1.draft(), lastKeyMs: q1.lastKeyMs };
    q1.inject('job'); await p1;
    const back = restoreDraftAfterTurn(saved, 'cd');
    const p2 = rawQuestion(options({ initialValue: back.text, initialCursor: back.cursor }));
    expect(activeRawQuestion()!.draft()).toEqual({ text: 'ab cd', cursor: 5 });
    await closeOpen(p2);
  });
});
