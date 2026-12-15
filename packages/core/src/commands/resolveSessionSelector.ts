/**
 * Which stored session does `/resume <selector>` mean? Shared by both TUIs so a typed id behaves exactly like picking from `/continue`.
 * A full id wins; otherwise a prefix (case-insensitive) that matches ONE session; an unknown or ambiguous selector is reported with the
 * candidates so the TUI can say so plainly instead of doing nothing.
 */
export type SessionSelection =
  | { kind: 'ok'; id: string }
  | { kind: 'ambiguous'; candidates: string[] }
  | { kind: 'none' };

export function resolveSessionSelector(selector: string, ids: readonly string[]): SessionSelection {
  const sel = selector.trim().toLowerCase();
  if (!sel) return { kind: 'none' };
  const exact = ids.find((i) => i.toLowerCase() === sel);
  if (exact) return { kind: 'ok', id: exact };
  const matches = ids.filter((i) => i.toLowerCase().startsWith(sel));
  if (matches.length === 1) return { kind: 'ok', id: matches[0]! };
  if (matches.length > 1) return { kind: 'ambiguous', candidates: [...matches] };
  return { kind: 'none' };
}
