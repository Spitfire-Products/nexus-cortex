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
import { decideIdleCtrlC } from '@nexus-cortex/core';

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

// Bracketed paste mode markers (some terminals send these)
const PASTE_START = `${CSI}200~`;
const PASTE_END = `${CSI}201~`;

/**
 * Calculate display width of a string (accounting for wide characters)
 * Wide characters (emoji, CJK) take 2 columns
 */
function getDisplayWidth(str: string): number {
  return stringCells(str);
}

function getDisplayWidthUpTo(str: string, charPos: number): number {
  return getDisplayWidth(str.slice(0, charPos));
}

/**
 * Calculate multiline metrics for input with explicit newlines and terminal wrapping
 * Returns info about total visual lines and cursor position
 */
function getMultilineMetrics(
  input: string,
  cursorPos: number,
  termWidth: number,
  prefixWidth: number
): {
  totalVisualLines: number;
  cursorVisualRow: number;
  cursorVisualCol: number;
} {
  const lines = input.split('\n');
  let totalVisualLines = 0;
  let cursorVisualRow = 0;
  let cursorVisualCol = 0;
  let charCount = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    const lineDisplayWidth = getDisplayWidth(line);
    // First line has prefix, subsequent lines start at column 0
    const effectiveWidth = lineIdx === 0 ? prefixWidth + lineDisplayWidth : lineDisplayWidth;
    const lineVisualRows = Math.max(1, Math.ceil(effectiveWidth / termWidth) || 1);

    // Check if cursor is on this line
    const lineStart = charCount;
    const lineEnd = charCount + line.length;

    if (cursorPos >= lineStart && cursorPos <= lineEnd) {
      // Cursor is on this line
      const posInLine = cursorPos - lineStart;
      const displayPosInLine = getDisplayWidthUpTo(line, posInLine);
      const absoluteCol = lineIdx === 0 ? prefixWidth + displayPosInLine : displayPosInLine;

      cursorVisualRow = totalVisualLines + Math.floor(absoluteCol / termWidth);
      cursorVisualCol = absoluteCol % termWidth;
    }

    totalVisualLines += lineVisualRows;
    charCount += line.length + 1; // +1 for newline
  }

  return { totalVisualLines, cursorVisualRow, cursorVisualCol };
}

/**
 * Find the character position in input that corresponds to a visual row/col
 * Used for up/down arrow navigation in multiline input
 */
function findCharPosForVisualPosition(
  input: string,
  targetRow: number,
  targetCol: number,
  termWidth: number,
  prefixWidth: number
): number {
  const lines = input.split('\n');
  let currentVisualRow = 0;
  let charCount = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    const lineDisplayWidth = getDisplayWidth(line);
    // First line has prefix, subsequent lines start at column 0
    const effectiveWidth = lineIdx === 0 ? prefixWidth + lineDisplayWidth : lineDisplayWidth;
    const lineVisualRows = Math.max(1, Math.ceil(effectiveWidth / termWidth) || 1);

    // Check if target row is within this line's visual rows
    if (targetRow >= currentVisualRow && targetRow < currentVisualRow + lineVisualRows) {
      // Target is on this line - find exact character position
      const rowWithinLine = targetRow - currentVisualRow;
      const targetDisplayPos = rowWithinLine * termWidth + targetCol - (rowWithinLine === 0 && lineIdx === 0 ? prefixWidth : 0);

      // Find character position for this display position within the line
      let displayWidth = 0;
      for (let i = 0; i < line.length; i++) {
        const charWidth = getDisplayWidth(line.charAt(i));
        if (displayWidth >= targetDisplayPos) {
          return charCount + i;
        }
        displayWidth += charWidth;
      }
      // If we reach end of line, return end of line position
      return charCount + line.length;
    }

    currentVisualRow += lineVisualRows;
    charCount += line.length + 1; // +1 for newline
  }

  // If target row is beyond input, return end of input
  return input.length;
}

/**
 * Check if a character is a word character (alphanumeric or underscore)
 */
function isWordChar(char: string): boolean {
  return /[\w\u00C0-\u024F\u1E00-\u1EFF]/.test(char);
}

/**
 * Find the start of the previous word from cursor position
 * Mimics Option+Left behavior: skip whitespace, then skip word chars
 */
function findPrevWordStart(str: string, pos: number): number {
  if (pos <= 0) return 0;

  let i = pos - 1;

  // Skip any whitespace/non-word chars immediately before cursor
  while (i > 0 && !isWordChar(str[i]!)) {
    i--;
  }

  // Now skip the word characters to find the start of the word
  while (i > 0 && isWordChar(str[i - 1]!)) {
    i--;
  }

  return i;
}

/**
 * Find the end of the next word from cursor position
 * Mimics Option+Right behavior: skip current word, then skip whitespace
 */
function findNextWordEnd(str: string, pos: number): number {
  if (pos >= str.length) return str.length;

  let i = pos;

  // Skip current word characters
  while (i < str.length && isWordChar(str[i]!)) {
    i++;
  }

  // Skip whitespace/non-word chars to reach the next word
  while (i < str.length && !isWordChar(str[i]!)) {
    i++;
  }

  return i;
}

export interface RawInputOptions {
  getStatusState: () => StatusLineState;
  theme: any;
  onToggleThinking?: () => void;
  onToggleAutoApprove?: () => void;
  onToggleDocuments?: () => void;
  onEscape?: () => void;
  /** Text already in the input line when it opens, cursor at its end (what was typed during the turn that just ended). */
  initialValue?: string;
}

// Track frame state for redraws
let lastFrameTotalLines = 0;
let lastCursorRowInFrame = 0; // Which row (0-indexed from top of frame) cursor is on
// The rows of the last draw as DRAWN (cells per logical row + where the cursor was parked): a resize re-wraps them, so the lift counts
// ceil(cells / newWidth) per row from this record (frameLayout.ts), not the physical row count remembered from the old width.
let lastDrawn: DrawnFrame | null = null;
const plainCells = (line: string): number => stringCells(line.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, ''));

// Module-level history that persists across rawQuestion calls
const inputHistory: string[] = [];
const MAX_HISTORY_SIZE = 100;

/**
 * The question waiting for input right now, if any (2026-11-14: the in-session scheduler submits a due job as a turn only while the box
 * is EMPTY and the user has been quiet; inject() resolves the pending question with the job's prompt exactly as if it had been typed).
 */
export interface ActiveRawQuestion { isEmpty(): boolean; lastKeyMs: number; inject(text: string): void }
let activeQuestion: ActiveRawQuestion | null = null;
export const activeRawQuestion = (): ActiveRawQuestion | null => activeQuestion;

/**
 * Draw the input frame with status line below
 *
 * Uses explicit line counting and cursor movement (not save/restore which fails on scroll).
 * Supports multiline input with explicit newlines and terminal wrapping.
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
  const shortcuts = truncateCells(' / commands • ←→↑↓ nav • ⌥←→ word • ⌥↑↓ 5 lines • ⌥⌫ del word', Math.max(1, termWidth - 1));

  const prefixWidth = 3; // " > "
  const prefix = theme.colors.info(' > ');

  // Calculate multiline metrics (handles explicit newlines + terminal wrapping)
  const metrics = getMultilineMetrics(inputLine, cursorPos, termWidth, prefixWidth);
  const inputLinesCount = metrics.totalVisualLines;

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

  // Record the rows as drawn (cells per logical row) for the next resize
  const drawnRows: number[] = autocompleteLines.map(plainCells);
  drawnRows.push(borderWidth);
  const inputRowStart = drawnRows.length;
  const logicalInput = inputLine.split('\n');
  logicalInput.forEach((l, i) => drawnRows.push((i === 0 ? prefixWidth : 0) + stringCells(l)));
  drawnRows.push(borderWidth, stringCells(shortcuts), plainCells(statusLine));
  let cursorLogical = 0; let cursorLeft = 0; { let seen = 0;
    for (let i = 0; i < logicalInput.length; i++) {
      const len = logicalInput[i]!.length;
      if (cursorPos <= seen + len || i === logicalInput.length - 1) { cursorLogical = i; cursorLeft = (i === 0 ? prefixWidth : 0) + stringCells(logicalInput[i]!.slice(0, Math.max(0, cursorPos - seen))); break; }
      seen += len + 1;
    } }
  lastDrawn = { rowCells: drawnRows, cursorRow: inputRowStart + cursorLogical, cursorCells: cursorLeft };

  // Draw autocomplete popup (if visible) - above the input box
  for (const line of autocompleteLines) {
    w(ANSI.clearLine);
    w(line + '\n');
  }

  // Draw top border
  w(ANSI.clearLine);
  w(theme.dimmed('─'.repeat(borderWidth)) + '\n');

  // Draw input line(s) - terminal handles wrapping naturally
  // For multiline input, we need to clear each line as we go
  const inputLines = inputLine.split('\n');
  for (let i = 0; i < inputLines.length; i++) {
    w(ANSI.clearLine);
    if (i === 0) {
      w(prefix + inputLines[i]);
    } else {
      w(inputLines[i]);
    }
    w(ANSI.clearToEnd);
    if (i < inputLines.length - 1) {
      w('\n');
    }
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
  if (metrics.cursorVisualRow > 0) {
    w(ANSI.cursorDown(metrics.cursorVisualRow));
  }

  // Move to correct column (1-indexed for ANSI)
  w(ANSI.cursorToColumn(metrics.cursorVisualCol + 1));

  process.stdout.write(syncFrame(parts.join('')));

  // Track where cursor ends up (row within frame, 0-indexed from top)
  // Cursor is at: autocomplete lines + top border (row 0) + 1 + cursorVisualRow
  lastCursorRowInFrame = autocompleteLineCount + 1 + metrics.cursorVisualRow;
}

/**
 * Reset frame position tracking (call when starting new input session)
 */
function resetFramePosition(): void {
  lastFrameTotalLines = 0;
  lastCursorRowInFrame = 0;
  lastDrawn = null;
}

/**
 * Clear the input frame completely (erase all lines)
 * This ensures the frame doesn't appear in scrollback history
 * Optionally echoes the submitted input text
 */
function clearInputFrame(input: string, theme: any): void {
  // Move to top of frame using tracked cursor position
  if (lastCursorRowInFrame > 0) {
    process.stdout.write('\r');
    process.stdout.write(ANSI.cursorUp(lastCursorRowInFrame));
  }

  // Clear all lines of the frame + extra padding we added
  const totalLinesToClear = lastFrameTotalLines + 5; // frame + padding
  for (let i = 0; i < totalLinesToClear; i++) {
    process.stdout.write(ANSI.clearLine);
    if (i < totalLinesToClear - 1) {
      process.stdout.write('\n');
    }
  }

  // Move back to top
  process.stdout.write(ANSI.cursorUp(totalLinesToClear - 1));
  process.stdout.write('\r');

  // Reset frame position tracking
  lastFrameTotalLines = 0;
  lastCursorRowInFrame = 0;
  lastDrawn = null;

  // Echo just the user's input for history
  if (input.trim()) {
    process.stdout.write(theme.colors.info('> ') + input + '\n');
  }
}

/**
 * Prompt for input with persistent status line below
 */
export function rawQuestion(options: RawInputOptions): Promise<string> {
  return new Promise((resolve) => {
    let input = options.initialValue ?? '';
    let cursorPos = input.length;
    let historyIndex = -1;  // -1 means not browsing history
    let drawTimeout: ReturnType<typeof setTimeout> | null = null;
    let lastCtrlCMs = 0;

    // Reset frame position for new input session
    resetFramePosition();

    // Debounced redraw to prevent flickering during paste
    const scheduleRedraw = () => {
      if (drawTimeout) {
        clearTimeout(drawTimeout);
      }
      drawTimeout = setTimeout(() => {
        drawInputFrame(input, cursorPos, options);
        drawTimeout = null;
      }, 16);  // ~60fps max
    };

    // Initial draw
    drawInputFrame(input, cursorPos, options);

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
        drawInputFrame(input, cursorPos, options, lift);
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

    // Escape-sequence reassembly (TUI_UX_BACKLOG_2026-08-16 L-03): stdin can
    // split an arrow key across reads — ESC arrives alone, then '[B'. The old
    // whole-chunk matching hit the bare-ESC branch (closing the palette) and
    // then typed the literal '[B' into the input. Buffer any chunk that is an
    // incomplete escape prefix and briefly wait for the rest; a bare ESC that
    // stays bare for 30ms is delivered as the real ESC key.
    let pendingEsc = '';
    let escTimeout: ReturnType<typeof setTimeout> | null = null;
    const isIncompleteEscape = (s: string): boolean => {
      if (s === '\x1b') return true;
      if (!s.startsWith('\x1b[') && !s.startsWith('\x1bO')) return false;
      // A CSI sequence ends at the first final byte (0x40-0x7E) after the introducer
      return !/[\x40-\x7e]/.test(s.slice(2));
    };
    const handleData = (data: Buffer) => {
      if (activeQuestion) activeQuestion.lastKeyMs = Date.now();
      if (escTimeout) { clearTimeout(escTimeout); escTimeout = null; }
      const str = pendingEsc + data.toString();
      pendingEsc = '';
      if (isIncompleteEscape(str)) {
        pendingEsc = str;
        escTimeout = setTimeout(() => {
          const flush = pendingEsc;
          pendingEsc = '';
          escTimeout = null;
          // Only a genuinely bare ESC is a keypress; drop truncated garbage.
          if (flush === '\x1b') processInput('\x1b');
        }, 30);
        return;
      }
      processInput(str);
    };

    const processInput = (str: string) => {
      // Handle special keys
      if (str === '\r' || str === '\n') {
        // Enter - RUN the selected palette command (P0-2). Matches neoncortex
        // (CortexApp.tsx useInput: key.return with suggestions visible submits
        // selected.fullPath immediately) and this palette's own footer hint
        // ("Tab complete • Enter run"). Tab remains the complete-only key.
        // Previously Enter only accepted the completion, so /help and /exit
        // appeared dead — the input was refilled and never submitted.
        if (slashCommandAutocomplete.isVisible()) {
          const newInput = slashCommandAutocomplete.accept();
          if (newInput !== null) {
            input = newInput;
            cursorPos = input.length;
            // fall through to submit below
          }
        }

        // Hide autocomplete before submitting
        slashCommandAutocomplete.hide();

        try {
          process.stdin.removeListener('data', handleData);
        } catch {
          // Ignore errors during listener removal
        }
        removeResizeListener();
        if (escTimeout) { clearTimeout(escTimeout); escTimeout = null; }
        if (process.stdin.isTTY) {
          try {
            process.stdin.setRawMode(false);
          } catch {
            // Ignore errors if stdin is already closed or in unexpected state
          }
        }
        // Cancel any pending debounced redraw and do a final synchronous draw
        // to ensure frame metrics are accurate before clearing
        if (drawTimeout) {
          clearTimeout(drawTimeout);
          drawTimeout = null;
        }
        // Final draw to update lastCursorRowInFrame with current input state
        drawInputFrame(input, cursorPos, options);
        clearInputFrame(input, options.theme);
        if (input.trim()) {
          // Add to persistent history, avoiding duplicates of the last entry
          if (inputHistory.length === 0 || inputHistory[inputHistory.length - 1] !== input) {
            inputHistory.push(input);
            // Trim history if it exceeds max size
            if (inputHistory.length > MAX_HISTORY_SIZE) {
              inputHistory.shift();
            }
          }
        }
        if (activeQuestion === me) activeQuestion = null;
        resolve(input);
        return;
      }

      if (str === '\x03') {
        // Ctrl+C at the idle prompt (core decideIdleCtrlC, same rule as neoncortex): a line that holds text is cleared and the TUI stays;
        // an empty line, or a second press within a second, exits.
        const nowMs = Date.now();
        if (decideIdleCtrlC(input.length > 0, lastCtrlCMs, nowMs) === 'clear') {
          lastCtrlCMs = nowMs;
          input = '';
          cursorPos = 0;
          historyIndex = -1;
          slashCommandAutocomplete.hide();
          drawInputFrame(input, cursorPos, options);
          return;
        }
        // Ctrl+C - clean exit via signal handler
        if (process.stdin.isTTY) {
          try {
            process.stdin.setRawMode(false);
          } catch {
            // Ignore errors if stdin is already closed or in unexpected state
          }
        }
        process.kill(process.pid, 'SIGINT');
        return;
      }

      if (str === '\x1b') {
        // Escape - hide autocomplete if visible, otherwise call onEscape
        if (slashCommandAutocomplete.isVisible()) {
          slashCommandAutocomplete.hide();
          drawInputFrame(input, cursorPos, options);
          return;
        }
        if (options.onEscape) {
          options.onEscape();
        }
        return;
      }

      if (str === '\x09') {
        // Tab - accept autocomplete if visible, otherwise toggle thinking
        if (slashCommandAutocomplete.isVisible()) {
          const newInput = slashCommandAutocomplete.accept();
          if (newInput !== null) {
            input = newInput + ' '; // Add space after command for arguments
            cursorPos = input.length;
            updateAutocomplete();
            drawInputFrame(input, cursorPos, options);
          }
          return;
        }
        if (options.onToggleThinking) {
          options.onToggleThinking();
          drawInputFrame(input, cursorPos, options);
        }
        return;
      }

      if (str === '\x1b[Z') {
        // Shift+Tab - toggle auto-approve
        if (options.onToggleAutoApprove) {
          options.onToggleAutoApprove();
          drawInputFrame(input, cursorPos, options);
        }
        return;
      }

      // Backspace or Ctrl+H
      if (str === '\x7f' || str === '\b' || str === '\x08') {
        if (cursorPos > 0) {
          input = input.slice(0, cursorPos - 1) + input.slice(cursorPos);
          cursorPos--;
          historyIndex = -1;  // Reset history browsing when input is modified
          updateAutocomplete(); // Update autocomplete after deletion
          scheduleRedraw();
        }
        return;
      }

      // Left arrow or Ctrl+B (emacs style)
      if (str === '\x1b[D' || str === '\x02') {
        if (cursorPos > 0) {
          cursorPos--;
          drawInputFrame(input, cursorPos, options);
        }
        return;
      }

      // Right arrow or Ctrl+F (emacs style)
      if (str === '\x1b[C' || str === '\x06') {
        if (cursorPos < input.length) {
          cursorPos++;
          drawInputFrame(input, cursorPos, options);
        }
        return;
      }

      // Home key - go to start of line
      if (str === '\x1b[H' || str === '\x1b[1~' || str === '\x1bOH') {
        cursorPos = 0;
        drawInputFrame(input, cursorPos, options);
        return;
      }

      // End key - go to end of line
      if (str === '\x1b[F' || str === '\x1b[4~' || str === '\x1bOF') {
        cursorPos = input.length;
        drawInputFrame(input, cursorPos, options);
        return;
      }

      // Ctrl+D - delete character forward (like Delete key)
      if (str === '\x04') {
        if (cursorPos < input.length) {
          input = input.slice(0, cursorPos) + input.slice(cursorPos + 1);
          historyIndex = -1;  // Reset history browsing
          drawInputFrame(input, cursorPos, options);
        }
        return;
      }

      // Option+Left or Ctrl+Left - jump to previous word
      // Option: \x1bb (ESC b) or \x1b[1;3D
      // Ctrl: \x1b[1;5D
      if (str === '\x1bb' || str === '\x1b[1;3D' || str === '\x1b[1;5D') {
        cursorPos = findPrevWordStart(input, cursorPos);
        drawInputFrame(input, cursorPos, options);
        return;
      }

      // Option+Right or Ctrl+Right - jump to next word
      // Option: \x1bf (ESC f) or \x1b[1;3C
      // Ctrl: \x1b[1;5C
      if (str === '\x1bf' || str === '\x1b[1;3C' || str === '\x1b[1;5C') {
        cursorPos = findNextWordEnd(input, cursorPos);
        drawInputFrame(input, cursorPos, options);
        return;
      }

      // Option+Up or Ctrl+Up - jump 5 lines up
      // Option: \x1b[1;3A, Ctrl: \x1b[1;5A
      if (str === '\x1b[1;3A' || str === '\x1b[1;5A') {
        const termWidth = process.stdout.columns || 80;
        const prefixWidth = 3;
        const metrics = getMultilineMetrics(input, cursorPos, termWidth, prefixWidth);
        const targetRow = Math.max(0, metrics.cursorVisualRow - 5);
        if (targetRow !== metrics.cursorVisualRow) {
          cursorPos = findCharPosForVisualPosition(input, targetRow, metrics.cursorVisualCol, termWidth, prefixWidth);
          drawInputFrame(input, cursorPos, options);
        }
        return;
      }

      // Option+Down or Ctrl+Down - jump 5 lines down
      // Option: \x1b[1;3B, Ctrl: \x1b[1;5B
      if (str === '\x1b[1;3B' || str === '\x1b[1;5B') {
        const termWidth = process.stdout.columns || 80;
        const prefixWidth = 3;
        const metrics = getMultilineMetrics(input, cursorPos, termWidth, prefixWidth);
        const targetRow = Math.min(metrics.totalVisualLines - 1, metrics.cursorVisualRow + 5);
        if (targetRow !== metrics.cursorVisualRow) {
          cursorPos = findCharPosForVisualPosition(input, targetRow, metrics.cursorVisualCol, termWidth, prefixWidth);
          drawInputFrame(input, cursorPos, options);
        }
        return;
      }

      // Option+Backspace - delete previous word
      // macOS sends \x1b\x7f (ESC DEL)
      if (str === '\x1b\x7f') {
        const newPos = findPrevWordStart(input, cursorPos);
        input = input.slice(0, newPos) + input.slice(cursorPos);
        cursorPos = newPos;
        historyIndex = -1;  // Reset history browsing
        drawInputFrame(input, cursorPos, options);
        return;
      }

      // Ctrl+W - delete previous word (bash-style)
      if (str === '\x17') {
        const newPos = findPrevWordStart(input, cursorPos);
        input = input.slice(0, newPos) + input.slice(cursorPos);
        cursorPos = newPos;
        historyIndex = -1;  // Reset history browsing
        drawInputFrame(input, cursorPos, options);
        return;
      }

      // Option+Delete or Ctrl+Delete - delete next word
      // Option: \x1bd (ESC d) or \x1b[3;3~
      // Ctrl: \x1b[3;5~
      if (str === '\x1bd' || str === '\x1b[3;3~' || str === '\x1b[3;5~') {
        const endPos = findNextWordEnd(input, cursorPos);
        input = input.slice(0, cursorPos) + input.slice(endPos);
        historyIndex = -1;  // Reset history browsing
        drawInputFrame(input, cursorPos, options);
        return;
      }

      // Forward delete (Fn+Backspace on Mac, Delete key)
      // Sends \x1b[3~
      if (str === '\x1b[3~') {
        if (cursorPos < input.length) {
          input = input.slice(0, cursorPos) + input.slice(cursorPos + 1);
          historyIndex = -1;  // Reset history browsing
          drawInputFrame(input, cursorPos, options);
        }
        return;
      }

      if (str === '\x1b[A') {
        // Up arrow - navigate autocomplete when visible, otherwise normal behavior
        if (slashCommandAutocomplete.isVisible()) {
          slashCommandAutocomplete.moveUp();
          drawInputFrame(input, cursorPos, options);
          return;
        }

        // Navigate visual lines (including newlines), then jump to beginning, then history
        const termWidth = process.stdout.columns || 80;
        const prefixWidth = 3;
        const metrics = getMultilineMetrics(input, cursorPos, termWidth, prefixWidth);

        if (metrics.cursorVisualRow > 0) {
          // Move cursor up one visual row - find char position for target row
          const targetRow = metrics.cursorVisualRow - 1;
          const targetCol = metrics.cursorVisualCol;
          cursorPos = findCharPosForVisualPosition(input, targetRow, targetCol, termWidth, prefixWidth);
          drawInputFrame(input, cursorPos, options);
        } else if (cursorPos > 0) {
          // At first visual row but not at beginning - jump to beginning
          cursorPos = 0;
          drawInputFrame(input, cursorPos, options);
        } else {
          // At first visual row AND at beginning - access history
          if (inputHistory.length > 0 && historyIndex < inputHistory.length - 1) {
            historyIndex++;
            input = inputHistory[inputHistory.length - 1 - historyIndex] || '';
            cursorPos = input.length;
            drawInputFrame(input, cursorPos, options);
          }
        }
        return;
      }

      if (str === '\x1b[B') {
        // Down arrow - navigate autocomplete when visible, otherwise normal behavior
        if (slashCommandAutocomplete.isVisible()) {
          slashCommandAutocomplete.moveDown();
          drawInputFrame(input, cursorPos, options);
          return;
        }

        // Navigate visual lines (including newlines), then jump to end of text
        const termWidth = process.stdout.columns || 80;
        const prefixWidth = 3;
        const metrics = getMultilineMetrics(input, cursorPos, termWidth, prefixWidth);

        if (metrics.cursorVisualRow < metrics.totalVisualLines - 1) {
          // Move cursor down one visual row - find char position for target row
          const targetRow = metrics.cursorVisualRow + 1;
          const targetCol = metrics.cursorVisualCol;
          cursorPos = findCharPosForVisualPosition(input, targetRow, targetCol, termWidth, prefixWidth);
          drawInputFrame(input, cursorPos, options);
        } else if (cursorPos < input.length) {
          // At last visual row but not at end - jump to end of text
          cursorPos = input.length;
          drawInputFrame(input, cursorPos, options);
        }
        // If already at end of last row, do nothing
        return;
      }

      if (str === '\x01') {
        // Ctrl+A - start of line
        cursorPos = 0;
        drawInputFrame(input, cursorPos, options);
        return;
      }

      if (str === '\x05') {
        // Ctrl+E - toggle document expand/collapse
        if (options.onToggleDocuments) {
          options.onToggleDocuments();
          drawInputFrame(input, cursorPos, options);
        }
        return;
      }

      if (str === '\x0b') {
        // Ctrl+K - kill to end of line
        input = input.slice(0, cursorPos);
        historyIndex = -1;  // Reset history browsing
        drawInputFrame(input, cursorPos, options);
        return;
      }

      if (str === '\x15') {
        // Ctrl+U - kill whole line
        input = '';
        cursorPos = 0;
        historyIndex = -1;  // Reset history browsing
        drawInputFrame(input, cursorPos, options);
        return;
      }

      // Regular character input (handles both single chars and paste)
      // Strip bracketed paste mode markers if present
      let cleanStr = str;
      if (cleanStr.includes(PASTE_START)) {
        cleanStr = cleanStr.replace(PASTE_START, '');
      }
      if (cleanStr.includes(PASTE_END)) {
        cleanStr = cleanStr.replace(PASTE_END, '');
      }

      // Normalize line endings: \r\n -> \n, \r -> \n
      cleanStr = cleanStr.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

      // Filter to printable characters and newlines (including Unicode)
      let printable = '';
      for (const char of cleanStr) {
        const code = char.codePointAt(0) || 0;
        // Accept printable ASCII, newlines, and all Unicode above ASCII
        // Reject control characters (0x00-0x1F except newline 0x0A, and 0x7F)
        if ((code >= 0x20 && code !== 0x7F) || code === 0x0A) {
          printable += char;
        }
      }

      if (printable.length > 0) {
        // Insert all printable characters at cursor position
        input = input.slice(0, cursorPos) + printable + input.slice(cursorPos);
        cursorPos += printable.length;
        historyIndex = -1;  // Reset history browsing when input is modified

        // Update autocomplete suggestions
        updateAutocomplete();

        // For paste (multiple characters), do immediate redraw to keep cursor in sync
        // For single char, use debounced redraw
        if (printable.length > 1) {
          if (drawTimeout) {
            clearTimeout(drawTimeout);
            drawTimeout = null;
          }
          drawInputFrame(input, cursorPos, options);
        } else {
          scheduleRedraw();
        }
      }
    };

    const me: ActiveRawQuestion = {
      isEmpty: () => !input.trim(),
      lastKeyMs: Date.now(),
      inject: (text: string) => {
        if (activeQuestion !== me) return;
        activeQuestion = null;
        try { process.stdin.removeListener('data', handleData); } catch { /* gone */ }
        removeResizeListener();
        if (escTimeout) { clearTimeout(escTimeout); escTimeout = null; }
        if (drawTimeout) { clearTimeout(drawTimeout); drawTimeout = null; }
        if (process.stdin.isTTY) { try { process.stdin.setRawMode(false); } catch { /* stdin closed */ } }
        input = text; cursorPos = text.length;
        drawInputFrame(input, cursorPos, options);
        clearInputFrame(input, options.theme);   // echoes the prompt like a typed one
        resolve(text);
      },
    };
    activeQuestion = me;
    process.stdin.on('data', handleData);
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
