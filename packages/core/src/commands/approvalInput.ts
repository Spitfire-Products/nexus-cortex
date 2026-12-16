/**
 * Approval-dialog key policy (shared by every TUI).
 *
 * A "Permission Required" dialog may be answered ONLY by the keys it shows. Text typed into it (a slash command meant for the composer, a
 * half-typed sentence, a paste) is never an answer, and a Return that follows such text decides nothing. The TUIs stay thin: they feed
 * every key to `decideApprovalKey` and act on the returned decision; this module is the one place that decides.
 *
 * Rules, in the order they are applied:
 *  1. Esc and Ctrl+C always deny (even in the first moments: a refusal is always safe).
 *  2. Keys that arrive within APPROVAL_TYPEAHEAD_MS of the dialog opening are type-ahead for the composer: dropped, never applied.
 *  3. Backspace edits the text typed into the dialog; it never answers.
 *  4. Return answers (the highlighted choice) only when nothing stray has been typed since the dialog opened. After stray text a Return
 *     decides nothing and the dialog shows a one-line hint; the highlighted choice moves to the refusing one and stays there.
 *  5. A single answer key (y/1 yes, a/2 yes + auto-approve, n/3 no; digits pick in a list; `e` expands cut command text, deciding nothing) answers only while no stray text is pending
 *     (Return or Backspace clears it), so the letters inside a typed "/analyze" are text, not answers. Ctrl/Meta chords are never answers.
 *  6. Anything else (several characters in one chunk, any other character) is stray text.
 *
 * @module commands/approvalInput
 */

/** Keys typed this soon after the dialog opened are type-ahead for the composer and are dropped. */
export const APPROVAL_TYPEAHEAD_MS = 300;

/** The longest stray text remembered (only its emptiness matters; the cap keeps a long paste cheap). */
const MAX_TYPED = 200;

/** What the dialog should do with one key. 'choose' is only returned for a list dialog; `index` is the picked entry. */
export type ApprovalDecision = 'approve' | 'yolo' | 'deny' | 'ignore' | 'choose' | 'expand';

/** The subset of Ink's key flags this policy reads (structurally satisfied by Ink's `Key`). */
export interface ApprovalKeyFlags {
  return?: boolean;
  escape?: boolean;
  tab?: boolean;
  shift?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  backspace?: boolean;
  delete?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
}

export interface ApprovalInputState {
  /** When the dialog opened (ms, same clock as the `nowMs` passed to decideApprovalKey). */
  openedAtMs: number;
  /** Stray text currently typed into the dialog (answer keys are text while this is non-empty; Return clears it). */
  typed: string;
  /** True once any stray text was typed: a Return never answers after that (until a deliberate arrow key in a list dialog). */
  strayed: boolean;
  /** List dialog only: the highlighted entry. Moves to the last (refusing) entry when stray text appears. */
  index: number;
}

export interface ApprovalDialogMode {
  /** Number of entries of a list dialog (arrows + Enter + digits). Omitted = the three-button dialog (y / a / n, Enter = yes). */
  listCount?: number;
  /** The dialog has command text cut at a line cap: `e` returns 'expand' (never an answer; nothing is decided). Three-button dialog only. */
  expandable?: boolean;
}

export interface ApprovalKeyResult {
  decision: ApprovalDecision;
  state: ApprovalInputState;
  /** The picked entry when decision === 'choose'. */
  index?: number;
  /** One line to show under the dialog while stray text was typed; '' when there is nothing to say. */
  hint: string;
}

export function initialApprovalInputState(openedAtMs: number): ApprovalInputState {
  return { openedAtMs, typed: '', strayed: false, index: 0 };
}

/** The one-line hint shown once stray text was typed. */
export function approvalStrayHint(mode: ApprovalDialogMode = {}, typedPending = false): string {
  if (typedPending) return 'Not an answer. Press Enter to clear it, then answer; Esc refuses.';
  return mode.listCount
    ? `Not an answer. Press 1-${mode.listCount}, or arrows + Enter; Esc refuses.`
    : 'Not an answer. y allows, a allows + auto-approve, n or Esc refuses.';
}

/** Which row the cursor shows: the refusing one as soon as stray text was typed. Three-button dialog only (a list keeps `state.index`). */
export function approvalHighlight(state: ApprovalInputState): 'yes' | 'no' {
  return state.strayed ? 'no' : 'yes';
}

/**
 * Decide one key. Pure: no clock, no I/O. `input` is the text Ink delivers ('' for a special key), `key` its flags, `nowMs` the arrival time.
 */
export function decideApprovalKey(
  state: ApprovalInputState,
  input: string,
  key: ApprovalKeyFlags,
  nowMs: number,
  mode: ApprovalDialogMode = {},
): ApprovalKeyResult {
  const list = mode.listCount && mode.listCount > 0 ? mode.listCount : 0;
  const last = Math.max(0, list - 1);
  const hint = (s: ApprovalInputState): string => (s.strayed ? approvalStrayHint(mode, s.typed.length > 0) : '');
  const out = (decision: ApprovalDecision, s: ApprovalInputState, index?: number): ApprovalKeyResult =>
    index === undefined ? { decision, state: s, hint: hint(s) } : { decision, state: s, index, hint: hint(s) };

  // 1. a refusal is always allowed
  if (key.escape || (key.ctrl && input === 'c')) return out('deny', state);

  // 2. type-ahead from the composer
  if (nowMs - state.openedAtMs < APPROVAL_TYPEAHEAD_MS) return out('ignore', state);

  // 3. editing the stray text
  if (key.backspace || key.delete) {
    return out('ignore', state.typed ? { ...state, typed: state.typed.slice(0, -1) } : state);
  }

  // list dialogs: arrows move the cursor; a deliberate arrow key re-arms Enter after stray text
  if (list && (key.upArrow || key.downArrow)) {
    const index = key.upArrow ? Math.max(0, state.index - 1) : Math.min(last, state.index + 1);
    return out('ignore', { ...state, index, typed: '', strayed: false });
  }

  // 4. Return
  if (key.return) {
    if (state.strayed || state.typed) {
      // The line typed into the dialog is submitted to nothing: clear it, remember that it happened, decide nothing.
      return out('ignore', { ...state, typed: '', strayed: true, index: list ? last : state.index });
    }
    return list ? out('choose', state, state.index) : out('approve', state);
  }

  // Shift+Tab = yes + auto-approve (a displayed key), only while nothing stray is pending
  if (key.tab && key.shift) {
    if (state.strayed || state.typed) return out('ignore', state);
    return out('yolo', state);
  }

  // other special keys (plain Tab, arrows in the three-button dialog, function keys): not text, not an answer
  if (input === '') return out('ignore', state);

  // 5. answer keys: one plain character, nothing stray pending
  const chord = Boolean(key.ctrl || key.meta);
  if (!chord && input.length === 1 && !state.typed) {
    if (list) {
      if (input === 'y' || input === 'Y') return out('choose', state, 0);
      if (input === 'n' || input === 'N') return out('choose', state, last);
      if (/^[1-9]$/.test(input) && Number(input) - 1 <= last) return out('choose', state, Number(input) - 1);
    } else {
      if (input === '1' || input === 'y' || input === 'Y') return out('approve', state);
      if (input === '2' || input === 'a' || input === 'A') return out('yolo', state);
      if (input === '3' || input === 'n' || input === 'N') return out('deny', state);
      if (mode.expandable && (input === 'e' || input === 'E')) return out('expand', state);
    }
  }

  // 6. text: remember it, move the highlight to the refusing entry, never answer
  if (chord) return out('ignore', state); // a bare Ctrl/Meta chord carries no text
  const typed = (state.typed + input.replace(/[\r\n]/g, '')).slice(0, MAX_TYPED);
  return out('ignore', { ...state, typed, strayed: true, index: list ? last : state.index });
}
