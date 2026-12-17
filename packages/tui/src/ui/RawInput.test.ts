/**
 * The line prompt (fuzzycortex): Ctrl+C at the idle prompt, and the byte stream of a resize (lift by the rows the old frame takes at the new
 * width, erase down, one redraw that fits the new width, all in one synchronized write).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { rawQuestion } from './RawInput.js';
import { stringCells } from './cellWidth.js';

const ESC = '\u001b';
const BEGIN = `${ESC}[?2026h`;
const END = `${ESC}[?2026l`;
// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, '');

function fakeTty(columns: number) {
  const written: string[] = [];
  const realWrite = process.stdout.write;
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stdout, 'columns', { value: columns, configurable: true, writable: true });
  Object.defineProperty(process.stdout, 'rows', { value: 24, configurable: true });
  (process.stdout as any).write = (chunk: any) => { written.push(String(chunk)); return true; };
  vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const restore = () => {
    process.stdout.write = realWrite;
    if (tty) Object.defineProperty(process.stdout, 'isTTY', tty); else delete (process.stdout as any).isTTY;
    if (cols) Object.defineProperty(process.stdout, 'columns', cols); else delete (process.stdout as any).columns;
    if (rows) Object.defineProperty(process.stdout, 'rows', rows); else delete (process.stdout as any).rows;
  };
  const setColumns = (n: number) => { Object.defineProperty(process.stdout, 'columns', { value: n, configurable: true, writable: true }); process.stdout.emit('resize'); };
  return { written, restore, setColumns };
}

const theme = { colors: { info: (t: string) => t }, dimmed: (t: string) => t };
const options = () => ({ getStatusState: () => ({} as any), theme });

let restoreFn: (() => void) | null = null;
afterEach(() => { restoreFn?.(); restoreFn = null; vi.useRealTimers(); vi.restoreAllMocks(); });

describe('rawQuestion resize', () => {
  it('lifts by the rows the old frame takes at the new width, erases down, redraws once at the new width', () => {
    vi.useFakeTimers();
    const t = fakeTty(80); restoreFn = t.restore;
    const p = rawQuestion(options());
    // drawn at 80: rule (70), input row (" > "), rule (70), shortcuts (<=79), status (<=79); cursor on the input row (row 1)
    t.written.length = 0;
    t.setColumns(50);
    vi.advanceTimersByTime(60);
    expect(t.written).toHaveLength(1); // one write
    const out = t.written[0]!;
    expect(out.startsWith(BEGIN)).toBe(true);
    expect(out.endsWith(END)).toBe(true);
    // top rule 70 cells at 50 -> 2 rows above the input row
    expect(out.startsWith(`${BEGIN}\r${ESC}[2A${ESC}[J`)).toBe(true);
    // everything redrawn fits 50 cells
    for (const line of plain(out.slice(BEGIN.length)).split(/\r?\n/)) expect(stringCells(line)).toBeLessThanOrEqual(50);
    process.stdin.emit('data', Buffer.from('\r'));
    return p;
  });

  it('widening keeps one row per rule and still redraws in one write', () => {
    vi.useFakeTimers();
    const t = fakeTty(50); restoreFn = t.restore;
    const p = rawQuestion(options());
    t.written.length = 0;
    t.setColumns(99);
    vi.advanceTimersByTime(60);
    expect(t.written).toHaveLength(1);
    const out = t.written[0]!;
    expect(out.startsWith(`${BEGIN}\r${ESC}[1A${ESC}[J`)).toBe(true); // rule drawn at 50 took 1 row, still 1 at 99
    process.stdin.emit('data', Buffer.from('\r'));
    return p;
  });
});

describe('rawQuestion Ctrl+C / Ctrl+D at the idle prompt: the two-press exit', () => {
  const setupExit = () => { vi.useFakeTimers(); vi.setSystemTime(100000); const t = fakeTty(80); restoreFn = t.restore; const kill = vi.spyOn(process, 'kill').mockImplementation(() => true); return { t, kill }; };
  const key = (s: string) => { process.stdin.emit('data', Buffer.from(s)); vi.advanceTimersByTime(20); };

  it('text: the first Ctrl+C clears it and stays; the next Ctrl+C on the empty box only shows the hint; the one after exits', async () => {
    const { t, kill } = setupExit();
    const p = rawQuestion(options());
    key('h'); key('i');
    expect(plain(t.written.join(''))).toContain(' > hi');
    t.written.length = 0;
    key('\x03');
    expect(kill).not.toHaveBeenCalled();
    expect(plain(t.written.join(''))).not.toContain('hi');
    t.written.length = 0;
    key('\x03');                                   // empty box: arm, do not exit
    expect(kill).not.toHaveBeenCalled();
    expect(plain(t.written.join(''))).toContain('Press Ctrl+C again to exit');
    key('\x03');                                   // second press inside the window: exit
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    key('\r'); await p;
  });
  it('empty box: one Ctrl+C does not exit; the hint goes after 2 s and then a Ctrl+C is a first press again', async () => {
    const { t, kill } = setupExit();
    const p = rawQuestion(options());
    key('\x03');
    expect(kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2100);
    expect(plain(t.written.join(''))).toContain('Press Ctrl+C again to exit');
    t.written.length = 0;
    vi.advanceTimersByTime(10);
    key('\x03');
    expect(kill).not.toHaveBeenCalled();
    key('\x03');
    expect(kill).toHaveBeenCalledTimes(1);
    key('\r'); await p;
  });
  it('any other key cancels the pending exit', async () => {
    const { kill } = setupExit();
    const p = rawQuestion(options());
    key('\x03'); key('x'); key('\x7f'); key('\x03');
    expect(kill).not.toHaveBeenCalled();             // the second Ctrl+C is a first press again
    key('\r'); await p;
  });
  it('Ctrl+D on an empty box follows the same rule; with text it deletes forward', async () => {
    const { t, kill } = setupExit();
    const p = rawQuestion(options());
    key('a'); key('b'); key('\x01'); key('\x04');
    key('\x05');
    expect(kill).not.toHaveBeenCalled();
    key('\x7f');
    t.written.length = 0;
    key('\x04');
    expect(plain(t.written.join(''))).toContain('Press Ctrl+D again to exit');
    key('\x04');
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    key('\r'); await p;
  });
  it('Ctrl+C after an armed Ctrl+D is a first press', async () => {
    const { kill } = setupExit();
    const p = rawQuestion(options());
    key('\x04'); key('\x03');
    expect(kill).not.toHaveBeenCalled();
    key('\r'); await p;
  });
});

/** feed bytes the way a terminal does (one read each) and finish with Enter; resolves with what the prompt returns */
async function typeInto(t: ReturnType<typeof fakeTty>, reads: Array<string | Buffer>, opts: Record<string, unknown> = {}, gapMs = 40): Promise<{ result: string; out: string }> {
  const p = rawQuestion({ ...options(), ...opts });
  for (const r of reads) { process.stdin.emit('data', typeof r === 'string' ? Buffer.from(r) : r); vi.advanceTimersByTime(gapMs); }
  vi.advanceTimersByTime(40);
  const out = plain(t.written.join(''));
  process.stdin.emit('data', Buffer.from('\r'));
  return { result: await p, out };
}
const setup = () => { vi.useFakeTimers(); const t = fakeTty(120); restoreFn = t.restore; return t; };

describe('rawQuestion: new lines', () => {
  it('Ctrl+J inserts a line break and does not send', async () => {
    const t = setup();
    const r = await typeInto(t, ['one', '\n', 'two']);
    expect(r.result).toBe('one\ntwo');
  });
  it('a backslash before Enter makes a line break (the backslash goes)', async () => {
    const t = setup();
    const r = await typeInto(t, ['two\\', '\r', 'three']);
    expect(r.result).toBe('two\nthree');
  });
  it('Alt+Enter inserts a line break', async () => {
    const t = setup();
    expect((await typeInto(t, ['a', '\x1b\r', 'b'])).result).toBe('a\nb');
  });
  it('Up / Down move inside the text before they reach the history', async () => {
    const t = setup();
    const r = await typeInto(t, ['one', '\n', 'two', '\x1b[A', 'X']);
    expect(r.result).toBe('oneX\ntwo');
  });
  it('the frame is capped and scrolls inside the cap: a 40-line text draws at most the capped rows', async () => {
    const t = setup();
    const lines = Array.from({ length: 40 }, (_, i) => `row ${i + 1}`).join('\n');
    const p = rawQuestion(options());
    process.stdin.emit('data', Buffer.from(`\x1b[200~${lines}\x1b[201~`));  // bracketed: but it is 40 lines -> collapsed; use typed lines instead
    vi.advanceTimersByTime(40);
    process.stdin.emit('data', Buffer.from('\x15'));
    for (let i = 1; i <= 20; i++) { process.stdin.emit('data', Buffer.from(`r${i}`)); process.stdin.emit('data', Buffer.from('\n')); }
    vi.advanceTimersByTime(40);
    const last = t.written[t.written.length - 1]!;
    const rowsDrawn = plain(last).split('\n').filter(l => /r\d+/.test(l)).length;
    expect(rowsDrawn).toBeLessThanOrEqual(10);
    process.stdin.emit('data', Buffer.from('\r'));
    await p;
  });
});

describe('rawQuestion: keys that arrive together are keys', () => {
  it('four left arrows in one read then a character: the character is typed 4 to the left, no "[D" text', async () => {
    const t = setup();
    const r = await typeInto(t, ['alpha beta gamma delta', '\x1b[D\x1b[D\x1b[D\x1b[D_']);
    expect(r.result).toBe('alpha beta gamma d_elta');
  });
  it('ctrl+left twice in one read', async () => {
    const t = setup();
    expect((await typeInto(t, ['alpha beta gamma', '\x1b[1;5D\x1b[1;5D%'])).result).toBe('alpha %beta gamma');
  });
  it('text, an arrow and text in one read', async () => {
    const t = setup();
    expect((await typeInto(t, ['ab\x1b[Dc'])).result).toBe('acb');
  });
  it('an arrow cut across two reads is still the arrow', async () => {
    const t = setup();
    expect((await typeInto(t, ['ab', '\x1b', '[Dc'], {}, 5)).result).toBe('acb');   // the rest arrives inside the 30 ms hold
  });
  it('a character cut across two reads (UTF-8 bytes) is one character', async () => {
    const t = setup();
    const b = Buffer.from('a日b');
    expect((await typeInto(t, [b.subarray(0, 2), b.subarray(2)])).result).toBe('a日b');
  });
});

describe('rawQuestion: bracketed paste', () => {
  it('a pasted block is inserted as text, never sent line by line', async () => {
    const t = setup();
    const r = await typeInto(t, ['\x1b[200~one\rtwo\rthree\x1b[201~']);
    expect(r.result).toBe('one\ntwo\nthree');
  });
  it('a paste cut across reads is one paste', async () => {
    const t = setup();
    const r = await typeInto(t, ['\x1b[200~one\ntw', 'o\nthree\x1b[20', '1~']);
    expect(r.result).toBe('one\ntwo\nthree');
  });
  it('a paste without markers (text, newline, text in one read) is not sent line by line either', async () => {
    const t = setup();
    expect((await typeInto(t, ['one\rtwo'])).result).toBe('one\ntwo');
  });
  it('turns bracketed paste on while it reads and off when it is done', async () => {
    const t = setup();
    const r = await typeInto(t, ['x']);
    expect(t.written.join('')).toContain('\x1b[?2004h');
    expect(t.written.join('')).toContain('\x1b[?2004l');
    expect(r.result).toBe('x');
  });
});

describe('rawQuestion: a long paste is one placeholder, sent in full', () => {
  const body = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n');
  it('the box holds the placeholder; the result is the whole text', async () => {
    const t = setup();
    const r = await typeInto(t, [`before \x1b[200~${body}\x1b[201~`]);
    expect(r.out).toContain('[Pasted text #1 +199 lines]');
    expect(r.out).not.toContain('line 150');
    expect(r.result).toBe(`before ${body}`);
  });
  it('Backspace removes the placeholder as one unit', async () => {
    const t = setup();
    const r = await typeInto(t, [`\x1b[200~${body}\x1b[201~`, '\x7f', 'ok']);
    expect(r.result).toBe('ok');
  });
  it('a short paste (3 lines) is shown whole', async () => {
    const t = setup();
    const r = await typeInto(t, ['\x1b[200~a\nb\nc\x1b[201~']);
    expect(r.out).not.toContain('Pasted text');
    expect(r.result).toBe('a\nb\nc');
  });
});

describe('rawQuestion: line editing keys', () => {
  const table: Array<[string, string[], string]> = [
    ['Ctrl+A / Home to the start', ['alpha beta', '\x01', 'X'], 'Xalpha beta'],
    ['Home', ['alpha beta', '\x1b[H', 'X'], 'Xalpha beta'],
    ['Ctrl+E to the end', ['alpha beta', '\x01', '\x05', 'X'], 'alpha betaX'],
    ['End', ['alpha beta', '\x01', '\x1b[F', 'X'], 'alpha betaX'],
    ['Ctrl+U kills before the cursor only', ['alpha beta gamma', '\x1b[1;5D', '\x15'], 'gamma'],
    ['Ctrl+K kills to the end of the line', ['alpha beta gamma', '\x01', '\x1b[1;5C', '\x0b'], 'alpha'],
    ['Ctrl+W deletes a word', ['alpha beta gamma', '\x17'], 'alpha beta '],
    ['Alt+B / Alt+F', ['alpha beta gamma', '\x1bb', 'X', '\x1bf', 'Y'], 'alpha beta XgammaY'],
    ['Ctrl+Left / Ctrl+Right', ['alpha beta', '\x1b[1;5D', 'X', '\x1b[1;5C', 'Y'], 'alpha XbetaY'],
    ['Ctrl+Y yanks the last kill', ['alpha beta', '\x17', '\x19'], 'alpha beta'],
    ['Delete key', ['abc', '\x1b[D', '\x1b[3~'], 'ab'],
  ];
  for (const [name, reads, want] of table) {
    it(name, async () => { const t = setup(); expect((await typeInto(t, reads)).result).toBe(want); });
  }
});

describe('rawQuestion: Esc, Tab, Shift+Tab, Ctrl+O', () => {
  it('Esc with text keeps the text and says "esc again to clear"; a second Esc within a second clears it', async () => {
    const t = setup();
    vi.setSystemTime(100000);
    const p = rawQuestion(options());
    process.stdin.emit('data', Buffer.from('abc'));
    vi.advanceTimersByTime(40);
    t.written.length = 0;
    process.stdin.emit('data', Buffer.from('\x1b')); vi.advanceTimersByTime(40);
    expect(plain(t.written.join(''))).toContain('esc again to clear');
    process.stdin.emit('data', Buffer.from('\x1b')); vi.advanceTimersByTime(40);
    process.stdin.emit('data', Buffer.from('\r'));
    expect(await p).toBe('');
  });
  it('Esc, then typing: the text is still there (the first Esc cost nothing)', async () => {
    const t = setup();
    const r = await typeInto(t, ['abc', '\x1b', 'd']);
    expect(r.result).toBe('abcd');
  });
  it('Esc after the hint has run out only shows the hint again', async () => {
    const t = setup();
    const p = rawQuestion(options());
    process.stdin.emit('data', Buffer.from('abc')); vi.advanceTimersByTime(40);
    process.stdin.emit('data', Buffer.from('\x1b')); vi.advanceTimersByTime(1500);
    process.stdin.emit('data', Buffer.from('\x1b')); vi.advanceTimersByTime(40);
    process.stdin.emit('data', Buffer.from('\r'));
    expect(await p).toBe('abc');
  });
  it('Esc with the "/" menu open closes the menu and keeps the text', async () => {
    const t = setup();
    const r = await typeInto(t, ['/he', '\x1b']);
    expect(r.result).toBe('/he');
  });
  it('Esc after Tab-completing a command keeps the text (bug B04)', async () => {
    const t = setup();
    const r = await typeInto(t, ['/hel', '\t', '\x1b']);
    expect(r.result.startsWith('/help')).toBe(true);
  });
  it('Shift+Tab does one thing: auto-approve, not thinking', async () => {
    const t = setup(); const thinking = vi.fn(); const approve = vi.fn();
    await typeInto(t, ['\x1b[Z'], { onToggleThinking: thinking, onToggleAutoApprove: approve });
    expect(approve).toHaveBeenCalledTimes(1); expect(thinking).not.toHaveBeenCalled();
  });
  it('Tab toggles thinking when no menu is open', async () => {
    const t = setup(); const thinking = vi.fn(); const approve = vi.fn();
    await typeInto(t, ['\t'], { onToggleThinking: thinking, onToggleAutoApprove: approve });
    expect(thinking).toHaveBeenCalledTimes(1); expect(approve).not.toHaveBeenCalled();
  });
  it('Ctrl+O toggles documents; Ctrl+E does not (it is end of line)', async () => {
    const t = setup(); const docs = vi.fn();
    await typeInto(t, ['\x0f', '\x05'], { onToggleDocuments: docs });
    expect(docs).toHaveBeenCalledTimes(1);
  });
  it('Ctrl+L clears the screen and draws the box again', async () => {
    const t = setup();
    const r = await typeInto(t, ['abc', '\x0c']);
    expect(t.written.join('')).toContain('\x1b[H\x1b[2J');
    expect(r.result).toBe('abc');
  });
});

describe('rawQuestion: Ctrl+O is the pasted block first, the documents second (one rule, core PasteStore)', () => {
  const body = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
  const paste = `\x1b[200~${body}\x1b[201~`;
  it('Ctrl+O on a collapsed paste expands it and does not touch the documents', async () => {
    const t = setup(); const docs = vi.fn();
    const r = await typeInto(t, [paste, '\x0f'], { onToggleDocuments: docs });
    expect(docs).not.toHaveBeenCalled();
    expect(r.out).toContain('line 40');                 // the end of the text is in view in the capped box
    expect(r.result).toBe(body);                        // and the message is the same whole text either way
  });
  it('a second Ctrl+O collapses it again; the box then holds the placeholder', async () => {
    const t = setup(); const docs = vi.fn();
    const r = await typeInto(t, [paste, '\x0f', 'x', '\x0f'], { onToggleDocuments: docs });
    expect(docs).not.toHaveBeenCalled();
    expect(r.out).toContain('Ctrl+O expand paste');       // collapsed again: the placeholder is back (and the typed x sits after it)
    expect(r.result).toBe(`${body}x`);
  });
  it('with no pasted block in the box Ctrl+O is the documents key', async () => {
    const t = setup(); const docs = vi.fn();
    await typeInto(t, ['abc', '\x0f'], { onToggleDocuments: docs });
    expect(docs).toHaveBeenCalledTimes(1);
  });
  it('the hint row names what Ctrl+O does now: documents, expand paste, collapse paste', async () => {
    const t = setup();
    const e = await typeInto(t, ['abc']);
    expect(e.out).toContain('Ctrl+O documents');
    const t2 = setup();
    const a = await typeInto(t2, [paste]);
    expect(a.out).toContain('Ctrl+O expand paste');
    const t3 = setup();
    const b = await typeInto(t3, [paste, '\x0f']);
    expect(b.out).toContain('Ctrl+O collapse paste');
  });
});

describe('rawQuestion: keys typed before the box existed (initialKeys) are replayed as if typed into it', () => {
  it('text is kept and typing goes on after it', async () => {
    const t = setup();
    const r = await typeInto(t, [' there'], { initialKeys: 'hi' });
    expect(r.result).toBe('hi there');
  });
  it('Return in the early keys sends', async () => {
    setup();
    const p = rawQuestion({ ...options(), initialKeys: '/continue\r' });
    expect(await p).toBe('/continue');
  });
  it('an arrow and text in the early keys work like typed keys', async () => {
    const t = setup();
    expect((await typeInto(t, [], { initialKeys: 'ab\x1b[Dc' })).result).toBe('acb');
  });
  it('a long early paste collapses and is sent in full', async () => {
    const t = setup();
    const body = Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n');
    const r = await typeInto(t, [], { initialKeys: `\x1b[200~${body}\x1b[201~` });
    expect(r.out).toContain('[Pasted text #1 +29 lines]');
    expect(r.result).toBe(body);
  });
});

describe('rawQuestion Ctrl+Z / Alt+Z: undo and redo of the box (core undo history), never a suspend', () => {
  const setupUndo = () => { vi.useFakeTimers(); vi.setSystemTime(100000); const t = fakeTty(80); restoreFn = t.restore; const kill = vi.spyOn(process, 'kill').mockImplementation(() => true); return { t, kill }; };
  const key = (s: string) => { process.stdin.emit('data', Buffer.from(s)); vi.advanceTimersByTime(20); };
  const send = async (p: Promise<string>) => { key('\r'); return p; };

  it('typed text goes back a word at a time, the box shows it, and Alt+Z puts it back', async () => {
    const { t, kill } = setupUndo();
    const p = rawQuestion(options());
    for (const c of 'hello world') key(c);
    t.written.length = 0;
    key('\x1a');
    expect(plain(t.written.join(''))).toContain(' > hello ');
    expect(plain(t.written.join(''))).not.toContain('hello world');
    key('\x1a');
    key('\x1bz');                                   // redo: "hello "
    key('\x1bz');                                   // redo: "hello world"
    expect(kill).not.toHaveBeenCalled();            // no signal of any kind came out of the key
    expect(await send(p)).toBe('hello world');
  });
  it('Option+Z typed as Ω (a Mac terminal that does not send Option as Escape) is redo while there is something to redo, a plain Ω otherwise', async () => {
    const { kill } = setupUndo();
    const p = rawQuestion(options());
    for (const c of 'hello world') key(c);
    key('\x1a'); key('\x1a');                       // ""
    key('Ω');                                       // redo: "hello "
    key('Ω');                                       // redo: "hello world"
    key('Ω');                                       // nothing left to redo: the character itself goes into the box
    expect(kill).not.toHaveBeenCalled();
    expect(await send(p)).toBe('hello worldΩ');
  });
  it('an Ω typed while nothing was undone is just text; a pasted Ω never redoes', async () => {
    setupUndo();
    const p = rawQuestion(options());
    key('a'); key('Ω'); key('b');                   // "aΩb": Ω is a character here, there is nothing to redo
    key('\x1a');                                    // "" (one typing step); now a redo IS available
    key('\x1b[200~Ω\x1b[201~');                    // but a bracketed paste of Ω is text, never a key
    expect(await send(p)).toBe('Ω');
  });
  it('undo twice then typing continues from the older text (the redo list is dropped)', async () => {
    setupUndo();
    const p = rawQuestion(options());
    for (const c of 'one two') key(c);
    key('\x1a'); key('\x1a');                       // ""
    for (const c of 'X') key(c);
    key('\x1bz');                                   // nothing to redo
    expect(await send(p)).toBe('X');
  });
  it('a bracketed paste is one step; Ctrl+U (a kill) is one step', async () => {
    setupUndo();
    const p = rawQuestion(options());
    key('ab'); key('\x1b[200~PASTED\x1b[201~'); key('\x15');   // Ctrl+U clears the line
    key('\x1a');                                    // back: abPASTED
    key('\x1a');                                    // back: ab
    key('\x1bz');                                   // forward: abPASTED
    expect(await send(p)).toBe('abPASTED');
  });
  it('Esc Esc clearing the box is undone by Ctrl+Z; a long paste block comes back WITH its text', async () => {
    setupUndo();
    const p = rawQuestion(options());
    const big = Array.from({ length: 30 }, (_, i) => `row ${i}`).join('\n');
    key(`\x1b[200~${big}\x1b[201~`);
    key('\x1b'); vi.advanceTimersByTime(50); key('\x1b'); vi.advanceTimersByTime(50);   // esc, esc: cleared
    key('\x1a');
    expect(await send(p)).toBe(big);                // the placeholder was expanded on send: the pasted text is still known
  });
  it('Ctrl+C clearing the box is undone by Ctrl+Z', async () => {
    setupUndo();
    const p = rawQuestion(options());
    key('draft'); key('\x03'); key('\x1a');
    expect(await send(p)).toBe('draft');
  });
  it('a cursor move splits typing: the Ctrl+Z restores the cursor where the step began', async () => {
    setupUndo();
    const p = rawQuestion(options());
    key('abc'); key('\x1b[D'); key('X'); key('\x1a'); key('Y');   // abXc -> abc (cursor 2) -> abYc
    expect(await send(p)).toBe('abYc');
  });
  it('the early-key replay can undo too (initialKeys are keys like any other)', async () => {
    setupUndo();
    const p = rawQuestion({ ...options(), initialKeys: 'foo bar\x1ahello' });
    expect(await send(p)).toBe('hello');
  });
});
