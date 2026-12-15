/**
 * Synchronized output (DEC private mode 2026): a terminal that knows the mode holds the screen while a frame is written and paints it
 * once, so a redraw that moves the cursor and rewrites many rows cannot show a half-drawn state. A terminal that does not know the
 * mode ignores the two sequences. Never emitted when stdout is not a terminal. Every wrapped write is self-contained (begin + frame
 * + end), so nothing can leave the mode open after a crash.
 */
const BEGIN = '\x1b[?2026h';
const END = '\x1b[?2026l';

export function syncFrame(frame: string, isTTY: boolean = Boolean(process.stdout.isTTY)): string {
  if (!isTTY || frame.length === 0) return frame;
  return BEGIN + frame + END;
}

/** Wrap every write to `stream` (Ink's frame writes) in the markers. Returns an uninstall function. */
export function installSyncOutput(stream: NodeJS.WriteStream = process.stdout): () => void {
  if (!stream.isTTY) return () => {};
  const original = stream.write;
  stream.write = ((chunk: any, enc?: any, cb?: any): boolean => {
    if (typeof chunk === 'string' && chunk.length > 0 && !chunk.includes(BEGIN)) {
      return original.call(stream, BEGIN + chunk + END, enc, cb);
    }
    return original.call(stream, chunk, enc, cb);
  }) as typeof stream.write;
  return () => { stream.write = original; };
}
