/**
 * Idle-composer key policy that more than one TUI needs (shared by every TUI).
 *
 * `decideIdleEsc`: what Esc does when no turn is running. Claude Code's captures show it: Esc with a menu open closes the menu; Esc on an
 * empty box does nothing; the first Esc with text keeps the text and shows `esc again to clear` (right-aligned above the box); a second Esc
 * shortly after clears it. (The wait is not in the captures; ESC_CLEAR_WINDOW_MS is our choice.)
 *
 * @module commands/idleKeys
 */

/** A second Esc within this time of the one that showed the hint clears the text (the hint is shown for the same time). */
export const ESC_CLEAR_WINDOW_MS = 1000;

/** The one-line hint after the first Esc with text. */
export const ESC_CLEAR_HINT = 'esc again to clear';

export type IdleEscAction = 'close-menu' | 'hint' | 'clear' | 'none';

export interface IdleEscState {
  /** The box holds text (spaces only counts as text: it can be cleared). */
  hasText: boolean;
  /** A menu (the "/" list, a completion ghost) is open: Esc closes it and does nothing else. */
  menuOpen: boolean;
  /** When the hint was last shown (ms, same clock as nowMs); 0 = never. */
  lastHintMs: number;
  nowMs: number;
}

export function decideIdleEsc(s: IdleEscState): IdleEscAction {
  if (s.menuOpen) return 'close-menu';
  if (!s.hasText) return 'none';
  if (s.lastHintMs > 0 && s.nowMs - s.lastHintMs < ESC_CLEAR_WINDOW_MS) return 'clear';
  return 'hint';
}

/** The hint line (one row, `width` cells): the hint right-aligned, padded on the left; '' when it does not fit. */
export function rightAlignedHint(text: string, width: number): string {
  const len = [...text].length;
  if (width < len + 2) return '';
  return ' '.repeat(width - len - 1) + text;
}

/** The one line printed when a running turn is interrupted (Esc or Ctrl+C), in every TUI. */
export const INTERRUPTED_LINE = 'Interrupted · What should I do instead?';
