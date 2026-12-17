/**
 * fuzzycortex history: what a person sent is read from the history file at start-up (Up / Down reach back across restarts), Ctrl+R searches it
 * incrementally (Enter puts the match in the box without sending, Esc puts back what was typed), and a sent prompt is written to the file.
 */
import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ESC = '\u001b';
// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, '');
let home = ''; let prevHome: string | undefined; let rawQuestion: typeof import('./RawInput.js').rawQuestion;
const theme = { colors: { info: (t: string) => t }, dimmed: (t: string) => t };

function fakeTty() {
  const written: string[] = [];
  const realWrite = process.stdout.write;
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'); const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns'); const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true }); Object.defineProperty(process.stdout, 'columns', { value: 100, configurable: true, writable: true }); Object.defineProperty(process.stdout, 'rows', { value: 24, configurable: true });
  (process.stdout as any).write = (chunk: any) => { written.push(String(chunk)); return true; };
  vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const restore = () => { process.stdout.write = realWrite; if (tty) Object.defineProperty(process.stdout, 'isTTY', tty); else delete (process.stdout as any).isTTY; if (cols) Object.defineProperty(process.stdout, 'columns', cols); else delete (process.stdout as any).columns; if (rows) Object.defineProperty(process.stdout, 'rows', rows); else delete (process.stdout as any).rows; };
  return { written, restore };
}
let restoreFn: (() => void) | null = null;
afterEach(() => { restoreFn?.(); restoreFn = null; vi.restoreAllMocks(); });

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'rawhist-'));
  const f = path.join(home, '.cortex', 'prompt-history.jsonl'); fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, ['first earlier prompt', 'second earlier prompt', 'third earlier thing'].map((t, i) => JSON.stringify({ t: i + 1, text: t })).join('\n') + '\n', { mode: 0o600 });
  prevHome = process.env.CORTEX_HOME; process.env.CORTEX_HOME = home; delete process.env.CORTEX_TUI_HISTORY;
  ({ rawQuestion } = await import('./RawInput.js'));   // the first import loads the whole core: slow on a loaded machine
}, 90_000);
afterAll(() => { if (prevHome === undefined) delete process.env.CORTEX_HOME; else process.env.CORTEX_HOME = prevHome; fs.rmSync(home, { recursive: true, force: true }); });

const opts = () => ({ getStatusState: () => ({} as any), theme });
const send = (s: string) => process.stdin.emit('data', Buffer.from(s));

describe('fuzzycortex history file + Ctrl+R', () => {
  it('Up reaches the prompts of an earlier run; Ctrl+R shows the search line, narrows, goes older, Enter accepts WITHOUT sending, then Enter sends; the sent prompt is appended to the file', async () => {
    const t = fakeTty(); restoreFn = t.restore;
    let done: string | null = null; const p = rawQuestion(opts()).then((x) => { done = x; return x; });
    send(`${ESC}[A`);   // Up: the newest earlier prompt
    expect(plain(t.written.join(''))).toContain('third earlier thing');
    send(`${ESC}[B`);   // back down to the empty box
    send('\u0012');     // Ctrl+R
    let out = plain(t.written.join('')); expect(out).toContain("(reverse-i-search)`': third earlier thing");
    send('earlier'); send('\u0012');   // narrow, then the next older match
    out = plain(t.written.join('')); expect(out).toContain("(reverse-i-search)`earlier': second earlier prompt");
    send('\r');   // Enter accepts into the box; it is NOT sent
    expect(done).toBeNull();
    send('\r');   // now it is sent
    expect(await p).toBe('second earlier prompt');
    const lines = fs.readFileSync(path.join(home, '.cortex', 'prompt-history.jsonl'), 'utf8').trim().split('\n');
    expect(JSON.parse(lines[lines.length - 1]!).text).toBe('second earlier prompt'); expect(lines).toHaveLength(4);
    expect(fs.statSync(path.join(home, '.cortex', 'prompt-history.jsonl')).mode & 0o777).toBe(0o600);
  });
  it('Esc leaves the search and puts back what was typed; a key that is not part of the search takes the match into the box', async () => {
    const t = fakeTty(); restoreFn = t.restore;
    const p = rawQuestion(opts());
    send('my draft'); send('\u0012'); send('third');
    expect(plain(t.written.join(''))).toContain("(reverse-i-search)`third': third earlier thing");
    t.written.length = 0; send(ESC); await new Promise((r) => setTimeout(r, 60));   // a lone Esc is held 30 ms
    const after = plain(t.written.join('')); expect(after).toContain('my draft'); expect(after).not.toContain('reverse-i-search');
    send('\u0012'); send('third'); send(`${ESC}[D`);   // an arrow is not part of the search: the match goes into the box
    send('\r'); expect(await p).toBe('third earlier thing');
  });
  it('a failed search says so, Backspace widens it, and with CORTEX_TUI_HISTORY=off a prompt is not written', async () => {
    const t = fakeTty(); restoreFn = t.restore;
    const p = rawQuestion(opts());
    send('\u0012'); send('zzzz');
    expect(plain(t.written.join(''))).toContain("(failed reverse-i-search)`zzzz': ");
    send('\x7f\x7f\x7f\x7f'); expect(plain(t.written.join(''))).toContain("(reverse-i-search)`': ");
    send(ESC); await new Promise((r) => setTimeout(r, 60));
    process.env.CORTEX_TUI_HISTORY = 'off'; const before = fs.readFileSync(path.join(home, '.cortex', 'prompt-history.jsonl'), 'utf8');
    send('not kept'); send('\r'); expect(await p).toBe('not kept'); delete process.env.CORTEX_TUI_HISTORY;
    expect(fs.readFileSync(path.join(home, '.cortex', 'prompt-history.jsonl'), 'utf8')).toBe(before);
  });
});
