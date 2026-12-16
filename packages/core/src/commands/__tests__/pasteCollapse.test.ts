import { describe, it, expect } from 'vitest';
import { PasteStore, shouldCollapsePaste, pasteAtoms, PASTE_COLLAPSE_LINES, PASTE_COLLAPSE_CHARS } from '../pasteCollapse.js';

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');

describe('shouldCollapsePaste', () => {
  const table: Array<[string, string, boolean]> = [
    ['one line', 'hello', false],
    ['3 lines', lines(3), false],
    [`${PASTE_COLLAPSE_LINES} lines`, lines(PASTE_COLLAPSE_LINES), false],
    [`${PASTE_COLLAPSE_LINES + 1} lines`, lines(PASTE_COLLAPSE_LINES + 1), true],
    ['200 lines', lines(200), true],
    [`${PASTE_COLLAPSE_CHARS} characters, one line`, 'x'.repeat(PASTE_COLLAPSE_CHARS), false],
    [`${PASTE_COLLAPSE_CHARS + 1} characters, one line`, 'x'.repeat(PASTE_COLLAPSE_CHARS + 1), true],
  ];
  for (const [name, text, want] of table) it(name, () => expect(shouldCollapsePaste(text)).toBe(want));
});

describe('PasteStore', () => {
  it('placeholder counts the line breaks, ids go up', () => {
    const s = new PasteStore();
    expect(s.add(lines(200))).toBe('[Pasted text #1 +199 lines]');
    expect(s.add(lines(12))).toBe('[Pasted text #2 +11 lines]');
    expect(s.add('a\nb')).toBe('[Pasted text #3 +1 line]');
  });
  it('expand puts the full text back, in place', () => {
    const s = new PasteStore(); const body = lines(30);
    const ph = s.add(body);
    expect(s.expand(`please review ${ph} carefully`)).toBe(`please review ${body} carefully`);
  });
  it('the same paste twice and typed text that looks like one', () => {
    const s = new PasteStore(); const a = s.add(lines(11)); const b = s.add(lines(12));
    expect(s.expand(`${a}|${b}`)).toBe(`${lines(11)}|${lines(12)}`);
    expect(s.expand('[Pasted text #9 +3 lines]')).toBe('[Pasted text #9 +3 lines]');
  });
  it('expandAt swaps the placeholder at the cursor and puts the cursor after the text', () => {
    const s = new PasteStore(); const ph = s.add(lines(15));
    const r = s.expandAt(`x ${ph}`, 3 + 2)!;
    expect(r.text).toBe(`x ${lines(15)}`); expect(r.cursor).toBe(2 + lines(15).length);
    expect(s.expandAt('nothing here', 0)).toBeNull();
  });
  it('clear forgets pastes and restarts ids', () => {
    const s = new PasteStore(); s.add(lines(20)); s.clear();
    expect(s.size).toBe(0); expect(s.add(lines(20))).toBe('[Pasted text #1 +19 lines]');
  });
  it('pasteAtoms finds every placeholder', () => {
    expect(pasteAtoms('a [Pasted text #1 +20 lines] b [Pasted text #2 +1 line]')).toEqual([[2, 28], [31, 55]]);
  });
});
