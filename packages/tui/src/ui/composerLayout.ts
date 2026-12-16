/**
 * Composer layout (fuzzycortex): the typed text as screen rows.
 *
 * Every row is built here, none is left to the terminal's own wrapping, so the frame's height is known before it is drawn and a long text can
 * be capped: the frame grows with the text up to `cap` rows and then scrolls inside the cap, keeping the cursor row in view. Rows are indented
 * under the text (the first row carries the " > " prompt, later rows and later lines three spaces), as Claude Code does.
 *
 * Pure: text, cursor index, width -> rows. Cells are measured with `stringCells` (wide characters count 2).
 */
import { stringCells } from './cellWidth.js';

export const COMPOSER_INDENT = 3;

export interface LayoutRow { start: number; end: number; text: string; cells: number }

export interface ComposerLayout {
  /** rows inside the window (at most `cap`) */
  rows: LayoutRow[];
  /** all rows of the text */
  total: number;
  /** index of the first row shown */
  top: number;
  /** cursor row inside the window (0 = first row shown) and column on screen (0-based, indent included) */
  cursorRow: number;
  cursorCol: number;
}

/** Break the text into rows: every logical line starts a row; a line longer than the room wraps at the last space that fits (or hard). */
export function layoutRows(text: string, width: number): LayoutRow[] {
  const room = Math.max(4, width - 1 - COMPOSER_INDENT);
  const rows: LayoutRow[] = [];
  let ls = 0;
  for (;;) {
    let le = text.indexOf('\n', ls); if (le === -1) le = text.length;
    if (le === ls) rows.push({ start: ls, end: ls, text: '', cells: 0 });
    let start = ls;
    while (start < le) {
      let i = start; let cells = 0; let lastSpace = -1;
      while (i < le) {
        const cp = text.codePointAt(i)!; const ch = String.fromCodePoint(cp); const w = stringCells(ch);
        if (cells + w > room) break;
        if (ch === ' ') lastSpace = i;
        cells += w; i += ch.length;
      }
      let end = i;
      if (i < le && lastSpace > start) end = lastSpace + 1; // break after the space; the word that did not fit starts the next row
      if (end === start) end = start + String.fromCodePoint(text.codePointAt(start)!).length; // a single character wider than the room
      const seg = text.slice(start, end);
      rows.push({ start, end, text: seg, cells: stringCells(seg) });
      start = end;
    }
    if (le >= text.length) break;
    ls = le + 1;
  }
  return rows;
}

/** Where the cursor is among the rows (a cursor on a soft wrap belongs to the row that continues). */
export function cursorRowOf(rows: readonly LayoutRow[], cursor: number): number {
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!; const next = rows[r + 1];
    if (cursor < row.end) return r;
    if (cursor === row.end) {
      if (next && next.start === row.end) continue; // soft wrap: the next row starts here
      return r;
    }
  }
  return Math.max(0, rows.length - 1);
}

export function layoutComposer(text: string, cursor: number, width: number, cap: number, prevTop = 0): ComposerLayout {
  const all = layoutRows(text, width);
  const cr = cursorRowOf(all, cursor);
  const capRows = Math.max(1, cap);
  let top = Math.min(prevTop, Math.max(0, all.length - capRows));
  if (cr < top) top = cr;
  if (cr >= top + capRows) top = cr - capRows + 1;
  const rows = all.slice(top, top + capRows);
  const row = all[cr]!;
  const col = COMPOSER_INDENT + stringCells(text.slice(row.start, Math.min(cursor, row.end)));
  return { rows, total: all.length, top, cursorRow: cr - top, cursorCol: col };
}

/** How many rows the typed text may use on a pane `paneRows` tall (the frame's other rows, a menu and some output must still fit). */
export function composerCap(paneRows: number | undefined): number {
  const rows = paneRows && paneRows > 0 ? paneRows : 24;
  return Math.max(3, Math.min(10, rows - 10));
}
