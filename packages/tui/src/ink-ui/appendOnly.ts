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

/** Ids of the items a <Static> has already put on the terminal, and the <Static> key they were printed under. */
export interface PrintedLedger { key: string; ids: ReadonlySet<string> }

/**
 * How many leading items are already on the terminal. A <Static> that is mounted again prints every item it is given: it is unmounted
 * whenever the app swaps the main screen for a full-screen view (/help, /config) and mounted again when that view closes, which printed
 * the whole transcript a second time. The new mount is given only the items after this prefix. A different key means the transcript is
 * meant to be printed again (a document was expanded), so nothing counts as printed.
 */
export function printedPrefixLength<T extends { id: string }>(items: readonly T[], ledger: PrintedLedger | null, key: string): number {
  if (!ledger || ledger.key !== key) return 0;
  let n = 0;
  while (n < items.length && ledger.ids.has(items[n]!.id)) n++;
  return n;
}
