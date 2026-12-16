/**
 * /model picker list (shared by every TUI): which models are shown for what was typed.
 *
 * - Cards that are not meant to be chosen (retired aliases, expired betas, preview "dark" variants, transport twins) are hidden; the model in
 *   use is always kept so the picker can show where you are.
 * - Typing filters: every word typed must appear in the name, id or provider; names that START with the text come first.
 *
 * @module commands/modelFilter
 */
import type { ModelDisplayInfo } from '../ui/types.js';

/** Same rule as the setup wizard's `isOfferable` (config/setupPlan.ts), on the fields the picker has. */
export function isPickable(m: Pick<ModelDisplayInfo, 'id' | 'displayName'>): boolean {
  const n = (m.displayName || '').toLowerCase();
  if (n.includes('retired') || n.includes('expires') || n.includes('(beta') || n.includes('dark')) return false;
  if (/-(responses|chat)$/.test(m.id) && n.includes('via')) return false;
  return true;
}

export function filterModels<T extends Pick<ModelDisplayInfo, 'id' | 'displayName' | 'provider'>>(models: readonly T[], query: string, currentModelId?: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const out: Array<{ m: T; rank: number; i: number }> = [];
  models.forEach((m, i) => {
    if (!isPickable(m) && m.id !== currentModelId) return;
    const name = (m.displayName || m.id).toLowerCase();
    const hay = `${name} ${m.id.toLowerCase()} ${String(m.provider || '').toLowerCase()}`;
    if (!words.every(w => hay.includes(w))) return;
    const rank = words.length === 0 ? 0 : words.every(w => name.startsWith(w) || name.split(/[\s(]+/).some(x => x.startsWith(w))) ? (name.startsWith(words[0]!) ? 0 : 1) : 2;
    out.push({ m, rank, i });
  });
  out.sort((a, b) => a.rank - b.rank || a.i - b.i);
  return out.map(x => x.m);
}
