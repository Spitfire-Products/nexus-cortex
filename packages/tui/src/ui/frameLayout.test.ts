import { describe, it, expect } from 'vitest';
import { rowsAt, frameRowsAt, rowsAboveCursor, liftForResize, type DrawnFrame } from './frameLayout.js';
import { stringCells } from './cellWidth.js';

// a prompt frame drawn at 80: popup box 4 rows of 60, rule 70, input row, rule 70, shortcuts 79, status 79; cursor on the input row
const frame: DrawnFrame = { rowCells: [60, 60, 60, 60, 70, 12, 70, 79, 79], cursorRow: 5, cursorCells: 12 };

describe('rowsAt', () => {
  it('empty and exact rows take one row', () => {
    expect(rowsAt(0, 50)).toBe(1);
    expect(rowsAt(50, 50)).toBe(1);
    expect(rowsAt(51, 50)).toBe(2);
  });
  it('counts wide characters by cells, not characters', () => {
    const cjk = '漢字'.repeat(30); // 60 cells, 60 chars
    expect(stringCells(cjk)).toBe(120);
    expect(rowsAt(stringCells(cjk), 50)).toBe(3);
    expect(rowsAt(stringCells(cjk), 99)).toBe(2);
    expect(rowsAt(stringCells(cjk), 80)).toBe(2);
  });
});

describe('frame rows after a resize', () => {
  it('at the width it was drawn, the rows are the logical rows', () => {
    expect(frameRowsAt(frame, 80)).toBe(9);
    expect(rowsAboveCursor(frame, 80)).toBe(5);
  });
  it('narrowed to 50 the 60 and 70 cell rows wrap onto 2 rows each', () => {
    // popup 4 x 2, rule 2 above the cursor row => 10; cursor row itself starts at row 10
    expect(rowsAboveCursor(frame, 50)).toBe(10);
    expect(frameRowsAt(frame, 50)).toBe(2 * 4 + 2 + 1 + 2 + 2 + 2);
  });
  it('widened to 99 every row is one row again', () => {
    expect(rowsAboveCursor(frame, 99)).toBe(5);
    expect(frameRowsAt(frame, 99)).toBe(9);
  });
  it('a cursor far into a long input row sits that many rows down within it', () => {
    const f: DrawnFrame = { rowCells: [70, 130, 70], cursorRow: 1, cursorCells: 120 };
    expect(rowsAboveCursor(f, 50)).toBe(2 + 2);
    expect(rowsAboveCursor(f, 99)).toBe(1 + 1);
  });
  it('lift is carriage return, cursor up, erase down', () => {
    expect(liftForResize(frame, 50)).toBe('\r\x1b[10A\x1b[J');
    expect(liftForResize({ rowCells: [10], cursorRow: 0, cursorCells: 3 }, 50)).toBe('\r\x1b[J');
  });
});
