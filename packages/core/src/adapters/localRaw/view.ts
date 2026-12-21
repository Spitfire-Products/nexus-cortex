/**
 * view - the history view rule that keeps prefixes stable for many turns.
 *
 * Dropping the oldest message every time the budget is exceeded changes the start of the prompt on
 * every turn once a chat is long, so nothing after the head can be reused. This rule drops old history
 * in ONE BLOCK instead, and then leaves the view alone until the budget is exceeded again:
 *
 *   - The view keeps records `firstKeptRecord .. end`. Before the budget is exceeded it keeps all.
 *   - When the kept history (plus `fixedChars`, the size of the head) exceeds `budgetChars`, the view
 *     advances to the OLDEST turn start for which the kept history is at most `targetFraction` of the
 *     budget (default 0.6). If no turn start gets it that low, it advances to the latest turn start
 *     (the newest turn is never cut), and if there is no later turn start it stays.
 *   - It cuts only at a record that starts a turn (`ChainPiece.startsTurn`) and never inside a record.
 *   - `epoch` counts the advances. It belongs in a cache key: a new epoch means a new prompt start.
 *
 * The rule is a pure function of (pieces, budget, options). It is defined as a replay over the record
 * list in order, so adding one record at the end either leaves `firstKeptRecord` unchanged or advances
 * it by whole records (a block); the earlier decisions never change. Pass the pieces of the FULL
 * history (not of an already cut view).
 *
 * Worked example: ten records of 100 characters, turns start at records 0, 2, 4, 6 and 8, budget 500,
 * target 300. Through record 4 the history is 500 characters: no change. Record 5 makes 600 > 500:
 * the oldest turn start that leaves at most 300 is record 4 (records 4 and 5 = 200; record 2 would
 * leave 400), so firstKeptRecord = 4, epoch 1. Records 6, 7, 8 bring it to 500: no change. Record 9
 * makes 600 > 500: turn start 6 would leave 400, turn start 8 leaves 200, so firstKeptRecord = 8,
 * epoch 2. Over ten records the start of the prompt moved twice, not five times.
 */
export interface ViewPiece {
  recordIndex: number;
  start: number;
  end: number;
  /** Treated as true when absent. */
  startsTurn?: boolean;
}

export interface BlockViewOptions {
  /** After an advance the kept history is at most this fraction of the budget (default 0.6). */
  targetFraction?: number;
  /** Characters outside the history that count against the budget (the head). Default 0. */
  fixedChars?: number;
}

export interface BlockView {
  firstKeptRecord: number;
  epoch: number;
}

export function blockView(pieces: ViewPiece[], budgetChars: number, opts: BlockViewOptions = {}): BlockView {
  const n = pieces.length;
  if (n === 0) return { firstKeptRecord: 0, epoch: 0 };
  const fraction = opts.targetFraction ?? 0.6;
  const fixed = opts.fixedChars ?? 0;
  const target = Math.floor(budgetChars * fraction);

  // prefix sums of piece sizes; sums[i] = chars of pieces[0..i-1]
  const sums = new Array<number>(n + 1);
  sums[0] = 0;
  for (let i = 0; i < n; i++) sums[i + 1] = sums[i]! + (pieces[i]!.end - pieces[i]!.start);
  // array indices of the records that start a turn, ascending
  const ts: number[] = [];
  for (let i = 0; i < n; i++) if (pieces[i]!.startsTurn !== false) ts.push(i);

  let first = 0;
  let epoch = 0;
  for (let j = 0; j < n; j++) {
    // kept history = records first..j
    if (fixed + sums[j + 1]! - sums[first]! <= budgetChars) continue;
    // candidates: turn starts c with first < c <= j; remaining chars = fixed + sums[j+1] - sums[c]
    let lo = lowerBound(ts, first + 1);          // first candidate index in ts
    let hi = upperBound(ts, j) - 1;              // last candidate index in ts
    if (lo > hi) continue;                       // no turn start to cut at: keep everything
    let best = hi;                               // fallback: the latest turn start
    let a = lo, b = hi;
    while (a <= b) {                             // smallest candidate with remaining <= target (remaining decreases with c)
      const mid = (a + b) >> 1;
      if (fixed + sums[j + 1]! - sums[ts[mid]!]! <= target) { best = mid; b = mid - 1; } else a = mid + 1;
    }
    first = ts[best]!;
    epoch++;
  }
  return { firstKeptRecord: pieces[first]!.recordIndex, epoch };
}

function lowerBound(a: number[], x: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m]! < x) lo = m + 1; else hi = m; }
  return lo;
}
function upperBound(a: number[], x: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m]! <= x) lo = m + 1; else hi = m; }
  return lo;
}
