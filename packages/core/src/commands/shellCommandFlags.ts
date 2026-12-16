/**
 * Plain flags for a shell command shown in a permission dialog (shared by every TUI).
 *
 * The dialog used to title a command by its first token ("Do you want to run pwd?") while the real command, truncated, held a file write.
 * This module reads the command text and says, in plain words, what it could do: write or redirect to files (named), delete, reach the
 * network, use sudo, pipe into a shell, run in the background, run text as code. It is DISPLAY ONLY:
 *
 *   - it never approves, denies or changes what runs; no policy reads it;
 *   - it is conservative: a quote it cannot close, a heredoc it cannot finish or a nesting it cannot follow adds an "unsure" flag instead of
 *     silently dropping the rest; a command it recognises as risky is flagged even when it sits inside `$(...)`, backticks, `sh -c "..."`
 *     or behind a wrapper such as `env`, `time`, `nohup`, `xargs`;
 *   - it knows quoting: `echo "a > b"` and `grep '>' f` are not redirects.
 *
 * It is a reader, not a shell: it follows quotes, escapes, `$(...)`, backticks, heredocs, `&&` `||` `;` `|` `&` and redirections, and
 * nothing else (no aliases, functions, variable expansion). What it cannot see (`$CMD`, `eval "$x"`) is flagged as "runs text as code".
 *
 * @module commands/shellCommandFlags
 */

export type ShellFlagKind = 'write' | 'delete' | 'network' | 'sudo' | 'pipe-shell' | 'background' | 'eval' | 'unsure';

export interface ShellFlag {
  kind: ShellFlagKind;
  /** Short plain-words label, e.g. "writes probe42.txt". */
  label: string;
}

export interface ShellPart {
  /** The part as written (a pipeline stage is its own part), whitespace-trimmed. */
  text: string;
  /** The separator that follows it ('&&', '||', ';', '|', '&', '\n') or '' for the last. */
  sep: string;
}

export interface ShellCommandInfo {
  /** Top-level parts (split at && || ; | & and newlines). Empty for an empty command. */
  parts: ShellPart[];
  flags: ShellFlag[];
  /** The headline: what the whole command is ("a shell command (4 parts; writes a file)"), never just the first token. */
  title: string;
  /** One line for the dialog: "Flags: writes probe42.txt, deletes (rm)"; '' when nothing is flagged. At most FLAGS_PER_KIND entries
   *  per flag kind, then "+N more" (a 30-file command is one short line). */
  flagLine: string;
  /** The same line with every flag (what the dialog shows after the person presses e). */
  flagLineFull: string;
  /** Flags left out of `flagLine` (0 = nothing hidden). */
  hiddenFlags: number;
}

/** Entries of one flag kind shown before "+N more". */
export const FLAGS_PER_KIND = 3;

/** Operands of one command that get a flag each (a command with more is still counted up to this many). */
const MAX_TARGETS = 500;

// ───────────────────────────── scanner ─────────────────────────────

interface Word { text: string; quoted: boolean }
interface Redirect { op: string; target: string; fd: string }
interface Segment { words: Word[]; redirects: Redirect[]; start: number; end: number; sep: string; hasSubstitution: boolean }

interface ScanResult {
  segments: Segment[];
  /** Segments found inside $(...) / backticks / <(...) / "…$(…)…", at any depth (analysed like top-level segments). */
  nested: Segment[];
  unsure: string[];
  /** Index just after the scan stopped. */
  end: number;
}

const MAX_DEPTH = 8;
const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\r';
const isWordBreak = (c: string): boolean => isSpace(c) || c === '\n' || c === ';' || c === '&' || c === '|' || c === '<' || c === '>' || c === '(' || c === ')';

/** Scan `src` from `from`. In nested mode (`closer` set) the scan stops after the matching closer. */
function scan(src: string, from: number, closer: ')' | '`' | null, depth: number): ScanResult {
  const res: ScanResult = { segments: [], nested: [], unsure: [], end: src.length };
  if (depth > MAX_DEPTH) { res.unsure.push('nesting too deep to read'); res.end = src.length; return res; }

  let words: Word[] = [];
  let redirects: Redirect[] = [];
  let cur = '';
  let curActive = false;
  let curQuoted = false;
  let curStart = from;
  let segStart = -1;
  let hasSubstitution = false;
  let pendingHeredocs: Array<{ delim: string; strip: boolean }> = [];
  let parenDepth = 0;

  const absorbNested = (r: ScanResult): void => {
    res.nested.push(...r.segments, ...r.nested);
    res.unsure.push(...r.unsure);
    hasSubstitution = true;
  };
  const endWord = (): void => {
    if (curActive) { words.push({ text: cur, quoted: curQuoted }); }
    cur = ''; curActive = false; curQuoted = false;
  };
  const endSegment = (sep: string, endIdx: number): void => {
    endWord();
    if (words.length > 0 || redirects.length > 0) {
      res.segments.push({ words, redirects, start: segStart < 0 ? curStart : segStart, end: endIdx, sep, hasSubstitution });
    } else if (res.segments.length > 0 && sep && sep !== '\n' && sep !== ';') {
      // a separator right after another separator ("a && && b", "a |"): keep the later separator on the previous segment
      res.segments[res.segments.length - 1]!.sep = sep;
    }
    words = []; redirects = []; segStart = -1; hasSubstitution = false;
  };
  const startWord = (i: number): void => { if (!curActive) { curActive = true; curStart = i; } if (segStart < 0) segStart = i; };

  /** Read one redirect target word starting at i (skipping blanks); returns [target, indexAfter]. */
  const readTarget = (i: number): [string, number] => {
    let j = i;
    while (j < src.length && isSpace(src[j]!)) j++;
    let t = '';
    while (j < src.length && !isWordBreak(src[j]!)) {
      const c = src[j]!;
      if (c === "'") {
        const e = src.indexOf("'", j + 1);
        if (e < 0) { res.unsure.push('unterminated quote'); t += src.slice(j + 1); j = src.length; break; }
        t += src.slice(j + 1, e); j = e + 1; continue;
      }
      if (c === '"') {
        let k = j + 1; let s = '';
        while (k < src.length && src[k] !== '"') { if (src[k] === '\\' && k + 1 < src.length) { s += src[k + 1]; k += 2; } else { s += src[k]; k++; } }
        if (k >= src.length) res.unsure.push('unterminated quote');
        t += s; j = k + 1; continue;
      }
      if (c === '\\' && j + 1 < src.length) { t += src[j + 1]; j += 2; continue; }
      if (c === '$' && src[j + 1] === '(') { const r = scan(src, j + 2, ')', depth + 1); absorbNested(r); t += '$(…)'; j = r.end; continue; }
      if (c === '`') { const r = scan(src, j + 1, '`', depth + 1); absorbNested(r); t += '`…`'; j = r.end; continue; }
      t += c; j++;
    }
    return [t, j];
  };

  let i = from;
  while (i < src.length) {
    const c = src[i]!;

    // nested closers
    if (closer === ')' && c === ')' && parenDepth === 0) { endSegment('', i); res.end = i + 1; return res; }
    if (closer === '`' && c === '`') { endSegment('', i); res.end = i + 1; return res; }

    if (c === '\\') {
      if (src[i + 1] === '\n') { i += 2; continue; } // line continuation
      startWord(i);
      if (i + 1 < src.length) { cur += src[i + 1]; i += 2; } else i++;
      continue;
    }
    if (c === "'") {
      startWord(i); curQuoted = true;
      const e = src.indexOf("'", i + 1);
      if (e < 0) { res.unsure.push('unterminated quote'); cur += src.slice(i + 1); i = src.length; break; }
      cur += src.slice(i + 1, e); i = e + 1; continue;
    }
    if (c === '"') {
      startWord(i); curQuoted = true;
      let k = i + 1; let closed = false;
      while (k < src.length) {
        const d = src[k]!;
        if (d === '\\' && k + 1 < src.length) { cur += src[k + 1]; k += 2; continue; }
        if (d === '"') { closed = true; k++; break; }
        if (d === '$' && src[k + 1] === '(') { const r = scan(src, k + 2, ')', depth + 1); absorbNested(r); cur += '$(…)'; k = r.end; continue; }
        if (d === '`') { const r = scan(src, k + 1, '`', depth + 1); absorbNested(r); cur += '`…`'; k = r.end; continue; }
        cur += d; k++;
      }
      if (!closed) res.unsure.push('unterminated quote');
      i = k; continue;
    }
    if (c === '$') {
      const n = src[i + 1];
      if (n === '(' ) {
        startWord(i);
        if (src[i + 2] === '(') { // $(( arithmetic )) — text
          const e = src.indexOf('))', i + 3);
          if (e < 0) { res.unsure.push('unclosed arithmetic'); i = src.length; break; }
          cur += src.slice(i, e + 2); i = e + 2; continue;
        }
        const r = scan(src, i + 2, ')', depth + 1); absorbNested(r); cur += '$(…)'; i = r.end; continue;
      }
      if (n === "'") { // $'…' ANSI-C quoting
        startWord(i); curQuoted = true;
        let k = i + 2;
        while (k < src.length && src[k] !== "'") { if (src[k] === '\\') k++; k++; }
        if (k >= src.length) res.unsure.push('unterminated quote');
        cur += src.slice(i + 2, Math.min(k, src.length)); i = k + 1; continue;
      }
      if (n === '{') {
        startWord(i);
        const e = src.indexOf('}', i + 2);
        if (e < 0) { res.unsure.push('unclosed ${'); cur += src.slice(i); i = src.length; break; }
        cur += src.slice(i, e + 1); i = e + 1; continue;
      }
      startWord(i); cur += c; i++; continue;
    }
    if (c === '`') {
      startWord(i);
      const r = scan(src, i + 1, '`', depth + 1); absorbNested(r); cur += '`…`'; i = r.end; continue;
    }
    if (c === '#' && !curActive) { // comment to end of line
      const e = src.indexOf('\n', i);
      i = e < 0 ? src.length : e; continue;
    }
    if (isSpace(c)) { endWord(); i++; continue; }
    if (c === '\n') {
      endSegment('\n', i);
      i++;
      if (pendingHeredocs.length > 0) {
        for (const h of pendingHeredocs) {
          let found = false;
          while (i < src.length) {
            const e = src.indexOf('\n', i);
            const line = e < 0 ? src.slice(i) : src.slice(i, e);
            i = e < 0 ? src.length : e + 1;
            const cmp = h.strip ? line.replace(/^\t+/, '') : line;
            if (cmp === h.delim) { found = true; break; }
          }
          if (!found) res.unsure.push('heredoc has no closing line');
        }
        pendingHeredocs = [];
      }
      continue;
    }
    if (c === ';') { endSegment(';', i); i++; if (src[i] === ';') i++; continue; }
    if (c === '&') {
      if (src[i + 1] === '&') { endSegment('&&', i); i += 2; continue; }
      if (src[i + 1] === '>') { // &> / &>> : stdout+stderr to a file
        const op = src[i + 2] === '>' ? '&>>' : '&>';
        endWord();
        const [t, j] = readTarget(i + op.length);
        if (segStart < 0) segStart = i;
        redirects.push({ op, target: t, fd: '' }); i = j; continue;
      }
      endSegment('&', i); i++; continue;
    }
    if (c === '|') {
      if (src[i + 1] === '|') { endSegment('||', i); i += 2; continue; }
      endSegment('|', i); i += (src[i + 1] === '&' ? 2 : 1); continue;
    }
    if (c === '(') {
      // process substitution <( >( is handled with the redirect operators; a bare ( is a subshell: its commands are top-level parts
      endSegment('(', i); parenDepth++; i++; continue;
    }
    if (c === ')') {
      endSegment(')', i); if (parenDepth > 0) parenDepth--; i++; continue;
    }
    if (c === '<' || c === '>') {
      // an fd number glued in front: 2> / 1>> — the digit word is the fd, not an argument
      let fd = '';
      if (curActive && /^\d+$/.test(cur) && curStart + cur.length === i) { fd = cur; cur = ''; curActive = false; curQuoted = false; }
      else endWord();
      if (segStart < 0) segStart = i;
      if (src[i + 1] === '(') { // <( ) / >( ) process substitution
        const r = scan(src, i + 2, ')', depth + 1); absorbNested(r);
        startWord(i); cur += c + '(…)'; i = r.end; continue;
      }
      if (c === '<') {
        if (src.startsWith('<<<', i)) { const [t, j] = readTarget(i + 3); redirects.push({ op: '<<<', target: t, fd }); i = j; continue; }
        if (src.startsWith('<<', i)) {
          const strip = src[i + 2] === '-';
          const [t, j] = readTarget(i + 2 + (strip ? 1 : 0));
          pendingHeredocs.push({ delim: t, strip });
          redirects.push({ op: '<<', target: t, fd }); i = j; continue;
        }
        const [t, j] = readTarget(i + 1); redirects.push({ op: '<', target: t, fd }); i = j; continue;
      }
      // '>'
      let op = '>';
      if (src[i + 1] === '>') op = '>>';
      else if (src[i + 1] === '|') op = '>|';
      else if (src[i + 1] === '&') op = '>&';
      const [t, j] = readTarget(i + op.length);
      redirects.push({ op, target: t, fd }); i = j; continue;
    }
    // ordinary character
    startWord(i); cur += c; i++;
  }
  if (closer) res.unsure.push(closer === ')' ? 'unclosed $(' : 'unclosed backtick');
  endSegment('', src.length);
  res.end = src.length;
  return res;
}

// ───────────────────────────── analysis ─────────────────────────────

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'csh', 'tcsh']);
const NETWORK = new Set(['curl', 'wget', 'ssh', 'scp', 'sftp', 'nc', 'ncat', 'netcat', 'telnet', 'ftp', 'rsync', 'socat', 'nmap', 'ping', 'dig', 'nslookup', 'aria2c', 'http', 'httpie', 'mosh']);
const GIT_NETWORK = new Set(['push', 'pull', 'fetch', 'clone', 'ls-remote']);
const PKG_INSTALL: Record<string, Set<string>> = {
  npm: new Set(['install', 'i', 'ci', 'add', 'update', 'publish']), pnpm: new Set(['install', 'i', 'add', 'update', 'publish']), yarn: new Set(['install', 'add', 'upgrade', 'publish']),
  pip: new Set(['install', 'download']), pip3: new Set(['install', 'download']), npx: new Set(['*']), uvx: new Set(['*']), brew: new Set(['install', 'upgrade', 'update']),
  apt: new Set(['install', 'update', 'upgrade']), 'apt-get': new Set(['install', 'update', 'upgrade']), cargo: new Set(['install', 'publish']), gem: new Set(['install']),
};
const DELETERS = new Set(['rm', 'unlink', 'rmdir', 'shred', 'trash', 'srm']);
const ESCALATORS = new Set(['sudo', 'su', 'doas', 'pkexec']);
const BACKGROUNDERS = new Set(['nohup', 'disown', 'setsid', 'daemonize']);
/** Commands whose arguments are files they write or change. */
const FILE_WRITERS = new Set(['tee', 'touch', 'cp', 'mv', 'mkdir', 'ln', 'install', 'truncate', 'chmod', 'chown', 'chgrp', 'patch', 'rename', 'mkfifo', 'mknod']);
const WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'time', 'nice', 'ionice', 'timeout', 'stdbuf', 'xargs', 'watch', 'unbuffer', 'chronic', 'caffeinate', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'fi', 'done', 'esac']);
const LEADING_KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'fi', 'done', 'esac', 'for', 'case', 'in', 'select', 'function']);

const baseName = (w: string): string => { const k = w.lastIndexOf('/'); return k >= 0 ? w.slice(k + 1) : w; };
const isAssignment = (w: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w);
const isNullTarget = (t: string): boolean => t === '/dev/null' || t === '/dev/stdout' || t === '/dev/stderr' || t === '/dev/tty';
const clip = (s: string, n = 40): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

class FlagSet {
  private seen = new Set<string>();
  readonly list: ShellFlag[] = [];
  add(kind: ShellFlagKind, label: string): void {
    const key = `${kind}:${label}`;
    if (this.seen.has(key)) return;
    this.seen.add(key); this.list.push({ kind, label });
  }
}

function analyseSegments(segments: Segment[], flags: FlagSet, depth: number, pipedFrom: Set<number>): void {
  segments.forEach((seg, idx) => {
    // redirections
    for (const r of seg.redirects) {
      if (r.op === '>' || r.op === '>>' || r.op === '>|' || r.op === '&>' || r.op === '&>>' || r.op === '>&') {
        if (r.op === '>&' && (/^\d+$/.test(r.target) || r.target === '-' || r.target === '')) continue; // fd duplication (2>&1), not a file
        if (r.target === '') { flags.add('write', `redirects output (target not readable)`); continue; }
        if (isNullTarget(r.target)) continue;
        flags.add('write', `${r.op.includes('>>') ? 'appends to' : 'writes'} ${clip(r.target)}`);
      }
    }
    analyseWords(seg, flags, depth, idx > 0 && pipedFrom.has(idx));
  });
}

function analyseWords(seg: Segment, flags: FlagSet, depth: number, pipedInto: boolean): void {
  let ws = seg.words.map((w) => w.text);
  // leading keywords, assignments and wrappers peel off one at a time; a wrapper's own flags are checked on the way
  let guard = 0;
  while (ws.length > 0 && guard++ < 12) {
    const head = ws[0]!;
    if (LEADING_KEYWORDS.has(head)) { ws = ws.slice(1); continue; }
    if (isAssignment(head)) { ws = ws.slice(1); continue; }
    const name = baseName(head);
    if (ESCALATORS.has(name)) { flags.add('sudo', `uses ${name}`); ws = ws.slice(1); // sudo -u x cmd: skip options
      while (ws.length > 0 && ws[0]!.startsWith('-')) ws = ws.slice(ws[0] === '-u' || ws[0] === '-g' ? 2 : 1);
      continue; }
    if (BACKGROUNDERS.has(name)) { flags.add('background', `runs in the background (${name})`); ws = ws.slice(1); continue; }
    if (name === 'env') { ws = ws.slice(1); while (ws.length > 0 && (ws[0]!.startsWith('-') || isAssignment(ws[0]!))) ws = ws.slice(ws[0] === '-u' ? 2 : 1); continue; }
    if (name === 'timeout') { ws = ws.slice(1); while (ws.length > 0 && ws[0]!.startsWith('-')) ws = ws.slice(1); if (ws.length > 0) ws = ws.slice(1); continue; }
    if (name === 'nice' || name === 'ionice') { ws = ws.slice(1); while (ws.length > 0 && ws[0]!.startsWith('-')) ws = ws.slice(ws[0] === '-n' ? 2 : 1); continue; }
    if (name === 'xargs') {
      ws = ws.slice(1);
      while (ws.length > 0 && ws[0]!.startsWith('-')) ws = ws.slice(/^-[IdLnPEs]$/.test(ws[0]!) ? 2 : 1);
      continue;
    }
    if (WRAPPERS.has(name)) { ws = ws.slice(1); continue; }
    break;
  }
  if (ws.length === 0) return;
  const cmd = baseName(ws[0]!);
  const args = ws.slice(1);
  const operands = args.filter((a) => !a.startsWith('-'));

  if (seg.sep === '&') flags.add('background', 'runs in the background (&)');

  if (SHELLS.has(cmd)) {
    if (pipedInto) flags.add('pipe-shell', `pipes into a shell (${cmd})`);
    const ci = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    if (ci >= 0 && args[ci + 1] !== undefined) {
      flags.add('eval', `runs a command string (${cmd} -c)`);
      if (args[ci + 1]!.startsWith('$(…)') || args[ci + 1]!.startsWith('`…`')) flags.add('pipe-shell', 'runs the output of a command as code');
      analyseText(args[ci + 1]!, flags, depth + 1);
    } else if (!pipedInto && operands.length > 0 && operands[0]!.startsWith('<(')) {
      flags.add('pipe-shell', `runs the output of a command as code (${cmd} <(…))`);
    } else if (!pipedInto && operands.length > 0) {
      flags.add('eval', `runs a script file (${cmd} ${clip(operands[0]!, 30)})`);
    }
    return;
  }
  if (cmd.startsWith('$') || cmd.startsWith('`…`')) { flags.add('eval', 'runs a command named by a variable or substitution'); return; }
  if (cmd === 'eval') { flags.add('eval', 'runs text as code (eval)'); if (args.length > 0) analyseText(args.join(' '), flags, depth + 1); return; }
  if (cmd === 'source' || cmd === '.') { flags.add('eval', `runs a script in this shell (${clip(operands[0] ?? '?', 30)})`); return; }
  if (cmd === 'python' || cmd === 'python3' || cmd === 'node' || cmd === 'perl' || cmd === 'ruby' || cmd === 'php' || cmd === 'deno' || cmd === 'bun') {
    if (pipedInto) flags.add('pipe-shell', `pipes into an interpreter (${cmd})`);
  }
  if (DELETERS.has(cmd)) {
    if (operands.length === 0) flags.add('delete', `deletes (${cmd})`);
    else for (const t of operands.slice(0, MAX_TARGETS)) flags.add('delete', `deletes (${cmd} ${clip(t, 30)})`);   // one flag per target, as for writes
  }
  if (cmd === 'find' && args.some((a) => a === '-delete' || a === '-exec' || a === '-execdir' || a === '-ok')) {
    if (args.includes('-delete')) flags.add('delete', 'deletes (find -delete)');
    const ei = args.findIndex((a) => a === '-exec' || a === '-execdir' || a === '-ok');
    if (ei >= 0) analyseText(args.slice(ei + 1).filter((a) => a !== ';' && a !== '+' && a !== '{}' && a !== '\\;').join(' '), flags, depth + 1);
  }
  if (cmd === 'git') {
    const sub = operands[0] ?? '';
    if (GIT_NETWORK.has(sub)) flags.add('network', `network (git ${sub})`);
    if (sub === 'clean' || (sub === 'reset' && args.includes('--hard')) || (sub === 'checkout' && args.includes('--')) || (sub === 'branch' && args.some((a) => a === '-D' || a === '-d'))) flags.add('delete', `discards work (git ${sub})`);
  }
  if (NETWORK.has(cmd)) flags.add('network', `network (${cmd})`);
  const pk = PKG_INSTALL[cmd];
  if (pk && (pk.has('*') || (operands[0] !== undefined && pk.has(operands[0])))) flags.add('network', `installs / fetches packages (${cmd}${operands[0] ? ' ' + operands[0] : ''})`);
  if (cmd === 'dd') {
    const of = args.find((a) => a.startsWith('of='));
    if (of) flags.add('write', `writes ${clip(of.slice(3))}`);
  }
  if (cmd === 'sed' || cmd === 'perl' || cmd === 'ruby') {
    if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) flags.add('write', `edits files in place (${cmd} -i${operands.length ? ' ' + clip(operands[operands.length - 1]!, 30) : ''})`);
  }
  if (cmd === 'tar' && args.some((a) => /^-?[a-zA-Z]*x/.test(a) && !a.startsWith('--'))) flags.add('write', 'extracts files (tar x)');
  if (cmd === 'unzip' || cmd === 'gunzip' || cmd === 'bunzip2' || cmd === 'xz') flags.add('write', `extracts files (${cmd})`);
  if (FILE_WRITERS.has(cmd)) {
    const targets = cmd === 'chmod' || cmd === 'chown' || cmd === 'chgrp' ? operands.slice(1) : operands;
    const named = (cmd === 'cp' || cmd === 'mv' || cmd === 'ln' || cmd === 'install') && targets.length > 1 ? [targets[targets.length - 1]!] : targets;
    const verb = cmd === 'tee' ? 'writes' : cmd === 'mv' ? 'moves to' : cmd === 'cp' ? 'copies to' : cmd === 'chmod' || cmd === 'chown' || cmd === 'chgrp' ? 'changes permissions of' : cmd === 'mkdir' ? 'creates' : cmd === 'touch' ? 'creates / touches' : `writes (${cmd})`;
    // one flag per target: a command with 30 operands has 30 things to name, so the dialog can count them ("writes 30 files"), cap the line
    // ("+27 more") and offer `e` to list them all (one flag for the whole operand list hid the count and the key)
    if (named.length > 0) for (const t of named.slice(0, MAX_TARGETS)) flags.add('write', `${verb} ${clip(t, 50)}`);
    else flags.add('write', `${verb} files`);
    if (cmd === 'mv') flags.add('delete', `moves away (${clip(operands[0] ?? '?', 30)})`);
  }
  if (cmd === 'crontab' || cmd === 'systemctl' || cmd === 'launchctl' || cmd === 'service') flags.add('write', `changes the system (${cmd})`);
}

/** Analyse a command string found inside another command (`sh -c "..."`, `$(...)` text, `find -exec ...`). */
function analyseText(text: string, flags: FlagSet, depth: number): void {
  if (depth > MAX_DEPTH) { flags.add('unsure', 'nesting too deep to read'); return; }
  const r = scan(text, 0, null, depth);
  for (const u of r.unsure) flags.add('unsure', u);
  const pipes = pipedIndexes(r.segments);
  analyseSegments(r.segments, flags, depth, pipes);
  analyseSegments(r.nested, flags, depth, new Set());
}

/** Indexes of segments whose input comes from a pipe (the previous segment's separator is '|'). */
function pipedIndexes(segments: Segment[]): Set<number> {
  const s = new Set<number>();
  segments.forEach((_seg, i) => { if (i > 0 && segments[i - 1]!.sep === '|') s.add(i); });
  return s;
}

const KIND_SHORT: Record<ShellFlagKind, string> = {
  write: 'writes files', delete: 'deletes', network: 'network', sudo: 'sudo', 'pipe-shell': 'pipes into a shell', background: 'background job', eval: 'runs text as code', unsure: 'not fully read',
};

/**
 * Read a shell command and describe it. Pure; never throws (an unreadable command yields an "unsure" flag).
 */
export function describeShellCommand(command: unknown): ShellCommandInfo {
  const src = typeof command === 'string' ? command : '';
  const flags = new FlagSet();
  let parts: ShellPart[] = [];
  try {
    const r = scan(src, 0, null, 0);
    for (const u of r.unsure) flags.add('unsure', u);
    parts = r.segments.map((s) => ({ text: src.slice(s.start, Math.max(s.start, s.end)).trim(), sep: s.sep === '(' || s.sep === ')' ? ';' : s.sep }));
    // a segment's text is cut at its separator; the heredoc / continuation text inside is kept as written
    analyseSegments(r.segments, flags, 0, pipedIndexes(r.segments));
    analyseSegments(r.nested, flags, 0, new Set());
    // `cmd &` leaves a trailing '&' separator on the last part
    if (r.segments.some((s) => s.sep === '&')) flags.add('background', 'runs in the background (&)');
  } catch {
    flags.add('unsure', 'could not read this command');
  }
  parts = parts.filter((p) => p.text.length > 0);
  const list = flags.list;
  const order: ShellFlagKind[] = ['sudo', 'delete', 'write', 'network', 'pipe-shell', 'eval', 'background', 'unsure'];
  list.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const kinds = [...new Set(list.map((f) => f.kind))];
  const n = parts.length;
  const bits: string[] = [];
  if (n > 1) bits.push(`${n} parts`);
  // the count goes in the title once the flag line is capped: "writes 30 files", not "writes files"
  const countOf = (k: ShellFlagKind): number => list.filter((f) => f.kind === k).length;
  const shortOf = (k: ShellFlagKind): string => {
    const c = countOf(k);
    if (c > FLAGS_PER_KIND && k === 'write') return `writes ${c} files`;
    if (c > FLAGS_PER_KIND && k === 'delete') return `deletes ${c} items`;
    return KIND_SHORT[k];
  };
  if (kinds.length > 0) bits.push(kinds.slice(0, 3).map(shortOf).join(', '));
  const only = parts[0]?.text.replace(/\s+/g, ' ') ?? '';
  const title = n <= 1 && kinds.length === 0 && only
    ? clip(only, 60)
    : bits.length > 0 ? `a shell command (${bits.join('; ')})` : 'a shell command';
  return {
    parts,
    flags: list,
    title,
    ...cappedFlagLines(list),
  };
}

/** The dialog's flag line: per kind the first FLAGS_PER_KIND labels then "+N more"; the full line; and how many were left out. Pure. */
export function cappedFlagLines(list: ShellFlag[]): { flagLine: string; flagLineFull: string; hiddenFlags: number } {
  if (list.length === 0) return { flagLine: '', flagLineFull: '', hiddenFlags: 0 };
  const shown: string[] = [];
  let hidden = 0;
  for (const kind of [...new Set(list.map((f) => f.kind))]) {
    const ofKind = list.filter((f) => f.kind === kind);
    for (const f of ofKind.slice(0, FLAGS_PER_KIND)) shown.push(f.label);
    if (ofKind.length > FLAGS_PER_KIND) { shown.push(`+${ofKind.length - FLAGS_PER_KIND} more`); hidden += ofKind.length - FLAGS_PER_KIND; }
  }
  return { flagLine: `Flags: ${shown.join(' · ')}`, flagLineFull: `Flags: ${list.map((f) => f.label).join(' · ')}`, hiddenFlags: hidden };
}

/** The first part and a count, for a compact one-line form: `pwd` and 3 more. */
export function firstPartAndMore(info: ShellCommandInfo, max = 48): string {
  const first = info.parts[0]?.text ?? '';
  const one = first.replace(/\s+/g, ' ');
  const head = one.length > max ? `${one.slice(0, max - 1)}…` : one;
  return info.parts.length > 1 ? `${head} and ${info.parts.length - 1} more` : head;
}

// ───────────────────────────── display wrapping ─────────────────────────────

export interface WrappedCommand {
  /** The lines to show (at most `maxLines` unless `expanded`). */
  lines: string[];
  /** How many lines were left out (0 when everything is shown). */
  hidden: number;
  /** Total lines the full text takes at this width. */
  total: number;
}

/** Wrap `text` to `width` columns (hard wrap, newlines kept). Shows the first `maxLines` lines unless `expanded`. */
export function wrapCommandText(text: string, width: number, maxLines = 12, expanded = false): WrappedCommand {
  const w = Math.max(10, Math.floor(width) || 80);
  const all: string[] = [];
  for (const raw of String(text ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.replace(/\t/g, '  ');
    if (line.length === 0) { all.push(''); continue; }
    for (let i = 0; i < line.length; i += w) all.push(line.slice(i, i + w));
  }
  if (expanded || all.length <= maxLines) return { lines: all, hidden: 0, total: all.length };
  return { lines: all.slice(0, maxLines), hidden: all.length - maxLines, total: all.length };
}
