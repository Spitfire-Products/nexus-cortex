/**
 * "/" menu ranking (shared by every TUI): one function decides which commands match what was typed and in what order.
 *
 * Order: exact name, name starts with the text, alias starts with it, a word of the name starts with it (`session list` for `li`), the name
 * contains it, the letters appear in order, a word of the description starts with it (only from 2 letters). Top-level commands come before
 * their sub-commands at the same score; equal scores keep the registry order. Nothing matches -> an empty list (the menu says so).
 *
 * @module commands/slashRanking
 */

export interface SlashEntry {
  /** `/model` or `/session list` */
  fullPath: string;
  /** the command word (`model`, `session`) */
  name: string;
  /** the sub-command word, when this entry is one */
  sub?: string;
  altName?: string;
  description: string;
}

/** Score of one entry for a query without the leading slash; 0 = no match. */
export function scoreSlashEntry(query: string, e: SlashEntry): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const path = e.fullPath.replace(/^\//, '').toLowerCase();
  const name = (e.sub ? `${e.name} ${e.sub}` : e.name).toLowerCase();
  if (q.includes(' ')) return path.startsWith(q) ? 80 : 0;
  const own = (e.sub ?? e.name).toLowerCase();
  if (!e.sub && own === q) return 100;
  if (!e.sub && own.startsWith(q)) return 90;
  if (e.altName && !e.sub && e.altName.toLowerCase().startsWith(q)) return 85;
  if (e.sub && own.startsWith(q)) return 70;
  if (name.split(/[\s-]+/).some(w => w.startsWith(q))) return 65;
  if (own.includes(q)) return 60;
  let qi = 0;
  for (let i = 0; i < own.length && qi < q.length; i++) if (own[i] === q[qi]) qi++;
  if (qi === q.length && q.length >= 2) return 40;
  if (q.length >= 2 && e.description.toLowerCase().split(/[^a-z0-9]+/).some(w => w.startsWith(q))) return 20;
  return 0;
}

/** The entries that match `query` (with or without the leading `/`), best first. */
export function rankSlashEntries<T extends SlashEntry>(query: string, entries: readonly T[]): T[] {
  const q = query.replace(/^\//, '');
  const scored = entries.map((e, i) => ({ e, i, s: scoreSlashEntry(q, e) })).filter(x => x.s > 0);
  scored.sort((a, b) => b.s - a.s || (a.e.sub ? 1 : 0) - (b.e.sub ? 1 : 0) || a.i - b.i);
  return scored.map(x => x.e);
}

/** The row shown when nothing matches. */
export function noSlashMatchLine(query: string): string {
  const q = query.startsWith('/') ? query : `/${query}`;
  return `No commands match "${q}"`;
}

/** Cut `text` to `width` characters, ending with an ellipsis when it was cut (never a hard cut). */
export function ellipsize(text: string, width: number, cells: (s: string) => number = s => [...s].length): string {
  if (width <= 0) return '';
  if (cells(text) <= width) return text;
  let out = '';
  for (const ch of text) { if (cells(out + ch) > width - 1) break; out += ch; }
  return out.trimEnd() + '…';
}
