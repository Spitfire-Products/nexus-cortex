/**
 * Raw Terminal Input with Persistent Status Line
 *
 * Provides a readline-like interface but with full control over terminal rendering,
 * allowing us to show a status line below the input while the user types.
 */

import { renderStatusLine, type StatusLineState } from './SplashScreen.js';
import { slashCommandAutocomplete } from './SlashCommandAutocomplete.js';
import { stringCells, truncateCells } from './cellWidth.js';
import { syncFrame } from './syncOutput.js';
import { liftForResize, dividerWidth, type DrawnFrame } from './frameLayout.js';
import {
  decideIdleExit, idleExitHint, CTRL_C_EXIT_WINDOW_MS, decideIdleEsc, rightAlignedHint, ESC_CLEAR_HINT, ESC_CLEAR_WINDOW_MS,
  KeyTokenizer, applyEditKey, moveVertical, insertAt, PasteStore, shouldCollapsePaste, pasteAtoms, ctrlOLabel, ComposerUndo, undoKeyAction,
  reverseSearchOpen, reverseSearchType, reverseSearchBackspace, reverseSearchOlder, reverseSearchCurrent, reverseSearchLabel,
  type ReverseSearch,
  type InputEvent, type KeyEvent, type EditState, type IdleExitArm, type ComposerDraft,
} from '@nexus-cortex/core';
import { layoutComposer, composerCap, COMPOSER_INDENT } from './composerLayout.js';
import { enableBracketedPaste, disableBracketedPaste } from './bracketedPaste.js';
import { inputHistory, ensureHistoryLoaded, recordSent } from './promptHistoryStore.js';

// ANSI escape codes
const ESC = '\x1b';
const CSI = `${ESC}[`;

const ANSI = {
  clearLine: `${CSI}2K`,
  clearToEnd: `${CSI}0K`,
  clearScreenDown: `${CSI}0J`,
  cursorUp: (n: number) => `${CSI}${n}A`,
  cursorDown: (n: number) => `${CSI}${n}B`,
  cursorForward: (n: number) => `${CSI}${n}C`,
  cursorBack: (n: number) => `${CSI}${n}D`,
  cursorToColumn: (n: number) => `${CSI}${n}G`,
  saveCursor: `${ESC}7`,
  restoreCursor: `${ESC}8`,
  hideCursor: `${CSI}?25l`,
  showCursor: `${CSI}?25h`,
};

export interface RawInputOptions {
  getStatusState: () => StatusLineState;
  theme: any;
  onToggleThinking?: () => void;
  onToggleAutoApprove?: () => void;
  onToggleDocuments?: () => void;
  onEscape?: () => void;
  /** Text already in the input line when it opens, cursor at its end (what was typed during the turn that just ended). */
  initialValue?: string;
  /** Where the cursor stands in `initialValue` (default: its end). A draft put back after a scheduled turn keeps its cursor. */
  initialCursor?: number;
  /** ms epoch of the last keystroke the person made before this box opened (default: now). A draft that was left alone keeps counting its quiet time. */
  initialLastKeyMs?: number;
  /**
   * Raw bytes typed before this box existed (the start-up): replayed through the key handler once the box is up, as if they were typed
   * into it (ui/earlyKeys.ts). Return sends, an arrow moves, a long paste collapses.
   */
  initialKeys?: string;
}

// Track frame state for redraws
let lastFrameTotalLines = 0;
let lastCursorRowInFrame = 0; // Which row (0-indexed from top of frame) cursor is on
// The rows of the last draw as DRAWN (cells per logical row + where the cursor was parked): a resize re-wraps them, so the lift counts
// ceil(cells / newWidth) per row from this record (frameLayout.ts), not the physical row count remembered from the old width.
let lastDrawn: DrawnFrame | null = null;
// First text row shown when the text is taller than the cap (the frame scrolls inside the cap), and the one-line hint that replaces the
// shortcuts row for a moment ("esc again to clear").
let composerTop = 0;
let transientHint: string | null = null;
// What Ctrl+O would do right now (core PasteStore.ctrlOTarget): set by the open question before each draw
let ctrlOWords = 'documents';
const plainCells = (line: string): number => stringCells(line.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, ''));

// Module-level history that persists across rawQuestion calls
// The history list (ui/promptHistoryStore.ts): filled once from the history file (core promptHistory), shared with the mid-turn composer.
// The Ctrl+R search line (core reverseSearchLabel) while a search is open: it replaces the shortcuts row.
let searchLine: string | null = null;

/**
 * The question waiting for input right now, if any (2026-11-14: the in-session scheduler submits a due job as a turn only while the box
 * is EMPTY and the user has been quiet; inject() resolves the pending question with the job's prompt exactly as if it had been typed).
 */
export interface ActiveRawQuestion {
  isEmpty(): boolean; lastKeyMs: number; inject(text: string): void;
  /** What the box holds now (collapsed pastes expanded) and where the cursor stands: the scheduler keeps it across a job that runs over a draft. */
  draft(): ComposerDraft;
}
let activeQuestion: ActiveRawQuestion | null = null;
export const activeRawQuestion = (): ActiveRawQuestion | null => activeQuestion;

/** The row under the box: the shortcut list, or for a moment the hint of the last key (right-aligned). */
function hintRow(termWidth: number, ctrlO: string = 'documents'): string {
  if (searchLine) return truncateCells(' ' + searchLine, Math.max(1, termWidth - 1));
  if (transientHint) return rightAlignedHint(transientHint, termWidth - 1);
  return truncateCells(` / commands • Ctrl+J new line • ⌥←→ word • ⌥⌫ del word • Ctrl+O ${ctrlO}`, Math.max(1, termWidth - 1));
}

/**
 * Draw the input frame with status line below
 *
 * Uses explicit line counting and cursor movement (not save/restore which fails on scroll).
 * The text is laid out into explicit rows (composerLayout.ts): the frame is as tall as the text up to a cap, then scrolls inside it.
 */
function drawInputFrame(
  inputLine: string,
  cursorPos: number,
  options: RawInputOptions,
  lift: string = ''
): void {
  const theme = options.theme;
  // The whole frame is built first and written ONCE (inside synchronized-output markers where the terminal knows them).
  const parts: string[] = [];
  const w = (text: string) => { parts.push(text); };
  if (lift) w(lift); // a resize lift rides in the SAME synchronized write as the redraw
  const termWidth = process.stdout.columns || 80;
  const borderWidth = dividerWidth(termWidth);   // follows the window (was capped at 70)
  // Rows wider than the pane wrap, and the frame arithmetic counts one terminal row per frame row: cut them to the width.
  const statusLine = truncateCells(renderStatusLine(options.getStatusState()), Math.max(1, termWidth - 1));
  const shortcuts = hintRow(termWidth, ctrlOWords);

  const prefix = theme.colors.info(' > ');
  const indent = ' '.repeat(COMPOSER_INDENT);

  const layout = layoutComposer(inputLine, cursorPos, termWidth, composerCap(process.stdout.rows), composerTop);
  composerTop = layout.top;
  const inputLinesCount = layout.rows.length;

  // Get autocomplete popup lines (if visible); the list shrinks to fit this pane (input frame = 2 borders + input + shortcuts + status)
  slashCommandAutocomplete.setLayout(process.stdout.rows, inputLinesCount + 4);
  const autocompleteLines = slashCommandAutocomplete.render();
  const autocompleteLineCount = autocompleteLines.length;

  // For redraws, move cursor back to top of previous frame
  // Use tracked cursor position for accurate repositioning
  if (lastFrameTotalLines > 0 && lastCursorRowInFrame > 0) {
    // Move to start of line first
    w('\r');
    // Move up from cursor's current row to top of frame
    w(ANSI.cursorUp(lastCursorRowInFrame));
  }

  // Calculate total lines this frame will use
  // Frame = autocomplete popup + top border (1) + input lines + bottom border (1) + shortcuts (1) + status (1)
  const totalFrameLines = autocompleteLineCount + 1 + inputLinesCount + 1 + 1 + 1;
  lastFrameTotalLines = totalFrameLines;

  // Record the rows as drawn (cells per row) for the next resize
  const drawnRows: number[] = autocompleteLines.map(plainCells);
  drawnRows.push(borderWidth);
  const inputRowStart = drawnRows.length;
  layout.rows.forEach(r => drawnRows.push(COMPOSER_INDENT + r.cells));
  drawnRows.push(borderWidth, stringCells(shortcuts), plainCells(statusLine));
  lastDrawn = { rowCells: drawnRows, cursorRow: inputRowStart + layout.cursorRow, cursorCells: layout.cursorCol };

  // Draw autocomplete popup (if visible) - above the input box
  for (const line of autocompleteLines) {
    w(ANSI.clearLine);
    w(line + '\n');
  }

  // Draw top border
  w(ANSI.clearLine);
  w(theme.dimmed('─'.repeat(borderWidth)) + '\n');

  // Draw the input rows; the first row of the text carries the prompt, every other row is indented under the text
  for (let i = 0; i < layout.rows.length; i++) {
    w(ANSI.clearLine);
    w((layout.top === 0 && i === 0 ? prefix : indent) + layout.rows[i]!.text);
    w(ANSI.clearToEnd);
    if (i < layout.rows.length - 1) w('\n');
  }

  // Move to next line after input
  w('\n');

  // Draw bottom border
  w(ANSI.clearLine);
  w(theme.dimmed('─'.repeat(borderWidth)) + '\n');

  // Draw shortcuts
  w(ANSI.clearLine);
  w(theme.dimmed(shortcuts) + '\n');

  // Draw status line
  w(ANSI.clearLine);
  w(statusLine + ANSI.clearToEnd);

  // Erase whatever the previous (taller) frame left below, without printing newlines: newlines at the bottom of the pane scroll it,
  // and a tall popup then scrolled itself off the top.
  w(ANSI.clearScreenDown);

  // Move cursor back to input line
  // From status line, go up: shortcuts(1) + bottom border(1) + input lines to reach first input row
  // Then we'll move down to the correct row within input
  const linesUp = 3 + (inputLinesCount - 1);
  w(ANSI.cursorUp(linesUp));

  // Move down to correct visual row within input
  if (layout.cursorRow > 0) {
    w(ANSI.cursorDown(layout.cursorRow));
  }

  // Move to correct column (1-indexed for ANSI)
  w(ANSI.cursorToColumn(layout.cursorCol + 1));

  process.stdout.write(syncFrame(parts.join('')));

  // Track where cursor ends up (row within frame, 0-indexed from top)
  // Cursor is at: autocomplete lines + top border (row 0) + 1 + cursor row
  lastCursorRowInFrame = autocompleteLineCount + 1 + layout.cursorRow;
}

/**
 * Reset frame position tracking (call when starting new input session)
 */
function resetFramePosition(): void {
  lastFrameTotalLines = 0;
  lastCursorRowInFrame = 0;
  lastDrawn = null;
  composerTop = 0;
  transientHint = null;
  searchLine = null;
}

/**
 * Clear the input frame completely (erase all lines)
 * This ensures the frame doesn't appear in scrollback history
 * Optionally echoes the submitted input text
 */
function clearInputFrame(input: string, theme: any): void {
  // Climb to the top of the frame and erase everything below in ONE move. (It used to erase row by row with a newline between rows, plus five
  // rows of padding: at the bottom of the pane those newlines scroll it, the climb back then ended above where the frame began and the row
  // that the "/" menu's top border had occupied was left standing above the echoed command — B05.)
  process.stdout.write('\r');
  if (lastCursorRowInFrame > 0) process.stdout.write(ANSI.cursorUp(lastCursorRowInFrame));
  process.stdout.write(ANSI.clearScreenDown);

  // Reset frame position tracking
  lastFrameTotalLines = 0;
  lastCursorRowInFrame = 0;
  lastDrawn = null;
  composerTop = 0;
  transientHint = null;

  // Echo just the user's input for history
  if (input.trim()) {
    process.stdout.write(theme.colors.info('> ') + input + '\n');
  }
}

/** Keys the line editor does not own, as the prompt sees them. Control characters other than a line break are never text. */
function printableText(text: string): string {
  let out = '';
  for (const char of text.replace(/\t/g, '  ')) {
    const code = char.codePointAt(0) || 0;
    if ((code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) || code === 0x0a) out += char;
  }
  return out;
}

/**
 * Prompt for input with persistent status line below
 */
export function rawQuestion(options: RawInputOptions): Promise<string> {
  return new Promise((resolve) => {
    let input = options.initialValue ?? '';
    let cursorPos = Math.max(0, Math.min(input.length, Math.trunc(options.initialCursor ?? input.length)));
    let kill = '';
    let historyIndex = -1;  // -1 means not browsing history
    let draft = '';         // what was typed before the first Up into the history
    let rsearch: ReverseSearch | null = null;   // Ctrl+R: the incremental search is open
    ensureHistoryLoaded();
    let drawTimeout: ReturnType<typeof setTimeout> | null = null;
    let hintTimeout: ReturnType<typeof setTimeout> | null = null;
    let armed: IdleExitArm | null = null;   // a first Ctrl+C / Ctrl+D on an empty box: the hint is up, a second press inside the window exits
    let lastEscHintMs = 0;
    const pastes = new PasteStore();
    const editOpts = { atoms: pasteAtoms };
    // Ctrl+Z / Alt+Z (core ComposerUndo, the same model neoncortex and the mid-turn composer use): every handled event is observed below
    const undo = new ComposerUndo({ text: input, cursor: cursorPos });
    // every draw of this question names what Ctrl+O would do right now (collapse / expand a paste, or the documents)
    const draw = (lift: string = ''): void => { ctrlOWords = ctrlOLabel(pastes.ctrlOTarget(input)); drawInputFrame(input, cursorPos, options, lift); };

    // Reset frame position for new input session
    resetFramePosition();
    enableBracketedPaste();

    // Debounced redraw to prevent flickering during paste
    const scheduleRedraw = () => {
      if (drawTimeout) {
        clearTimeout(drawTimeout);
      }
      drawTimeout = setTimeout(() => {
        draw();
        drawTimeout = null;
      }, 16);  // ~60fps max
    };
    const redraw = () => {
      if (drawTimeout) { clearTimeout(drawTimeout); drawTimeout = null; }
      draw();
    };

    // Initial draw
    draw();

    // SIGWINCH: the chalk stack had NO resize handling at all — narrowing the
    // terminal re-wrapped the frame into orphaned border rules that never
    // repainted (TUI_UX_BACKLOG_2026-08-16 L-02). On resize: climb to the top
    // of the stale frame using the pre-resize row tracking (best effort — the
    // terminal may have re-wrapped rows), wipe everything below, forget the old
    // frame metrics, and draw fresh at the current width. Debounced: drag-
    // resizing fires a burst of events.
    let resizeTimeout: ReturnType<typeof setTimeout> | null = null;
    const handleResize = () => {
      if (resizeTimeout) clearTimeout(resizeTimeout);
      resizeTimeout = setTimeout(() => {
        resizeTimeout = null;
        // The terminal already re-wrapped the rows we drew at the old width: lift by the rows they take NOW (cells as drawn / new width),
        // erase down, and redraw at the new width — all in one synchronized write.
        const width = process.stdout.columns || 80;
        const lift = lastDrawn ? liftForResize(lastDrawn, width) : '\r' + ANSI.clearScreenDown;
        lastFrameTotalLines = 0;
        lastCursorRowInFrame = 0;
        lastDrawn = null;
        draw(lift);
      }, 50);
    };
    process.stdout.on('resize', handleResize);
    const removeResizeListener = () => {
      if (resizeTimeout) { clearTimeout(resizeTimeout); resizeTimeout = null; }
      try { process.stdout.removeListener('resize', handleResize); } catch { /* already gone */ }
    };

    // Enable raw mode - use try-catch to prevent crashes if stdin is in unexpected state
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(true);
      } catch {
        // Ignore errors if stdin is already closed or in unexpected state
      }
    }
    // An Ink overlay (config / model / theme menus) unrefs stdin when it unmounts; with nothing else holding the event loop the
    // process then exits right after the overlay closes. Take the reference back whenever a prompt opens.
    try { (process.stdin as any).ref?.(); } catch { /* not a handle-backed stream */ }
    process.stdin.resume();

    // Helper to update autocomplete suggestions after input changes
    const updateAutocomplete = async () => {
      await slashCommandAutocomplete.update(input);
    };

    // Bytes -> keys (core KeyTokenizer): several keys in one read, a key cut across reads, bracketed paste, UTF-8 cut across reads.
    // A lone ESC (or an unfinished sequence) is held for 30 ms and then delivered as the Escape key; an unfinished paste for a second.
    const tokenizer = new KeyTokenizer();
    let holdTimeout: ReturnType<typeof setTimeout> | null = null;
    const clearHold = () => { if (holdTimeout) { clearTimeout(holdTimeout); holdTimeout = null; } };
    const handleData = (data: Buffer | string) => {
      if (activeQuestion) activeQuestion.lastKeyMs = Date.now();
      clearHold();
      const events = tokenizer.push(data);
      for (const ev of events) { if (!active) return; handleEvent(ev); }
      const pend = tokenizer.pending();
      if (active && pend !== 'none') {
        holdTimeout = setTimeout(() => {
          holdTimeout = null;
          for (const ev of tokenizer.flush()) { if (!active) return; handleEvent(ev); }
        }, pend === 'escape' ? 30 : 1000);
      }
    };
    let active = true;

    const setHint = (text: string | null, ms: number = ESC_CLEAR_WINDOW_MS) => {
      transientHint = text;
      if (hintTimeout) { clearTimeout(hintTimeout); hintTimeout = null; }
      if (text) hintTimeout = setTimeout(() => { hintTimeout = null; transientHint = null; lastEscHintMs = 0; armed = null; if (active) redraw(); }, ms);
    };

    const finish = (text: string, echo: string) => {
      active = false;
      clearHold();
      if (hintTimeout) { clearTimeout(hintTimeout); hintTimeout = null; }
      transientHint = null; searchLine = null; rsearch = null;
      try { process.stdin.removeListener('data', handleData); } catch { /* gone */ }
      removeResizeListener();
      if (drawTimeout) { clearTimeout(drawTimeout); drawTimeout = null; }
      // Final draw to update lastCursorRowInFrame with current input state, then erase the frame and echo what was sent.
      // Raw mode is switched off only AFTER this (B05): in cooked mode the terminal driver echoes the Enter key as a line break, which moved
      // the cursor one row down between the draw's climb and its first row — the "/" menu's top border was left standing above the echo.
      drawInputFrame(echo, echo.length, options);
      clearInputFrame(echo, options.theme);
      if (process.stdin.isTTY) { try { process.stdin.setRawMode(false); } catch { /* stdin closed */ } }
      disableBracketedPaste();
      if (activeQuestion === me) activeQuestion = null;
      resolve(text);
    };

    const submit = () => {
      // Enter - RUN the selected palette command (P0-2). Matches neoncortex and this palette's own footer hint ("Tab complete • Enter run").
      if (slashCommandAutocomplete.isVisible()) {
        const newInput = slashCommandAutocomplete.accept();
        if (newInput !== null) { input = newInput; cursorPos = input.length; }
      }
      slashCommandAutocomplete.hide();
      const sent = pastes.expand(input);
      if (input.trim()) {
        // Add to the history (the full text, not the placeholder), avoiding a duplicate of the last entry; core writes the file line
        // (only what a person sent: a scheduled / injected prompt resolves through inject(), not here)
        recordSent(sent);
      }
      finish(sent, input);
    };

    const setState = (st: EditState) => { input = st.text; cursorPos = st.cursor; kill = st.kill ?? kill; };
    const textChanged = (before: string) => {
      if (input !== before) { historyIndex = -1; updateAutocomplete(); }
    };

    // Ctrl+R (core promptHistory reducer): the box shows the match, the row under it the search line. Enter ACCEPTS the match into the box (does not
    // send); Esc puts back what was typed; Ctrl+R again = the next older match; any other key accepts the match and is not otherwise handled.
    const showSearch = () => {
      if (!rsearch) { searchLine = null; return; }
      const cur = reverseSearchCurrent(rsearch);
      input = cur ?? ''; cursorPos = input.length; historyIndex = -1;
      searchLine = reverseSearchLabel(rsearch, Math.max(20, (process.stdout.columns || 80) - 2));
      redraw();
    };
    const endSearch = (accept: boolean) => {
      if (!rsearch) return;
      const cur = reverseSearchCurrent(rsearch);
      input = accept && cur !== null ? cur : rsearch.draft; cursorPos = input.length; historyIndex = -1;
      rsearch = null; searchLine = null;
      slashCommandAutocomplete.hide();
      redraw();
    };
    const handleSearchKey = (ev: KeyEvent): void => {
      const k = ev.key; if (!rsearch) return;
      if (k === 'escape' || (ev.ctrl && (k === 'c' || k === 'g'))) { endSearch(false); return; }
      if (ev.ctrl && !ev.alt && k === 'r') { rsearch = reverseSearchOlder(rsearch); showSearch(); return; }
      if (k === 'backspace' && !ev.alt && !ev.ctrl) { rsearch = reverseSearchBackspace(rsearch); showSearch(); return; }
      endSearch(true);   // Enter and every other key: take the match into the box and stay in it
    };

    const handleKey = (ev: KeyEvent) => {
      const k = ev.key;
      if (rsearch) { handleSearchKey(ev); return; }
      if (ev.ctrl && !ev.alt && !ev.shift && k === 'r') {
        // Ctrl+R: open the search over the history (an open "/" menu is closed first). With an empty history there is nothing to search.
        if (armed) { armed = null; setHint(null); }
        if (inputHistory.length === 0) return;
        slashCommandAutocomplete.hide();
        rsearch = reverseSearchOpen(inputHistory, input);
        showSearch();
        return;
      }
      // keys that are not the line editor's
      if (k === 'enter' && !ev.alt && !ev.shift && !ev.ctrl) {
        // a backslash right before the cursor + Enter = a line break (the backslash goes)
        if (!slashCommandAutocomplete.isVisible() && cursorPos > 0 && input[cursorPos - 1] === '\\') {
          input = input.slice(0, cursorPos - 1) + '\n' + input.slice(cursorPos);
          historyIndex = -1;
          redraw();
          return;
        }
        submit();
        return;
      }
      const isExitKey = ev.ctrl && !ev.alt && (k === 'c' || k === 'd');
      // any other key cancels a pending exit
      if (armed && !isExitKey) { armed = null; setHint(null); }
      if (isExitKey && (k === 'c' || k === 'd')) {
        // Ctrl+C / Ctrl+D at the idle prompt (core decideIdleExit, same rule as neoncortex): with text Ctrl+C clears it and Ctrl+D deletes forward; on an
        // EMPTY box the first press shows "Press Ctrl+C again to exit" for two seconds and a second press inside that window exits.
        const nowMs = Date.now();
        const what = decideIdleExit(k, input.length > 0, armed, nowMs);
        if (what === 'clear') {
          input = ''; cursorPos = 0; historyIndex = -1; armed = null; setHint(null); lastEscHintMs = 0;   // the pasted blocks stay known: Ctrl+Z may bring a placeholder back
          slashCommandAutocomplete.hide();
          redraw();
          return;
        }
        if (what === 'delete') {
          const r = applyEditKey({ text: input, cursor: cursorPos, kill }, ev, editOpts);
          const before = input; setState(r.state); textChanged(before); redraw();
          return;
        }
        if (what === 'arm') {
          armed = { key: k, ms: nowMs };
          setHint(idleExitHint(k), CTRL_C_EXIT_WINDOW_MS);
          redraw();
          return;
        }
        // exit: clean exit via the signal handler
        if (process.stdin.isTTY) { try { process.stdin.setRawMode(false); } catch { /* stdin closed */ } }
        disableBracketedPaste();
        process.kill(process.pid, 'SIGINT');
        return;
      }
      if (k === 'escape') {
        // Core decideIdleEsc (same rule as neoncortex): a menu open -> close it; text and no menu -> the first Esc only says "esc again to clear",
        // a second one within a second clears; an empty box -> nothing. (Mid-turn Esc is the composer's own: it aborts the turn.)
        const now = Date.now();
        const action = decideIdleEsc({ hasText: input.length > 0, menuOpen: slashCommandAutocomplete.isVisible(), lastHintMs: lastEscHintMs, nowMs: now });
        if (action === 'close-menu') { slashCommandAutocomplete.hide(); redraw(); return; }
        if (action === 'hint') { lastEscHintMs = now; setHint(ESC_CLEAR_HINT); redraw(); return; }
        if (action === 'clear') { input = ''; cursorPos = 0; historyIndex = -1; lastEscHintMs = 0; setHint(null); redraw(); return; }
        return;
      }
      // any other key ends the "esc again" window
      if (lastEscHintMs) { lastEscHintMs = 0; if (transientHint) { setHint(null); } }
      if (k === 'tab' && !ev.ctrl && !ev.alt) {
        if (ev.shift) {
          // Shift+Tab - toggle auto-approve (one thing only)
          if (options.onToggleAutoApprove) { options.onToggleAutoApprove(); redraw(); }
          return;
        }
        // Tab - accept autocomplete if visible, otherwise toggle thinking
        if (slashCommandAutocomplete.isVisible()) {
          const newInput = slashCommandAutocomplete.accept();
          if (newInput !== null) {
            input = newInput + ' '; // Add space after command for arguments
            cursorPos = input.length;
            updateAutocomplete();
            redraw();
          }
          return;
        }
        if (options.onToggleThinking) { options.onToggleThinking(); redraw(); }
        return;
      }
      if (ev.ctrl && !ev.alt && k === 'l') {
        // Ctrl+L - clear the screen and draw the box again at the top
        process.stdout.write(syncFrame(`${CSI}H${CSI}2J`));
        lastFrameTotalLines = 0; lastCursorRowInFrame = 0; lastDrawn = null; composerTop = 0;
        redraw();
        return;
      }
      if (ev.ctrl && !ev.alt && k === 'o') {
        // Ctrl+O (core PasteStore.toggleAt): a collapsed paste in the box is expanded, an expanded one collapsed again; with no pasted block in
        // the box the key is the document previews' (was Ctrl+E, which is now "end of line" like everywhere else)
        const r = pastes.toggleAt(input, cursorPos);
        if (r) { input = r.text; cursorPos = r.cursor; historyIndex = -1; redraw(); return; }
        if (options.onToggleDocuments) { options.onToggleDocuments(); redraw(); }
        return;
      }
      if ((k === 'up' || k === 'down') && !ev.shift) {
        if (slashCommandAutocomplete.isVisible() && !ev.alt && !ev.ctrl) {
          if (k === 'up') slashCommandAutocomplete.moveUp(); else slashCommandAutocomplete.moveDown();
          redraw();
          return;
        }
        if (ev.alt || ev.ctrl) {
          // Alt / Ctrl + Up / Down: five lines
          let st: EditState = { text: input, cursor: cursorPos };
          for (let n = 0; n < 5; n++) { const r = moveVertical(st, k); if (!r.moved) break; st = r.state; }
          cursorPos = st.cursor;
          redraw();
          return;
        }
        const r = applyEditKey({ text: input, cursor: cursorPos, kill }, ev, editOpts);
        if (r.handled) { cursorPos = r.state.cursor; redraw(); return; }
        // at the very start (Up) / end (Down) of the text: the history
        if (k === 'up') {
          if (inputHistory.length > 0 && historyIndex < inputHistory.length - 1) {
            if (historyIndex === -1) draft = input;
            historyIndex++;
            input = inputHistory[inputHistory.length - 1 - historyIndex] || '';
            cursorPos = 0; // the start of the entry: the next Up walks on
            cursorPos = input.length > 0 ? 0 : 0;
            redraw();
          }
        } else if (historyIndex >= 0) {
          historyIndex--;
          input = historyIndex === -1 ? draft : (inputHistory[inputHistory.length - 1 - historyIndex] || '');
          cursorPos = input.length;
          redraw();
        }
        return;
      }
      if (k === 'delete' && !ev.alt && !ev.ctrl && !ev.shift && cursorPos >= input.length) return;
      // every other key: the shared line editor
      const before = input;
      const r = applyEditKey({ text: input, cursor: cursorPos, kill }, ev, editOpts);
      if (!r.handled) return;
      setState(r.state);
      textChanged(before);
      if (drawTimeout === null && input === before) redraw(); else scheduleRedraw();
    };

    const handleEventInner = (ev: InputEvent) => {
      if (ev.kind === 'key') { handleKey(ev); return; }
      if (rsearch) {
        const t = printableText(ev.text).replace(/\n/g, ' ');
        if (ev.kind === 'paste' || !t) { endSearch(true); if (!t) return; } else { rsearch = reverseSearchType(rsearch, t); showSearch(); return; }
      }
      if (lastEscHintMs || armed) { lastEscHintMs = 0; armed = null; if (transientHint) setHint(null); }
      const text = printableText(ev.text);
      if (!text) return;
      const before = input;
      if (ev.kind === 'paste') {
        const body = text.replace(/\n+$/, '');
        const ins = shouldCollapsePaste(body) ? pastes.add(body) : body;
        const st = insertAt({ text: input, cursor: cursorPos }, ins);
        input = st.text; cursorPos = st.cursor;
        historyIndex = -1;
        updateAutocomplete();
        redraw();
        return;
      }
      const st = insertAt({ text: input, cursor: cursorPos }, text);
      input = st.text; cursorPos = st.cursor;
      textChanged(before);
      // For several characters at once do an immediate redraw to keep the cursor in sync; for one character use the debounced redraw
      if (text.length > 1) redraw(); else scheduleRedraw();
    };

    // One entry for every event: Ctrl+Z / Alt+Z are the history's; everything else goes to the handlers above and is then observed (the box as
    // it is now against the last recorded state; core undoHistory decides what is a step). While Ctrl+R is open the box shows a match, not an
    // edit: nothing is recorded until the search ends, then the result (accepted match or the draft) is one step against the draft.
    const handleEvent = (ev: InputEvent) => {
      if (!rsearch) {
        const act = undoKeyAction(ev);
        if (act) {
          if (armed) { armed = null; setHint(null); }
          if (lastEscHintMs) { lastEscHintMs = 0; if (transientHint) setHint(null); }
          const snap = act === 'undo' ? undo.undo() : undo.redo();
          if (snap) { input = snap.text; cursorPos = snap.cursor; historyIndex = -1; updateAutocomplete(); }
          redraw();
          return;
        }
      }
      const wasSearching = rsearch !== null;
      handleEventInner(ev);
      if (!active || rsearch) return;   // sent (a new box starts a new history) / a search is open
      undo.observe({ text: input, cursor: cursorPos }, wasSearching ? 'replace' : ev);
    };

    const me: ActiveRawQuestion = {
      isEmpty: () => !input.trim(),
      draft: () => { const full = pastes.expand(input); return full === input ? { text: input, cursor: cursorPos } : { text: full, cursor: full.length }; },
      lastKeyMs: options.initialLastKeyMs ?? Date.now(),
      inject: (text: string) => {
        if (activeQuestion !== me) return;
        rsearch = null; searchLine = null;
        input = text; cursorPos = text.length;
        finish(text, text);   // echoes the prompt like a typed one
      },
    };
    activeQuestion = me;
    process.stdin.on('data', handleData);
    if (options.initialKeys) handleData(options.initialKeys);
  });
}

/**
 * Simple wrapper that mimics readline.question interface
 */
export function createRawReadline(options: RawInputOptions) {
  return {
    question: async (_prompt: string, callback: (answer: string) => void) => {
      const answer = await rawQuestion(options);
      callback(answer);
    },
    close: () => {
      if (process.stdin.isTTY) {
        try {
          process.stdin.setRawMode(false);
        } catch {
          // Ignore errors if stdin is already closed or in unexpected state
        }
      }
    }
  };
}
