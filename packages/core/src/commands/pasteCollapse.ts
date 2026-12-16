/**
 * Long-paste collapse (shared by every TUI).
 *
 * A paste of more than PASTE_COLLAPSE_LINES lines or PASTE_COLLAPSE_CHARS characters is not put into the composer as it is (it would fill the
 * screen). The composer holds a placeholder such as `[Pasted text #1 +199 lines]`; the full text is kept here and put back when the message is
 * sent (`expandPastes`), so the model receives all of it. The placeholder behaves as ONE character in the line editor (`pasteAtoms`):
 * Backspace / Delete remove it whole, the cursor steps over it. One key, Ctrl+O, swaps a placeholder for its text and back (`toggleAt`);
 * when the composer holds no pasted block at all, that same key belongs to the document previews (`ctrlOTarget`): the rule is decided here, once,
 * for every TUI.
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

/** What Ctrl+O acts on, given what the composer holds. */
export type CtrlOTarget = 'expand-paste' | 'collapse-paste' | 'documents';

/** The words after "Ctrl+O" in a footer hint, for each target. */
export function ctrlOLabel(t: CtrlOTarget): string {
  return t === 'expand-paste' ? 'expand paste' : t === 'collapse-paste' ? 'collapse paste' : 'documents';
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

  /**
   * The reverse of `expandAt`: find a pasted block that sits in `text` in full (it was expanded earlier, or typed back identically) and
   * swap it for its placeholder again. The block nearest the cursor (the one that contains it, else the first) is the one; when blocks overlap
   * the longer wins. null when no stored block is in the text any more (it was edited).
   */
  collapseAt(text: string, cursor: number): { text: string; cursor: number } | null {
    const hits: Array<{ id: number; start: number; body: string }> = [];
    for (const [id, body] of this.items) {
      if (!body) continue;
      let from = 0;
      for (;;) {
        const at = text.indexOf(body, from);
        if (at === -1) break;
        hits.push({ id, start: at, body });
        from = at + body.length;
      }
    }
    if (!hits.length) return null;
    hits.sort((a, b) => b.body.length - a.body.length || a.start - b.start);
    const within = hits.find(h => cursor >= h.start && cursor <= h.start + h.body.length);
    const h = within ?? hits.slice().sort((a, b) => a.start - b.start)[0]!;
    const extra = (h.body.match(/\n/g) ?? []).length;
    const ph = `[Pasted text #${h.id} +${extra} line${extra === 1 ? '' : 's'}]`;
    const end = h.start + h.body.length;
    const next = text.slice(0, h.start) + ph + text.slice(end);
    const cur = cursor >= end ? cursor - (h.body.length - ph.length) : cursor > h.start ? h.start + ph.length : cursor;
    return { text: next, cursor: cur };
  }

  /** Is there a placeholder of this store in `text` (it can be expanded)? */
  hasPlaceholder(text: string): boolean {
    for (const m of text.matchAll(PLACEHOLDER)) if (this.items.has(Number(m[1]))) return true;
    return false;
  }

  /**
   * What Ctrl+O does when the composer holds `text`: a collapsed paste is expanded; else a pasted block that was expanded is collapsed again;
   * else the key is the document previews' (expand / collapse the file previews in the transcript).
   */
  ctrlOTarget(text: string): CtrlOTarget {
    if (this.hasPlaceholder(text)) return 'expand-paste';
    if (this.collapseAt(text, 0)) return 'collapse-paste';
    return 'documents';
  }

  /** Apply Ctrl+O to the composer: the new text and cursor, or null when the key is not for the paste (then it belongs to the documents). */
  toggleAt(text: string, cursor: number): { text: string; cursor: number; action: 'expanded' | 'collapsed' } | null {
    const t = this.ctrlOTarget(text);
    if (t === 'expand-paste') { const r = this.expandAt(text, cursor); return r ? { ...r, action: 'expanded' } : null; }
    if (t === 'collapse-paste') { const r = this.collapseAt(text, cursor); return r ? { ...r, action: 'collapsed' } : null; }
    return null;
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
