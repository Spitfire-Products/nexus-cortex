import { describe, it, expect } from 'vitest';
import { syncFrame, installSyncOutput } from './syncOutput.js';

const B = '\x1b[?2026h';
const E = '\x1b[?2026l';

function fakeStream(isTTY: boolean) {
  const written: any[] = [];
  const stream: any = { isTTY, write(chunk: any) { written.push(chunk); return true; } };
  return { stream, written };
}

describe('installSyncOutput', () => {
  it('wraps every string write in one begin/end pair, balanced and never nested', () => {
    const { stream, written } = fakeStream(true);
    installSyncOutput(stream);
    stream.write('frame one');
    stream.write('frame two\n');
    const all = written.join('');
    expect(all.split(B).length - 1).toBe(2);
    expect(all.split(E).length - 1).toBe(2);
    // alternate begin, end, begin, end
    const marks = [...all.matchAll(/\x1b\[\?2026([hl])/g)].map((m) => m[1]);
    expect(marks).toEqual(['h', 'l', 'h', 'l']);
    expect(written[0]).toBe(`${B}frame one${E}`);
  });

  it('does not wrap a write that already carries the markers, empty writes, or binary chunks', () => {
    const { stream, written } = fakeStream(true);
    installSyncOutput(stream);
    stream.write(syncFrame('x', true));
    stream.write('');
    const buf = Buffer.from('raw');
    stream.write(buf);
    expect(written[0]).toBe(`${B}x${E}`);
    expect(written[1]).toBe('');
    expect(written[2]).toBe(buf);
  });

  it('writes no markers at all when the stream is not a terminal', () => {
    const { stream, written } = fakeStream(false);
    const restore = installSyncOutput(stream);
    stream.write('piped output');
    restore();
    expect(written.join('')).toBe('piped output');
    expect(syncFrame('x', false)).toBe('x');
  });

  it('restores the original write on dispose', () => {
    const { stream, written } = fakeStream(true);
    const original = stream.write;
    const restore = installSyncOutput(stream);
    expect(stream.write).not.toBe(original);
    restore();
    expect(stream.write).toBe(original);
    stream.write('after');
    expect(written.at(-1)).toBe('after');
  });

  it('passes the callback through', () => {
    const calls: any[] = [];
    const stream: any = { isTTY: true, write(c: any, e: any, cb: any) { calls.push([c, e, cb]); return true; } };
    installSyncOutput(stream);
    const cb = () => {};
    stream.write('a', 'utf8', cb);
    expect(calls[0][2]).toBe(cb);
  });
});
