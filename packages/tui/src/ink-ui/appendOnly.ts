/**
 * Ink's <Static> prints `items.slice(printedCount)`: it only works when the list grows at its END. The app's history is the orchestrator
 * messages merged with UI-only lines and SORTED BY TIMESTAMP, so a message that arrives late with an older timestamp (a turn's own messages
 * land after the "Interrupted" line typed during it) is inserted in the MIDDLE; the count then points at an item already printed, which is
 * printed a second time, and the inserted one is skipped. This keeps a stable, append-only order: items that were already listed keep their
 * place (updated in place when their content changed), items that are new go to the end, items that are gone are dropped.
 */
export function mergeAppendOnly<T extends { id: string }>(previous: readonly T[], next: readonly T[]): T[] {
  const nextById = new Map(next.map((item) => [item.id, item] as const));
  const kept: T[] = [];
  const seen = new Set<string>();
  for (const item of previous) {
    const current = nextById.get(item.id);
    if (current !== undefined) { kept.push(current); seen.add(item.id); }
  }
  for (const item of next) if (!seen.has(item.id)) kept.push(item);
  return kept;
}
