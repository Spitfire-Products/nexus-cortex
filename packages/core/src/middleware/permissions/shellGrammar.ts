/**
 * The grammar of a Bash line that may run WITHOUT asking (round PERM-G, 2026-12-29).
 *
 * WHY a positive grammar: the earlier code tried to follow the whole shell language (cut heredoc bodies, search for redirects) and lost to
 * one more construct at each look. Here a line is read only when EVERY character of it belongs to a small set of simple syntax; anything
 * else is "not recognised" and asks. Recognised: simple commands of plain or quoted words, `$NAME` / `${NAME}` / the special parameters,
 * `| && || ;` and newlines, comments, and redirects to /dev/null, to an fd copy, from a literal file outside /dev, or from a here-string.
 * NOT recognised: heredocs, substitutions, braces, parentheses, `&`, other `${}` forms, `$'…'`, control characters.
 *
 * Pure: one left-to-right pass, the length cap first, no pattern over an unbounded slice, never throws. It only says what the words are;
 * whether a command with those words is safe is decided by the permission policy.
 */

/** A longer line is never recognised. */
export const GRAMMAR_CAP = 8192;

export interface ShellWord {
  /** The word as the shell hands it over (quotes and escapes removed). A `$NAME` stays in it as written. */
  v: string;
  /** Holds a parameter expansion: its final value is not known. */
  expands: boolean;
  /** Holds an unquoted `*`, `?` or `[`. */
  glob: boolean;
  /** STARTS with an unquoted glob character: what it becomes is not known at all. */
  leadGlob: boolean;
}

export interface ShellCommand {
  words: ShellWord[];
  /** Its standard input comes from a pipe, a file or a here-string. */
  fed: boolean;
}

export type RecognisedLine =
  | { ok: true; commands: ShellCommand[]; /** some redirect writes to something other than /dev/null */ write: boolean }
  | { ok: false; why: string };

/** Characters an unquoted word may hold. */
const PLAIN = /^[A-Za-z0-9_\-./:=@%+,~^!#*?[\]]$/;
const NAME_AT = /[A-Za-z_][A-Za-z0-9_]{0,255}/y;
const SPECIAL = /^[0-9?#$!@*-]$/;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;
const TRIMMED = ' \t\n';

interface OpenWord extends ShellWord {
  /** no quote or escape in it */
  plain: boolean;
  /** an unquoted `[` not yet closed */
  bracket: boolean;
}

class Refused extends Error {}
const no = (why: string): never => { throw new Refused(why); };

export function recognise(command: unknown): RecognisedLine {
  try {
    if (typeof command !== 'string') return { ok: false, why: 'not a string' };
    return parse(command);
  } catch (error) {
    // fail closed: whatever went wrong, the line was not recognised
    return { ok: false, why: error instanceof Refused ? error.message : 'the line could not be read' };
  }
}

function parse(raw: string): RecognisedLine {
  if (raw.length > GRAMMAR_CAP) no('over the length cap');
  if (CONTROL.test(raw)) no('control character');
  // The judged string is the trimmed command. The trim may remove only what the shell treats as blank (a loop: a `$`-anchored pattern is quadratic).
  let from = 0;
  let to = raw.length;
  while (from < to && TRIMMED.includes(raw[from]!)) from++;
  while (to > from && TRIMMED.includes(raw[to - 1]!)) to--;
  const s = raw.trim();
  if (s.length !== to - from) no('a non-ASCII blank at an end');
  if (!s) no('empty');

  const commands: ShellCommand[] = [];
  let cmd: ShellCommand = { words: [], fed: false };
  let redirects = 0;                                        // of the open command
  let word: OpenWord | null = null;
  let redirect: 'sink' | 'dup' | 'in' | 'here' | null = null;   // waiting for its target
  let operator: string | null = null;                       // a list operator that may still want a command
  let write = false;

  const open = (): OpenWord => (word ??= { v: '', expands: false, glob: false, leadGlob: false, plain: true, bracket: false });

  const endWord = (): void => {
    const w = word;
    if (!w) return;
    word = null;
    if (w.bracket) no('[ not closed inside its word');
    if (redirect === null) { cmd.words.push({ v: w.v, expands: w.expands, glob: w.glob, leadGlob: w.leadGlob }); return; }
    if (redirect === 'dup') {
      if (!(w.plain && /^[012-]$/.test(w.v))) no('>& to something other than fd 0, 1, 2 or -');
    } else if (redirect === 'sink') {
      if (w.expands || w.glob || w.v !== '/dev/null') write = true;
    } else if (redirect === 'in') {
      if (w.expands || w.glob) no('input redirect from a computed or globbed name');
      // bash opens a socket for /dev/tcp/…; `~+`, `~-`, `~user` can turn into any directory
      if (w.v !== '/dev/null' && (/^\/+dev\//.test(w.v) || /\/dev\/+(?:tcp|udp)\//.test(w.v))) no('input redirect from /dev/');
      if (w.v.startsWith('~') && w.v !== '~' && !w.v.startsWith('~/')) no('input redirect from a tilde form other than ~/');
    }
    redirect = null;
  };

  /** `sep` is the operator that ends the command, `\n`, or null at the end of the line. */
  const endCommand = (sep: string | null): void => {
    endWord();
    if (redirect !== null) no('redirect without a target');
    if (cmd.words.length === 0) {
      if (redirects > 0) no('a redirect with no command');
      if (sep === '\n') return;                               // a blank line, or a newline after | && ||
      if (sep === null) { if (operator !== null && operator !== ';') no('the line ends on an operator'); return; }
      no('an operator without a command before it');
    }
    commands.push(cmd);
    operator = sep === '\n' ? null : sep;
    cmd = { words: [], fed: sep === '|' };
    redirects = 0;
  };

  const startRedirect = (kind: 'sink' | 'dup' | 'in' | 'here'): void => {
    if (redirect !== null) no('two redirect operators');
    redirect = kind;
    redirects++;
    if (kind === 'in' || kind === 'here') cmd.fed = true;
  };

  /** A `$` at `i`, unquoted or inside double quotes. Returns where reading goes on. */
  const dollar = (i: number, quoted: boolean): number => {
    const next = s[i + 1];
    const w = open();
    if (next !== undefined && /^[A-Za-z_]$/.test(next)) {
      NAME_AT.lastIndex = i + 1;
      const name = NAME_AT.exec(s)![0];
      w.expands = true;
      w.v += '$' + name;
      return i + 1 + name.length;
    }
    if (next === '{') {
      NAME_AT.lastIndex = i + 2;
      const third = s[i + 2] ?? '';
      const name = NAME_AT.exec(s)?.[0] ?? (SPECIAL.test(third) ? third : '');
      if (!name || s[i + 2 + name.length] !== '}') no('${ } with anything but a name');
      w.expands = true;
      w.v += '${' + name + '}';
      return i + 3 + name.length;
    }
    if (next !== undefined && SPECIAL.test(next)) { w.expands = true; w.v += '$' + next; return i + 2; }
    // a literal `$`: only where bash cannot expand it
    const literal = quoted
      ? next !== undefined && '" \t\n/|).:,;&<>=+%^\\]}\''.includes(next)
      : next === undefined || ' \t\n;|&'.includes(next);
    if (!literal) no('a $ form other than $NAME, ${NAME} and the specials');
    w.v += '$';
    return i + 1;
  };

  const length = s.length;
  let i = 0;
  while (i < length) {
    const c = s[i]!;
    const next = s[i + 1];
    if (c === ' ' || c === '\t') { endWord(); i++; continue; }
    if (c === '\n') { endCommand('\n'); i++; continue; }
    if (c === ';') {
      if (next === ';' || next === '&') no(';; or ;&');
      endCommand(';'); i++; continue;
    }
    if (c === '|') {
      if (next === '&') no('|&');
      if (next === '|') { endCommand('||'); i += 2; continue; }
      endCommand('|'); i++; continue;
    }
    if (c === '&') {
      if (next === '&') { endCommand('&&'); i += 2; continue; }
      if (next !== '>') no('a background &');
      endWord();
      startRedirect('sink');
      i += s[i + 2] === '>' ? 3 : 2;
      continue;
    }
    if (c === '<' || c === '>') {
      const fd = word as OpenWord | null;
      if (fd && redirect === null && fd.plain && /^[0-9]+$/.test(fd.v)) {
        if (!/^[012]$/.test(fd.v)) no('an fd number other than 0 1 2');
        word = null;
      } else endWord();
      if (c === '>') {
        if (next === '(') no('process substitution');
        if (next === '&') { startRedirect('dup'); i += 2; continue; }
        startRedirect('sink');
        i += next === '>' || next === '|' ? 2 : 1;
        continue;
      }
      if (next === '<') {
        if (s[i + 2] !== '<') no('a heredoc');
        startRedirect('here'); i += 3; continue;
      }
      if (next === '(' || next === '&' || next === '>') no('<( ), <& or <>');
      startRedirect('in'); i++; continue;
    }
    if (c === '#' && word === null) {
      if (redirect !== null) no('a comment where a redirect target belongs');
      const end = s.indexOf('\n', i);
      i = end === -1 ? length : end;
      continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end === -1) no('an open single quote');
      const w = open();
      w.plain = false;
      w.v += s.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (c === '"') {
      const w = open();
      w.plain = false;
      let j = i + 1;
      for (;;) {
        if (j >= length) no('an open double quote');
        const d = s[j]!;
        if (d === '"') break;
        if (d === '`') no('a backtick');
        if (d === '\\') {
          const e = s[j + 1];
          if (e === undefined) no('an open double quote');
          if (e === '\n') no('a line continuation inside double quotes');
          w.v += '$`"\\'.includes(e!) ? e : '\\' + e;
          j += 2;
          continue;
        }
        if (d === '$') { j = dollar(j, true); continue; }
        w.v += d;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (c === '\\') {
      if (next === undefined) no('the line ends on a backslash');
      if (next === '\n') {
        if (word !== null) no('a line continuation inside a word');
        i += 2;
        continue;
      }
      if (next!.charCodeAt(0) > 126) no('an escaped non-ASCII character');
      const w = open();
      w.plain = false;
      w.v += next;
      i += 2;
      continue;
    }
    if (c === '$') { i = dollar(i, false); continue; }
    if (!PLAIN.test(c)) no(c.charCodeAt(0) > 126 ? 'non-ASCII outside quotes' : `an unquoted ${c}`);
    const w = open();
    if (c === '*' || c === '?' || c === '[') { if (w.v === '') w.leadGlob = true; w.glob = true; }
    if (c === '[') w.bracket = true;
    else if (c === ']') w.bracket = false;
    w.v += c;
    i++;
  }
  endCommand(null);
  if (commands.length === 0) no('no command');
  return { ok: true, commands, write };
}
