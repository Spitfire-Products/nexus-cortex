import { describe, it, expect } from 'vitest';
import { ComposerUndo, undoInit, undoRecord, undoUndo, undoRedo, undoKeyAction, editKindFor, undoReset, undoBreak, MAC_OPTION_Z_CHAR, type UndoSnapshot } from '../undoHistory.js';
import { tokenizeKeys, applyEditKey, PasteStore, pasteAtoms, shouldCollapsePaste, type EditState, type InputEvent } from '../index.js';

/** Drive a composer the way the TUIs do: bytes -> events -> core line editor -> observe; Ctrl+Z / redo keys go to the history. */
function rig(initial = '', opts?: { pauseMs?: number; cap?: number }) {
  let st: EditState = { text: initial, cursor: initial.length };
  const u = new ComposerUndo({ text: st.text, cursor: st.cursor }, opts);
  const pastes = new PasteStore();
  let now = 1000;
  const feed = (bytes: string, dt = 10) => {
    for (const ev of tokenizeKeys(bytes)) {
      now += dt;
      const act = u.keyAction(ev);
      if (act) { const s = act === 'undo' ? u.undo() : u.redo(); if (s) st = { ...st, text: s.text, cursor: s.cursor }; continue; }
      let ins: InputEvent = ev;
      if (ev.kind === 'paste' && shouldCollapsePaste(ev.text)) ins = { kind: 'paste', text: pastes.add(ev.text), bracketed: true };
      const r = applyEditKey(st, ins, { atoms: pasteAtoms });
      if (r.handled) { st = r.state; u.observe({ text: st.text, cursor: st.cursor }, ev, now); }
    }
  };
  return { feed, u, get text() { return st.text; }, get cursor() { return st.cursor; }, wait: (ms: number) => { now += ms; }, set: (text: string, kind: 'replace' = 'replace') => { st = { text, cursor: text.length }; u.observe({ text, cursor: text.length }, kind, now += 10); } };
}

const snap = (text: string, cursor = text.length): UndoSnapshot => ({ text, cursor });

describe('undoHistory: the pure model', () => {
  it('an empty history has nothing to undo or redo', () => {
    const s = undoInit();
    expect(undoUndo(s).snapshot).toBeNull(); expect(undoRedo(s).snapshot).toBeNull();
  });
  it('a cursor-only change is not a step but ends the typing in progress', () => {
    let s = undoInit();
    s = undoRecord(s, snap('ab'), 'type', 10);
    s = undoRecord(s, snap('ab', 1), 'replace', 20);   // moved
    expect(s.past.length).toBe(1);
    s = undoRecord(s, { text: 'aXb', cursor: 2 }, 'type', 30);
    expect(s.past.length).toBe(2);   // a new step: the move closed the old one
  });
  it('the same text and cursor again changes nothing', () => {
    const s = undoRecord(undoInit(snap('a')), snap('a'), 'type', 5);
    expect(s.past.length).toBe(0);
  });
  it('a typed character that is not a pure insert at the cursor is its own step (never merged)', () => {
    let s = undoInit();
    s = undoRecord(s, snap('abc'), 'type', 10);
    s = undoRecord(s, snap('zzzz'), 'type', 20);   // the text was rewritten, not typed into
    expect(s.past.length).toBe(2);
  });
  it('cap drops the oldest step', () => {
    let s = undoInit(snap(''), { cap: 3 });
    for (let i = 1; i <= 6; i++) s = undoRecord(s, snap('x'.repeat(i)), 'paste', i * 10);
    expect(s.past.length).toBe(3);
    expect(s.past[0]!.text).toBe('xxx');   // the three oldest are gone
  });
  it('undo then a new edit drops the redo list', () => {
    let s = undoInit();
    s = undoRecord(s, snap('a'), 'paste', 1);
    s = undoRecord(s, snap('ab'), 'paste', 2);
    s = undoUndo(s).state;
    expect(s.future.length).toBe(1);
    s = undoRecord(s, snap('ac'), 'paste', 3);
    expect(s.future.length).toBe(0);
  });
  it('reset forgets everything; break closes the open step', () => {
    let s = undoRecord(undoInit(), snap('hi'), 'type', 1);
    expect(undoReset(s).past.length).toBe(0);
    s = undoBreak(s);
    s = undoRecord(s, snap('hij'), 'type', 2);
    expect(s.past.length).toBe(2);
  });
});

describe('undoHistory: keys (what the tokenizer can tell apart)', () => {
  const act = (bytes: string) => { const ev = tokenizeKeys(bytes)[0]!; return undoKeyAction(ev); };
  it.each([
    ['legacy Ctrl+Z (0x1A)', '\x1a', 'undo'],
    ['Alt+Z (ESC z)', '\x1bz', 'redo'],
    ['Alt+Shift+Z (ESC Z)', '\x1bZ', 'redo'],
    ['CSI-u Ctrl+Z', '\x1b[122;5u', 'undo'],
    ['CSI-u Ctrl+Shift+Z', '\x1b[122;6u', 'redo'],
    ['modifyOtherKeys Ctrl+Shift+Z', '\x1b[27;6;122~', 'redo'],
    ['plain z', 'z', null],
    ['Ctrl+Y stays the yank key', '\x19', null],
    ['Ctrl+Alt+Z', '\x1b\x1a', null],
  ] as const)('%s', (_n, bytes, want) => { expect(act(bytes)).toBe(want); });
  it('a legacy terminal sends the same byte for Ctrl+Z and Ctrl+Shift+Z: it can only be undo there', () => {
    expect(tokenizeKeys('\x1a')).toEqual([{ kind: 'key', key: 'z', ctrl: true, alt: false, shift: false, raw: '\x1a' }]);
  });
  it('edit kinds', () => {
    const kinds: Array<[string, string]> = [
      ['a', 'type'], ['\x7f', 'delete-back'], ['\x1b[3~', 'delete-fwd'], ['\x04', 'delete-fwd'], ['\x08', 'delete-back'],
      ['\x17', 'kill'], ['\x15', 'kill'], ['\x0b', 'kill'], ['\x1bd', 'kill'], ['\x1b\x7f', 'kill'], ['\x19', 'yank'], ['\n', 'type'], ['\x1b\r', 'type'], ['\t', 'replace'], ['\x1b', 'replace'],
    ];
    for (const [bytes, want] of kinds) expect(editKindFor(tokenizeKeys(bytes)[0]!), JSON.stringify(bytes)).toBe(want);
    expect(editKindFor({ kind: 'paste', text: 'x', bracketed: true })).toBe('paste');
  });
});

describe('undoHistory: a composer driven by bytes (table)', () => {
  it('typed characters are one step per word: "hello world" = "hello " + "world"', () => {
    const r = rig(); r.feed('hello'); r.feed(' '); r.feed('world');
    expect(r.u.state.past.length).toBe(2);
    r.feed('\x1a'); expect(r.text).toBe('hello ');
    r.feed('\x1a'); expect(r.text).toBe('');
    r.feed('\x1a'); expect(r.text).toBe('');   // nothing more: no error, no change
  });
  it('characters typed in ONE read are one step too', () => {
    const r = rig(); r.feed('abc'); r.feed('\x1a'); expect(r.text).toBe('');
  });
  it('a pause longer than pauseMs starts a new step', () => {
    const r = rig('', { pauseMs: 500 }); r.feed('ab'); r.wait(600); r.feed('cd');
    r.feed('\x1a'); expect(r.text).toBe('ab');
  });
  it('a cursor move splits typing; undo puts the cursor back where the step began', () => {
    const r = rig(); r.feed('abc'); r.feed('\x1b[D'); r.feed('X');   // abXc, cursor after X
    expect(r.text).toBe('abXc');
    r.feed('\x1a'); expect(r.text).toBe('abc'); expect(r.cursor).toBe(2);
    r.feed('\x1a'); expect(r.text).toBe('');
  });
  it('redo (Alt+Z) walks forward again; Ctrl+Shift+Z does the same where the terminal sends it', () => {
    const r = rig(); r.feed('one '); r.feed('two');
    r.feed('\x1a\x1a'); expect(r.text).toBe('');
    r.feed('\x1bz'); expect(r.text).toBe('one ');
    r.feed('\x1b[122;6u'); expect(r.text).toBe('one two');
    r.feed('\x1bz'); expect(r.text).toBe('one two');   // nothing to redo
  });
  it('a new edit after an undo drops the redo list', () => {
    const r = rig(); r.feed('one '); r.feed('two'); r.feed('\x1a'); r.feed('X'); r.feed('\x1bz');
    expect(r.text).toBe('one X');
  });
  it('consecutive Backspaces are one step; undo brings back all of them', () => {
    const r = rig('hello'); r.feed('\x7f\x7f\x7f'); expect(r.text).toBe('he');
    r.feed('\x1a'); expect(r.text).toBe('hello');
  });
  it('Backspace across a space ends the step there', () => {
    const r = rig('ab cd'); r.feed('\x7f\x7f'); r.feed('\x7f'); r.feed('\x7f');   // cd, then the space, then b
    expect(r.text).toBe('a');
    r.feed('\x1a'); expect(r.text).toBe('ab');       // "b" was its own step: the space closed the one before it
    r.feed('\x1a'); expect(r.text).toBe('ab cd');    // "cd" and the space came back together
  });
  it('Delete forward groups the same way', () => {
    const r = rig('abcd'); r.feed('\x01'); r.feed('\x1b[3~\x1b[3~'); expect(r.text).toBe('cd');
    r.feed('\x1a'); expect(r.text).toBe('abcd');
  });
  it('word kill, line kill and kill to end are one step each', () => {
    const r = rig('alpha beta gamma'); r.feed('\x17'); expect(r.text).toBe('alpha beta ');
    r.feed('\x17'); expect(r.text).toBe('alpha ');
    r.feed('\x15'); expect(r.text).toBe('');
    r.feed('\x1a'); expect(r.text).toBe('alpha ');
    r.feed('\x1a'); expect(r.text).toBe('alpha beta ');
    r.feed('\x1a'); expect(r.text).toBe('alpha beta gamma');
    r.feed('\x01\x0b'); expect(r.text).toBe('');   // Ctrl+A, Ctrl+K
    r.feed('\x1a'); expect(r.text).toBe('alpha beta gamma'); expect(r.cursor).toBe(0);
  });
  it('a yank is its own step and undo takes it out again', () => {
    const r = rig('abc def'); r.feed('\x17'); expect(r.text).toBe('abc '); r.feed('\x19'); expect(r.text).toBe('abc def');
    r.feed('\x1a'); expect(r.text).toBe('abc ');
    r.feed('\x1a'); expect(r.text).toBe('abc def');
  });
  it('a paste is one step and ends the typing before and after it', () => {
    const r = rig(); r.feed('ab'); r.feed('\x1b[200~PASTED\x1b[201~'); r.feed('cd');
    expect(r.text).toBe('abPASTEDcd');
    r.feed('\x1a'); expect(r.text).toBe('abPASTED');
    r.feed('\x1a'); expect(r.text).toBe('ab');
    r.feed('\x1a'); expect(r.text).toBe('');
  });
  it('a collapsed paste block (one placeholder) is one step', () => {
    const big = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const r = rig(); r.feed(`\x1b[200~${big}\x1b[201~`);
    expect(r.text).toMatch(/^\[Pasted text #1 \+29 lines\]$/);
    r.feed('\x1a'); expect(r.text).toBe('');
    r.feed('\x1bz'); expect(r.text).toMatch(/^\[Pasted text #1 \+29 lines\]$/);
  });
  it('a line break typed with Ctrl+J ends the word step', () => {
    const r = rig(); r.feed('one'); r.feed('\n'); r.feed('two');
    r.feed('\x1a'); expect(r.text).toBe('one\n');
  });
  it('history recall and a clear are steps that undo back to the draft', () => {
    const r = rig(); r.feed('draft ');
    r.set('older prompt');                       // Up: the history entry replaces the box
    r.set('even older prompt');                  // Up again
    r.set('draft ');                             // Down x2 back to the draft: its own step too
    r.set('');                                   // Esc-Esc / Ctrl+C: cleared
    r.feed('\x1a'); expect(r.text).toBe('draft ');
    r.feed('\x1a'); expect(r.text).toBe('even older prompt');
    r.feed('\x1a'); expect(r.text).toBe('older prompt');
    r.feed('\x1a'); expect(r.text).toBe('draft ');
    r.feed('\x1a'); expect(r.text).toBe('');
  });
  it('Ctrl+U clearing the box is undoable', () => {
    const r = rig('some text'); r.feed('\x15'); expect(r.text).toBe(''); r.feed('\x1a'); expect(r.text).toBe('some text');
  });
  it('reset (the message was sent) leaves nothing to undo', () => {
    const r = rig(); r.feed('hello '); r.u.reset(); r.feed('\x1a'); expect(r.u.canUndo).toBe(false);
  });
  it('a surrogate pair typed in one read is one character in the history', () => {
    const r = rig(); r.feed('\u{1F600}'); r.feed('\x1a'); expect(r.text).toBe('');
  });
  it('depth cap: 250 pastes keep the newest 200 steps', () => {
    const r = rig(); for (let i = 0; i < 250; i++) r.feed(`\x1b[200~p${i}\x1b[201~`);
    let n = 0; while (r.u.canUndo) { r.feed('\x1a'); n++; }
    expect(n).toBe(200);
  });
});

// ── macOS fallback (field check 2026-12-17): iTerm2's default profile / Terminal.app type Option+Z as the character Ω, not as Alt+Z ──
describe('undoHistory: Option+Z typed as Ω is redo while there is something to redo', () => {
  const text = (t: string): InputEvent => ({ kind: 'text', text: t });
  it('the character is U+03A9, and only a lone typed Ω with something to redo is a key', () => {
    expect(MAC_OPTION_Z_CHAR).toBe('\u03A9');
    expect(undoKeyAction(text('\u03A9'), true)).toBe('redo');
    expect(undoKeyAction(text('\u03A9'), false)).toBeNull();          // nothing to redo: it is just a character
    expect(undoKeyAction(text('\u03A9'))).toBeNull();                 // the old one-argument call never sees it as a key
    expect(undoKeyAction(text('\u2126'), true)).toBe('redo');         // the Ohm sign folds to Ω (NFC)
    for (const t of ['a\u03A9', '\u03A9a', '\u03A9\u03A9', 'z', '\u00B8', '']) expect(undoKeyAction(text(t), true), JSON.stringify(t)).toBeNull();
    expect(undoKeyAction({ kind: 'paste', text: '\u03A9', bracketed: true }, true)).toBeNull();   // a pasted Ω is never a key
  });
  it('the keys that were already redo / undo are unchanged by the flag', () => {
    for (const canRedo of [false, true]) {
      expect(undoKeyAction(tokenizeKeys('\x1bz')[0]!, canRedo)).toBe('redo');
      expect(undoKeyAction(tokenizeKeys('\x1a')[0]!, canRedo)).toBe('undo');
      expect(undoKeyAction(tokenizeKeys('z')[0] ?? text('z'), canRedo)).toBeNull();
    }
  });
  it('ComposerUndo.keyAction follows its own redo list', () => {
    const u = new ComposerUndo();
    expect(u.keyAction(text('\u03A9'))).toBeNull();
    u.observe({ text: 'one ', cursor: 4 }, 'paste', 10); u.undo();
    expect(u.canRedo).toBe(true); expect(u.keyAction(text('\u03A9'))).toBe('redo');
    u.redo(); expect(u.keyAction(text('\u03A9'))).toBeNull();
  });
  it('a composer driven by bytes: Ω walks forward after an undo; with nothing to redo it is typed', () => {
    const r = rig(); r.feed('one '); r.feed('two');
    r.feed('\x1a\x1a'); expect(r.text).toBe('');
    r.feed('\u03A9'); expect(r.text).toBe('one ');
    r.feed('\u03A9'); expect(r.text).toBe('one two');
    r.feed('\u03A9'); expect(r.text).toBe('one twoΩ');                 // nothing left to redo: a real Ω goes into the box
    r.feed('\x1a'); expect(r.text).toBe('one two');                   // and it is one undoable step like any typed character
  });
  it('a new edit after an undo drops the redo list, so a later Ω is typed again', () => {
    const r = rig(); r.feed('one '); r.feed('two'); r.feed('\x1a'); r.feed('X'); r.feed('\u03A9');
    expect(r.text).toBe('one XΩ');
  });
  it('Alt+Z (ESC z) and Ω agree', () => {
    const a = rig(); a.feed('one '); a.feed('two'); a.feed('\x1a'); a.feed('\x1bz');
    const b = rig(); b.feed('one '); b.feed('two'); b.feed('\x1a'); b.feed('\u03A9');
    expect(b.text).toBe(a.text); expect(b.text).toBe('one two');
  });
});
