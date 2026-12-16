/**
 * The version THIS PROCESS started on, and the label both TUIs show for it.
 *
 * The installed package.json can change under a running TUI (`npm i -g`), so reading it at display time reports a version the process is not
 * running. This module captures the running version once, when it is first imported (process start), and shows the installed version only as
 * a note when it differs. The decision lives in core (commands/runningVersion.ts); this file only supplies the reader.
 */
import { createRunningVersionReporter, type RunningVersionReporter } from '@nexus-cortex/core';
import { getCurrentVersion } from '@nexus-cortex/cli/dist/lifecycle/version.js';

/** A launcher that captured the version before this module could load (neoncortex's first-paint line) leaves it here. */
export const RUNNING_VERSION_GLOBAL = Symbol.for('nexus-cortex.runningVersion');

function earlyCapture(): string | null {
  const v = (globalThis as Record<symbol, unknown>)[RUNNING_VERSION_GLOBAL];
  return typeof v === 'string' && v ? v : null;
}

export const runningVersion: RunningVersionReporter = createRunningVersionReporter(() => getCurrentVersion(), { running: earlyCapture() });
(globalThis as Record<symbol, unknown>)[RUNNING_VERSION_GLOBAL] ??= runningVersion.running;

/** `fresh` re-reads the installed version now (an explicit /about). "nexus-cortex 4.141.40", or "nexus-cortex 4.141.40 (installed 4.141.41 — restart to update)", or '' when unknown. */
export function runningVersionLabel(fresh = false): string {
  return runningVersion.label(fresh);
}
