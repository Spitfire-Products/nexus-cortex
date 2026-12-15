/**
 * Keys typed before the input box exists.
 *
 * The start-up takes a moment (modules load, the orchestrator connects). The terminal would echo what is typed into the middle of the
 * start-up screen, and once Ink is up nothing listens for text until the input box mounts, so it was thrown away. `startEarlyInput` puts
 * the terminal in raw mode (no echo) at once and keeps the printable text; `takeEarlyInput` hands it to the input box. A Ctrl+C in this
 * window quits (raw mode would otherwise swallow it).
 */
let captured = '';
let listener: ((d: Buffer | string) => void) | null = null;

/** Fold raw terminal data into the text typed so far: printable characters in, Backspace removes one, escape sequences and Enter are ignored. */
export function foldEarlyKeys(text: string, data: string): string {
  let out = text;
  // eslint-disable-next-line no-control-regex
  const cleaned = data.replace(/\x1b\[[0-9;?]*[A-Za-z~]|\x1b[O\]][^\x07\x1b]*[A-Za-z\x07]?|\x1b./g, '');
  for (const ch of cleaned) {
    if (ch === '\x7f' || ch === '\b') out = Array.from(out).slice(0, -1).join('');
    else if (ch >= ' ' && ch !== '\x7f') out += ch;
  }
  return out;
}

export function startEarlyInput(stdin: NodeJS.ReadStream = process.stdin, onQuit: () => void = () => process.exit(130)): void {
  if (listener || !stdin.isTTY) return;
  try { stdin.setRawMode(true); } catch { return; }
  listener = (d) => {
    const s = d.toString();
    if (s.includes('\x03')) { try { stdin.setRawMode(false); } catch { /* closing */ } onQuit(); return; }
    captured = foldEarlyKeys(captured, s);
  };
  stdin.on('data', listener);
  stdin.resume();
}

/** Stop listening (raw mode stays on: Ink takes it over) and return what was typed. */
export function takeEarlyInput(stdin: NodeJS.ReadStream = process.stdin): string {
  if (listener) { try { stdin.removeListener('data', listener); } catch { /* gone */ } listener = null; }
  const text = captured;
  captured = '';
  return text;
}
