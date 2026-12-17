/**
 * Streaming output handler for the line-based REPL (fuzzycortex).
 *
 * During a turn the output flows as plain scrollback text and a three-row composer is kept just below it for the WHOLE turn:
 *   row 1  status (the working spinner, or a thin rule when idle between phases)
 *   row 2  the line being typed
 *   row 3  a one-line hint (core midTurnHint(): "Type next message (queues) · /help /about /thinking run now, other /commands wait")
 * Every write (ours and any console.log from the rest of the REPL) goes through one place that lifts the composer, writes, and puts it back,
 * so streamed text is never overwritten by the input line. No scroll regions are used.
 * When stdout is not a terminal the composer is not drawn and the old behaviour (spinner on the cursor line, keystrokes captured silently) applies.
 */

import {
  decideMidTurn, midTurnHint, KeyTokenizer, applyEditKey, PasteStore, shouldCollapsePaste, pasteAtoms, ComposerUndo,
  type InputEvent, type KeyEvent,
} from '@nexus-cortex/core';
import { enableBracketedPaste, disableBracketedPaste } from './bracketedPaste.js';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function formatElapsed(ms: number): string {
  if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}

export interface PersistentInputOptions {
  getStatusState: () => any;
  theme: any;
  onToggleThinking?: () => void;
  onToggleAutoApprove?: () => void;
  onToggleDocuments?: () => void;
  onEscape?: () => void;
  /**
   * Ctrl+C while the composer is live (a turn is streaming). Return true when the REPL handled it (it aborted the turn through the same core
   * abort path as ESC and the prompt comes back); false or absent keeps the old behaviour: restore the terminal and raise SIGINT (exit).
   */
  onInterrupt?: () => boolean;
  /** Where the one-line mid-turn notice goes (default: printLine, dimmed). */
  notify?: (line: string) => void;
  /**
   * Runs a slash command at once while a turn streams (only display commands the core policy marks `run-now`). When absent, those commands
   * are queued for the end of the turn like every other command.
   */
  onRunNow?: (line: string) => Promise<void> | void;
  /**
   * The REPL's readline also sees every key and echoes it; while the composer shows the typed line that echo must be off. Called with true
   * when the composer is up and false when it is removed.
   */
  onEchoMute?: (muted: boolean) => void;
}

import { cellWidth, stringCells, truncateCells } from './cellWidth.js';
import { liftForResize, type DrawnFrame } from './frameLayout.js';
import { syncFrame } from './syncOutput.js';
import { recordSent } from './promptHistoryStore.js';
export { cellWidth, stringCells };

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
export const COMPOSER_HINT = midTurnHint(); // from the core mid-turn policy table: names exactly the commands that run at once

export class PersistentInput {
  private options: PersistentInputOptions;
  private queuedMessages: string[] = [];
  private isStreaming: boolean = false;
  private inputHandler: ((data: Buffer) => void) | null = null;
  private currentInput: string = '';
  private kill: string = '';
  private pastes = new PasteStore();
  // Ctrl+Z / Alt+Z while a turn streams (core ComposerUndo, the model both composers share); the cursor of this one-row box is always at the end
  private undo = new ComposerUndo();
  private tokenizer = new KeyTokenizer();
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private spinnerFrame: number = 0;
  private spinnerStartTime: number = 0;
  private spinnerPhase: string = 'Thinking';
  private spinnerVisible: boolean = false;
  // The retry line (core formatRetryLine): while a provider call waits to be retried the spinner row says so instead of the phase; null = no retry pending.
  private retryText: string | null = null;
  private phaseBeforeRetry: string = 'Thinking';
  private spinnerStartedForRetry = false;
  // Composer (the visible input rows) state
  private composerInstalled = false;
  private composerPaused = false;
  private footerShown = false;
  private drawnLead = false;
  private drawnCol = 0;
  private softWrapped = false; // the cursor row was reached by a forced wrap: one leading newline of the next write is already done
  private lastStatusCells = 0;
  private lastInputCells = 0;
  private drawnWidth = 0; // the width the rows were last laid out for (a refresh at another width must re-lay-out, not patch one row)
  private resizeHandler: (() => void) | null = null;
  private col = 0; // columns written on the cursor's row (tracked from what is written)
  private origWrite: typeof process.stdout.write | null = null;
  private unwrapped: typeof process.stdout.write | null = null;

  constructor(options: PersistentInputOptions) {
    this.options = options;
  }

  /**
   * Start streaming mode - captures keystrokes but doesn't show input box
   */
  startCapture(): void {
    this.isStreaming = true;
    // currentInput is kept across back-to-back turns (a queued message starting right after this one): text typed but not sent
    // is handed to the next prompt by takeUnsubmitted(), never dropped.

    // Enable raw mode for keystroke capture
    // Use try-catch to prevent crashes if stdin is in an unexpected state
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(true);
      } catch {
        // Ignore errors if stdin is already closed or in unexpected state
      }
    }
    process.stdin.resume();
    enableBracketedPaste();

    this.tokenizer = new KeyTokenizer();
    this.undo.reset({ text: this.currentInput, cursor: this.currentInput.length });   // text kept from the last turn is where the history starts
    this.inputHandler = (data: Buffer) => this.handleInput(data);
    process.stdin.on('data', this.inputHandler);
    this.installComposer();
  }

  // ---- composer ------------------------------------------------------------------------------------------------------------------------

  private width(): number {
    const w = process.stdout.columns;
    return typeof w === 'number' && w >= 20 ? w : 80;
  }

  private composerLive(): boolean {
    return this.composerInstalled && !this.composerPaused;
  }

  private installComposer(): void {
    if (this.composerInstalled || !process.stdout.isTTY || (process.stdout.columns ?? 80) < 20) return;
    this.composerInstalled = true;
    this.composerPaused = false;
    this.col = 0;
    this.footerShown = false;
    this.unwrapped = process.stdout.write;
    const orig = process.stdout.write.bind(process.stdout) as typeof process.stdout.write;
    this.origWrite = orig;
    process.stdout.write = ((chunk: any, enc?: any, cb?: any): boolean => {
      if (!this.composerLive()) return orig(chunk, enc, cb);
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      const callback = typeof enc === 'function' ? enc : cb;
      return orig(this.compose(text), 'utf8', callback);
    }) as typeof process.stdout.write;
    this.resizeHandler = () => this.handleResize();
    process.stdout.on('resize', this.resizeHandler);
    try { this.options.onEchoMute?.(true); } catch { /* echo stays on; the composer still works */ }
    this.raw(this.drawFooter());
  }

  private uninstallComposer(): void {
    if (!this.composerInstalled) return;
    if (this.resizeHandler) { process.stdout.removeListener('resize', this.resizeHandler); this.resizeHandler = null; }
    this.raw(this.clearFooter());
    if (this.unwrapped) process.stdout.write = this.unwrapped;
    this.unwrapped = null;
    this.origWrite = null;
    this.composerInstalled = false;
    this.composerPaused = false;
    try { this.options.onEchoMute?.(false); } catch { /* nothing to restore */ }
  }

  /** Write straight to the terminal, past the composer wrapper. */
  private raw(text: string): void {
    if (!text) return;
    (this.origWrite ?? process.stdout.write.bind(process.stdout))(text);
  }

  /** Lift the composer, write `text`, put the composer back — one terminal write. */
  private compose(text: string): string {
    const lift = this.clearFooter();
    if (this.softWrapped && text.length > 0) {
      this.softWrapped = false;
      text = text.replace(/^\r?\n/, ''); // the wrap was already made when the rows went up
    }
    this.advanceCol(text);
    return lift + text + this.drawFooter();
  }

  private advanceCol(text: string): void {
    const plain = text.replace(ANSI_RE, '');
    const w = this.width();
    for (const ch of plain) {
      if (ch === '\n' || ch === '\r') { this.col = 0; continue; }
      if (ch === '\b') { this.col = Math.max(0, this.col - 1); continue; }
      const cw = cellWidth(ch);
      if (cw === 0) continue;
      // a character that does not fit on the row goes to the next one
      if (this.col + cw > w) this.col = cw; else this.col += cw;
    }
  }

  private statusRow(): string {
    const w = this.width();
    if (this.spinnerVisible) {
      const frame = SPINNER_FRAMES[this.spinnerFrame % SPINNER_FRAMES.length];
      const elapsed = formatElapsed(Date.now() - this.spinnerStartTime);
      // a long phase (the retry line) is cut so the row never wraps: the frame arithmetic counts one row for it
      const phase = this.retryText !== null ? truncateCells(this.spinnerPhase, Math.max(8, w - 12 - stringCells(elapsed))) : this.spinnerPhase;
      this.lastStatusCells = stringCells(`${frame} ${phase} ${elapsed}`);
      return `\x1b[2m${frame} ${phase} \x1b[0m\x1b[2m${elapsed}\x1b[0m`;
    }
    this.lastStatusCells = Math.max(1, w - 1);   // follows the window like every other rule (was capped at 72: narrower rules were left in the scrollback)
    return `\x1b[2m${'\u2500'.repeat(this.lastStatusCells)}\x1b[0m`;
  }

  private inputRow(): { text: string; col: number } {
    const room = this.width() - 5;
    let shown = this.currentInput.replace(/[\u0000-\u001f\u007f]/g, ' ');
    if (stringCells(shown) > room) {
      // keep the tail that fits, in cells
      const chars = Array.from(shown);
      let cells = 1; // the leading ellipsis
      const keep: string[] = [];
      for (let i = chars.length - 1; i >= 0; i--) {
        const cw = cellWidth(chars[i]!);
        if (cells + cw > room) break;
        keep.unshift(chars[i]!); cells += cw;
      }
      shown = '\u2026' + keep.join('');
    }
    this.lastInputCells = 4 + stringCells(shown);
    return { text: ` \x1b[1m>\x1b[0m ${shown}`, col: 4 + stringCells(shown) };
  }

  private hintRow(): string {
    const w = this.width() - 1;
    const h = COMPOSER_HINT.length > w ? COMPOSER_HINT.slice(0, w - 1) + '\u2026' : COMPOSER_HINT;
    return `\x1b[2m${h}\x1b[0m`;
  }

  /** Draw the three rows below the cursor and park the cursor on the input row. */
  private drawFooter(): string {
    if (!this.composerLive()) return '';
    let pre = '';
    if (this.col >= this.width()) { pre = '\r\n'; this.col = 0; this.softWrapped = true; } // row exactly full: take the wrap now
    const lead = this.col > 0;
    const input = this.inputRow();
    this.footerShown = true;
    this.drawnLead = lead;
    this.drawnCol = this.col;
    this.drawnWidth = this.width();
    return pre + (lead ? '\r\n' : '') +
      `\x1b[2K${this.statusRow()}\r\n\x1b[2K${input.text}\r\n\x1b[2K${this.hintRow()}\x1b[1A\x1b[${input.col}G`;
  }

  /** Remove the rows and put the cursor back where the text left off. */
  private clearFooter(): string {
    if (!this.footerShown) return '';
    this.footerShown = false;
    const up = this.drawnLead ? 2 : 1;
    return `\x1b[${up}A` + (this.drawnLead ? `\x1b[${this.drawnCol + 1}G` : '\r') + '\x1b[J';
  }

  /**
   * The window changed size: the rows were laid out for the old width and the terminal may have re-flowed them. Lift them by the rows they now
   * take, then draw them again at the new width. A half-written text row cannot be located after a re-flow, so the rows start on the next line.
   */
  private handleResize(): void {
    if (!this.composerLive() || !this.footerShown) return;
    const w = this.width();
    // The rows as drawn (status, input, hint) against the NEW width: the terminal already re-wrapped them (frameLayout.ts).
    const frame: DrawnFrame = {
      rowCells: [this.lastStatusCells, this.lastInputCells, Math.min(COMPOSER_HINT.length, Math.max(0, this.drawnWidth - 1))],
      cursorRow: 1,
      cursorCells: this.lastInputCells,
    };
    this.footerShown = false;
    this.col = 0;
    this.raw(syncFrame(liftForResize(frame, w) + this.drawFooter()));
  }

  private refreshInputRow(): void {
    if (!this.composerLive() || !this.footerShown) return;
    if (this.width() !== this.drawnWidth) { this.handleResize(); return; }
    const input = this.inputRow();
    this.raw(`\r\x1b[2K${input.text}\x1b[${input.col}G`);
  }

  private refreshStatusRow(): void {
    if (!this.composerLive() || !this.footerShown) return;
    if (this.width() !== this.drawnWidth) { this.handleResize(); return; }
    const input = this.inputRow();
    this.raw(`\x1b[1A\r\x1b[2K${this.statusRow()}\x1b[1B\x1b[${input.col}G`);
  }

  /**
   * Stop streaming mode
   */
  stopCapture(): void {
    this.isStreaming = false;
    this.uninstallComposer();
    if (this.holdTimer) { clearTimeout(this.holdTimer); this.holdTimer = null; }
    disableBracketedPaste();

    if (this.inputHandler) {
      try {
        process.stdin.removeListener('data', this.inputHandler);
      } catch {
        // Ignore errors during listener removal
      }
      this.inputHandler = null;
    }

    // Use try-catch to prevent crashes if stdin is in an unexpected state
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore errors if stdin is already closed or in unexpected state
      }
    }

    // Add newline after streaming content
    process.stdout.write('\n');
  }

  /**
   * Handle keystrokes during streaming. Bytes become keys in the core tokenizer (several keys in one read, a paste, a key cut across reads);
   * the typed line is edited by the shared line editor with the cursor kept at the end of the single row (Ctrl+U, Ctrl+W, Alt+Backspace,
   * Backspace work; moves have no cursor to move).
   */
  private handleInput(data: Buffer): void {
    if (this.holdTimer) { clearTimeout(this.holdTimer); this.holdTimer = null; }
    for (const ev of this.tokenizer.push(data)) this.handleEvent(ev);
    const pend = this.tokenizer.pending();
    if (pend !== 'none') {
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        for (const ev of this.tokenizer.flush()) this.handleEvent(ev);
      }, pend === 'escape' ? 30 : 1000);
    }
  }

  private handleEvent(ev: InputEvent): void {
    // Ctrl+Z undo / Alt+Z redo (never a suspend: raw mode hands the byte to us, and the process ignores SIGTSTP in the other modes). Core decides
    // what the event is, including Option+Z typed as the character Ω by a terminal that does not send Option as Escape (redo when there is one).
    const act = this.undo.keyAction(ev);
    if (act) {
      const snap = act === 'undo' ? this.undo.undo() : this.undo.redo();
      if (snap) { this.currentInput = snap.text; this.refreshInputRow(); }
      return;
    }
    if (ev.kind === 'text' || ev.kind === 'paste') {
      let text = '';
      for (const ch of ev.text.replace(/\t/g, '  ')) { const c = ch.codePointAt(0) ?? 0; if ((c >= 0x20 && c !== 0x7f && !(c >= 0x80 && c <= 0x9f)) || c === 0x0a) text += ch; }
      if (ev.kind === 'paste') { text = text.replace(/\n+$/, ''); if (shouldCollapsePaste(text)) text = this.pastes.add(text); }
      if (!text) return;
      this.currentInput += text;
      this.observeInput(ev);
      this.refreshInputRow();
      return;
    }
    this.handleKey(ev);
  }

  /** Tell the undo history what the line is now (the cursor of this box is always at the end). */
  private observeInput(how: InputEvent | 'replace'): void {
    this.undo.observe({ text: this.currentInput, cursor: this.currentInput.length }, how);
  }

  private handleKey(ev: KeyEvent): void {
    const k = ev.key;
    // Ctrl+C - clean exit (let the signal handler in interactive.ts handle cleanup)
    if (ev.ctrl && !ev.alt && k === 'c') {
      if (this.options.onInterrupt?.()) return;
      this.stopCapture();
      // Emit SIGINT to trigger proper cleanup handlers
      process.kill(process.pid, 'SIGINT');
      return;
    }

    // Escape - signal abort
    if (k === 'escape') {
      if (this.options.onEscape) {
        this.options.onEscape();
      }
      return;
    }

    // Tab - toggle thinking; Shift+Tab - toggle auto-approve (one thing each)
    if (k === 'tab') {
      if (ev.shift) { this.options.onToggleAutoApprove?.(); }
      else { this.options.onToggleThinking?.(); }
      return;
    }

    // Ctrl+O - toggle document expand/collapse (was Ctrl+E: Ctrl+E is "end of line" in every composer now)
    if (ev.ctrl && !ev.alt && k === 'o') {
      // the same rule as the idle box (core PasteStore.toggleAt): a collapsed paste in the typed line first, the documents otherwise
      const r = this.pastes.toggleAt(this.currentInput, this.currentInput.length);
      if (r) { this.currentInput = r.text; this.observeInput('replace'); this.refreshInputRow(); return; }
      this.options.onToggleDocuments?.();
      return;
    }

    // Enter - queue the current input if any
    if (k === 'enter' && !ev.alt && !ev.shift) {
      if (this.currentInput.trim()) {
        const line = this.pastes.expand(this.currentInput);
        this.currentInput = '';
        this.pastes.clear();
        this.undo.reset();   // sent: nothing of it can be undone back into the box
        this.refreshInputRow();
        recordSent(line);   // what the person typed during the turn is part of their history too (file + Up / Ctrl+R)
        // A slash command typed mid-turn is never chat: it waits for the turn to end (or is refused) and says so in one line.
        // `run-now` is not offered here — this REPL's command handlers re-open the prompt, which must not happen while a turn streams.
        const decision = decideMidTurn(line, { supportsRunNow: typeof this.options.onRunNow === 'function' });
        if (decision.action !== 'chat') {
          this.notifyLine(decision.notice);
          if (decision.action === 'refuse') return;
          if (decision.action === 'run-now') {
            const run = this.options.onRunNow;
            if (run) {
              Promise.resolve()
                .then(() => run(decision.command.raw))
                .catch((err: any) => this.notifyLine(`${decision.command.raw} failed: ${err?.message ?? err}`));
            }
            return;
          }
        } else if (this.composerLive()) {
          const shown = line.replace(/\s+/g, ' ').trim();
          this.notifyLine(`queued: "${shown.length > 50 ? shown.slice(0, 49) + '\u2026' : shown}" \u2014 sent when this turn ends`);
        }
        this.queuedMessages.push(line);
      }
      return;
    }

    // Everything else that edits the line: the shared line editor, cursor at the end
    const before = this.currentInput;
    const r = applyEditKey({ text: before, cursor: before.length, kill: this.kill }, ev, { atoms: pasteAtoms });
    if (!r.handled) return;
    this.currentInput = r.state.text;
    this.kill = r.state.kill ?? this.kill;
    if (this.currentInput !== before) { this.observeInput(ev); this.refreshInputRow(); }
  }

  private notifyLine(text: string): void {
    if (this.options.notify) { this.options.notify(text); return; }
    const dim = this.options.theme && typeof this.options.theme.dimmed === 'function' ? this.options.theme.dimmed(text) : text;
    this.printLine(dim);
  }

  /**
   * Text that was typed but not submitted. Returned once and cleared; the prompt that opens next starts with it in its input line.
   */
  takeUnsubmitted(): string {
    const text = this.pastes.expand(this.currentInput);
    this.currentInput = '';
    this.pastes.clear();
    this.undo.reset();
    return text;
  }

  /**
   * Get and clear queued messages
   */
  getQueuedMessages(): string[] {
    const messages = [...this.queuedMessages];
    this.queuedMessages = [];
    return messages;
  }

  /**
   * Check if there are queued messages
   */
  hasQueuedMessages(): boolean {
    return this.queuedMessages.length > 0;
  }

  /**
   * Pause input capture (for permission dialogs)
   */
  pause(): void {
    if (!this.isStreaming) return;
    if (this.composerInstalled && !this.composerPaused) {
      this.raw(this.clearFooter());
      this.composerPaused = true;
    }

    if (this.inputHandler) {
      try {
        process.stdin.removeListener('data', this.inputHandler);
      } catch {
        // Ignore errors during listener removal
      }
    }

    // Use try-catch to prevent crashes if stdin is in an unexpected state
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore errors if stdin is already closed or in unexpected state
      }
    }
  }

  /**
   * Resume input capture after pause
   */
  resume(): void {
    if (!this.isStreaming) return;
    if (this.composerInstalled && this.composerPaused) {
      this.composerPaused = false;
      this.col = 0; // a dialog ran in between; start the rows on the current line
      this.raw(this.drawFooter());
    }

    // Use try-catch to prevent crashes if stdin is in an unexpected state
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(true);
      } catch {
        // Ignore errors if stdin is already closed or in unexpected state
      }
    }

    if (this.inputHandler) {
      try {
        process.stdin.on('data', this.inputHandler);
      } catch {
        // Ignore errors during listener attachment
      }
    }
  }

  /**
   * Check if currently capturing
   */
  isCapturing(): boolean {
    return this.isStreaming;
  }

  /**
   * Write output to stdout, respecting the spinner.
   * If the spinner is active, clears the spinner line before writing,
   * then re-renders it after — prevents garbled interleaving.
   */
  writeOutput(text: string): void {
    if (this.composerLive()) {
      process.stdout.write(text); // through the composer wrapper
    } else if (this.spinnerVisible) {
      process.stdout.write('\r\x1b[2K');
      process.stdout.write(text);
      this.renderSpinnerFrame();
    } else {
      process.stdout.write(text);
    }
  }

  /**
   * Print a line (with trailing newline), respecting the spinner.
   */
  printLine(text: string = ''): void {
    if (this.composerLive()) {
      process.stdout.write(text + '\n');
    } else if (this.spinnerVisible) {
      process.stdout.write('\r\x1b[2K');
      process.stdout.write(text + '\n');
      this.renderSpinnerFrame();
    } else {
      process.stdout.write(text + '\n');
    }
  }

  /**
   * Show animated thinking indicator with spinner, phase, and elapsed time
   */
  showThinking(): void {
    this.spinnerFrame = 0;
    this.spinnerStartTime = Date.now();
    this.spinnerPhase = 'Thinking';
    this.spinnerVisible = true;
    if (this.composerLive()) this.refreshStatusRow(); else this.renderSpinnerFrame();
    this.spinnerTimer = setInterval(() => {
      if (this.composerLive()) { this.spinnerFrame++; this.refreshStatusRow(); } else this.renderSpinnerFrame();
    }, 80);
  }

  /**
   * Update the spinner phase (e.g. "Running Read", "Generating")
   */
  setPhase(phase: string): void {
    if (this.retryText !== null) { this.phaseBeforeRetry = phase; return; }   // the retry line stays until the retry starts
    this.spinnerPhase = phase;
  }

  /**
   * The retry line: `rate limited: retrying in 8 s (attempt 2 of 3)` replaces the spinner's phase text (the same one muted row, spinner and elapsed time
   * kept) while a provider call waits to be retried; null puts the phase back when the retry starts. Starts the spinner row when none is up.
   */
  setRetryNotice(text: string | null): void {
    if (text) {
      if (this.retryText === null) {
        this.phaseBeforeRetry = this.spinnerPhase;
        this.spinnerStartedForRetry = !this.spinnerVisible;
        if (!this.spinnerVisible) this.showThinking();
      }
      this.retryText = text; this.spinnerPhase = text;
    } else if (this.retryText !== null) {
      this.retryText = null; this.spinnerPhase = this.phaseBeforeRetry;
      if (this.spinnerStartedForRetry) { this.spinnerStartedForRetry = false; this.clearThinking(); return; }
    } else return;
    if (this.composerLive()) this.refreshStatusRow(); else if (this.spinnerVisible) this.renderSpinnerFrame();
  }

  /**
   * Clear thinking indicator (replace with newline)
   */
  clearThinking(): void {
    if (this.retryText !== null) { this.retryText = null; this.spinnerPhase = this.phaseBeforeRetry; this.spinnerStartedForRetry = false; }
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    if (this.spinnerVisible) {
      this.spinnerVisible = false;
      if (this.composerLive()) this.refreshStatusRow(); else process.stdout.write('\r\x1b[2K');
    }
  }

  /**
   * Get elapsed time since spinner started
   */
  getElapsed(): number {
    return this.spinnerStartTime > 0 ? Date.now() - this.spinnerStartTime : 0;
  }

  private renderSpinnerFrame(): void {
    const frame = SPINNER_FRAMES[this.spinnerFrame % SPINNER_FRAMES.length];
    this.spinnerFrame++;
    const elapsed = formatElapsed(Date.now() - this.spinnerStartTime);
    const line = `\x1b[2m${frame} ${this.spinnerPhase} \x1b[0m\x1b[2m${elapsed}\x1b[0m`;
    process.stdout.write(`\r\x1b[2K${line}`);
  }
}

/**
 * Create a persistent input instance
 */
export function createPersistentInput(options: PersistentInputOptions): PersistentInput {
  return new PersistentInput(options);
}
