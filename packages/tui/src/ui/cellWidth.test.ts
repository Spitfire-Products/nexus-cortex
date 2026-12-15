import { describe, it, expect } from 'vitest';
import { clipCells, stringCells } from './cellWidth.js';

describe('clipCells', () => {
  it('leaves text that fits', () => { expect(clipCells('abc', 3)).toBe('abc'); });
  it('cuts to the cells with an ellipsis', () => {
    expect(clipCells('abcdefgh', 5)).toBe('abcd…');
    expect(stringCells(clipCells('abcdefgh', 5))).toBe(5);
  });
  it('counts wide characters as two cells', () => {
    const c = clipCells('日本語日本語', 6);
    expect(stringCells(c)).toBeLessThanOrEqual(6);
    expect(c.endsWith('…')).toBe(true);
  });
});
