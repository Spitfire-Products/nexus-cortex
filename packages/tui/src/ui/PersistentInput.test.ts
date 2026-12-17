/**
 * The line REPL keeps a visible composer for the whole turn: streamed text never lands on the input row, typed text shows, a slash command
 * is never queued as chat, and a display command runs at once.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { PersistentInput, cellWidth, stringCells } from './PersistentInput.js';

const ESC = '\u001b';

function setup(onRunNow?: (l: string) => void, onInterrupt?: () => boolean) {
  const written: string[] = [];
  const realWrite = process.stdout.write;
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stdout, 'columns', { value: 80, configurable: true });
  (process.stdout as any).write = (chunk: any) => { written.push(String(chunk)); return true; };
  const original = (process.stdout as any).write;
  const restore = () => {
    process.stdout.write = realWrite;
    if (tty) Object.defineProperty(process.stdout, 'isTTY', tty); else delete (process.stdout as any).isTTY;
    if (cols) Object.defineProperty(process.stdout, 'columns', cols); else delete (process.stdout as any).columns;
  };
  const pi = new PersistentInput({ getStatusState: () => ({}), theme: { dimmed: (t: string) => t }, onRunNow, onInterrupt });
  const feed = (s: string) => (pi as any).handleInput(Buffer.from(s));
  return { pi, written, feed, restore, original };
}

let restoreFn: (() => void) | null = null;
afterEach(() => { restoreFn?.(); restoreFn = null; vi.restoreAllMocks(); });

function start(s: ReturnType<typeof setup>) {
  vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  vi.spyOn(process.stdin, 'on').mockReturnValue(process.stdin);
  vi.spyOn(process.stdin, 'removeListener').mockReturnValue(process.stdin);
  s.pi.startCapture();
}

describe('PersistentInput composer', () => {
  it('draws status rule, input row and hint when the turn starts', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    const out = s.written.join('');
    expect(out).toContain('Type next message (queues)');
    expect(out).toContain(' \u001b[1m>\u001b[0m ');
    s.pi.stopCapture();
  });

  it('shows typed text in the input row and keeps streamed text off it', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.written.length = 0;
    s.feed('hel');
    expect(s.written.join('')).toContain('hel');
    s.written.length = 0;
    s.pi.writeOutput('line one\n');
    const out = s.written.join('');
    // lifts the rows, writes the text, then redraws them
    expect(out.indexOf(`${ESC}[J`)).toBeGreaterThanOrEqual(0);
    expect(out.indexOf('line one')).toBeGreaterThan(out.indexOf(`${ESC}[J`));
    expect(out.indexOf('Type next message')).toBeGreaterThan(out.indexOf('line one'));
    s.pi.stopCapture();
  });

  it('a mid-line chunk puts the rows on the next line and restores the column', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.written.length = 0;
    s.pi.writeOutput('abc');
    const out = s.written.join('');
    expect(out).toContain('abc\r\n');
    s.written.length = 0;
    s.pi.writeOutput('def');
    // lift goes back to the text row at column 4 (after "abc")
    expect(s.written.join('')).toContain(`${ESC}[2A${ESC}[4G${ESC}[J`);
    s.pi.stopCapture();
  });

  it('queues chat with a visible line and queues /exit without treating it as chat', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.written.length = 0;
    s.feed('also check b'); s.feed('\r');
    expect(s.written.join('')).toContain('sent when this turn ends');
    s.written.length = 0;
    s.feed('/exit'); s.feed('\r');
    expect(s.written.join('')).toContain('queued: /exit');
    expect(s.pi.getQueuedMessages()).toEqual(['also check b', '/exit']);
    s.pi.stopCapture();
  });

  it('runs /help at once when the REPL can run it, and does not queue it', async () => {
    const ran: string[] = [];
    const s = setup((l) => { ran.push(l); }); restoreFn = s.restore; start(s);
    s.feed('/help'); s.feed('\r');
    await Promise.resolve(); await Promise.resolve();
    expect(ran).toEqual(['/help']);
    expect(s.pi.hasQueuedMessages()).toBe(false);
    s.pi.stopCapture();
  });

  it('without a run-now handler /help is queued, never lost', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed('/help'); s.feed('\r');
    expect(s.pi.getQueuedMessages()).toEqual(['/help']);
    s.pi.stopCapture();
  });

  it('arrow keys do not become text, and stopCapture removes the rows and restores stdout.write', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed(`${ESC}[A`);
    expect((s.pi as any).currentInput).toBe('');
    s.pi.stopCapture();
    expect(process.stdout.write).toBe(s.original);
  });

  it('mutes the readline echo while the rows are up and restores it after', () => {
    const calls: boolean[] = [];
    const s = setup(); restoreFn = s.restore;
    const pi = new PersistentInput({ getStatusState: () => ({}), theme: {}, onEchoMute: (m) => calls.push(m) });
    vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    vi.spyOn(process.stdin, 'on').mockReturnValue(process.stdin);
    vi.spyOn(process.stdin, 'removeListener').mockReturnValue(process.stdin);
    pi.startCapture(); pi.stopCapture();
    expect(calls).toEqual([true, false]);
  });

  it('draws nothing when stdout is not a terminal', () => {
    const s = setup(); restoreFn = s.restore;
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    start(s);
    expect(s.written.join('')).not.toContain('Type next message');
    s.pi.stopCapture();
  });
});

describe('PersistentInput pause / resume (approval dialog)', () => {
  it('pause lifts the rows and lets dialog output through untouched; resume puts the rows back; the wrapper and the echo mute stay for the turn', () => {
    const calls: boolean[] = [];
    const s = setup(); restoreFn = s.restore;
    const pi = new PersistentInput({ getStatusState: () => ({}), theme: {}, onEchoMute: (m) => calls.push(m) });
    vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    vi.spyOn(process.stdin, 'on').mockReturnValue(process.stdin);
    vi.spyOn(process.stdin, 'removeListener').mockReturnValue(process.stdin);
    pi.startCapture();
    const wrapper = process.stdout.write;
    s.written.length = 0;
    pi.pause();
    expect(s.written.join('')).toContain(`${ESC}[J`); // rows lifted
    s.written.length = 0;
    process.stdout.write('DIALOG TEXT\n');
    expect(s.written).toEqual(['DIALOG TEXT\n']); // nothing added around a dialog's own output
    expect(process.stdout.write).toBe(wrapper);
    expect(calls).toEqual([true]); // echo stays muted while the dialog owns the keys
    s.written.length = 0;
    pi.resume();
    expect(s.written.join('')).toContain('Type next message (queues)');
    // streaming output is wrapped again after resume
    s.written.length = 0;
    pi.writeOutput('after\n');
    expect(s.written.join('')).toContain(`${ESC}[J`);
    pi.stopCapture();
    expect(calls).toEqual([true, false]);
    expect(process.stdout.write).toBe(s.original);
  });
});

describe('cell width', () => {
  it('counts wide characters as 2, marks as 0', () => {
    expect(cellWidth('a')).toBe(1);
    expect(cellWidth('日')).toBe(2);
    expect(cellWidth('テ')).toBe(2);
    expect(cellWidth('✓')).toBe(1);
    expect(cellWidth('⚡')).toBe(2);
    expect(cellWidth('🚀')).toBe(2);
    expect(cellWidth('\u0301')).toBe(0);
    expect(stringCells('日本語 テスト ✓')).toBe(6 + 1 + 6 + 1 + 1);
  });

  it('a wrapped or wide row restores the right column', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.written.length = 0;
    s.pi.writeOutput('x'.repeat(100)); // 80 wide: wraps, 20 on the last row
    s.written.length = 0;
    s.pi.writeOutput('y');
    expect(s.written.join('')).toContain(`${ESC}[2A${ESC}[21G${ESC}[J`);
    s.pi.stopCapture();
  });

  it('a row that is exactly full takes its wrap before the rows are drawn, and the next newline is not doubled', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.written.length = 0;
    s.pi.writeOutput('z'.repeat(80));
    expect(s.written.join('')).toContain('z'.repeat(80) + '\r\n');
    s.written.length = 0;
    s.pi.writeOutput('\nnext');
    const out = s.written.join('');
    expect(out).toContain(`\r${ESC}[Jnext`); // lifted to column 0 of the wrapped row, then the text, no extra newline between
    s.pi.stopCapture();
  });
});

describe('hand-over of unsent text', () => {
  it('text typed but not submitted is returned once for the next prompt, and survives a following turn', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed('half typed');
    s.pi.stopCapture();
    // a queued message starts the next turn right away: the text is still there
    s.pi.startCapture();
    s.pi.stopCapture();
    expect(s.pi.takeUnsubmitted()).toBe('half typed');
    expect(s.pi.takeUnsubmitted()).toBe('');
  });

  it('a submitted line is not handed over', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed('send me'); s.feed('\r');
    s.pi.stopCapture();
    expect(s.pi.takeUnsubmitted()).toBe('');
    expect(s.pi.getQueuedMessages()).toEqual(['send me']);
  });
});


import { truncateCells } from './cellWidth.js';
describe('truncateCells', () => {
  it('cuts by cells, keeps colour sequences, and leaves a short string alone', () => {
    expect(truncateCells('hello', 10)).toBe('hello');
    expect(truncateCells('hello world', 5)).toBe('hello\u001b[0m');
    expect(truncateCells('日本語テスト', 5)).toBe('日本\u001b[0m');
    expect(truncateCells('\u001b[31mred text\u001b[0m', 3)).toBe('\u001b[31mred\u001b[0m');
    expect(truncateCells('abc', 0)).toBe('');
  });
});

describe('Ctrl+C while a turn streams', () => {
  it('an onInterrupt that handles it keeps the composer: no stopCapture, no SIGINT, typed text kept', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as any);
    let calls = 0;
    const s = setup(undefined, () => { calls++; return true; }); restoreFn = s.restore; start(s);
    s.feed('half typed');
    s.feed('\x03');
    expect(calls).toBe(1);
    expect(kill).not.toHaveBeenCalled();
    expect((s.pi as any).isStreaming).toBe(true);
    expect((s.pi as any).currentInput).toBe('half typed');
    s.pi.stopCapture();
  });

  it('without a handler (or when it declines: the second press) the terminal is restored and SIGINT raised, as before', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as any);
    const s = setup(undefined, () => false); restoreFn = s.restore; start(s);
    s.feed('\x03');
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    expect((s.pi as any).isStreaming).toBe(false);
  });
});

describe('PersistentInput resize', () => {
  // eslint-disable-next-line no-control-regex
  const plainText = (t: string) => t.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  it('lifts by the rows the drawn rule takes at the new width, erases down, redraws once inside one synchronized write', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    // drawn at 80: status rule 79 cells, input row 4 cells, hint row
    s.written.length = 0;
    Object.defineProperty(process.stdout, 'columns', { value: 50, configurable: true });
    process.stdout.emit('resize');
    expect(s.written).toHaveLength(1);
    const out = s.written[0]!;
    expect(out.startsWith(`${ESC}[?2026h\r${ESC}[2A${ESC}[J`)).toBe(true); // 79 cells at 50 = 2 rows, cursor on the first input row
    expect(out.endsWith(`${ESC}[?2026l`)).toBe(true);
    for (const line of plainText(out.slice(`${ESC}[?2026h`.length, -`${ESC}[?2026l`.length)).split(/\r?\n/)) expect(stringCells(line)).toBeLessThanOrEqual(50);
    // widened again: 49-cell rule drawn at 50 is one row at 99
    s.written.length = 0;
    Object.defineProperty(process.stdout, 'columns', { value: 99, configurable: true });
    process.stdout.emit('resize');
    expect(s.written[0]!.startsWith(`${ESC}[?2026h\r${ESC}[1A${ESC}[J`)).toBe(true);
    s.pi.stopCapture();
  });

  it('a spinner tick at a new width re-lays-out the rows instead of patching one row', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.written.length = 0;
    Object.defineProperty(process.stdout, 'columns', { value: 50, configurable: true });
    (s.pi as any).refreshStatusRow(); // a tick before the resize event arrived
    expect(s.written).toHaveLength(1);
    expect(s.written[0]!.startsWith(`${ESC}[?2026h\r${ESC}[2A${ESC}[J`)).toBe(true);
    s.pi.stopCapture();
  });
});

describe('PersistentInput (mid-turn composer): keys through the shared tokenizer and line editor', () => {
  it('keys that arrive together are keys: no "[D" text, and the typed text survives', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed('abc'); s.feed(`${ESC}[D${ESC}[D${ESC}[D`);
    expect((s.pi as any).currentInput).toBe('abc');
    s.pi.stopCapture();
  });
  it('a bracketed paste is one piece of text; its Enter does not queue line by line', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed(`${ESC}[200~one\rtwo${ESC}[201~`);
    expect(s.pi.getQueuedMessages()).toEqual([]);
    s.feed('\r');
    expect(s.pi.getQueuedMessages()).toEqual(['one\ntwo']);
    s.pi.stopCapture();
  });
  it('a long paste shows as a placeholder and is queued in full', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    const body = Array.from({ length: 50 }, (_, i) => `l${i}`).join('\n');
    s.feed(`${ESC}[200~${body}${ESC}[201~`);
    expect((s.pi as any).currentInput).toContain('[Pasted text #1 +49 lines]');
    s.feed('\r');
    expect(s.pi.getQueuedMessages()).toEqual([body]);
    s.pi.stopCapture();
  });
  it('Ctrl+U, Ctrl+W and Backspace edit the typed line', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed('alpha beta gamma'); s.feed('\x17');
    expect((s.pi as any).currentInput).toBe('alpha beta ');
    s.feed('\x7f'); expect((s.pi as any).currentInput).toBe('alpha beta');
    s.feed('\x15'); expect((s.pi as any).currentInput).toBe('');
    s.pi.stopCapture();
  });
  it('Ctrl+J puts a line break in the typed line (shown as a space on the one row)', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed('a'); s.feed('\n'); s.feed('b');
    expect((s.pi as any).currentInput).toBe('a\nb');
    s.pi.stopCapture();
  });
  it('Shift+Tab calls auto-approve only; Tab calls thinking only; Ctrl+O the documents; Esc aborts', () => {
    const calls: string[] = [];
    const written: string[] = []; const realWrite = process.stdout.write; restoreFn = () => { process.stdout.write = realWrite; };
    (process.stdout as any).write = (c: any) => { written.push(String(c)); return true; };
    const pi = new PersistentInput({ getStatusState: () => ({}), theme: { dimmed: (t: string) => t },
      onToggleThinking: () => calls.push('thinking'), onToggleAutoApprove: () => calls.push('approve'), onToggleDocuments: () => calls.push('docs'), onEscape: () => calls.push('esc') });
    vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    vi.spyOn(process.stdin, 'on').mockReturnValue(process.stdin);
    vi.spyOn(process.stdin, 'removeListener').mockReturnValue(process.stdin);
    pi.startCapture();
    for (const k of [`${ESC}[Z`, '\t', '\x0f', '\x05']) (pi as any).handleInput(Buffer.from(k));
    expect(calls).toEqual(['approve', 'thinking', 'docs']);
    pi.stopCapture();
  });
});

describe('the retry line on the spinner row', () => {
  it('replaces the phase while a call waits to be retried (one row, spinner and elapsed kept), the phase comes back when the retry starts; no spinner up = one is started and removed again', () => {
    vi.useFakeTimers();
    const s = setup(); restoreFn = s.restore; start(s);
    s.pi.showThinking(); s.pi.setPhase('Generating');
    s.written.length = 0;
    s.pi.setRetryNotice('rate limited: retrying in 8 s (attempt 2 of 3)');
    const during = s.written.join('');
    expect(during).toContain('rate limited: retrying in 8 s (attempt 2 of 3)'); expect(during).not.toContain('Generating');
    s.written.length = 0; s.pi.setPhase('Running Read');   // a phase change during the wait does not replace the line
    vi.advanceTimersByTime(200); expect(s.written.join('')).toContain('rate limited: retrying in 8 s'); expect(s.written.join('')).not.toContain('Running Read');
    s.written.length = 0; s.pi.setRetryNotice(null);
    expect(s.written.join('')).toContain('Running Read'); expect(s.written.join('')).not.toContain('rate limited');
    s.pi.clearThinking();
    // no spinner up: the notice starts one, the clear removes it
    s.written.length = 0; s.pi.setRetryNotice('server error: retrying in 2 s (attempt 2 of 3)'); expect(s.written.join('')).toContain('server error: retrying in 2 s');
    s.pi.setRetryNotice(null); s.written.length = 0; vi.advanceTimersByTime(400); expect(s.written.join('')).not.toContain('server error');
    s.pi.stopCapture(); vi.useRealTimers();
  });
  it('a clear with nothing pending, or a turn that ends during the wait, leaves no stale line', () => {
    vi.useFakeTimers();
    const s = setup(); restoreFn = s.restore; start(s);
    s.pi.setRetryNotice(null);
    s.pi.showThinking(); s.pi.setRetryNotice('connection problem: retrying in 1 s (attempt 2)'); s.pi.clearThinking();
    s.pi.showThinking(); s.written.length = 0; vi.advanceTimersByTime(200);
    expect(s.written.join('')).not.toContain('connection problem'); expect(s.written.join('')).toContain('Thinking');
    s.pi.clearThinking(); s.pi.stopCapture(); vi.useRealTimers();
  });
});

describe('mid-turn composer: Ctrl+Z / Alt+Z (core undo history)', () => {
  it('undoes typing a word at a time, redoes with Alt+Z, and a sent (queued) line cannot be undone back into the box', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed('first '); s.feed('second');
    s.feed('\x1a');
    expect(s.pi.takeUnsubmitted()).toBe('first ');
    s.feed('one '); s.feed('two'); s.feed('\x1a'); s.feed('\x1a'); s.feed('\x1bz');
    expect((s.pi as any).currentInput).toBe('one ');
    s.feed('\r');                                   // queued
    expect(s.pi.getQueuedMessages()).toEqual(['one ']);
    s.feed('\x1a');                                 // nothing to undo after sending
    expect((s.pi as any).currentInput).toBe('');
    s.pi.stopCapture();
  });
  it('Option+Z typed as Ω (Option not sent as Escape) is redo while there is something to redo; with nothing to redo it is typed', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed('Ω');                                    // nothing was undone: a character
    expect((s.pi as any).currentInput).toBe('Ω');
    s.feed('\x15'); s.feed('one '); s.feed('two'); s.feed('\x1a'); s.feed('\x1a');
    expect((s.pi as any).currentInput).toBe('');
    s.feed('Ω'); expect((s.pi as any).currentInput).toBe('one ');
    s.feed('Ω'); expect((s.pi as any).currentInput).toBe('one two');
    s.feed('Ω'); expect((s.pi as any).currentInput).toBe('one twoΩ');   // nothing left to redo
    s.feed('\x1a'); s.feed('\x1a');                                    // back to "one "; two steps are now redoable
    s.feed('\x1b[200~Ω\x1b[201~');                                    // a pasted Ω is text, never a redo
    expect((s.pi as any).currentInput).toBe('one Ω');
    s.pi.stopCapture();
  });
  it('kills and pastes are single steps and the row shows the result', () => {
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed('alpha beta'); s.feed('\x17');           // Ctrl+W
    expect((s.pi as any).currentInput).toBe('alpha ');
    s.feed('\x1a');
    expect((s.pi as any).currentInput).toBe('alpha beta');
    s.feed('\x1b[200~PASTE\x1b[201~');
    s.feed('\x1a');
    expect((s.pi as any).currentInput).toBe('alpha beta');
    expect(s.written.join('')).toContain('alpha beta');
    s.pi.stopCapture();
  });
  it('Ctrl+Z raises no signal (raw mode hands the byte to the composer)', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const s = setup(); restoreFn = s.restore; start(s);
    s.feed('\x1a'); s.feed('x\x1a\x1a');
    expect(kill).not.toHaveBeenCalled();
    s.pi.stopCapture();
  });
});
