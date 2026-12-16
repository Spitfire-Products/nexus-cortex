import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { isInteractiveTuiArgs, holdKeysForTui, releaseHeldKeys, startEarlyKeys, takeEarlyKeys, earlyKeysActive, EARLY_KEYS_MAX, returnsForNewlines } from './earlyKeys.js';

function fakeStdin(isTTY = true) {
  const e = new EventEmitter() as any;
  e.isTTY = isTTY; e.raw = false; e.resumed = false;
  e.setRawMode = (on: boolean) => { e.raw = on; return e; };
  e.resume = () => { e.resumed = true; return e; };
  return e as NodeJS.ReadStream & { raw: boolean; resumed: boolean };
}
const tty = { isTTY: true } as NodeJS.WriteStream;

describe('isInteractiveTuiArgs: which launches start a composer', () => {
  const table: Array<[string, string[], boolean]> = [
    ['no arguments', [], true],
    ['chat', ['chat'], true],
    ['dev mode', ['--dev'], true],
    ['server mode with a url', ['--server', 'http://localhost:4000'], true],
    ['server mode without a url', ['--server'], true],
    ['a one-shot prompt', ['--prompt', 'hi'], false],
    ['help', ['--help'], false],
    ['version', ['--version'], false],
    ['another subcommand', ['sessions', 'tui'], false],
    ['a subcommand after chat', ['chat', 'extra'], false],
  ];
  for (const [name, args, want] of table) it(name, () => expect(isInteractiveTuiArgs(args)).toBe(want));
});

describe('holdKeysForTui', () => {
  it('puts a terminal in raw mode (no echo) without reading it, and gives it back on release', () => {
    const stdin = fakeStdin();
    expect(holdKeysForTui([], stdin, tty)).toBe(true);
    expect(stdin.raw).toBe(true); expect(stdin.resumed).toBe(false); expect(stdin.listenerCount('data')).toBe(0);
    releaseHeldKeys(stdin);
    expect(stdin.raw).toBe(false);
  });
  it('does nothing for a pipe, for a one-shot prompt, for help', () => {
    expect(holdKeysForTui([], fakeStdin(false), tty)).toBe(false);
    expect(holdKeysForTui(['--prompt', 'x'], fakeStdin(), tty)).toBe(false);
    expect(holdKeysForTui(['--help'], fakeStdin(), tty)).toBe(false);
    expect(holdKeysForTui(['--server', 'http://localhost:4000'], fakeStdin(), tty)).toBe(false);   // the launcher waits for a server: nobody would read Ctrl+C
    expect(holdKeysForTui(['--dev'], fakeStdin(), tty)).toBe(false);
    expect(holdKeysForTui([], fakeStdin(), { isTTY: false } as NodeJS.WriteStream)).toBe(false);
  });
});

describe('startEarlyKeys / takeEarlyKeys', () => {
  it('keeps the raw bytes in order (text, Return, an arrow) and hands them over once', () => {
    const stdin = fakeStdin();
    expect(startEarlyKeys(stdin, () => {})).toBe(true);
    expect(stdin.raw).toBe(true); expect(earlyKeysActive()).toBe(true);
    stdin.emit('data', Buffer.from('/cont'));
    stdin.emit('data', Buffer.from('inue\r'));
    stdin.emit('data', Buffer.from('\x1b[D'));
    expect(takeEarlyKeys(stdin)).toBe('/continue\r\x1b[D');
    expect(takeEarlyKeys(stdin)).toBe('');
    expect(earlyKeysActive()).toBe(false); expect(stdin.listenerCount('data')).toBe(0);
    expect(stdin.raw).toBe(true);   // the composer owns raw mode from here
  });
  it('a second start while running is a no-op; a pipe is never captured', () => {
    const stdin = fakeStdin();
    expect(startEarlyKeys(stdin, () => {})).toBe(true);
    expect(startEarlyKeys(stdin, () => {})).toBe(false);
    takeEarlyKeys(stdin);
    expect(startEarlyKeys(fakeStdin(false), () => {})).toBe(false);
  });
  it('Ctrl+C quits at once (raw mode would swallow it) and gives the terminal back', () => {
    const stdin = fakeStdin(); let quit = 0;
    startEarlyKeys(stdin, () => { quit++; });
    stdin.emit('data', Buffer.from('ab\x03'));
    expect(quit).toBe(1); expect(stdin.raw).toBe(false);
    takeEarlyKeys(stdin);
  });
  it('a Ctrl+C byte inside a bracketed paste is text, not a quit', () => {
    const stdin = fakeStdin(); let quit = 0;
    startEarlyKeys(stdin, () => { quit++; });
    stdin.emit('data', Buffer.from('\x1b[200~a\x03b\x1b[201~'));
    expect(quit).toBe(0);
    expect(takeEarlyKeys(stdin)).toBe('\x1b[200~a\x03b\x1b[201~');
  });
  it('stops keeping past the cap', () => {
    const stdin = fakeStdin();
    startEarlyKeys(stdin, () => {});
    const chunk = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 8; i++) stdin.emit('data', Buffer.from(chunk));
    expect(takeEarlyKeys(stdin).length).toBeLessThanOrEqual(EARLY_KEYS_MAX + chunk.length);
  });
});

describe('returnsForNewlines', () => {
  it('a line feed typed before raw mode was on is a Return; a paste keeps its own line breaks', () => {
    expect(returnsForNewlines('/about\n')).toBe('/about\r');
    expect(returnsForNewlines('a\r\nb')).toBe('a\rb');
    expect(returnsForNewlines('x\x1b[200~l1\nl2\x1b[201~\n')).toBe('x\x1b[200~l1\nl2\x1b[201~\r');
    expect(returnsForNewlines('plain')).toBe('plain');
  });
  it('takeEarlyKeys applies it', () => {
    const stdin = fakeStdin(); startEarlyKeys(stdin, () => {});
    stdin.emit('data', Buffer.from('/about\n'));
    expect(takeEarlyKeys(stdin)).toBe('/about\r');
  });
});
