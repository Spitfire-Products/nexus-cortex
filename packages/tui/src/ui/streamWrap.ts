/**
 * Word wrap for text that arrives in pieces (fuzzycortex: the model's reasoning while it streams).
 *
 * The answer goes through the markdown renderer, which wraps at the window width; the reasoning block was written raw, so the terminal cut a
 * line in the middle of a word ("stream/ed"). This keeps the column across pieces, holds a trailing partial word until a space or a line break
 * arrives (or `flush()`), and breaks before a word that does not fit. A word longer than a whole row is cut at the row's end.
 */
import { stringCells } from './cellWidth.js';

export class StreamWrap {
  private col = 0;
  private word = '';
  private space = false;   // a space was read after the last word: written only if the next word fits on the same row (no trailing blanks)
  constructor(private readonly width: () => number) {}

  private room(): number { return Math.max(8, this.width() - 1); }

  private takeWord(out: string[]): void {
    if (!this.word) return;
    const w = stringCells(this.word);
    const gap = this.space && this.col > 0 ? 1 : 0;
    if (this.col > 0 && this.col + gap + w > this.room()) { out.push('\n'); this.col = 0; }
    else if (gap) { out.push(' '); this.col += 1; }
    this.space = false;
    out.push(this.word); this.col += w; this.word = '';
  }

  push(text: string): string {
    const out: string[] = [];
    for (const ch of text) {
      if (ch === '\n') { this.takeWord(out); out.push('\n'); this.col = 0; this.space = false; continue; }
      if (ch === ' ') { this.takeWord(out); if (this.col > 0) this.space = true; continue; }
      this.word += ch;
      if (stringCells(this.word) >= this.room()) {   // a word longer than a row
        if (this.col > 0) { out.push('\n'); this.col = 0; }
        this.space = false;
        out.push(this.word); this.col = stringCells(this.word); this.word = '';
        out.push('\n'); this.col = 0;
      }
    }
    return out.join('');
  }

  /** The held word (end of the block) and the column reset. */
  flush(): string {
    const out: string[] = [];
    this.takeWord(out);
    this.col = 0; this.space = false;
    return out.join('');
  }
}
