/**
 * The composer's line editor (shared by every TUI): text + cursor + key -> text + cursor.
 *
 * Both composers (fuzzycortex, neoncortex) hand every key to `applyEditKey`; neither keeps its own table of editing keys. The text may
 * hold several lines (a newline is `\n`). The cursor is an index into the text (UTF-16 units, never inside a surrogate pair). The kill
 * ring holds the last text removed by Ctrl+U / Ctrl+K / Ctrl+W / Alt+D (Ctrl+Y puts it back).
 *
 * Keys it handles (`handled: true`); everything else is left to the app (Enter, Tab, Esc, Ctrl+C, Ctrl+L, menus, history):
 *   Left / Ctrl+B, Right / Ctrl+F            one character (a pasted-text placeholder counts as one)
 *   Ctrl+Left, Alt+Left, Alt+B               start of the word on the left
 *   Ctrl+Right, Alt+Right, Alt+F             end of the word on the right
 *   Home / Ctrl+A, End / Ctrl+E              start / end of the current line
 *   Up, Down                                 one line up / down, same column; on the first line Up goes to the very start, on the last line
 *                                            Down to the very end; `handled: false` when already there (the app then walks the history)
 *   Backspace, Delete / Ctrl+D (with text)   one character (a placeholder is removed whole)
 *   Ctrl+W, Alt+Backspace                    the word on the left
 *   Alt+D, Alt+Delete, Ctrl+Delete           the word on the right
 *   Ctrl+U                                   from the start of the line to the cursor (at the start of a line: the line break before it)
 *   Ctrl+K                                   from the cursor to the end of the line (at the end of a line: the line break after it)
 *   Ctrl+Y                                   put the last killed text back
 *   Ctrl+J, Alt+Enter, Shift+Enter           a line break
 *   text                                     inserted at the cursor
 *
 * @module commands/lineEditor
 */

import type { InputEvent, KeyEvent } from './keyTokenizer.js';

export interface EditState {
  text: string;
  cursor: number;
  /** The last text removed by a kill key (Ctrl+Y inserts it). Optional: absent = empty. */
  kill?: string;
}

export interface EditOptions {
  /**
   * Ranges `[start, end)` of the text that behave as ONE character (pasted-text placeholders): the cursor never stops inside one and
   * Backspace / Delete remove it whole.
   */
  atoms?: (text: string) => ReadonlyArray<readonly [number, number]>;
}

export interface EditResult {
  state: EditState;
  /** false: this key is not an editing key (or cannot move any further): the app decides (history, menu, send, ...) */
  handled: boolean;
}

const WORD = /[\p{L}\p{N}_]/u;
const isWord = (ch: string | undefined): boolean => ch !== undefined && WORD.test(ch);

function isHigh(c: number) { return c >= 0xd800 && c <= 0xdbff; }
function isLow(c: number) { return c >= 0xdc00 && c <= 0xdfff; }

function atomAt(text: string, pos: number, opts: EditOptions | undefined): readonly [number, number] | null {
  if (!opts?.atoms) return null;
  for (const a of opts.atoms(text)) if (pos > a[0] && pos < a[1]) return a;
  return null;
}
function atomEndingAt(text: string, pos: number, opts: EditOptions | undefined): readonly [number, number] | null {
  if (!opts?.atoms) return null;
  for (const a of opts.atoms(text)) if (a[1] === pos) return a;
  return null;
}
function atomStartingAt(text: string, pos: number, opts: EditOptions | undefined): readonly [number, number] | null {
  if (!opts?.atoms) return null;
  for (const a of opts.atoms(text)) if (a[0] === pos) return a;
  return null;
}

export function prevIndex(text: string, pos: number, opts?: EditOptions): number {
  if (pos <= 0) return 0;
  const a = atomEndingAt(text, pos, opts) ?? atomAt(text, pos, opts);
  if (a) return a[0];
  return isLow(text.charCodeAt(pos - 1)) && pos >= 2 && isHigh(text.charCodeAt(pos - 2)) ? pos - 2 : pos - 1;
}
export function nextIndex(text: string, pos: number, opts?: EditOptions): number {
  if (pos >= text.length) return text.length;
  const a = atomStartingAt(text, pos, opts) ?? atomAt(text, pos, opts);
  if (a) return a[1];
  return isHigh(text.charCodeAt(pos)) && pos + 1 < text.length && isLow(text.charCodeAt(pos + 1)) ? pos + 2 : pos + 1;
}

function lineStart(text: string, pos: number): number { return text.lastIndexOf('\n', pos - 1) + 1; }
function lineEnd(text: string, pos: number): number { const i = text.indexOf('\n', pos); return i === -1 ? text.length : i; }

/** Start of the word on the left of `pos` (skips anything that is not a word character, then the word). */
export function wordLeft(text: string, pos: number): number {
  let i = pos;
  while (i > 0 && !isWord(text[i - 1])) i--;
  while (i > 0 && isWord(text[i - 1])) i--;
  return i;
}
/** End of the word on the right of `pos` (skips anything that is not a word character, then the word). */
export function wordRight(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && !isWord(text[i])) i++;
  while (i < text.length && isWord(text[i])) i++;
  return i;
}

function setCursor(s: EditState, cursor: number): EditState {
  return { ...s, cursor: Math.max(0, Math.min(s.text.length, cursor)) };
}
function remove(s: EditState, from: number, to: number, kill: boolean): EditState {
  if (to <= from) return s;
  const removed = s.text.slice(from, to);
  return { text: s.text.slice(0, from) + s.text.slice(to), cursor: from, kill: kill ? removed : s.kill };
}

/** Insert text at the cursor (line endings normalised to `\n`). */
export function insertAt(state: EditState, text: string): EditState {
  const t = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return { ...state, text: state.text.slice(0, state.cursor) + t + state.text.slice(state.cursor), cursor: state.cursor + t.length };
}

/** Column (in code points) of `pos` within its line. */
function columnOf(text: string, pos: number): number { return [...text.slice(lineStart(text, pos), pos)].length; }
function posAtColumn(text: string, start: number, col: number): number {
  const end = lineEnd(text, start);
  let p = start; let c = 0;
  while (p < end && c < col) { p = nextIndex(text, p); c++; }
  return Math.min(p, end);
}

/**
 * Move one line up / down keeping the column. `moved: false` means the cursor is already on the first (Up) / last (Down) line AND at the
 * very start / end, so the app should treat the key as "history". On the first line Up first goes to the start of the text; on the last
 * line Down first goes to the end (so a long single line is not skipped over).
 */
export function moveVertical(state: EditState, dir: 'up' | 'down'): { state: EditState; moved: boolean } {
  const { text, cursor } = state;
  if (dir === 'up') {
    const ls = lineStart(text, cursor);
    if (ls === 0) return cursor > 0 ? { state: setCursor(state, 0), moved: true } : { state, moved: false };
    const col = columnOf(text, cursor);
    const prevStart = lineStart(text, ls - 1);
    return { state: setCursor(state, posAtColumn(text, prevStart, col)), moved: true };
  }
  const le = lineEnd(text, cursor);
  if (le >= text.length) return cursor < text.length ? { state: setCursor(state, text.length), moved: true } : { state, moved: false };
  const col = columnOf(text, cursor);
  return { state: setCursor(state, posAtColumn(text, le + 1, col)), moved: true };
}

/** Apply one input event. Text and paste events insert; key events follow the table above. */
export function applyEditKey(state: EditState, ev: InputEvent, opts?: EditOptions): EditResult {
  if (ev.kind === 'text') return { state: insertAt(state, ev.text), handled: true };
  if (ev.kind === 'paste') return { state: insertAt(state, ev.text), handled: true };
  return applyKey(state, ev, opts);
}

function applyKey(state: EditState, ev: KeyEvent, opts?: EditOptions): EditResult {
  const { text, cursor } = state;
  const ok = (s: EditState): EditResult => ({ state: s, handled: true });
  const no: EditResult = { state, handled: false };
  const k = ev.key;
  const plain = !ev.ctrl && !ev.alt;

  switch (k) {
    case 'left':
      if (ev.ctrl || ev.alt) return ok(setCursor(state, wordLeft(text, cursor)));
      return ok(setCursor(state, prevIndex(text, cursor, opts)));
    case 'right':
      if (ev.ctrl || ev.alt) return ok(setCursor(state, wordRight(text, cursor)));
      return ok(setCursor(state, nextIndex(text, cursor, opts)));
    case 'home': return ok(setCursor(state, lineStart(text, cursor)));
    case 'end': return ok(setCursor(state, lineEnd(text, cursor)));
    case 'up': case 'down': {
      if (!plain) return no;
      const r = moveVertical(state, k);
      return r.moved ? ok(r.state) : no;
    }
    case 'backspace': {
      if (ev.alt) { const to = wordLeft(text, cursor); return ok(remove(state, to, cursor, true)); }
      if (cursor === 0) return ok(state);
      return ok(remove(state, prevIndex(text, cursor, opts), cursor, false));
    }
    case 'delete': {
      if (ev.alt || ev.ctrl) return ok(remove(state, cursor, wordRight(text, cursor), true));
      if (cursor >= text.length) return ok(state);
      return ok(remove(state, cursor, nextIndex(text, cursor, opts), false));
    }
    case 'enter':
      if (ev.alt || ev.shift) return ok(insertAt(state, '\n'));
      return no;
    default: break;
  }

  if (ev.alt && !ev.ctrl) {
    if (k === 'b') return ok(setCursor(state, wordLeft(text, cursor)));
    if (k === 'f') return ok(setCursor(state, wordRight(text, cursor)));
    if (k === 'd') return ok(remove(state, cursor, wordRight(text, cursor), true));
    return no;
  }
  if (!ev.ctrl || ev.alt) return no;

  switch (k) {
    case 'a': return ok(setCursor(state, lineStart(text, cursor)));
    case 'e': return ok(setCursor(state, lineEnd(text, cursor)));
    case 'b': return ok(setCursor(state, prevIndex(text, cursor, opts)));
    case 'f': return ok(setCursor(state, nextIndex(text, cursor, opts)));
    case 'j': return ok(insertAt(state, '\n'));
    case 'w': return ok(remove(state, wordLeft(text, cursor), cursor, true));
    case 'u': {
      const ls = lineStart(text, cursor);
      if (cursor > ls) return ok(remove(state, ls, cursor, true));
      return cursor > 0 ? ok(remove(state, cursor - 1, cursor, true)) : ok(state); // at the start of a line: the line break before it
    }
    case 'k': {
      const le = lineEnd(text, cursor);
      if (cursor < le) return ok(remove(state, cursor, le, true));
      return cursor < text.length ? ok(remove(state, cursor, cursor + 1, true)) : ok(state); // at the end of a line: the line break after it
    }
    case 'y': return state.kill ? ok(insertAt(state, state.kill)) : ok(state);
    case 'd': return cursor < text.length ? ok(remove(state, cursor, nextIndex(text, cursor, opts), false)) : no;
    case 'h': return cursor > 0 ? ok(remove(state, prevIndex(text, cursor, opts), cursor, false)) : ok(state);
    default: return no;
  }
}
