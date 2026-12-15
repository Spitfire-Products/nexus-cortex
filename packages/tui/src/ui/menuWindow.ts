/**
 * Visible-window arithmetic for the slash-command list (shared by the line REPL's popup and the Ink app's dropdown).
 * Pure: no terminal access, so the layout rules are testable.
 */

/** Move a selection by `delta` with wrap-around. */
export function moveSelection(selected: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  return (((selected + delta) % total) + total) % total;
}

/**
 * First visible row for a list of `total` items shown `visible` at a time, keeping `selected` inside the window.
 * `offset` is the previous first row, so the window moves only when the selection leaves it (no jumping on every key).
 */
export function windowOffset(selected: number, offset: number, total: number, visible: number): number {
  if (total <= 0 || visible <= 0) return 0;
  const max = Math.max(0, total - visible);
  let next = Math.min(Math.max(0, offset), max);
  if (selected < next) next = selected;
  else if (selected >= next + visible) next = selected - visible + 1;
  return Math.min(Math.max(0, next), max);
}

/**
 * How many list rows fit: the pane must keep room for the input frame and the popup's own chrome (borders, header, hint line,
 * the two "more" rows), and never exceed `preferred`. Always at least 1.
 */
export function visibleRowsFor(paneRows: number, frameRows: number, chromeRows: number, preferred: number): number {
  const room = paneRows - frameRows - chromeRows - 1; // one spare row so the frame never has to scroll the pane to fit
  return Math.max(1, Math.min(preferred, room));
}
