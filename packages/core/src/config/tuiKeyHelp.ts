/**
 * The key list of /help, decided once for every TUI (fuzzycortex, neoncortex, the Ink chat).
 *
 * Before this table each TUI kept its own list in its own words (three of them disagreed: Ctrl+C "Exit" vs "clear the line, twice to quit",
 * Esc "clear input" vs "twice to clear"). The footers stay in `tuiKeymap.ts`; this is the long form, with the facts that depend on the
 * TERMINAL rather than on us:
 *   - Ctrl+J is THE new-line key: every terminal sends it as a distinct key. Shift+Enter works only where the terminal sends something other
 *     than a plain Return for it (Terminal.app and a default iTerm2 profile do not: the line is SENT).
 *   - Alt+B / Alt+F and Alt+Backspace need the terminal to send Option as Escape ("Use Option as Meta" in Terminal.app, "Left Option key:
 *     Esc+" in iTerm2); otherwise Option types a character. Ctrl+Left / Ctrl+Right need no setting.
 *   - Home / End: Terminal.app keeps them for its own scrollback and never sends them to the program; Ctrl+A / Ctrl+E always work.
 *
 * Pure data + one renderer; no terminal detection.
 *
 * @module config/tuiKeyHelp
 */

import type { TuiSurface } from './tuiKeymap.js';

export interface KeyHelpRow {
  key: string;
  desc: string;
  /** Only these surfaces show the row (default: all). 'chalk' = fuzzycortex, 'ink-app' = neoncortex, 'ink-chat' = the small Ink chat. */
  surfaces?: TuiSurface[];
}

/** A `null` entry is a blank separator row between groups. */
export type KeyHelpEntry = KeyHelpRow | null;

export const KEY_HELP: ReadonlyArray<KeyHelpEntry> = [
  { key: 'Enter', desc: 'Send message / run command' },
  { key: 'Ctrl+J', desc: 'New line (also Alt+Enter, or a backslash before Enter). Shift+Enter only where your terminal sends it: Terminal.app and a default iTerm2 profile send a plain Return, which sends the line' },
  { key: 'Ctrl+C', desc: 'Clear the line; on an empty line press it twice to quit (mid-turn: interrupt)' },
  { key: 'Ctrl+D', desc: 'Delete forward; on an empty line press it twice to quit' },
  { key: 'Esc', desc: 'Interrupt a running turn / close a menu; with text, press twice to clear' },
  { key: 'Ctrl+L', desc: 'Clear the screen and redraw the conversation and the box', surfaces: ['chalk', 'ink-app'] },
  null,
  { key: '←/→', desc: 'Move cursor left / right' },
  { key: '↑/↓', desc: 'Menu / history / lines of a multi-line text' },
  { key: 'Ctrl+R', desc: 'Search the prompts you sent, as you type (Ctrl+R again: the next older match; Enter puts the match in the box without sending; Esc puts back what you had). Kept across restarts in prompt-history.jsonl under the cortex home; CORTEX_TUI_HISTORY=off turns the file off' },
  { key: 'Ctrl+←/→', desc: 'Jump through words (also Alt+←/→ and Alt+B / Alt+F: in Terminal.app turn on "Use Option as Meta key", in iTerm2 set Left Option key to "Esc+")' },
  { key: 'Alt+↑/↓', desc: 'Jump 5 lines up / down' },
  { key: 'Ctrl+W', desc: 'Delete previous word (Alt+Backspace the same, with the Option setting above)' },
  null,
  { key: 'Ctrl+A / Ctrl+E', desc: 'Move to start / end of the line (Home / End too, but Terminal.app keeps those two for scrolling and never sends them)' },
  { key: 'Ctrl+K', desc: 'Delete to end of line' },
  { key: 'Ctrl+U', desc: 'Delete to start of line' },
  { key: 'Ctrl+Y', desc: 'Put back what Ctrl+U / K / W deleted' },
  { key: 'Ctrl+Z', desc: 'Undo the last edit (typing goes back a word at a time; a paste, a delete or kill, a history recall, a clear are one step each; never suspends)', surfaces: ['chalk', 'ink-app'] },
  { key: 'Alt+Z', desc: 'Redo (also Ctrl+Shift+Z where your terminal sends it apart from Ctrl+Z; Alt needs the Option setting above, without it a Mac types Ω for Option+Z and that Ω is redo while there is something to redo)', surfaces: ['chalk', 'ink-app'] },
  { key: 'Paste', desc: 'More than 10 lines becomes [Pasted text #n +N lines] and is sent in full' },
  { key: 'Ctrl+O', desc: 'Expand a collapsed paste in the box (again: collapse it); with no pasted block in the box: expand / collapse the document previews' },
  null,
  { key: 'Tab', desc: 'Accept autocomplete / toggle thinking' },
  { key: 'Shift+Tab', desc: 'Toggle auto-approve' },
  { key: '/', desc: 'Open the slash command menu' },
];

/** The rows one surface shows, separators kept (none at the start or the end, never two in a row). */
export function keyHelpFor(surface: TuiSurface): KeyHelpEntry[] {
  const out: KeyHelpEntry[] = [];
  for (const e of KEY_HELP) {
    if (e === null) { if (out.length && out[out.length - 1] !== null) out.push(null); continue; }
    if (e.surfaces && !e.surfaces.includes(surface)) continue;
    out.push(e);
  }
  while (out.length && out[out.length - 1] === null) out.pop();
  return out;
}
