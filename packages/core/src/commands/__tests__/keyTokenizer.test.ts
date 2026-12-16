/**
 * Byte streams -> key events. One table: what the terminal sent, what the program must see.
 */
import { describe, it, expect } from 'vitest';
import { KeyTokenizer, tokenizeKeys, type InputEvent } from '../keyTokenizer.js';

/** compact form: `up`, `ctrl+left`, `alt+b`, `shift+tab`, `text:abc`, `paste:abc`, `paste*:abc` (not bracketed) */
function show(evs: InputEvent[]): string[] {
  return evs.map(e => {
    if (e.kind === 'text') return `text:${e.text}`;
    if (e.kind === 'paste') return `${e.bracketed ? 'paste' : 'paste*'}:${e.text}`;
    return [e.ctrl ? 'ctrl' : '', e.alt ? 'alt' : '', e.shift ? 'shift' : '', e.key].filter(Boolean).join('+');
  });
}
const T = (s: string) => show(tokenizeKeys(s));

describe('tokenizeKeys: one read, several keys', () => {
  const table: Array<[string, string, string[]]> = [
    ['three arrows in one read', '\x1b[D\x1b[D\x1b[D', ['left', 'left', 'left']],
    ['four lefts then text', '\x1b[D\x1b[D\x1b[D\x1b[Dx', ['left', 'left', 'left', 'left', 'text:x']],
    ['text, arrow, text', 'ab\x1b[Dc', ['text:ab', 'left', 'text:c']],
    ['alt+left twice (CSI 1;3D)', '\x1b[1;3D\x1b[1;3D', ['alt+left', 'alt+left']],
    ['ctrl+left twice (CSI 1;5D) then text', '\x1b[1;5D\x1b[1;5D%', ['ctrl+left', 'ctrl+left', 'text:%']],
    ['ctrl+right / ctrl+up / ctrl+down', '\x1b[1;5C\x1b[1;5A\x1b[1;5B', ['ctrl+right', 'ctrl+up', 'ctrl+down']],
    ['SS3 arrows', '\x1bOA\x1bOB\x1bOC\x1bOD', ['up', 'down', 'right', 'left']],
    ['home / end in every form', '\x1b[H\x1b[F\x1b[1~\x1b[4~\x1bOH\x1bOF\x1b[7~\x1b[8~', ['home', 'end', 'home', 'end', 'home', 'end', 'home', 'end']],
    ['delete, pageup, pagedown, insert', '\x1b[3~\x1b[5~\x1b[6~\x1b[2~', ['delete', 'pageup', 'pagedown', 'insert']],
    ['ctrl+delete, alt+delete', '\x1b[3;5~\x1b[3;3~', ['ctrl+delete', 'alt+delete']],
    ['shift+tab', '\x1b[Z', ['shift+tab']],
    ['function keys', '\x1bOP\x1b[15~\x1b[24~', ['f1', 'f5', 'f12']],
    ['alt+b alt+f alt+d', '\x1bb\x1bf\x1bd', ['alt+b', 'alt+f', 'alt+d']],
    ['alt+backspace (ESC DEL)', '\x1b\x7f', ['alt+backspace']],
    ['alt+enter (ESC CR)', '\x1b\r', ['alt+enter']],
    ['alt+capital letter', '\x1bB', ['alt+shift+b']],
    ['ESC ESC [ A = alt+up (some terminals)', '\x1b\x1b[A', ['alt+up']],
    ['enter, tab, backspace, ctrl+h', '\r\t\x7f\b', ['enter', 'tab', 'backspace', 'backspace']],
    ['linefeed is ctrl+j (never Enter)', '\n', ['ctrl+j']],
    ['ctrl letters', '\x01\x05\x0b\x15\x17\x19\x0c', ['ctrl+a', 'ctrl+e', 'ctrl+k', 'ctrl+u', 'ctrl+w', 'ctrl+y', 'ctrl+l']],
    ['ctrl+c, ctrl+d, ctrl+z', '\x03\x04\x1a', ['ctrl+c', 'ctrl+d', 'ctrl+z']],
    ['CSI-u shift+enter and kitty enter', '\x1b[13;2u\x1b[13u', ['shift+enter', 'enter']],
    ['modifyOtherKeys shift+enter', '\x1b[27;2;13~', ['shift+enter']],
    ['text keeps spaces and unicode', 'héllo wörld 日本', ['text:héllo wörld 日本']],
    ['emoji (surrogate pair) stays whole', 'a😀b', ['text:a😀b']],
    ['focus in / out reports are not keys', '\x1b[I\x1b[Oa', ['text:a']],
    ['SGR mouse report is not text', '\x1b[<0;10;5Mx', ['text:x']],
    ['unknown CSI is dropped, not typed', '\x1b[99;99Xz', ['text:z']],
    ['C1 control bytes dropped', 'a\x85b', ['text:a', 'text:b']],
  ];
  for (const [name, bytes, want] of table) it(name, () => expect(T(bytes)).toEqual(want));
});

describe('bracketed paste', () => {
  it('is one paste event, Enter inside is text', () => {
    expect(T('\x1b[200~one\rtwo\rthree\x1b[201~')).toEqual(['paste:one\ntwo\nthree']);
  });
  it('keys after the paste are keys again', () => {
    expect(T('a\x1b[200~xx\x1b[201~\r')).toEqual(['text:a', 'paste:xx', 'enter']);
  });
  it('an Esc / Tab / arrow inside the paste is not a key', () => {
    expect(T('\x1b[200~a\x1b[Db\tc\x1b[201~')).toEqual(['paste:a\x1b[Db\tc']);
  });
  it('spans reads, the end marker may be cut', () => {
    const t = new KeyTokenizer();
    expect(t.push('\x1b[200~first line\n')).toEqual([]);
    expect(t.pending()).toBe('paste');
    expect(t.push('second line\x1b[20')).toEqual([]);
    expect(show(t.push('1~after'))).toEqual(['paste:first line\nsecond line', 'text:after']);
    expect(t.pending()).toBe('none');
  });
  it('the start marker may be cut', () => {
    const t = new KeyTokenizer();
    expect(t.push('\x1b[20')).toEqual([]);
    expect(t.pending()).toBe('escape');
    expect(show(t.push('0~hi\x1b[201~'))).toEqual(['paste:hi']);
  });
  it('flush delivers an unterminated paste as it stands', () => {
    const t = new KeyTokenizer();
    t.push('\x1b[200~half');
    expect(show(t.flush())).toEqual(['paste:half']);
  });
  it('CRLF and CR are normalised to LF', () => {
    expect(T('\x1b[200~a\r\nb\rc\x1b[201~')).toEqual(['paste:a\nb\nc']);
  });
  it('a 100000 character paste in 4 KB reads is one event', () => {
    const t = new KeyTokenizer(); const body = 'x'.repeat(100000); const all = `\x1b[200~${body}\x1b[201~`;
    let evs: InputEvent[] = [];
    for (let i = 0; i < all.length; i += 4096) evs = evs.concat(t.push(all.slice(i, i + 4096)));
    expect(evs).toHaveLength(1);
    expect((evs[0] as any).text.length).toBe(100000);
  });
});

describe('paste without bracketed paste (heuristic)', () => {
  it('text, newline, text in one read is one paste, not a send', () => {
    expect(T('line one\rline two\rline three')).toEqual(['paste*:line one\nline two\nline three']);
  });
  it('a trailing newline after pasted lines is dropped', () => {
    expect(T('a\nb\n')).toEqual(['paste*:a\nb']);
  });
  it('one typed line + Enter in one read is text + enter', () => {
    expect(T('hello\r')).toEqual(['text:hello', 'enter']);
  });
  it('a read that holds an escape sequence is never the heuristic', () => {
    expect(T('a\rb\x1b[D')).toEqual(['text:a', 'enter', 'text:b', 'left']);
  });
  it('can be switched off', () => {
    expect(show(tokenizeKeys('a\rb', { heuristicPaste: false }))).toEqual(['text:a', 'enter', 'text:b']);
  });
});

describe('a key cut across reads', () => {
  it('ESC then [D: the arrow, once', () => {
    const t = new KeyTokenizer();
    expect(t.push('\x1b')).toEqual([]);
    expect(t.pending()).toBe('escape');
    expect(show(t.push('[D'))).toEqual(['left']);
  });
  it('ESC [ 1 ; then 5D', () => {
    const t = new KeyTokenizer();
    expect(t.push('\x1b[1;')).toEqual([]);
    expect(show(t.push('5D'))).toEqual(['ctrl+left']);
  });
  it('a lone ESC that stays alone becomes Escape on flush', () => {
    const t = new KeyTokenizer();
    t.push('\x1b');
    expect(show(t.flush())).toEqual(['escape']);
    expect(t.pending()).toBe('none');
  });
  it('a truncated sequence is dropped on flush, never typed', () => {
    const t = new KeyTokenizer();
    t.push('\x1b[1;');
    expect(t.flush()).toEqual([]);
  });
  it('ESC ESC at the end of a read: two Escapes', () => {
    const t = new KeyTokenizer();
    expect(show(t.push('\x1b\x1b'))).toEqual(['escape']);
    expect(show(t.flush())).toEqual(['escape']);
  });
  it('text before a cut sequence is delivered at once', () => {
    const t = new KeyTokenizer();
    expect(show(t.push('ab\x1b['))).toEqual(['text:ab']);
    expect(show(t.push('C'))).toEqual(['right']);
  });
});

describe('UTF-8 split across reads (bytes)', () => {
  it('a 2-byte, 3-byte and 4-byte character cut in every place comes out whole, once', () => {
    const joined = (evs: InputEvent[]) => evs.map(e => (e.kind === 'text' ? e.text : '?')).join('');
    for (const ch of ['é', '日', '😀']) {
      const bytes = Buffer.from(`a${ch}b`);
      for (let cut = 1; cut < bytes.length; cut++) {
        const t = new KeyTokenizer(); const evs = [...t.push(bytes.subarray(0, cut)), ...t.push(bytes.subarray(cut))];
        expect(joined(evs)).toBe(`a${ch}b`);
      }
    }
  });
  it('a sequence given as bytes works like a string', () => {
    expect(show(tokenizeKeys(Buffer.from('\x1b[A\x1b[B')))).toEqual(['up', 'down']);
  });
});
