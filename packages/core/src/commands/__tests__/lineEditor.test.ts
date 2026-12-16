/**
 * The composer's line editor: text + cursor + key -> text + cursor. The same keys as the Claude Code captures (S1).
 * `|` marks the cursor in the tables.
 */
import { describe, it, expect } from 'vitest';
import { tokenizeKeys } from '../keyTokenizer.js';
import { applyEditKey, moveVertical, wordLeft, wordRight, type EditState } from '../lineEditor.js';
import { PasteStore, pasteAtoms } from '../pasteCollapse.js';

const parse = (s: string): EditState => { const i = s.indexOf('|'); return { text: s.replace('|', ''), cursor: i }; };
const show = (s: EditState): string => s.text.slice(0, s.cursor) + '|' + s.text.slice(s.cursor);
/** apply the keys that a byte string stands for */
function run(start: string, bytes: string, opts?: Parameters<typeof applyEditKey>[2]): { out: string; handled: boolean[] } {
  let st = parse(start); const handled: boolean[] = [];
  for (const ev of tokenizeKeys(bytes)) { const r = applyEditKey(st, ev, opts); st = r.state; handled.push(r.handled); }
  return { out: show(st), handled };
}

describe('moves', () => {
  const table: Array<[string, string, string, string]> = [
    ['Left', 'alpha beta|', '\x1b[D', 'alpha bet|a'],
    ['Right at the end stays', 'alpha|', '\x1b[C', 'alpha|'],
    ['Home (CSI H)', 'alpha beta|', '\x1b[H', '|alpha beta'],
    ['Home (CSI 1~)', 'alpha beta|', '\x1b[1~', '|alpha beta'],
    ['End (SS3 F)', '|alpha beta', '\x1bOF', 'alpha beta|'],
    ['Ctrl+A / Ctrl+E', 'alpha |beta', '\x01', '|alpha beta'],
    ['Ctrl+E', '|alpha beta', '\x05', 'alpha beta|'],
    ['Alt+B twice', 'alpha beta gamma delta|', '\x1bb\x1bb', 'alpha beta |gamma delta'],
    ['Alt+F from the start of a word = end of that word', 'alpha beta |gamma delta', '\x1bf', 'alpha beta gamma| delta'],
    ['Ctrl+Left twice', 'alpha beta gamma delta|', '\x1b[1;5D\x1b[1;5D', 'alpha beta |gamma delta'],
    ['Ctrl+Right', 'alpha beta |gamma delta', '\x1b[1;5C', 'alpha beta gamma| delta'],
    ['Alt+Left twice', 'alpha beta gamma delta|', '\x1b[1;3D\x1b[1;3D', 'alpha beta |gamma delta'],
    ['Alt+Right', '|alpha beta', '\x1b[1;3C', 'alpha| beta'],
    ['Home goes to the start of THIS line', 'one\ntwo th|ree', '\x1b[H', 'one\n|two three'],
    ['End goes to the end of THIS line', 'one\ntw|o\nthree', '\x1b[F', 'one\ntwo|\nthree'],
    ['Word left across punctuation', 'foo.bar(baz|', '\x1bb', 'foo.bar(|baz'],
    ['Word right skips leading spaces', 'ab|   cd', '\x1bf', 'ab   cd|'],
  ];
  for (const [name, start, bytes, want] of table) it(name, () => expect(run(start, bytes).out).toBe(want));
  it('Ctrl+B / Ctrl+F walk one character each', () => {
    expect(run('ab|cd', '\x02').out).toBe('a|bcd');
    expect(run('ab|cd', '\x06').out).toBe('abc|d');
  });
  it('a surrogate pair is one character', () => {
    expect(run('a😀|b', '\x1b[D').out).toBe('a|😀b');
    expect(run('a|😀b', '\x1b[C').out).toBe('a😀|b');
    expect(run('a😀|b', '\x7f').out).toBe('a|b');
  });
  it('wordLeft / wordRight helpers', () => {
    expect(wordLeft('alpha beta', 10)).toBe(6); expect(wordRight('alpha beta', 0)).toBe(5);
  });
});

describe('delete and kill', () => {
  const table: Array<[string, string, string, string]> = [
    ['Backspace', 'abc|', '\x7f', 'ab|'],
    ['Backspace at the start does nothing', '|abc', '\x7f', '|abc'],
    ['Backspace joins lines', 'one\n|two', '\x7f', 'one|two'],
    ['Delete', 'a|bc', '\x1b[3~', 'a|c'],
    ['Ctrl+W deletes the word on the left', 'alpha beta gamma delta|', '\x17', 'alpha beta gamma |'],
    ['Ctrl+W twice', 'alpha beta gamma delta|', '\x17\x17', 'alpha beta |'],
    ['Alt+Backspace', 'alpha beta gamma|', '\x1b\x7f', 'alpha beta |'],
    ['Alt+D deletes the word on the right', '|alpha beta', '\x1bd', '| beta'],
    ['Ctrl+Delete deletes the word on the right', 'alpha |beta gamma', '\x1b[3;5~', 'alpha | gamma'],
    ['Ctrl+K kills to the end of the line', 'alpha |beta gamma', '\x0b', 'alpha |'],
    ['Ctrl+K at the end of a line joins the next', 'one|\ntwo', '\x0b', 'one|two'],
    ['Ctrl+K only to the end of THIS line', 'o|ne\ntwo', '\x0b', 'o|\ntwo'],
    ['Ctrl+U kills before the cursor only (the tail stays)', 'alpha beta |gamma delta', '\x15', '|gamma delta'],
    ['Ctrl+U at the end clears a one-line text', 'alpha beta|', '\x15', '|'],
    ['Ctrl+U only to the start of THIS line', 'one\ntw|o', '\x15', 'one\n|o'],
    ['Ctrl+U at the start of a line removes the break before it', 'one\n|two', '\x15', 'one|two'],
    ['Ctrl+D with text deletes forward', 'a|bc', '\x04', 'a|c'],
    ['Ctrl+Y puts the last kill back (Ctrl+K)', 'alpha |beta gamma', '\x0b\x19', 'alpha beta gamma|'],
    ['Ctrl+Y puts the last kill back (Ctrl+W)', 'alpha beta|', '\x17\x19', 'alpha beta|'],
    ['Ctrl+Y with nothing killed does nothing', 'abc|', '\x19', 'abc|'],
  ];
  for (const [name, start, bytes, want] of table) it(name, () => expect(run(start, bytes).out).toBe(want));
  it('Ctrl+D on an empty box is not handled (the app decides)', () => {
    expect(run('|', '\x04').handled).toEqual([false]);
  });
});

describe('new lines', () => {
  const table: Array<[string, string, string, string]> = [
    ['Ctrl+J', 'one|', '\n', 'one\n|'],
    ['Alt+Enter', 'one|', '\x1b\r', 'one\n|'],
    ['Shift+Enter (CSI-u)', 'one|', '\x1b[13;2u', 'one\n|'],
    ['Ctrl+J in the middle splits the line', 'ab|cd', '\n', 'ab\n|cd'],
  ];
  for (const [name, start, bytes, want] of table) it(name, () => expect(run(start, bytes).out).toBe(want));
  it('plain Enter is not an editing key', () => expect(run('one|', '\r').handled).toEqual([false]));
  it('Tab, Esc, Ctrl+C, Ctrl+L are left to the app', () => expect(run('one|', '\t\x03\x0c').handled).toEqual([false, false, false]));
});

describe('up / down', () => {
  it('Up in a multi-line text moves one line, same column', () => {
    expect(run('one\ntwo\nth|ree', '\x1b[A').out).toBe('one\ntw|o\nthree');
  });
  it('Up on the first line goes to the very start, then is not handled (history)', () => {
    const r = run('ab|cd', '\x1b[A\x1b[A');
    expect(r.out).toBe('|abcd'); expect(r.handled).toEqual([true, false]);
  });
  it('Down on the last line goes to the very end, then is not handled', () => {
    const r = run('ab|cd', '\x1b[B\x1b[B');
    expect(r.out).toBe('abcd|'); expect(r.handled).toEqual([true, false]);
  });
  it('column is clamped on a shorter line', () => {
    expect(run('a\nbcdef|', '\x1b[A').out).toBe('a|\nbcdef');
  });
  it('Down moves to the next line', () => {
    expect(run('ab|c\ndef', '\x1b[B').out).toBe('abc\nde|f');
  });
  it('moveVertical reports moved=false at the edges', () => {
    expect(moveVertical({ text: 'x', cursor: 0 }, 'up').moved).toBe(false);
    expect(moveVertical({ text: 'x', cursor: 1 }, 'down').moved).toBe(false);
  });
});

describe('typing and paste', () => {
  it('text inserts at the cursor', () => expect(run('ab|cd', 'XY').out).toBe('abXY|cd'));
  it('a paste inserts as text (newlines kept, never a send)', () => {
    expect(run('a|', '\x1b[200~x\ny\x1b[201~').out).toBe('ax\ny|');
  });
  it('keys that arrive together behave as keys: 4 lefts then a marker', () => {
    expect(run('alpha beta gamma delta|', '\x1b[D\x1b[D\x1b[D\x1b[D_').out).toBe('alpha beta gamma d_|elta');
  });
});

describe('pasted-text placeholders are one character', () => {
  const store = new PasteStore();
  const ph = store.add('x\n'.repeat(200));
  const opts = { atoms: pasteAtoms };
  it('placeholder text', () => expect(ph).toBe('[Pasted text #1 +200 lines]'));
  it('Backspace after it removes it whole', () => expect(run(`see ${ph}|`, '\x7f', opts).out).toBe('see |'));
  it('Delete before it removes it whole', () => expect(run(`see |${ph} ok`, '\x1b[3~', opts).out).toBe('see | ok'));
  it('Left steps over it in one move', () => expect(run(`a${ph}|`, '\x1b[D', opts).out).toBe(`a|${ph}`));
  it('Right steps over it in one move', () => expect(run(`a|${ph}b`, '\x1b[C\x1b[C', opts).out).toBe(`a${ph}b|`));
});
