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

describe('rawQuestion Ctrl+C at the idle prompt', () => {
  it('clears typed text and stays; an empty line, or a second press, exits', async () => {
    vi.useFakeTimers();
    const t = fakeTty(80); restoreFn = t.restore;
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    let settled = false;
    const p = rawQuestion(options()).then((v) => { settled = true; return v; });
    process.stdin.emit('data', Buffer.from('h'));
    process.stdin.emit('data', Buffer.from('i'));
    vi.advanceTimersByTime(30);
    expect(plain(t.written.join(''))).toContain(' > hi');
    t.written.length = 0;
    process.stdin.emit('data', Buffer.from('\x03'));
    expect(kill).not.toHaveBeenCalled(); // text typed: the first press only clears the line
    const afterClear = plain(t.written.join(''));
    expect(afterClear).toContain(' > ');
    expect(afterClear).not.toContain('hi');
    process.stdin.emit('data', Buffer.from('\x03'));
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT'); // empty line: exit
    expect(settled).toBe(false);
    // the prompt is left pending by the (mocked) exit; end it
    process.stdin.emit('data', Buffer.from('\r'));
    await p;
  });
});
