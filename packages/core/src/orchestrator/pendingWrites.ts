/**
 * The file writes one orchestrator started and did not await (event rows, the two meta files, the session title), so that `cleanup()` can wait for
 * them, for a bounded time. After the drain the set is CLOSED: the writers ask `closed` and start nothing new.
 */

/** How long `cleanup()` waits for pending writes before it returns anyway. */
export const CLEANUP_DRAIN_MS = 2000;

export class PendingWrites {
  private readonly pending = new Set<Promise<unknown>>();
  private drained = false;

  /** True once a drain has ended: start no new write. */
  get closed(): boolean { return this.drained; }

  /** Hold `write` until it settles. Returns the same promise, so the caller's own error handling is unchanged. */
  track<T>(write: Promise<T>): Promise<T> {
    this.pending.add(write);
    const settled = (): void => { this.pending.delete(write); };
    write.then(settled, settled);
    return write;
  }

  /**
   * Wait until nothing is pending (writes added while waiting are waited for too) or `boundMs` passed, then close. Cancels nothing.
   * @returns how many writes were still pending (0 = all settled).
   */
  async drain(boundMs: number): Promise<number> {
    if (this.pending.size > 0) {
      let passed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // The timer holds the process until the drain ends (without it, a process with nothing else alive would exit inside this await and the
      // caller's next lines would never run); it is cleared as soon as the drain ends, so it keeps no process alive afterwards.
      const bound = new Promise<void>((resolve) => { timer = setTimeout(() => { passed = true; resolve(); }, boundMs); });
      while (this.pending.size > 0 && !passed) await Promise.race([Promise.allSettled([...this.pending]), bound]);
      clearTimeout(timer);
    }
    this.drained = true;
    return this.pending.size;
  }
}
