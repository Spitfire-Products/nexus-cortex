import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { foldEarlyKeys, startEarlyInput, takeEarlyInput } from './earlyInput.js';

describe('foldEarlyKeys', () => {
  it('keeps printable text, handles Backspace, drops escape sequences and Enter', () => {
    expect(foldEarlyKeys('', 'hel')).toBe('hel');
    expect(foldEarlyKeys('hel', 'lo\x7f!')).toBe('hell!');
    expect(foldEarlyKeys('ab', '\x1b[A\x1b[1;5C\r\n')).toBe('ab');
    expect(foldEarlyKeys('', '日本')).toBe('日本');
  });
});

describe('early input capture', () => {
  it('collects typed text while the terminal is raw, then hands it over once', () => {
    const stdin: any = new EventEmitter();
    stdin.isTTY = true; stdin.raw = false; stdin.resume = () => stdin;
    stdin.setRawMode = (v: boolean) => { stdin.raw = v; };
    startEarlyInput(stdin, () => { throw new Error('quit'); });
    expect(stdin.raw).toBe(true);
    stdin.emit('data', Buffer.from('early'));
    stdin.emit('data', Buffer.from('text'));
    expect(takeEarlyInput(stdin)).toBe('earlytext');
    expect(takeEarlyInput(stdin)).toBe('');
    expect(stdin.listenerCount('data')).toBe(0);
    expect(stdin.raw).toBe(true); // Ink takes raw mode over
  });
  it('Ctrl+C quits at once', () => {
    const stdin: any = new EventEmitter();
    stdin.isTTY = true; stdin.resume = () => stdin; stdin.setRawMode = () => {};
    let quit = 0;
    startEarlyInput(stdin, () => { quit++; });
    stdin.emit('data', Buffer.from('\x03'));
    expect(quit).toBe(1);
    takeEarlyInput(stdin);
  });
});
