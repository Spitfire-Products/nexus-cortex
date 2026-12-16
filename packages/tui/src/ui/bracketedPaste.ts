/**
 * Bracketed paste mode switch for the raw prompts (fuzzycortex). While it is on, the terminal wraps a paste in ESC[200~ ... ESC[201~, so the
 * composer can tell a paste from typing (no line-by-line send). It is turned on while a composer reads keys and off again whenever something
 * else owns the keyboard (a picker, an overlay) and always on exit.
 */
import { BRACKETED_PASTE_ON, BRACKETED_PASTE_OFF } from '@nexus-cortex/core';

let on = false;
let exitHooked = false;

export function enableBracketedPaste(): void {
  if (on || !process.stdout.isTTY) return;
  on = true;
  process.stdout.write(BRACKETED_PASTE_ON);
  if (!exitHooked) {
    exitHooked = true;
    process.on('exit', () => { if (on) { try { process.stdout.write(BRACKETED_PASTE_OFF); } catch { /* terminal gone */ } } });
  }
}

export function disableBracketedPaste(): void {
  if (!on) return;
  on = false;
  try { process.stdout.write(BRACKETED_PASTE_OFF); } catch { /* terminal gone */ }
}

export function bracketedPasteIsOn(): boolean { return on; }
