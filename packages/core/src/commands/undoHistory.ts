/**
 * Undo / redo for the composer (shared by every TUI).
 *
 * One model for fuzzycortex, neoncortex and the mid-turn composer: a history of `{ text, cursor }` snapshots, nothing else. It knows
 * nothing about the screen; the caller says what just happened to the box (`observe`) and asks for the previous / next snapshot.
 *
 * What is one step:
 *   - typed characters: consecutive ones are ONE step, up to and including the first whitespace typed (so `hello world` is two steps,
 *     `hello ` and `world`); a pause longer than `pauseMs`, a cursor move, any other edit, an undo, or a paste ends the step
 *   - Backspace / Delete: consecutive single-character deletes in the same direction are one step (same whitespace and pause rules)
 *   - a kill (Ctrl+W / Ctrl+U / Ctrl+K / Alt+D / Alt+Backspace), a yank (Ctrl+Y) and a paste (a collapsed paste block is one placeholder, so
 *     one step): each is its own step
 *   - everything that replaces the text in one go (history recall with Up / Down, a Ctrl+R accept, Esc-Esc or Ctrl+C clearing the box,
 *     Tab completion, Ctrl+O expanding a paste): its own step, so undo walks back to what was typed before
 * Cursor-only changes are never steps (the cursor comes back with the text). A new edit after an undo drops the redo list. Sending the
 * message resets the history (`reset`): what was sent cannot be un-sent into the box.
 *
 * Keys (decided once, here): Ctrl+Z = undo. Redo = Alt+Z, and Ctrl+Shift+Z where the terminal tells it from Ctrl+Z (it does only with the
 * CSI-u / modifyOtherKeys encodings: a legacy terminal sends the same 0x1A byte for both, so that key can only ever be undo there). Ctrl+Y is
 * the line editor's yank and stays so.
 * macOS fallback (field check 2026-12-17): a terminal that does not send Option as Escape (iTerm2's default profile, Terminal.app) delivers
 * Option+Z as the character Ω (U+03A9, US layout), typed text, so Alt+Z never arrives as a key. When that exact character arrives as a typed
 * text event and there is something to redo, it IS redo; with nothing to redo it is inserted like any character, so Ω can still be typed.
 *
 * @module commands/undoHistory
 */

import type { InputEvent, KeyEvent } from './keyTokenizer.js';

export interface UndoSnapshot { text: string; cursor: number }

/** What happened to the text. `replace` = any change that is not one of the grouping kinds (always its own step). */
export type UndoKind = 'type' | 'delete-back' | 'delete-fwd' | 'kill' | 'yank' | 'paste' | 'replace';

export interface UndoOptions {
  /** Most steps kept (the oldest is dropped). Default 200. */
  cap?: number;
  /** A typed / deleted character this long (ms) after the previous one starts a new step. Default 1000. */
  pauseMs?: number;
}

type GroupKind = 'type' | 'delete-back' | 'delete-fwd';
interface OpenGroup { kind: GroupKind; lastMs: number; closed: boolean }

export interface UndoState {
  readonly past: readonly UndoSnapshot[];
  readonly present: UndoSnapshot;
  readonly future: readonly UndoSnapshot[];
  readonly open: OpenGroup | null;
  readonly cap: number;
  readonly pauseMs: number;
}

export const UNDO_CAP = 200;
export const UNDO_PAUSE_MS = 1000;

export function undoInit(initial: UndoSnapshot = { text: '', cursor: 0 }, opts: UndoOptions = {}): UndoState {
  return { past: [], present: { ...initial }, future: [], open: null, cap: Math.max(1, opts.cap ?? UNDO_CAP), pauseMs: opts.pauseMs ?? UNDO_PAUSE_MS };
}

/** Start over from this snapshot (the message was sent, the box was handed new text by the app): nothing to undo, nothing to redo. */
export function undoReset(s: UndoState, snapshot: UndoSnapshot = { text: '', cursor: 0 }): UndoState {
  return { ...s, past: [], present: { ...snapshot }, future: [], open: null };
}

/** End the current step (a caller-side boundary: a pause the caller measured itself, focus returning, ...). */
export function undoBreak(s: UndoState): UndoState {
  return s.open ? { ...s, open: null } : s;
}

const WS_END = /\s$/;
const WS_START = /^\s/;

/** Is `after` exactly `before` with `inserted` put in at `before.cursor`? Returns the inserted text, or null. */
function pureInsert(before: UndoSnapshot, after: UndoSnapshot): string | null {
  const n = after.text.length - before.text.length;
  if (n <= 0 || after.cursor !== before.cursor + n) return null;
  const ins = after.text.slice(before.cursor, after.cursor);
  return before.text.slice(0, before.cursor) + ins + before.text.slice(before.cursor) === after.text ? ins : null;
}
/** Is `after` exactly `before` with the text just left of the cursor removed (Backspace)? Returns the removed text, or null. */
function pureBackDelete(before: UndoSnapshot, after: UndoSnapshot): string | null {
  const n = before.text.length - after.text.length;
  if (n <= 0 || after.cursor !== before.cursor - n) return null;
  const removed = before.text.slice(after.cursor, before.cursor);
  return before.text.slice(0, after.cursor) + before.text.slice(before.cursor) === after.text ? removed : null;
}
/** Is `after` exactly `before` with the text just right of the cursor removed (Delete)? Returns the removed text, or null. */
function pureFwdDelete(before: UndoSnapshot, after: UndoSnapshot): string | null {
  const n = before.text.length - after.text.length;
  if (n <= 0 || after.cursor !== before.cursor) return null;
  const removed = before.text.slice(before.cursor, before.cursor + n);
  return before.text.slice(0, before.cursor) + before.text.slice(before.cursor + n) === after.text ? removed : null;
}

/**
 * Record what the box is NOW. `after` is compared with the last recorded state: the same text with another cursor is a move (it ends the
 * current step, nothing is added); other text is a step of `kind`, merged into the open step when the rules in the header say so.
 */
export function undoRecord(s: UndoState, after: UndoSnapshot, kind: UndoKind, nowMs: number): UndoState {
  const before = s.present;
  if (after.text === before.text) {
    if (after.cursor === before.cursor) return s;
    return { ...s, present: { ...after }, open: null };   // a move: the typing in progress is over
  }
  let group: GroupKind | null = null;
  let closes = true;
  if (kind === 'type') {
    const ins = pureInsert(before, after);
    if (ins !== null) { group = 'type'; closes = WS_END.test(ins); }
  } else if (kind === 'delete-back') {
    const gone = pureBackDelete(before, after);
    if (gone !== null) { group = 'delete-back'; closes = WS_START.test(gone) || WS_END.test(gone); }
  } else if (kind === 'delete-fwd') {
    const gone = pureFwdDelete(before, after);
    if (gone !== null) { group = 'delete-fwd'; closes = WS_START.test(gone) || WS_END.test(gone); }
  }
  const o = s.open;
  if (group && o && o.kind === group && !o.closed && nowMs - o.lastMs <= s.pauseMs) {
    return { ...s, present: { ...after }, future: [], open: { kind: group, lastMs: nowMs, closed: closes } };   // joins the open step
  }
  const past = s.past.length >= s.cap ? [...s.past.slice(s.past.length - s.cap + 1), before] : [...s.past, before];
  return { ...s, past, present: { ...after }, future: [], open: group ? { kind: group, lastMs: nowMs, closed: closes } : null };
}

export interface UndoStep { state: UndoState; snapshot: UndoSnapshot | null }

/** One step back. `snapshot: null` = nothing to undo (the state is returned as it was). */
export function undoUndo(s: UndoState): UndoStep {
  if (s.past.length === 0) return { state: s, snapshot: null };
  const snapshot = s.past[s.past.length - 1]!;
  return { state: { ...s, past: s.past.slice(0, -1), present: { ...snapshot }, future: [...s.future, s.present], open: null }, snapshot: { ...snapshot } };
}

/** One step forward again. `snapshot: null` = nothing to redo. */
export function undoRedo(s: UndoState): UndoStep {
  if (s.future.length === 0) return { state: s, snapshot: null };
  const snapshot = s.future[s.future.length - 1]!;
  return { state: { ...s, past: [...s.past, s.present], present: { ...snapshot }, future: s.future.slice(0, -1), open: null }, snapshot: { ...snapshot } };
}

/** What macOS types for Option+Z on a US layout when Option is not sent as Escape (the redo fallback in undoKeyAction). */
export const MAC_OPTION_Z_CHAR = '\u03A9';

/**
 * What the event does: 'undo' (Ctrl+Z), 'redo' (Alt+Z, Ctrl+Shift+Z where the terminal sends it apart, and Ω typed as text WHILE `canRedo`),
 * or null (not an undo key). `canRedo` is whether the history has anything to redo (`ComposerUndo.keyAction` passes it): without it the
 * Ω is plain text. Only a lone, typed Ω counts - a paste, or Ω inside longer text, is never a key.
 */
export function undoKeyAction(ev: InputEvent, canRedo = false): 'undo' | 'redo' | null {
  if (ev.kind === 'text') return canRedo && ev.text.normalize('NFC') === MAC_OPTION_Z_CHAR ? 'redo' : null;   // NFC: the Ohm sign U+2126 folds to Ω
  if (ev.kind !== 'key' || ev.key !== 'z') return null;
  if (ev.ctrl && ev.shift && !ev.alt) return 'redo';
  if (ev.ctrl && !ev.alt && !ev.shift) return 'undo';
  if (ev.alt && !ev.ctrl) return 'redo';   // Alt+Z, with or without Shift
  return null;
}

/** The kind of change an input event makes to the text (used when the text did change; cursor-only keys never reach a step). */
export function editKindFor(ev: InputEvent): UndoKind {
  if (ev.kind === 'paste') return 'paste';
  if (ev.kind === 'text') return 'type';
  const k: KeyEvent = ev;
  const key = k.key;
  if (key === 'backspace') return k.alt ? 'kill' : 'delete-back';
  if (key === 'delete') return k.alt || k.ctrl ? 'kill' : 'delete-fwd';
  if (key === 'enter') return k.alt || k.shift ? 'type' : 'replace';
  if (k.alt && !k.ctrl) return key === 'd' ? 'kill' : 'replace';
  if (k.ctrl && !k.alt) {
    if (key === 'h') return 'delete-back';
    if (key === 'd') return 'delete-fwd';
    if (key === 'w' || key === 'u' || key === 'k') return 'kill';
    if (key === 'y') return 'yank';
    if (key === 'j') return 'type';
  }
  return 'replace';
}

/**
 * A small mutable holder around the pure functions, for a composer that keeps one history for its lifetime.
 *   const undo = new ComposerUndo({ text, cursor });
 *   ...after every key / text / paste the box handled:  undo.observe({ text, cursor }, ev);
 *   Ctrl+Z:  const snap = undo.undo(); if (snap) { text = snap.text; cursor = snap.cursor; }
 */
export class ComposerUndo {
  private s: UndoState;
  constructor(initial: UndoSnapshot = { text: '', cursor: 0 }, opts: UndoOptions = {}) { this.s = undoInit(initial, opts); }

  /** Record the box as it is now. `how` = the event that was handled, or a kind named by the caller. */
  observe(after: UndoSnapshot, how: InputEvent | UndoKind, nowMs: number = Date.now()): void {
    this.s = undoRecord(this.s, after, typeof how === 'string' ? how : editKindFor(how), nowMs);
  }
  /** What an input event does to the history ('undo' | 'redo' | null): undoKeyAction with this history's redo state (the Ω fallback needs it). */
  keyAction(ev: InputEvent): 'undo' | 'redo' | null { return undoKeyAction(ev, this.canRedo); }
  undo(): UndoSnapshot | null { const r = undoUndo(this.s); this.s = r.state; return r.snapshot; }
  redo(): UndoSnapshot | null { const r = undoRedo(this.s); this.s = r.state; return r.snapshot; }
  reset(snapshot: UndoSnapshot = { text: '', cursor: 0 }): void { this.s = undoReset(this.s, snapshot); }
  breakStep(): void { this.s = undoBreak(this.s); }
  get state(): UndoState { return this.s; }
  get canUndo(): boolean { return this.s.past.length > 0; }
  get canRedo(): boolean { return this.s.future.length > 0; }
}
