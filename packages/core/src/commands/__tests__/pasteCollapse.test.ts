import { describe, it, expect } from 'vitest';
import { PasteStore, shouldCollapsePaste, pasteAtoms, ctrlOLabel, PASTE_COLLAPSE_LINES, PASTE_COLLAPSE_CHARS } from '../pasteCollapse.js';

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

describe('Ctrl+O: the pasted block first, the documents second', () => {
  it('table: what the key acts on for what the box holds', () => {
    const s = new PasteStore(); const body = lines(15); const ph = s.add(body);
    const table: Array<[string, string, string]> = [
      ['empty box', '', 'documents'],
      ['plain text', 'hello world', 'documents'],
      ['a collapsed paste', `x ${ph}`, 'expand-paste'],
      ['the paste expanded in place', `x ${body}`, 'collapse-paste'],
      ['the paste expanded but edited inside', `x ${body}!`.replace('line 3', 'line three'), 'documents'],
      ['a placeholder this store does not know', '[Pasted text #7 +3 lines]', 'documents'],
    ];
    for (const [name, text, want] of table) expect(s.ctrlOTarget(text), name).toBe(want);
  });
  it('toggleAt expands a placeholder, then collapses the same block again, cursor kept after it', () => {
    const s = new PasteStore(); const body = lines(15); const ph = s.add(body);
    const open = s.toggleAt(`go ${ph} now`, 3 + ph.length)!;
    expect(open.action).toBe('expanded'); expect(open.text).toBe(`go ${body} now`); expect(open.cursor).toBe(3 + body.length);
    const shut = s.toggleAt(open.text, open.cursor)!;
    expect(shut.action).toBe('collapsed'); expect(shut.text).toBe(`go ${ph} now`); expect(shut.cursor).toBe(3 + ph.length);
  });
  it('a cursor after the block moves with the text when it collapses', () => {
    const s = new PasteStore(); const body = lines(12); const ph = s.add(body);
    const open = s.expandAt(ph, 0)!;
    const text = `${open.text} tail`;
    const shut = s.toggleAt(text, text.length)!;
    expect(shut.text).toBe(`${ph} tail`); expect(shut.cursor).toBe(shut.text.length);
  });
  it('two pasted blocks: the one at the cursor is the one that opens', () => {
    const s = new PasteStore(); const a = s.add(lines(11)); const b = s.add('x\n'.repeat(12) + 'y');
    const text = `${a} and ${b}`;
    const r = s.toggleAt(text, text.length)!;
    expect(r.text.startsWith(a)).toBe(true); expect(r.text).not.toContain(b);
  });
  it('nothing to do (no block): null, so the caller treats the key as the documents key', () => {
    const s = new PasteStore(); s.add(lines(12));
    expect(s.toggleAt('just typing', 4)).toBeNull();
  });
  it('after the box is cleared nothing collapses any more', () => {
    const s = new PasteStore(); const body = lines(12); s.add(body); s.clear();
    expect(s.ctrlOTarget(body)).toBe('documents');
  });
  it('the words after "Ctrl+O" in a footer', () => {
    expect(ctrlOLabel('documents')).toBe('documents'); expect(ctrlOLabel('expand-paste')).toBe('expand paste'); expect(ctrlOLabel('collapse-paste')).toBe('collapse paste');
  });
});
