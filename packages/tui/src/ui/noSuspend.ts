/**
 * Ctrl+Z is UNDO in both TUIs (core undoHistory), never "suspend". While a composer owns the keyboard the terminal is in raw mode and the key
 * arrives as a byte for us. In the moments the terminal is in its normal mode (the first instants of a launch, a dialog that reads a line)
 * the terminal driver would turn the same key into SIGTSTP and stop the process, and the screen would be left half drawn. A listener for
 * the signal replaces the default action (stop), so the key does nothing there. Idempotent.
 */
let installed = false;
export function keepOutOfBackground(proc: NodeJS.Process = process): void {
  if (installed) return;
  installed = true;
  try { proc.on('SIGTSTP', () => { /* Ctrl+Z is undo here: never suspend */ }); } catch { /* a platform without the signal (Windows) */ }
}
