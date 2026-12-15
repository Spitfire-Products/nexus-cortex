/**
 * Terminal cells a character takes: 2 for CJK / fullwidth / emoji, 0 for combining marks and joiners, else 1. (No width package is a dependency
 * of this package; the same ranges the raw prompt in RawInput.ts uses, plus zero-width marks.)
 */
/** Characters with emoji presentation that terminals draw two cells wide although they sit below U+2E80. */
const EMOJI_WIDE = new Set<number>([
  0x231a, 0x231b, 0x23e9, 0x23ea, 0x23eb, 0x23ec, 0x23f0, 0x23f3, 0x25fd, 0x25fe, 0x2614, 0x2615, 0x267f, 0x2693, 0x26a1, 0x26aa, 0x26ab,
  0x26bd, 0x26be, 0x26c4, 0x26c5, 0x26ce, 0x26d4, 0x26ea, 0x26f2, 0x26f3, 0x26f5, 0x26fa, 0x26fd, 0x2705, 0x270a, 0x270b, 0x2728, 0x274c,
  0x274e, 0x2753, 0x2754, 0x2755, 0x2757, 0x2795, 0x2796, 0x2797, 0x27b0, 0x27bf, 0x2b1b, 0x2b1c, 0x2b50, 0x2b55,
]);

export function cellWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0;
  if ((code >= 0x300 && code <= 0x36f) || (code >= 0x200b && code <= 0x200f) || (code >= 0xfe00 && code <= 0xfe0f) || code === 0x2060 || code === 0xfeff) return 0;
  if (
    (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe10 && code <= 0xfe1f) || (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f680 && code <= 0x1f6ff) || (code >= 0x1f900 && code <= 0x1f9ff) || EMOJI_WIDE.has(code) || (code >= 0x20000 && code <= 0x3fffd)
  ) return 2;
  return 1;
}
export function stringCells(text: string): number {
  let n = 0;
  for (const ch of text) n += cellWidth(ch);
  return n;
}



/**
 * Cut `text` to at most `max` terminal cells. Escape sequences pass through (they take no cells), so colours survive the cut and a
 * reset is appended when anything was removed.
 */
export function truncateCells(text: string, max: number): string {
  if (max <= 0) return '';
  let out = '';
  let cells = 0;
  let cut = false;
  // eslint-disable-next-line no-control-regex
  const re = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|[^\x1b]|\x1b/gu;
  for (const m of text.matchAll(re)) {
    const tok = m[0];
    if (tok.length > 1 && tok.startsWith('\x1b')) { out += tok; continue; }
    const cw = cellWidth(tok);
    if (cells + cw > max) { cut = true; break; }
    out += tok; cells += cw;
  }
  return cut ? out + '\x1b[0m' : out;
}

/** Cut plain text (no escape sequences) to at most `max` cells, ending in an ellipsis when something was removed. */
export function clipCells(text: string, max: number): string {
  if (max <= 0) return '';
  if (stringCells(text) <= max) return text;
  let out = '';
  let cells = 0;
  for (const ch of text) {
    const cw = cellWidth(ch);
    if (cells + cw > max - 1) break;
    out += ch; cells += cw;
  }
  return out + '…';
}
