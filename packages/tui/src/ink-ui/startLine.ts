/**
 * The plain "starting…" line neoncortex paints before any heavy import (first paint in < 150 ms).
 *
 * It is written WITHOUT a trailing newline so the cursor stays on its row, and cleared with `START_LINE_CLEAR` just before Ink draws its
 * first frame (or anything else is printed). Ink then paints its own start-up state (one spinner row) on that same row, so the plain line
 * never stays above the banner. A pipe or a non-terminal gets no clear sequence (and no line at all: nothing to erase there).
 */
export const START_LINE_CLEAR = '\r\x1b[2K';

/** The dim one-line text, no newline. `label` is the running version label ('' when unknown). */
export function startLineText(label: string): string {
  return `\x1b[2m CORTEX${label ? ` · ${label}` : ''} — starting…\x1b[0m`;
}

export interface StartLineOutput {
  isTTY?: boolean;
  write(chunk: string): unknown;
}

/** Paint the line and return the function that clears it (idempotent; a no-op when the line was not painted). */
export function paintStartLine(label: string, out: StartLineOutput = process.stdout): () => void {
  if (!out.isTTY) return () => {};
  out.write(startLineText(label));
  let cleared = false;
  return () => {
    if (cleared) return;
    cleared = true;
    out.write(START_LINE_CLEAR);
  };
}
