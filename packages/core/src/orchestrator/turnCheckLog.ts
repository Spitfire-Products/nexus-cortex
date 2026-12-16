/**
 * turnCheckLog — the end-of-turn machinery, one muted line instead of a log dump (pure half + the one writer).
 *
 * The finish gate (EndTurn), its nudges and the judge ("EndTurnResolver") report their progress with console lines such as
 * `[EndTurnResolver] ACCEPT-WITH-GAP — finish accepted with a recorded gap (rejects 1/2, confidence high): PRIOR VETO ITEMS …`.
 * In a terminal session those lines landed in the transcript the person reads. They stay in full for headless runs, server logs and
 * when the debug switch is on (DEBUG=true / the TUIs' debug mode); in a terminal they become ONE muted line each:
 *
 *   turn check: accepted | accepted with a gap | sent back (1 of 2) | held for a second look | accepted without an attestation
 *
 * and the internal detail lines (spec tests, requirement ledger, investigation rounds, derivation) are not printed at all.
 * Display only: nothing here changes what the model receives or what is recorded.
 */

/** `undefined` = not a turn-check line (print as it is); `null` = internal detail (hide in a terminal); string = the muted summary. */
export function summarizeTurnCheckLog(text: string): string | null | undefined {
  const t = String(text ?? '').trim();
  if (!t) return undefined;

  // the judge
  if (t.startsWith('[EndTurnResolver]')) {
    const body = t.slice('[EndTurnResolver]'.length).trim();
    if (/finish accepted with a recorded gap/i.test(body)) return 'turn check: accepted with a gap';
    const veto = body.match(/^GAP\b[^]*?reject (\d+)\/(\d+)/i);
    if (veto) return `turn check: sent back (${veto[1]} of ${veto[2]})`;
    if (/^GAP\b/i.test(body)) return 'turn check: sent back';
    const ledger = body.match(/LEDGER-FAILED VETO[^]*?veto (\d+)\/(\d+)/i);
    if (ledger) return `turn check: sent back (${ledger[1]} of ${ledger[2]})`;
    if (/HOLD\b|CONFIRM\b/i.test(body)) return 'turn check: held for a second look';
    if (/MEETS\s+—\s+finish confirmed/i.test(body)) return 'turn check: accepted';
    if (/^(RETIRE|BLANK)\b/i.test(body)) return 'turn check: accepted without a verdict';
    return null; // spec tests, requirement ledger, investigation rounds, derivation, accept-gate detail
  }

  // the closing-message safety net (a loop that ended without text gets one tools-off request): engineering detail, not for the reader
  if (/^\[Orchestrator(?: Streaming)?\] R29a:/.test(t)) return null;

  // the announce-then-stop guard's own state line: a finish it sends back is one muted line; a let-through or a pass is internal detail
  const ann = t.match(/^\[Orchestrator\] announce_stop_guard fired=(true|false)\b/);
  if (ann) return ann[1] === 'true' ? 'turn check: sent back (promised work not done)' : null;

  // the other guards that send a finished turn back, and the retry lines of the empty-response nets
  if (/^\[Orchestrator\] Surrender guard:/.test(t)) return 'turn check: sent back (steps left undone)';
  if (/^\[Orchestrator\] Budget guard \(R151\):/.test(t)) return 'turn check: sent back (time remains)';
  if (/^\[Orchestrator(?: Streaming)?\] Inaction guard:/.test(t)) return 'turn check: sent back (no action yet)';
  if (/^\[Orchestrator Streaming\] HB-ENDTURN continue/.test(t)) return null;

  // the gate and its nudges
  const nudge = t.match(/^\[Orchestrator(?: Streaming)?\] EndTurn gate: [\w-]+ \(nudge (\d+)\/(\d+)/);
  if (nudge) return `turn check: sent back (${nudge[1]} of ${nudge[2]})`;
  if (/^\[Orchestrator(?: Streaming)?\] EndTurn gate FALLBACK-ACCEPT/.test(t)) return 'turn check: accepted without an attestation';
  if (/^\[Orchestrator\] Stage\d\w?: EndTurn rejected/.test(t)) return 'turn check: sent back';
  return undefined;
}

/** True when this process should print the full lines: not a terminal (server, headless, logs) or the debug switch is on. */
export function turnCheckVerbose(debug?: boolean): boolean {
  return !process.stdout.isTTY || debug === true || process.env.DEBUG === 'true';
}

/** The writer: full text when verbose, otherwise one muted line (or nothing for internal detail). */
export function logTurnCheck(text: string, level: 'warn' | 'log' = 'warn', debug?: boolean): void {
  if (!turnCheckVerbose(debug)) {
    const s = summarizeTurnCheckLog(text);
    if (s === null) return;
    if (typeof s === 'string') { console[level](`\x1b[2m  · ${s}\x1b[22m`); return; }
  }
  console[level](text);
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Internal log lines in a terminal
// ---------------------------------------------------------------------------------------------------------------------------------------

/**
 * Lines the harness prints for its own sake that a person at a terminal should not see on the first screen or in the transcript:
 * the artifact registry's first-run notice (`[INIT] Created new artifact registry at ...`, printed from a package this module does not own, and
 * printed even with DEBUG=false because that package only tests the variable for being set) and a failed optional auto-connect
 * (`[Orchestrator Phase 2.5] Failed to auto-connect nexus-browser: ...`; `/mcp status` shows the state).
 */
const INTERNAL_LINES: readonly RegExp[] = [
  /^\[INIT\]/,
  /^\[Orchestrator Phase 2\.5\] Failed to auto-connect /,
];

/** True when this line is internal detail (see INTERNAL_LINES). Only the text of the first argument is looked at. */
export function isInternalLogLine(text: unknown): boolean {
  const t = String(text ?? '').trim();
  return t !== '' && INTERNAL_LINES.some(re => re.test(t));
}

/** Debug switch as the TUIs read it: `DEBUG=true` (a value of `false` / `0` / empty is OFF). */
function debugOn(): boolean {
  const v = String(process.env.DEBUG ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}

/**
 * Hide the internal lines above from `console.log / info / warn / error` while this process owns a terminal. Full text with DEBUG=true or
 * when stdout is not a terminal (server, headless, logs). Returns the function that puts the original methods back. Call it AFTER Ink has
 * patched the console (Ink replaces the methods when it renders): it wraps whatever is installed at that moment.
 */
export function installInternalLogFilter(options: { isTty?: boolean; debug?: boolean } = {}): () => void {
  const tty = options.isTty ?? Boolean(process.stdout.isTTY);
  const debug = options.debug ?? debugOn();
  if (!tty || debug) return () => {};
  const names = ['log', 'info', 'warn', 'error'] as const;
  const originals = new Map<string, (...a: any[]) => void>();
  for (const n of names) {
    const orig = console[n].bind(console) as (...a: any[]) => void;
    originals.set(n, console[n] as any);
    (console as any)[n] = (...args: any[]) => { if (isInternalLogLine(args[0])) return; orig(...args); };
  }
  return () => { for (const n of names) (console as any)[n] = originals.get(n); };
}

/** Print an internal line: in full for headless / debug, nothing in a terminal (see INTERNAL_LINES for what counts). */
export function logInternal(text: string, level: 'warn' | 'log' | 'error' = 'log', debug?: boolean): void {
  if (!turnCheckVerbose(debug)) return;
  console[level](text);
}
