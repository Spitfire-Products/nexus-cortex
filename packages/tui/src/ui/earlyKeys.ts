/**
 * Keys typed before fuzzycortex has a composer (the start-up takes seconds: the launcher, the module graph, the banner, the session).
 *
 * Until now they were echoed by the terminal into the banner (cooked mode) and read by a readline that nobody listens to, so
 * `/continue` + Return typed right after launch was lost. Two steps keep them:
 *   1. `holdKeysForTui` (the launcher, before anything is painted) puts the terminal in raw mode: no echo; the keys wait in the terminal's
 *      own input queue because nothing reads them yet.
 *   2. `startEarlyKeys` (the chat process, first thing) reads and keeps the raw bytes; the first composer calls `takeEarlyKeys` and replays
 *      them through its own key handler, exactly as if they were typed into it (so Return sends, a paste collapses, an arrow moves).
 * A Ctrl+C in this window quits (raw mode would swallow it).
 *
 * neoncortex has its own text-only capture (ink-ui/earlyInput.ts); this module is the chalk stack's.
 */

/** The longest run of raw bytes kept (a paste typed before the box exists is still kept, but not without end). */
export const EARLY_KEYS_MAX = 256 * 1024;

/** True when these launcher arguments start the interactive composer (no subcommand, no one-shot prompt, no `--help` / `--version`). */
export function isInteractiveTuiArgs(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--dev' || a === 'chat') continue;
    if (a === '--server') { if (/^https?:\/\//.test(args[i + 1] ?? '')) i++; continue; }
    return false;
  }
  return true;
}

let held = false;
let listener: ((d: Buffer | string) => void) | null = null;
let kept = '';

/** Raw mode on, nothing read: the terminal stops echoing and keeps the keys queued for whoever reads next. */
export function holdKeysForTui(args: readonly string[], stdin: NodeJS.ReadStream = process.stdin, stdout: NodeJS.WriteStream = process.stdout): boolean {
  // Not in server mode (the launcher waits there for a server, up to 30 s, with nobody reading: Ctrl+C would be dead) and not in dev mode
  if (held || !stdin.isTTY || !stdout.isTTY || !isInteractiveTuiArgs(args) || args.includes('--server') || args.includes('--dev')) return false;
  try { stdin.setRawMode(true); } catch { return false; }
  held = true;
  return true;
}

/** Give the terminal back (the launcher leaves without a composer, or the chat process has taken over). */
export function releaseHeldKeys(stdin: NodeJS.ReadStream = process.stdin): void {
  if (!held) return;
  held = false;
  try { stdin.setRawMode(false); } catch { /* closed */ }
}

/** Start keeping what is typed (raw bytes). Safe to call twice. Ctrl+C quits. */
export function startEarlyKeys(stdin: NodeJS.ReadStream = process.stdin, onQuit: () => void = () => process.exit(130)): boolean {
  if (listener || !stdin.isTTY) return false;
  try { stdin.setRawMode(true); } catch { return false; }
  listener = (d) => {
    const s = typeof d === 'string' ? d : d.toString('utf8');
    // ESC [ 200 ~ ... : a Ctrl+C byte inside a bracketed paste is text, not a quit
    const outsidePaste = s.replace(/\x1b\[200~[\s\S]*?(?:\x1b\[201~|$)/g, '');
    if (outsidePaste.includes('\x03')) { try { stdin.setRawMode(false); } catch { /* closing */ } onQuit(); return; }
    if (kept.length < EARLY_KEYS_MAX) kept += s;
  };
  stdin.on('data', listener);
  stdin.resume();
  return true;
}

/** Stop keeping and return the raw bytes typed so far ('' when nothing). Raw mode stays on: the composer owns it now. */
export function takeEarlyKeys(stdin: NodeJS.ReadStream = process.stdin): string {
  if (listener) { try { stdin.removeListener('data', listener); } catch { /* gone */ } listener = null; }
  const out = returnsForNewlines(kept);
  kept = '';
  return out;
}

/**
 * Keys typed while the terminal was still in its normal (cooked) mode - the first moments of the launch, before raw mode could be set - reach
 * us with Return already turned into a line feed (`\n`). Typed on purpose, Ctrl+J is far rarer than a Return typed too early, so outside a
 * bracketed paste every line feed in the early keys is replayed as Return.
 */
export function returnsForNewlines(raw: string): string {
  return raw.split(/(\x1b\[200~[\s\S]*?(?:\x1b\[201~|$))/).map((part, i) => (i % 2 === 1 ? part : part.replace(/\r?\n/g, '\r'))).join('');
}

/** True while the capture is running (the screen may not echo then). */
export function earlyKeysActive(): boolean { return listener !== null; }
