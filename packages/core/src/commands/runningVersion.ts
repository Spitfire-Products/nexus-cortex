/**
 * Running vs installed version (shared by every TUI).
 *
 * A TUI that stays open while `npm i -g` replaces the files on disk keeps RUNNING the old code. Reading the version from disk at display
 * time therefore reports the NEW one and hides that a restart is due. The reporter captures the running version once, when it is created
 * (process start), and shows the on-disk version only as a note when the two differ. The reader is injected, so this module does no I/O.
 *
 * @module commands/runningVersion
 */

/** How long a disk read is reused (a header re-renders often; the file does not change that fast). */
const DISK_CACHE_MS = 10_000;

/**
 * The label for a running version: "nexus-cortex 4.141.40", or when the installed copy differs
 * "nexus-cortex 4.141.40 (installed 4.141.41 — restart to update)". '' when the running version is unknown.
 */
export function describeRunningVersion(running: string | null | undefined, installed: string | null | undefined): string {
  if (!running) return '';
  const base = `nexus-cortex ${running}`;
  return installed && installed !== running ? `${base} (installed ${installed} — restart to update)` : base;
}

export interface RunningVersionReporter {
  /** The version this process started on (null when it could not be read). */
  readonly running: string | null;
  /** The label to show now. The installed version is re-read at most every ~10 s, or on every call with `fresh` (an explicit /about). */
  label(fresh?: boolean): string;
  /** The installed version when it differs from the running one, else null. */
  installedIfDifferent(fresh?: boolean): string | null;
}

export interface RunningVersionOptions {
  /** Clock for the disk-read cache (tests). */
  nowMs?: () => number;
  /** A version captured earlier in the process (a launcher that cannot import this module yet). Default: read it now. */
  running?: string | null;
}

/**
 * Capture the running version NOW (call it once at process start) and keep reading the installed one through `readInstalled`.
 */
export function createRunningVersionReporter(
  readInstalled: () => string | null,
  options: RunningVersionOptions = {},
): RunningVersionReporter {
  const nowMs = options.nowMs ?? Date.now;
  const read = (): string | null => { try { return readInstalled() || null; } catch { return null; } };
  const onDisk = read();
  const running: string | null = options.running || onDisk;
  let cached: string | null = onDisk;
  let readAt = nowMs();
  const installed = (fresh = false): string | null => {
    const now = nowMs();
    if (fresh || now - readAt >= DISK_CACHE_MS) {
      readAt = now;
      cached = read() ?? cached; // a failed read keeps the last good one
    }
    return cached;
  };
  return {
    running,
    label: (fresh = false) => describeRunningVersion(running, installed(fresh)),
    installedIfDifferent: (fresh = false) => {
      const disk = installed(fresh);
      return running && disk && disk !== running ? disk : null;
    },
  };
}
