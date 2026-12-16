import { describe, it, expect } from 'vitest';
import { paintStartLine, startLineText, START_LINE_CLEAR } from './startLine.js';

describe('start line', () => {
  it('has no newline (the cursor stays on its row) and names the version', () => {
    const t = startLineText('nexus-cortex 4.141.41');
    expect(t).not.toContain('\n');
    expect(t).toContain('nexus-cortex 4.141.41');
    expect(t).toContain('starting…');
    expect(startLineText('')).not.toContain('·  ');
  });
  it('clears its own row (carriage return + erase line) exactly once', () => {
    const w: string[] = [];
    const clear = paintStartLine('nexus-cortex 1.0.0', { isTTY: true, write: (c) => { w.push(c); } });
    expect(w).toHaveLength(1);
    clear(); clear();
    expect(w).toHaveLength(2);
    expect(w[1]).toBe(START_LINE_CLEAR);
    expect(START_LINE_CLEAR).toBe('\r\x1b[2K');
  });
  it('writes nothing to a pipe', () => {
    const w: string[] = [];
    const clear = paintStartLine('x', { isTTY: false, write: (c) => { w.push(c); } });
    clear();
    expect(w).toEqual([]);
  });
});
