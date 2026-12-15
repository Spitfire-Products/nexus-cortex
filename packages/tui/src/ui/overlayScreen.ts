/**
 * Full-screen overlays (the config menu, model picker, theme picker, secrets / sign-ins dialogs, command palette) run on the terminal's
 * ALTERNATE screen. When one closes the terminal puts the normal screen back exactly as it was: nothing the overlay drew can be left
 * behind, however much taller than the pane it was, and the prompt's scrollback is never wiped by the overlay's own full redraws.
 * Not a terminal (a pipe, TERM=dumb): the overlay just runs on the normal screen as before.
 */
import { syncFrame } from './syncOutput.js';

const ENTER = '\x1b[?1049h\x1b[2J\x1b[H';
const LEAVE = '\x1b[?1049l';

let active = 0;
let exitHookInstalled = false;

function usable(): boolean {
  return Boolean(process.stdout.isTTY) && process.env.TERM !== 'dumb';
}

export async function inOverlayScreen<T>(run: () => Promise<T>): Promise<T> {
  if (!usable()) return run();
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // a crash or process.exit inside an overlay must not leave the user on the alternate screen
    process.on('exit', () => { if (active > 0) { try { process.stdout.write(LEAVE); } catch { /* closing */ } } });
  }
  active++;
  process.stdout.write(syncFrame(ENTER));
  try {
    return await run();
  } finally {
    active--;
    process.stdout.write(syncFrame(LEAVE));
  }
}
