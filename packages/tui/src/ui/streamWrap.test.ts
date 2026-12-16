import { describe, it, expect } from 'vitest';
import { StreamWrap } from './streamWrap.js';
import { stringCells } from './cellWidth.js';

const run = (width: number, pieces: string[]): string => { const w = new StreamWrap(() => width); return pieces.map(p => w.push(p)).join('') + w.flush(); };

describe('StreamWrap (reasoning text while it streams)', () => {
  it('breaks between words, never inside one', () => {
    const out = run(21, ['the quick brown fox jumps over the lazy dog']);
    expect(out.split('\n').every(l => stringCells(l) <= 20)).toBe(true);
    expect(out.replace(/\n/g, ' ')).toBe('the quick brown fox jumps over the lazy dog');
  });
  it('pieces cut mid-word give the same text as one piece', () => {
    const text = 'streamed survey turn that reads the whole repository before it answers';
    const whole = run(25, [text]);
    for (const cut of [3, 8, 17, 30, 44]) expect(run(25, [text.slice(0, cut), text.slice(cut)])).toBe(whole);
  });
  it('a held word is not lost at the end of the block', () => expect(run(40, ['abc', 'def'])).toBe('abcdef'));
  it('line breaks reset the column', () => expect(run(30, ['one\ntwo three'])).toBe('one\ntwo three'));
  it('a word longer than a row is cut at the row', () => {
    const out = run(12, ['x'.repeat(30)]);
    expect(out.split('\n').every(l => stringCells(l) <= 11)).toBe(true);
    expect(out.replace(/\n/g, '')).toBe('x'.repeat(30));
  });
  it('wide characters count two cells', () => {
    const out = run(10, ['日本語 日本語 日本語']);
    expect(out.split('\n').every(l => stringCells(l) <= 9)).toBe(true);
  });
});
