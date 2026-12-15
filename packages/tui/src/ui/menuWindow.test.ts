import { describe, it, expect } from 'vitest';
import { moveSelection, windowOffset, visibleRowsFor } from './menuWindow.js';

describe('moveSelection', () => {
  it('wraps both ways and survives an empty list', () => {
    expect(moveSelection(0, -1, 5)).toBe(4);
    expect(moveSelection(4, 1, 5)).toBe(0);
    expect(moveSelection(2, 1, 5)).toBe(3);
    expect(moveSelection(0, 1, 0)).toBe(0);
  });
});

describe('windowOffset', () => {
  it('keeps the selection inside the window and moves it only when needed', () => {
    expect(windowOffset(0, 0, 30, 8)).toBe(0);
    expect(windowOffset(7, 0, 30, 8)).toBe(0);
    expect(windowOffset(8, 0, 30, 8)).toBe(1);
    expect(windowOffset(9, 1, 30, 8)).toBe(2);
    expect(windowOffset(3, 5, 30, 8)).toBe(3);
  });
  it('wrapping up from the first row shows the last rows', () => {
    expect(windowOffset(29, 0, 30, 8)).toBe(22);
  });
  it('wrapping down to the first row shows the first rows', () => {
    expect(windowOffset(0, 22, 30, 8)).toBe(0);
  });
  it('never scrolls past the end and clamps a stale offset', () => {
    expect(windowOffset(29, 40, 30, 8)).toBe(22);
    expect(windowOffset(0, 0, 3, 8)).toBe(0);
    expect(windowOffset(0, 0, 0, 8)).toBe(0);
  });
});

describe('visibleRowsFor', () => {
  it('uses the preferred count when the pane is tall enough', () => {
    expect(visibleRowsFor(50, 5, 8, 8)).toBe(8);
    expect(visibleRowsFor(24, 5, 8, 8)).toBe(8);
  });
  it('shrinks to fit a short pane and never goes below 1', () => {
    expect(visibleRowsFor(16, 5, 8, 8)).toBe(2);
    expect(visibleRowsFor(10, 5, 8, 8)).toBe(1);
    expect(visibleRowsFor(3, 5, 8, 8)).toBe(1);
  });
});
