/**
 * Terminal input tokenizer (shared by every TUI).
 *
 * A terminal delivers bytes, not keys: one read can hold several keys (a held arrow, a fast typist, a slow link that flushes late),
 * one key can be cut across two reads (an escape sequence, a multi-byte character) and a paste is one long run of characters.
 * This module turns the byte stream into a list of events and nothing else: it knows nothing about the screen, the composer or the model.
 *
 * - CSI (`ESC [ ... final`) and SS3 (`ESC O final`) sequences, with the xterm modifier parameter (`1;5D` = Ctrl+Left), the
 *   `modifyOtherKeys` (`ESC [ 27 ; m ; code ~`) and CSI-u (`ESC [ code ; m u`) forms; Alt+key as `ESC key`.
 * - Bracketed paste (`ESC [ 200 ~` ... `ESC [ 201 ~`): everything between the markers is ONE `paste` event, however many reads it spans,
 *   and the keys inside it (Enter, Tab, Esc) are text, never keys. `BRACKETED_PASTE_ON` / `_OFF` are the mode switches.
 * - UTF-8 cut across reads: byte input goes through a streaming decoder, so a character split between two reads comes out once, whole.
 * - An incomplete sequence at the end of a read is held back until the rest arrives; `pending()` says what is waiting so the caller can
 *   arm a short timer and call `flush()` (a lone ESC then becomes the Escape key; a paste that never ended is delivered as it stands).
 * - A terminal without bracketed paste delivers a paste as a read with text, a newline and more text: that is delivered as one `paste`
 *   event too (`heuristicPaste`, on by default), so it does not send the first line.
 *
 * @module commands/keyTokenizer
 */

import { StringDecoder } from 'node:string_decoder';

const ESC = '\x1b';

/** Sent to the terminal to turn bracketed paste on / off. Turn it off again when the program exits. */
export const BRACKETED_PASTE_ON = '\x1b[?2004h';
export const BRACKETED_PASTE_OFF = '\x1b[?2004l';

const PASTE_END = '\x1b[201~';

export interface KeyEvent {
  kind: 'key';
  /**
   * `up down left right home end pageup pagedown insert delete backspace tab enter escape space f1..f12`, or the single character for
   * Ctrl / Alt combinations (`a`..`z`, `\\` `]` `^` `_`). A Ctrl+J (the linefeed byte) is `{ key: 'j', ctrl: true }`; Return is `enter`.
   */
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  /** The bytes as received (diagnostics and tests). */
  raw: string;
}
export interface TextEvent { kind: 'text'; text: string }
export interface PasteEvent { kind: 'paste'; text: string; bracketed: boolean }
export type InputEvent = KeyEvent | TextEvent | PasteEvent;

export interface KeyTokenizerOptions {
  /** Treat a read of text + newline + more text (no ESC) as a paste. Default true. */
  heuristicPaste?: boolean;
}

function key(k: string, raw: string, m: { ctrl?: boolean; alt?: boolean; shift?: boolean } = {}): KeyEvent {
  return { kind: 'key', key: k, ctrl: !!m.ctrl, alt: !!m.alt, shift: !!m.shift, raw };
}

/** xterm modifier parameter (1 + bits: 1 shift, 2 alt, 4 ctrl, 8 meta) */
function mods(param: number | undefined): { ctrl: boolean; alt: boolean; shift: boolean } {
  const m = param && param > 1 ? param - 1 : 0;
  return { shift: !!(m & 1), alt: !!(m & 2) || !!(m & 8), ctrl: !!(m & 4) };
}

const CSI_LETTER: Record<string, string> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', P: 'f1', Q: 'f2', R: 'f3', S: 'f4' };
const CSI_TILDE: Record<number, string> = {
  1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end',
  11: 'f1', 12: 'f2', 13: 'f3', 14: 'f4', 15: 'f5', 17: 'f6', 18: 'f7', 19: 'f8', 20: 'f9', 21: 'f10', 23: 'f11', 24: 'f12',
};

/** A code point from CSI-u / modifyOtherKeys as a key name. */
function codeKey(code: number): string | null {
  if (code === 13) return 'enter';
  if (code === 9) return 'tab';
  if (code === 27) return 'escape';
  if (code === 127 || code === 8) return 'backspace';
  if (code === 32) return 'space';
  if (code >= 33 && code !== 127 && code < 0x110000) return String.fromCodePoint(code);
  return null;
}

/** Parse the key that starts at s[i] (s[i] is ESC). Returns the event (or null for a recognised-but-ignored sequence), the length used, or 0 when incomplete. */
function parseEscape(s: string, i: number): { ev: InputEvent | null; len: number; paste?: 'start' | 'end' } | 0 {
  const n = s.length;
  if (i + 1 >= n) return 0; // lone ESC at the end of the read: wait
  const c = s[i + 1]!;
  if (c === '[') {
    // CSI: parameter bytes 0x30-0x3f, intermediates 0x20-0x2f, final 0x40-0x7e
    let j = i + 2;
    while (j < n && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f) j++;
    while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++;
    if (j >= n) return 0;
    const fin = s[j]!;
    if (s.charCodeAt(j) < 0x40 || s.charCodeAt(j) > 0x7e) return { ev: null, len: j - i }; // malformed: drop what we saw
    const len = j + 1 - i;
    const raw = s.slice(i, j + 1);
    const params = s.slice(i + 2, j).replace(/[^0-9;]/g, '').split(';').map(p => (p === '' ? undefined : Number(p)));
    if (s[i + 2] === '<') return { ev: null, len }; // SGR mouse reports: not keys
    if (fin === '~') {
      const p0 = params[0];
      if (p0 === 200) return { ev: null, len, paste: 'start' };
      if (p0 === 201) return { ev: null, len, paste: 'end' };
      if (p0 === 27) { // modifyOtherKeys: ESC [ 27 ; mod ; code ~
        const k = codeKey(params[2] ?? 0);
        return { ev: k ? key(k, raw, mods(params[1])) : null, len };
      }
      const name = p0 !== undefined ? CSI_TILDE[p0] : undefined;
      return { ev: name ? key(name, raw, mods(params[1])) : null, len };
    }
    if (fin === 'u') { // CSI-u: ESC [ code ; mod u
      const k = codeKey(params[0] ?? 0);
      return { ev: k ? key(k, raw, mods(params[1])) : null, len };
    }
    if (fin === 'Z') return { ev: key('tab', raw, { shift: true }), len };
    const name = CSI_LETTER[fin];
    if (name) return { ev: key(name, raw, mods(params[1])), len };
    return { ev: null, len }; // focus in/out (I, O), cursor position reports (R with params is rare) and the rest: not keys
  }
  if (c === 'O') { // SS3
    if (i + 2 >= n) return 0;
    let j = i + 2;
    while (j < n && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f) j++;
    if (j >= n) return 0;
    const fin = s[j]!;
    const params = s.slice(i + 2, j).split(';').map(p => (p === '' ? undefined : Number(p)));
    const name = CSI_LETTER[fin];
    const raw = s.slice(i, j + 1);
    return { ev: name ? key(name, raw, mods(params[1] ?? params[0])) : null, len: j + 1 - i };
  }
  if (c === ESC) {
    // ESC ESC [ A (Alt+arrow on some terminals) or two Escapes
    if (s[i + 2] === '[' || s[i + 2] === 'O') {
      const inner = parseEscape(s, i + 1);
      if (inner === 0) return 0;
      if (inner.ev && inner.ev.kind === 'key') return { ev: { ...inner.ev, alt: true, raw: s.slice(i, i + 1 + inner.len) }, len: 1 + inner.len };
      return { ev: null, len: 1 + inner.len };
    }
    if (i + 2 >= n) return { ev: key('escape', ESC), len: 1 };
    return { ev: key('escape', ESC), len: 1 };
  }
  // Alt + key
  const cp = s.codePointAt(i + 1)!;
  const ch = String.fromCodePoint(cp);
  const len = 1 + ch.length;
  if (c === '\r' || c === '\n') return { ev: key('enter', s.slice(i, i + len), { alt: true }), len };
  if (c === '\x7f' || c === '\b') return { ev: key('backspace', s.slice(i, i + len), { alt: true }), len };
  if (cp < 0x20) return { ev: key(String.fromCharCode(cp + 96), s.slice(i, i + len), { alt: true, ctrl: true }), len };
  if (ch === ' ') return { ev: key('space', s.slice(i, i + len), { alt: true }), len };
  const upper = ch !== ch.toLowerCase();
  return { ev: key(ch.toLowerCase(), s.slice(i, i + len), { alt: true, shift: upper }), len };
}

function normalizeNewlines(t: string): string {
  return t.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** Pure one-shot: tokenize a complete string (no state kept; an incomplete tail is flushed). Handy for tables of byte streams. */
export function tokenizeKeys(input: string | Uint8Array, options: KeyTokenizerOptions = {}): InputEvent[] {
  const t = new KeyTokenizer(options);
  const out = t.push(input);
  out.push(...t.flush());
  return out;
}

export class KeyTokenizer {
  private pendingText = '';
  private decoder = new StringDecoder('utf8');
  private paste: string | null = null;
  private readonly heuristic: boolean;

  constructor(options: KeyTokenizerOptions = {}) {
    this.heuristic = options.heuristicPaste !== false;
  }

  /** What is being held back: a lone ESC / unfinished sequence (`escape`), an unfinished paste (`paste`) or nothing. */
  pending(): 'none' | 'escape' | 'paste' {
    if (this.paste !== null) return 'paste';
    return this.pendingText ? 'escape' : 'none';
  }

  /** Feed one read. Bytes are decoded as UTF-8 across reads; a string is taken as it is. */
  push(chunk: string | Uint8Array): InputEvent[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(Buffer.from(chunk));
    const out: InputEvent[] = [];
    let s = this.pendingText + text;
    this.pendingText = '';
    // inside a bracketed paste: look for the end marker (it may itself be cut across reads)
    if (this.paste !== null) {
      const from = Math.max(0, this.paste.length - PASTE_END.length);
      this.paste += s;
      const idx = this.paste.indexOf(PASTE_END, from);
      if (idx === -1) return out;
      const body = this.paste.slice(0, idx);
      s = this.paste.slice(idx + PASTE_END.length);
      this.paste = null;
      out.push({ kind: 'paste', text: normalizeNewlines(body), bracketed: true });
    }
    if (s) this.parse(s, out);
    return out;
  }

  /** Call when the caller's short timer expires (about 30 ms for `escape`, longer for `paste`): delivers what is held. */
  flush(): InputEvent[] {
    const out: InputEvent[] = [];
    if (this.paste !== null) {
      out.push({ kind: 'paste', text: normalizeNewlines(this.paste), bracketed: true });
      this.paste = null;
    }
    if (this.pendingText === ESC) out.push(key('escape', ESC));
    this.pendingText = ''; // a truncated sequence is garbage: dropped, never typed
    const rest = this.decoder.end();
    if (rest) out.push({ kind: 'text', text: rest });
    this.decoder = new StringDecoder('utf8');
    return out;
  }

  private parse(s: string, out: InputEvent[]): void {
    // a paste on a terminal without bracketed paste: text, a newline, more text, in one read
    if (this.heuristic && s.length > 2 && !s.includes(ESC) && /[^\x00-\x1f\x7f][\r\n]+[^\x00-\x1f\x7f]/.test(s)) {
      out.push({ kind: 'paste', text: normalizeNewlines(s).replace(/\n+$/, ''), bracketed: false });
      return;
    }
    let run = '';
    const flushRun = () => { if (run) { out.push({ kind: 'text', text: run }); run = ''; } };
    let i = 0;
    while (i < s.length) {
      const ch = s[i]!;
      const code = s.charCodeAt(i);
      if (ch === ESC) {
        flushRun();
        const r = parseEscape(s, i);
        if (r === 0) { this.pendingText = s.slice(i); return; }
        i += r.len;
        if (r.paste === 'start') {
          const rest = s.slice(i);
          const idx = rest.indexOf(PASTE_END);
          if (idx === -1) { this.paste = rest; return; }
          out.push({ kind: 'paste', text: normalizeNewlines(rest.slice(0, idx)), bracketed: true });
          i += idx + PASTE_END.length;
          continue;
        }
        if (r.paste === 'end') continue; // a stray end marker
        if (r.ev) out.push(r.ev);
        continue;
      }
      if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) { run += ch; i++; continue; }
      // a character above the BMP is a surrogate pair: both halves are >= 0xd800 so they pass the test above
      flushRun();
      i++;
      if (ch === '\r') out.push(key('enter', ch));
      else if (ch === '\t') out.push(key('tab', ch));
      else if (ch === '\x7f' || ch === '\b') out.push(key('backspace', ch));
      else if (ch === '\n') out.push(key('j', ch, { ctrl: true })); // the linefeed byte is Ctrl+J
      else if (code === 0) out.push(key('space', ch, { ctrl: true }));
      else if (code >= 1 && code <= 26) out.push(key(String.fromCharCode(code + 96), ch, { ctrl: true }));
      else if (code >= 0x1c && code <= 0x1f) out.push(key(['\\', ']', '^', '_'][code - 0x1c]!, ch, { ctrl: true }));
      // other C0 / C1 controls: dropped
    }
    flushRun();
  }
}
