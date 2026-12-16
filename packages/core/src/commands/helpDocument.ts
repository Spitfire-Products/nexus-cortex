/**
 * /help as a document (shared by every TUI that shows it in a scrollable overlay).
 *
 * One pure function turns the command registry and the key list (config/tuiKeyHelp.ts) into rows of a fixed width: every row is one terminal row,
 * long descriptions wrap at words with a hanging indent, so a window over the rows (`helpWindow`) is a reader that scrolls and never cuts a row.
 * The overlay only draws the window and moves it; what /help SAYS is decided here.
 *
 * @module commands/helpDocument
 */

import { slashCommandRegistry as defaultRegistry } from './SlashCommandRegistry.js';
import type { SlashCommandRegistry } from './SlashCommandRegistry.js';
import { keyHelpFor } from '../config/tuiKeyHelp.js';
import type { TuiSurface } from '../config/tuiKeymap.js';

export type HelpRowKind = 'title' | 'section' | 'command' | 'sub' | 'key' | 'text' | 'blank';

export interface HelpRow {
  kind: HelpRowKind;
  /** The row's text exactly as drawn (indent included, never longer than the width). */
  text: string;
  /** Where the styled lead ends (the command name, the key): the overlay colours text[0..lead). 0 = none. */
  lead?: number;
}

/** Wrap `text` at words into rows of at most `width` characters; a word longer than the row is cut. Never returns an empty list. */
export function wrapWords(text: string, width: number): string[] {
  const w = Math.max(8, width);
  const rows: string[] = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    let rest = word;
    while ([...rest].length > w) { if (cur) { rows.push(cur); cur = ''; } rows.push([...rest].slice(0, w).join('')); rest = [...rest].slice(w).join(''); }
    if (!cur) cur = rest;
    else if ([...(cur + ' ' + rest)].length <= w) cur += ' ' + rest;
    else { rows.push(cur); cur = rest; }
  }
  if (cur || rows.length === 0) rows.push(cur);
  return rows;
}

/** A "lead + description" entry as rows: the lead in a column, the description wrapped under itself. */
function entry(kind: HelpRowKind, lead: string, desc: string, width: number, indent: number, leadWidth: number): HelpRow[] {
  const col = indent + leadWidth;
  const rows = wrapWords(desc, Math.max(12, width - col - 1));
  return rows.map((r, i) => i === 0
    ? { kind, text: ' '.repeat(indent) + lead.padEnd(leadWidth) + r, lead: indent + lead.length }
    : { kind, text: ' '.repeat(col) + r });
}

export interface HelpDocumentOptions {
  surface?: TuiSurface;
  registry?: SlashCommandRegistry;
}

export function buildHelpDocument(width: number, opts: HelpDocumentOptions = {}): HelpRow[] {
  const registry = opts.registry ?? defaultRegistry;
  const surface = opts.surface ?? 'chalk';
  const out: HelpRow[] = [];
  const all = registry.getAllCommands();
  out.push({ kind: 'title', text: `CORTEX Help  (${all.length} commands)` });
  out.push({ kind: 'blank', text: '' });
  const byCat = new Map<string, typeof all>();
  for (const c of all) { const l = byCat.get(c.category) ?? []; l.push(c); byCat.set(c.category, l); }
  for (const cat of registry.getCategories()) {
    const cmds = byCat.get(cat.name);
    if (!cmds || !cmds.length) continue;
    out.push({ kind: 'section', text: `${cat.icon ? cat.icon + ' ' : ''}${cat.label}` });
    for (const c of cmds) {
      const lead = `/${c.name}${c.altName ? ` (/${c.altName})` : ''}`;
      out.push(...entry('command', lead, c.description, width, 2, Math.min(26, Math.max(12, Math.floor(width / 4)))));
      for (const s of c.subcommands ?? []) {
        out.push(...entry('sub', s.name + (s.altName ? ` (${s.altName})` : ''), s.description, width, 6, Math.min(22, Math.max(10, Math.floor(width / 5)))));
      }
    }
    out.push({ kind: 'blank', text: '' });
  }
  out.push({ kind: 'section', text: 'Keyboard Shortcuts' });
  for (const k of keyHelpFor(surface)) {
    if (k === null) { out.push({ kind: 'blank', text: '' }); continue; }
    out.push(...entry('key', k.key, k.desc, width, 2, 18));
  }
  return out.map((r) => ({ ...r, text: [...r.text].length > width ? [...r.text].slice(0, width).join('') : r.text }));
}

/** The rows from `top` that fit `height`; `top` is clamped so the window never runs past the end. */
export function helpWindow(rows: readonly HelpRow[], top: number, height: number): { top: number; rows: HelpRow[]; max: number } {
  const h = Math.max(1, height);
  const max = Math.max(0, rows.length - h);
  const t = Math.min(Math.max(0, top), max);
  return { top: t, rows: rows.slice(t, t + h), max };
}

/** What a key does to the window's first row (null: not a scroll key). `page` = visible rows. */
export function helpScrollTarget(key: string, top: number, page: number, total: number): number | null {
  const max = Math.max(0, total - page);
  const p = Math.max(1, page - 1);
  switch (key) {
    case 'up': return Math.max(0, top - 1);
    case 'down': return Math.min(max, top + 1);
    case 'pageup': return Math.max(0, top - p);
    case 'pagedown': case 'space': return Math.min(max, top + p);
    case 'home': return 0;
    case 'end': return max;
    default: return null;
  }
}
