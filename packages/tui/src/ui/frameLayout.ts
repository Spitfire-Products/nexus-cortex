/**
 * Row arithmetic for redrawing a bottom-anchored frame after the terminal changed width.
 *
 * When the window is resized the terminal has ALREADY re-wrapped every row we drew at the old width. A row that was `cells` wide now takes
 * ceil(cells / newWidth) physical rows, so to lift the frame we must count the rows as they were DRAWN (their cell widths, kept at draw
 * time) against the NEW width — never the row count we remember from the old width. Pure: no terminal access.
 */

/** What a draw left on the screen: one entry per logical row, and where the cursor was parked. */
export interface DrawnFrame {
  /** Cells each logical row occupied as drawn (0 for an empty row). */
  rowCells: number[];
  /** Index (in rowCells) of the row the cursor was parked on. */
  cursorRow: number;
  /** Cells to the left of the cursor on that row. */
  cursorCells: number;
}

/** Physical rows a logical row of `cells` takes at `width` (an empty row still takes one). */
export function rowsAt(cells: number, width: number): number {
  const w = Math.max(1, Math.floor(width));
  return Math.max(1, Math.ceil(cells / w));
}

/** Physical rows the whole frame takes at `width`. */
export function frameRowsAt(frame: DrawnFrame, width: number): number {
  return frame.rowCells.reduce((n, c) => n + rowsAt(c, width), 0);
}

/** Physical rows between the top of the frame and the cursor's row at `width`. */
export function rowsAboveCursor(frame: DrawnFrame, width: number): number {
  const w = Math.max(1, Math.floor(width));
  let up = 0;
  for (let i = 0; i < frame.cursorRow && i < frame.rowCells.length; i++) up += rowsAt(frame.rowCells[i]!, w);
  // the cursor's own row may have wrapped above it: a cursor `cursorCells` in sits floor(cursorCells / width) rows down
  return up + Math.floor(Math.max(0, frame.cursorCells) / w);
}

/** Bytes that put the cursor on the first row of the frame and erase from there to the end of the screen. */
export function liftForResize(frame: DrawnFrame, width: number): string {
  const up = rowsAboveCursor(frame, width);
  return '\r' + (up > 0 ? `\x1b[${up}A` : '') + '\x1b[J';
}

/**
 * Width of the divider rules above and below the input line: the terminal's width, so a widened window widens them (they were capped at 70
 * columns, which left the frame looking stuck at ~80 after a resize). Never less than 1.
 */
export function dividerWidth(termWidth: number): number {
  return Math.max(1, Math.floor(termWidth) || 80);
}

/** The widest the '/' command menu box grows. Descriptions run to ~110 characters; at 100 columns all but the longest three read in full,
 *  and a wider box would only add empty space to the right of one-line rows. Below that the box follows the window (width - 4). */
export const MENU_BOX_MAX_WIDTH = 100;

/** Width of the '/' command menu box: the window minus its margin, capped at MENU_BOX_MAX_WIDTH (never below 4). */
export function menuBoxWidth(termWidth: number): number {
  return Math.max(4, Math.min(MENU_BOX_MAX_WIDTH, Math.floor(termWidth) - 4));
}
