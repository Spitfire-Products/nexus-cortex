/**
 * Long-paste collapse (shared by every TUI).
 *
 * A paste of more than PASTE_COLLAPSE_LINES lines or PASTE_COLLAPSE_CHARS characters is not put into the composer as it is (it would fill the
 * screen). The composer holds a placeholder such as `[Pasted text #1 +199 lines]`; the full text is kept here and put back when the message is
 * sent (`expandPastes`), so the model receives all of it. The placeholder behaves as ONE character in the line editor (`pasteAtoms`):
 * Backspace / Delete remove it whole, the cursor steps over it; `expandPasteAt` swaps one placeholder for its text on request.
 *
 * @module commands/pasteCollapse
 */

export const PASTE_COLLAPSE_LINES = 10;
export const PASTE_COLLAPSE_CHARS = 2000;

const PLACEHOLDER = /\[Pasted text #(\d+) \+(\d+) lines?\]/g;

/** True when this paste is long enough to collapse. */
export function shouldCollapsePaste(text: string): boolean {
  if (text.length > PASTE_COLLAPSE_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines > PASTE_COLLAPSE_LINES;
}

/** The pasted blocks of one composer (one per message in progress). */
export class PasteStore {
  private items = new Map<number, string>();
  private next = 1;

  /** Remember a paste; returns the placeholder to put in the composer. `+N lines` counts the line breaks, as Claude Code does. */
  add(text: string): string {
    const id = this.next++;
    const body = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    this.items.set(id, body);
    const extra = (body.match(/\n/g) ?? []).length;
    return `[Pasted text #${id} +${extra} line${extra === 1 ? '' : 's'}]`;
  }

  /** Put every known placeholder in `text` back as the pasted text (the message that is sent). Unknown ones stay as typed. */
  expand(text: string): string {
    return text.replace(PLACEHOLDER, (m, id) => this.items.get(Number(id)) ?? m);
  }

  /** Swap the placeholder that ends at or contains `cursor` (or the first one when none does) for its text; null when there is none. */
  expandAt(text: string, cursor: number): { text: string; cursor: number } | null {
    const hits = [...text.matchAll(PLACEHOLDER)].filter(m => this.items.has(Number(m[1])));
    if (!hits.length) return null;
    const m = hits.find(h => cursor >= h.index! && cursor <= h.index! + h[0].length) ?? hits[0]!;
    const body = this.items.get(Number(m[1]))!;
    const start = m.index!;
    return { text: text.slice(0, start) + body + text.slice(start + m[0].length), cursor: start + body.length };
  }

  /** Forget everything (the message was sent or the box was cleared). */
  clear(): void { this.items.clear(); this.next = 1; }

  get size(): number { return this.items.size; }
}

/** Ranges of the placeholders in `text` (for the line editor's `atoms` option). */
export function pasteAtoms(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of text.matchAll(PLACEHOLDER)) out.push([m.index!, m.index! + m[0].length]);
  return out;
}
