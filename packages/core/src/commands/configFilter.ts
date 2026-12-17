/**
 * /config filter (shared by every TUI): which settings are shown for what was typed, and in what order.
 *
 * Every word typed must appear in the setting's name, its variable name or its description (case-insensitive). Ranking, best first: the name
 * STARTS with what was typed; a word of the name starts with the first typed word; the name or the variable contains every word; only the
 * description matches. Equal ranks keep the menu's own order. An empty query returns the list unchanged.
 *
 * @module commands/configFilter
 */

export interface ConfigFilterItem {
  /** The variable name, e.g. `DEFAULT_MODEL_ID`. */
  key: string;
  displayName: string;
  description: string;
}

export function filterConfigItems<T extends ConfigFilterItem>(items: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return items.slice();
  const out: Array<{ it: T; rank: number; i: number }> = [];
  items.forEach((it, i) => {
    const name = (it.displayName || it.key).toLowerCase();
    const key = it.key.toLowerCase().replace(/_/g, ' ');
    const desc = (it.description || '').toLowerCase();
    if (!words.every((w) => name.includes(w) || key.includes(w) || desc.includes(w))) return;
    const q = words.join(' ');
    const rank = name.startsWith(q) ? 0
      : name.split(/[^a-z0-9]+/).some((x) => x.startsWith(words[0]!)) && words.every((w) => name.includes(w) || key.includes(w)) ? 1
      : words.every((w) => name.includes(w) || key.includes(w)) ? 2
      : 3;
    out.push({ it, rank, i });
  });
  out.sort((a, b) => a.rank - b.rank || a.i - b.i);
  return out.map((x) => x.it);
}
