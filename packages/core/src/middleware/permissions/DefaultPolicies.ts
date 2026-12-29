/**
 * Default Permission Policies for Nexus Cortex
 *
 * 3-Tier Permission System:
 * - Whitelist (Green): Always approved, no prompt needed
 * - Graylist (Yellow): Conditional approval based on "auto approve actions" setting
 * - Blacklist (Red): ALWAYS requires explicit approval (except YOLO mode)
 *
 * @version 1.0.0
 * @created 2025-11-13
 */

import type { PermissionPolicy } from '../contracts/MiddlewareContracts.js';
import { recognise, type ShellCommand, type ShellWord } from './shellGrammar.js';
import * as path from 'node:path';
import { resolveDesktop } from '../../config/localDesktop.js';
import { isMcpWriteToolName, mcpWriteToolReason } from './mcpWriteTools.js';
import { listSites, sessionVaultPath } from '../../config/sessionVault.js';
import { grantsPath, readGrantForSite, notePreApproval, hasSessionGrant } from '../../config/sessionRelease.js';

/**
 * 2026-11-13 (operator's M2 session 28a43865): with no desktop package installed, deepseek-flash answered "do you have desktop tools?"
 * by screenshotting the real screen, posting a CoreGraphics input event and scripting Safari/Chrome — all through plain Bash, around every
 * guard the desktop tool has (off by default, failsafe, stop latch, audit). Screen capture, synthetic input and app scripting through Bash
 * therefore ALWAYS ask (blacklist tier: auto-approve does not cover it) — since 11-14 also with the desktop surface on, where the prompt
 * points at the desktop tool (its stop latch + audit must not be bypassable through Bash). Returns the category for the prompt, else undefined.
 */
export function nativeAutomationCategory(cmd: string): string | undefined {
  const c = String(cmd ?? '');
  if (/\bscreencapture\b|\bimport\s+-window\b|\bxwd\b/.test(c)) return 'screen capture';
  if (/\bCGEvent(Post|PostToPid|CreateMouseEvent|CreateKeyboardEvent|CreateScrollWheelEvent)\b|\bcliclick\b|\bx?dotool\b|\bydotool\b/.test(c)) return 'synthetic mouse/keyboard input';
  // ANY osascript / osacompile is app or UI scripting (11-14, macbook C9): saved .scpt files, a direct `tell application "Finder"` and
  // keyword-free JXA all slipped the old System-Events/keystroke pattern list — the desktop tool's audited `osa` is the sanctioned path.
  if (/\b(osascript|osacompile)\b/.test(c)) return 'app or UI scripting (AppleScript/JXA)';
  if (/\bsafaridriver\b|\bshortcuts\s+run\b/.test(c)) return 'browser or Shortcuts automation';
  return undefined;
}

/** The orient scripts the harness itself ships (CORTEX_ROOT/.cortex/orient, CORTEX_ROOT/docs/prompts/orient-scaffold.sh). */
function shippedOrientPaths(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const root = (env.CORTEX_ROOT ?? '').trim();
  return new Set(root ? [path.join(root, '.cortex', 'orient'), path.join(root, 'docs', 'prompts', 'orient-scaffold.sh')] : []);
}

/** A line that is exactly the call of a shipped orient script (the policy itself judges the call by its words, inside a chain too). */
export function isShippedOrientCommand(cmd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const shipped = shippedOrientPaths(env);
  if (shipped.size === 0) return false;
  // The designed FIRST action of the narrow frame must never wait on a prompt (operator 2026-12-10). Accepted shapes, all read-only: `sh` or `bash`,
  // the shipped path (optionally quoted), an optional stderr fold or drop (`2>&1`, `2>/dev/null`), and an optional single trim through `head` / `tail`
  // (`-N`, `-n N`, `-c N`). Anything compound (`;`, `&&`, a second pipe, a redirect to a file, substitution) still asks.
  const m = /^(?:sh|bash)\s+(['"]?)([^'"\s;&|<>$`]+)\1(?:\s+2>(?:&1|\/dev\/null))?(?:\s*\|\s*(?:head|tail)(?:\s+-[nc])?(?:\s+-?\d+)?)?$/.exec(cmd.trim());
  return !!m && shipped.has(path.normalize(m[2]!));
}

/**
 * ---- Which commands may run without asking, judged on their WORDS (round PERM-G) ----
 *
 * `shellGrammar.ts` says whether a line is inside the grammar and what the words of each command are. Here a command is safe when its
 * first word(s) are on the list and, where the command can also write, run a program or reach further, when its arguments are one of the
 * ALLOWED forms. The rules say what is allowed; an argument nobody thought of asks.
 *
 * The same line may run on Linux (GNU tools) or macOS (BSD tools). Where the two read an option list or a script differently, only what BOTH
 * read the same way is allowed. The main difference: BSD stops reading options at the first operand, so there a later `-x` is a file name.
 */
const SAFE_COMMANDS: readonly (readonly string[])[] = [
  'ls', 'dir',                              // list files
  'pwd', 'whoami', 'id', 'echo',
  'cat', 'head', 'tail', 'less', 'more',    // read files
  'grep', 'egrep', 'fgrep', 'rg',           // search
  'find', 'locate',
  'which', 'whereis', 'type',
  'env', 'printenv',
  'date', 'uptime', 'hostname', 'uname', 'arch',
  'df', 'du', 'ps', 'top', 'htop', 'history',
  'wc', 'sort', 'uniq', 'diff', 'cmp', 'stat', 'file', 'tree',
  'git status', 'git log', 'git diff', 'git show', 'git branch', 'git remote', 'git tag', 'git reflog', 'git blame', 'git describe',
  'git ls-files', 'git ls-tree', 'git grep', 'git config --list', 'git config --get', 'git rev-parse', 'git symbolic-ref', 'git for-each-ref',
  'git cat-file', 'git shortlog', 'git count-objects', 'git verify-commit', 'git verify-tag', 'git check-ignore', 'git check-attr',
  'git ls-remote',
  'npm list', 'npm view', 'npm search',
  // 2026-12-11 (operator go): `npm run <script>` / `npm test` and the test runners (vitest, jest, mocha) are NOT here — they execute
  // whatever the project's package.json / test files say. `eslint` and `prettier` left too (2026-12-29): they load project configuration.
  'node --version', 'npm --version', 'python --version', 'node --check',
  'tsc',                                    // only with --noEmit
  'jq', 'yq', 'sed',
  'cd',
  // `sqlite3` and `awk` are not here (2026-12-29): both run programs of their own language, and two rounds of rules on their arguments each let a
  // line through that wrote or ran something. `git fetch --dry-run` is not here either: it downloads objects.
  // `ping`, `traceroute`, `dig` and `nslookup` are not here: they send their words over the network.
  // `curl` is not here: the blacklist names every curl line. `time` and `timeout` are not commands of their own: they are peeled below.
].map((entry) => entry.split(' '));

type ArgumentRule = (args: ShellWord[], command: ShellCommand) => boolean;

const isOption = (w: ShellWord): boolean => w.v.startsWith('-') && w.v !== '-';
/**
 * The final value of this word is not known: it may be, or turn into, an option, or bash puts a directory path into it (a `~` after `=` or `:`
 * is expanded in an argument that reads like an assignment). A command with argument rules then asks.
 */
const unknownWord = (w: ShellWord): boolean => w.expands || w.leadGlob || (w.glob && w.v.startsWith('-')) || /[=:]~/.test(w.v);
const noGlob = (args: ShellWord[]): boolean => !args.some((w) => w.glob);
/** Every option is one of the allowed ones; other words are free. */
const options = (allowed: RegExp): ArgumentRule => (args) => args.every((w) => !isOption(w) || allowed.test(w.v));
/** Every word (options and operands alike) is one of the allowed ones. */
const onlyWords = (allowed: RegExp): ArgumentRule => (args) => args.every((w) => allowed.test(w.v));
/** A long option that is, or abbreviates, one of `names` (git and GNU accept any unambiguous prefix). */
const abbreviates = (v: string, names: readonly string[]): boolean => {
  if (!v.startsWith('--') || v.length < 3) return false;
  const given = v.slice(2).split('=')[0]!;
  return names.some((name) => name.startsWith(given));
};
const hasShort = (v: string, letter: string): boolean => /^-[^-]/.test(v) && v.includes(letter, 1);

// -- find: the tests and the printing actions; nothing that runs, deletes or writes a file ------------------------------------------------
const FIND_WORDS = new Set([
  '-H', '-L', '-P', '-E', '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-regextype', '-lname',
  '-ilname', '-type', '-xtype', '-size', '-empty', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-newer', '-anewer', '-cnewer',
  '-used', '-maxdepth', '-mindepth', '-depth', '-mount', '-xdev', '-follow', '-prune', '-quit', '-print', '-print0', '-printf', '-ls',
  '-perm', '-user', '-group', '-uid', '-gid', '-nouser', '-nogroup', '-readable', '-writable', '-executable', '-links', '-inum',
  '-samefile', '-fstype', '-context', '-not', '-a', '-o', '-and', '-or', '-true', '-false', '-daystart', '-noleaf', '-warn', '-nowarn',
  '-ignore_readdir_race', '-noignore_readdir_race',
]);
/** `-7`, `-10k` (a value), `-u+x` (a mode), `-newermt`, `-O3`. */
const FIND_VALUE = /^-(?:\d+[A-Za-z]?|[ugoa]*[+=][rwxXstugoa,+=]*|newer[aBcm][aBcmt]|O[0-3])$/;
const findRule: ArgumentRule = (args) => args.every((w) => !isOption(w) || FIND_WORDS.has(w.v) || FIND_VALUE.test(w.v));

// -- sed: named options only, and a script made of print / delete / quit commands and s/// y/// whose flags cannot write or run -----------
/**
 * A `[...]` that GNU and BSD end at the same place. A `]` right after `[` or `[^` is a member; then POSIX classes, ordinary characters, and a
 * backslash before anything but `[` `]` (BSD takes it as a member, GNU as an escape: both step over the next character).
 */
const SED_BRACKET = /\[(?:\^\]|\]|\^(?!\])|(?![\]^]))(?:\[:[a-z]+:\]|\\[^[\]\n]|[^[\]\\\n])*\]/y;

/**
 * Reads one part of an address or of s/// y/// and returns where the text goes on, or -1. BSD keeps a delimiter inside `[ ]` as a member,
 * GNU ends the part there: such a line is refused.
 */
function sedPart(src: string, i: number, delimiter: string, brackets: boolean): number {
  while (i < src.length) {
    const c = src[i]!;
    if (c === delimiter) return i + 1;
    if (c === '\n') return -1;
    if (c === '\\') { i += 2; continue; }
    if (c === '[' && brackets) {
      SED_BRACKET.lastIndex = i;
      const bracket = SED_BRACKET.exec(src)?.[0];
      if (!bracket || bracket.includes(delimiter)) return -1;
      i += bracket.length;
      continue;
    }
    i++;
  }
  return -1;
}

/** One sed script. A single pass: anything it does not know is a no, and every `{` has its `}` in the same script. */
function sedScriptReadsOnly(src: string): boolean {
  let i = 0;
  let depth = 0;
  const length = src.length;
  const at = (): string => src[i] ?? '';
  const skip = (): void => { while (i < length && ' \t;\n'.includes(src[i]!)) i++; };
  const address = (): boolean => {
    if (at() === '$') { i++; return true; }
    if (/\d/.test(at())) { while (/\d/.test(at())) i++; return true; }
    if (at() !== '/') return true;                                   // no address
    i = sedPart(src, i + 1, '/', true);
    if (i < 0) return false;
    while (at() === 'I' || at() === 'M') i++;
    return true;
  };
  /** After a command or a `}`: the end, or a separator. */
  const ended = (): boolean => {
    while (at() === ' ' || at() === '\t') i++;
    return i >= length || ';\n}'.includes(src[i]!);
  };
  skip();
  while (i < length) {
    if (at() === '}') {
      i++;
      if (--depth < 0 || !ended()) return false;
      skip();
      continue;
    }
    if (!address()) return false;
    if (at() === ',') {
      i++;
      if (at() === '+' || at() === '~') i++;
      if (!address()) return false;
    }
    while (at() === ' ' || at() === '!') i++;
    const c = at();
    if (c === '{') { depth++; i++; skip(); continue; }
    if (c === 's' || c === 'y') {
      const delimiter = src[i + 1];
      if (!delimiter || '\\\n[]'.includes(delimiter) || delimiter.charCodeAt(0) > 126) return false;
      // the pattern of s/// and both lists of y/// may hold a `[`; the replacement of s/// takes it literally
      i = sedPart(src, i + 2, delimiter, true);
      if (i < 0) return false;
      i = sedPart(src, i, delimiter, c === 'y');
      if (i < 0) return false;
      while (/[gpiImM0-9]/.test(at())) i++;                          // never `w file` or `e`
    } else if (c !== '' && 'pdqnNDPGhHgxlz='.includes(c)) {
      i++;
      while (/[ \d]/.test(at())) i++;
    } else return false;
    if (!ended()) return false;
    skip();
  }
  return depth === 0;
}

const SED_FLAGS = /^(?:-[nErszu]+|--quiet|--silent|--regexp-extended|--posix|--null-data|--separate|--unbuffered)$/;
const sedRule: ArgumentRule = (args) => {
  const scripts: ShellWord[] = [];
  let i = 0;
  // options stand before the first operand: BSD reads nothing after it as an option, so `sed 'w out' -e p f` runs `w out` there
  for (; i < args.length && isOption(args[i]!); i++) {
    const w = args[i]!;
    if (/^-[nErszu]*e$/.test(w.v) || w.v === '--expression') {
      const script = args[++i];
      if (!script) return false;
      scripts.push(script);
    } else if (w.v.startsWith('--expression=')) scripts.push({ ...w, v: w.v.slice('--expression='.length) });
    else if (!SED_FLAGS.test(w.v)) return false;
  }
  if (scripts.length === 0) {                                         // no -e: the first operand is the script
    const script = args[i++];
    if (!script) return false;
    scripts.push(script);
  }
  // a globbed script would be replaced by a file name
  return !args.slice(i).some(isOption) && scripts.every((w) => !w.glob && sedScriptReadsOnly(w.v));
};

// -- the smaller ones -----------------------------------------------------------------------------------------------------------------
const uniqRule: ArgumentRule = (args) => {
  if (!noGlob(args)) return false;                                    // a glob can give a second operand, and that one is WRITTEN
  let i = 0;
  // options before the first operand only: for BSD `uniq in -c` writes a file named `-c`
  for (; i < args.length && isOption(args[i]!); i++) {
    const v = args[i]!.v;
    if (/^-[fsw]$/.test(v) && /^\d+$/.test(args[i + 1]?.v ?? '')) { i++; continue; }
    if (!/^(?:-[cduiDz]+|-[fsw]\d+|-\d+|--(?:count|repeated|unique|ignore-case))$/.test(v)) return false;
  }
  return args.length - i <= 1 && !args.slice(i).some(isOption);
};

const dateRule: ArgumentRule = (args) => {
  if (!noGlob(args)) return false;
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!.v;
    if (v === '-d' || v === '--date' || v === '-r') {
      const value = args[++i]?.v;
      // BSD `-d` is not a date but the kernel's daylight saving setting, a number
      if (value === undefined || (v !== '-r' && /^\s*[+-]?\d+$/.test(value))) return false;
      continue;
    }
    // a bare operand SETS the clock
    if (!/^(?:\+[^]*|-u|-R|-I(?:date|hours|minutes|seconds|ns)?|--iso-8601(?:=[a-z]+)?|--utc|--universal|--rfc-email|--rfc-822|--rfc-2822|--rfc-3339=[^]*|--date=[^]*|--reference=[^]*)$/.test(v)) return false;
  }
  return true;
};

const GIT_LONG_REFUSED = ['output', 'upload-pack', 'receive-pack', 'exec', 'open-files-in-pager', 'ext-diff', 'textconv', 'paginate'];
/** git commands that only print, unless an option writes a file or names a program to run. */
const gitRead: ArgumentRule = (args) => args.every((w) => !abbreviates(w.v, GIT_LONG_REFUSED));
/** `transport::address` runs a git-remote-<transport> program. */
const noTransportHelper = (args: ShellWord[]): boolean => !args.some((w) => w.v.includes('::'));

// `git branch <name>` and `git tag <name>` create a ref, and an option that takes a separate value (`--format`, `--sort`) takes the listing
// flag behind it as that value. So: listing flags that take no value, and no other word.
const GIT_BRANCH_LIST_FLAGS: ReadonlySet<string> = new Set(
  ['-a', '-r', '-v', '-vv', '--all', '--remotes', '--verbose', '--show-current', '--list', '-l', '--no-color']);
const GIT_TAG_LIST_FLAGS: ReadonlySet<string> = new Set(['-l', '--list', '-n']);
const exactly = (flags: ReadonlySet<string>): ArgumentRule => (args) => args.every((w) => flags.has(w.v));

/** A configured remote's NAME: no `:` (URL, scp form, transport helper), no `/` and no leading dot (a path). */
const REMOTE_NAME = /^[A-Za-z0-9_][\w.-]*$/;
/** `git remote` in its listing forms: the list, `show [-n] [name]`, `get-url [--push] [--all] name`. */
const gitRemoteRule: ArgumentRule = (args) => {
  if (!noGlob(args)) return false;
  let i = 0;
  while (args[i]?.v === '-v' || args[i]?.v === '--verbose') i++;
  if (i === args.length) return true;
  const form = args[i]!.v;
  const rest = args.slice(i + 1);
  const names = rest.filter((w) => !isOption(w));
  if (names.length > 1 || !names.every((w) => REMOTE_NAME.test(w.v))) return false;
  if (form === 'show') return rest.every((w) => !isOption(w) || w.v === '-n');
  return form === 'get-url' && names.length === 1 && rest.every((w) => !isOption(w) || /^--(?:push|all)$/.test(w.v));
};

/** `git ls-remote [options] [name [pattern...]]`; never `-o` (sends text) or `--upload-pack` (runs a program). */
const gitLsRemoteRule: ArgumentRule = (args) => {
  if (!noGlob(args) || !noTransportHelper(args)) return false;
  const operands = args.filter((w) => !isOption(w));
  return (operands.length === 0 || REMOTE_NAME.test(operands[0]!.v)) && operands.every((w) => !w.v.startsWith('~'))
    && args.every((w) => !isOption(w) || /^(?:-[hbtq]+|--(?:heads|branches|tags|refs|quiet|exit-code|get-url|symref|sort=[^]*))$/.test(w.v));
};

// -- npm list / view / search: named options; operands are registry packages and field names -------------------------------------------
// npm takes ANY configuration as an option (`--git=<program>`, `--registry`, `--userconfig`, `--cache`, `--logs-dir`), also abbreviated.
/** `name` or `@scope/name`, with an optional version, range or tag. Never a URL, a path, a `git+` / `file:` / `user/repo` spec. */
const NPM_SPEC = /^(?:@[A-Za-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*(?:@(?:[A-Za-z][\w.-]*|[\^~<>=]*v?\d[\w.+^~<>=|* -]*|\*))?$/;
const NPM_FIELD = /^[A-Za-z_][\w.-]*(?:\[[\w.-]*\][\w.-]*)*$/;
const NPM_TERM = /^(?:@[A-Za-z0-9][\w.-]*\/|@)?[A-Za-z0-9][\w.@ -]*$/;
const npmRule = (option: RegExp, operand: (v: string, n: number) => boolean): ArgumentRule => (args) => {
  if (!noGlob(args)) return false;
  let n = 0;
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!.v;
    if (v === '--depth' && option.test('--depth=0') && /^\d+$/.test(args[i + 1]?.v ?? '')) { i++; continue; }
    if (isOption(args[i]!)) { if (!option.test(v)) return false; }
    else if (/\.(?:tgz|tar|tar\.gz)$/i.test(v) || !operand(v, n++)) return false;      // npm reads a tarball name as a file
  }
  return true;
};
const npmListRule = npmRule(
  /^(?:-[aglps]|--(?:all|global|json|long|parseable|silent|link|prod|production|dev|package-lock-only|workspaces|unicode|no-unicode|no-color|depth=\d+|(?:omit|include)=(?:prod|dev|optional|peer)))$/,
  (v) => NPM_SPEC.test(v));
const npmViewRule = npmRule(/^(?:-[glps]|--(?:global|json|long|parseable|silent|workspaces|no-color))$/,
  (v, n) => (n === 0 ? NPM_SPEC : NPM_FIELD).test(v));
const npmSearchRule = npmRule(/^(?:-[lps]|--(?:json|long|parseable|silent|no-description|no-color|searchlimit=\d+))$/,
  (v) => NPM_TERM.test(v));

// -- git config --get: named reading options; a name and at most one value pattern ----------------------------------------------------
const CONFIG_GET_OPTION = /^(?:-z|--(?:global|local|system|worktree|includes|no-includes|show-origin|show-scope|name-only|null|all|fixed-value|bool|int|bool-or-int|path|expiry-date|type=(?:bool|int|bool-or-int|path|expiry-date|color)|default=[^]*))$/;

// -- tsc: a type check only, with option values read as values ------------------------------------------------------------------------
const tscRule: ArgumentRule = (args) => {
  if (!noGlob(args)) return false;
  let noEmit = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w.v === '-p' || w.v === '--project') {
      const value = args[++i];                                        // `-p --noEmit` names a project "--noEmit" and emits
      if (!value || isOption(value) || value.v.startsWith('@')) return false;
    } else if (w.v === '--noEmit') noEmit = true;
    else if (isOption(w)) { if (!/^--(?:pretty|strict|skipLibCheck)$/.test(w.v)) return false; }
    // `@file` reads more options from a file, and `--noEmit false` emits
    else if (w.v.startsWith('@') || w.v === 'false' || w.v === 'null') return false;
  }
  return noEmit;
};

const pagerRule: ArgumentRule = (args) => args.every((w) => (!isOption(w) && !w.v.startsWith('+')) || /^-[NSRFXinMmsgG]+$/.test(w.v));

/** These read their keys from standard input: a fed one takes orders (htop: `k` then Enter sends a signal). */
const TAKES_KEYSTROKES: ReadonlySet<string> = new Set(['top', 'htop']);

/** A command not named here takes any arguments. A command named here asks as soon as one of its words is not known. */
const ARGUMENT_RULES: Readonly<Record<string, ArgumentRule>> = {
  env: (args) => args.length === 0,                                    // `env X=1 cmd` runs cmd
  find: findRule,
  sed: sedRule,
  sort: (args) => args.every((w) => !isOption(w)
    || /^(?:-[bdfghiMnRrVcCmsuz]*(?:[kt][^]*)?|--(?:reverse|numeric-sort|human-numeric-sort|general-numeric-sort|month-sort|version-sort|unique|ignore-case|ignore-leading-blanks|dictionary-order|zero-terminated|merge|check|stable|(?:key|field-separator)(?:=[^]*)?))$/.test(w.v)),
  uniq: uniqRule,
  // `-o` writes a file and so does `-R` (it writes 00Tree.html files)
  tree: options(/^(?:-[adfFghilnpqrstuvxACDJNQSUX]*(?:[ILP]\d*)?|--(?:dirsfirst|filesfirst|noreport|du|si|prune|gitignore|matchdirs|ignore-case|inodes|device|info|metafirst|(?:filelimit|charset|sort)(?:=[^]*)?))$/),
  file: options(/^(?:-[bihLkNsrpz0nE]+|--(?:brief|mime|mime-type|mime-encoding|dereference|no-dereference|keep-going|no-pad))$/),   // never -C
  date: dateRule,
  hostname: onlyWords(/^(?:-[fsiIdA]+|--(?:fqdn|long|short|ip-address|all-ip-addresses|all-fqdns|domain))$/),                    // a name SETS it
  history: onlyWords(/^\d+$/),
  less: pagerRule,
  more: pagerRule,                                                     // on macOS `more` is `less` (it takes -o <log> and +!command)
  arch: (args) => args.length === 0,                                   // the macOS one RUNS a program
  rg: (args) => !args.some((w) => abbreviates(w.v, ['pre', 'hostname-bin'])),
  node: (args) => (args.length === 1 && args[0]!.v === '--version') || (args.length === 2 && args[0]!.v === '--check' && !args[1]!.v.startsWith('-') && noGlob(args)),
  'npm --version': (args) => args.length === 0,
  'python --version': (args) => args.length === 0,
  'npm list': npmListRule,
  'npm view': npmViewRule,
  'npm search': npmSearchRule,
  tsc: tscRule,
  // never -i / --inplace, -s / --split-exp, --from-file or a --security-* switch
  yq: (args) => noGlob(args) && args.every((w) => !isOption(w)
    || /^(?:-[rceCMPjnNy]+|-[op](?:=[^]*)?|--(?:yaml-output|no-doc|no-colors|unwrapScalar|exit-status|raw-output|compact-output|(?:output-format|input-format)(?:=[^]*)?))$/.test(w.v)),
  'git status': gitRead, 'git log': gitRead, 'git diff': gitRead, 'git show': gitRead, 'git blame': gitRead, 'git describe': gitRead,
  'git ls-files': gitRead, 'git ls-tree': gitRead, 'git shortlog': gitRead, 'git rev-parse': gitRead, 'git for-each-ref': gitRead,
  'git config --get': (args) => noGlob(args) && args.every((w) => !isOption(w) || CONFIG_GET_OPTION.test(w.v))
    && args.filter((w) => !isOption(w)).length <= 2,
  'git cat-file': (args, command) => gitRead(args, command) && !args.some((w) => abbreviates(w.v, ['filters'])),
  'git grep': (args, command) => gitRead(args, command) && !args.some((w) => hasShort(w.v, 'O')),
  'git ls-remote': gitLsRemoteRule,
  'git branch': exactly(GIT_BRANCH_LIST_FLAGS),
  'git tag': exactly(GIT_TAG_LIST_FLAGS),
  'git remote': gitRemoteRule,
  // the subcommand is the first argument: `expire`, `delete`, `drop` and `write` change the reflog
  'git reflog': (args, command) => noGlob(args) && gitRead(args, command)
    && (/^(?:show|list|exists)$/.test(args[0]?.v ?? '') || args.every((w) => isOption(w) || /^\d+$/.test(w.v))),
  // a second operand WRITES the ref
  'git symbolic-ref': (args) => noGlob(args) && args.filter((w) => !isOption(w)).length <= 1
    && args.every((w) => !isOption(w) || /^(?:-q|--quiet|--short|--recurse|--no-recurse)$/.test(w.v)),
  'git config --list': onlyWords(/^(?:-z|--(?:global|local|system|worktree|show-origin|show-scope|name-only|includes|no-includes|null))$/),
};

const isLiteral = (w: ShellWord | undefined): w is ShellWord => !!w && !w.expands && !w.glob;

/** One simple command of a recognised line. */
function commandIsSafe(command: ShellCommand, shipped: ReadonlySet<string>): boolean {
  let words = command.words;
  // `time` and `timeout N` run what follows them: judge that, not the wrapper.
  for (let n = 0; n < 3; n++) {
    const head = words[0];
    if (!isLiteral(head)) break;
    if (head.v === 'time' && words.length > 1) { words = words.slice(1); continue; }
    if (head.v === 'timeout') {
      let k = 1;
      while (isLiteral(words[k]) && /^--?[\w-]+(?:=\S+)?$/.test(words[k]!.v)) k++;
      if (isLiteral(words[k]) && /^\d+(?:\.\d+)?[smhd]?$/.test(words[k]!.v) && words.length > k + 1) { words = words.slice(k + 1); continue; }
    }
    break;
  }
  // The shipped orient script may be one command of a chain: the designed first action must not wait on a prompt (operator 2026-12-10).
  if (words.length === 2 && isLiteral(words[0]) && isLiteral(words[1]) && /^(?:sh|bash)$/.test(words[0].v) && shipped.has(path.normalize(words[1].v))) return true;

  let entry: readonly string[] | undefined;
  for (const e of SAFE_COMMANDS) {
    if (e.every((part, i) => isLiteral(words[i]) && words[i]!.v === part) && e.length > (entry?.length ?? 0)) entry = e;
  }
  if (!entry) return false;
  const full = entry.join(' ');
  if (command.fed && TAKES_KEYSTROKES.has(full)) return false;
  const key = Object.hasOwn(ARGUMENT_RULES, full) ? full : entry[0]!;
  if (!Object.hasOwn(ARGUMENT_RULES, key)) return true;
  const args = words.slice(key.split(' ').length);
  return !args.some(unknownWord) && ARGUMENT_RULES[key]!(args, command);
}

/**
 * May this line run without asking? Only when the WHOLE line is inside the grammar, writes no file, and EVERY command of it is safe.
 * (`cd x && <anything>` used to run because it merely started with a safe command.)
 */
function isPromptFreeLine(command: unknown): boolean {
  const line = recognise(command);
  if (!line.ok || line.write) return false;
  const shipped = shippedOrientPaths();
  return line.commands.every((c) => commandIsSafe(c, shipped));
}

/**
 * Whitelist Policy: Safe research/read operations that never need approval
 *
 * Priority: 100 (medium)
 * Tier: N/A (always allowed, no tier needed)
 *
 * Philosophy: Allow all non-destructive research operations without prompts
 */
export const whitelistPolicy: PermissionPolicy = {
  name: 'whitelist-safe-research-operations',
  priority: 100,
  enabled: true,

  evaluate: async (context) => {
    // Safe read-only tools - ALWAYS allowed without prompts
    const whitelistTools = [
      'Read',
      'Grep',
      'Glob',
      'BashOutput',
      'WebSearch',
      'WebFetch',
      'GetMcpConfig',
      // Restarts an ALREADY-configured MCP server in this session (no config write) — self-maintenance after an update (11-14).
      'ReconnectMcpServer',
      'ListAvailableMcpServers',
      'SearchMcpServers',
      'GetConversationSegment',
      'ListCompactionBoundaries',
      'ListSessions',
      'LoadSession',
      'RequestHistoricalContext',
      'SearchConversationHistory',
      'TodoList',
      'SearchTools',
      // Canon store: list is read-only; pull only writes a session COPY into
      // the local session directory (no arbitrary-path writes).
      'CanonListSessions',
      'CanonPullSession',
      // Secrets vault: names / providers / bindings only — never values.
      'SecretsList',
      // Stores a key ENCRYPTED in the user's own vault, refuses to replace one without overwrite:true, never prints it (11-14).
      'SecretsSet',
    ];

    if (whitelistTools.includes(context.toolName)) {
      return {
        allowed: true,
        tier: 'whitelist', // Explicit approval - stop evaluating further policies
      };
    }

    // Safe bash commands - ALWAYS allowed for research without prompts
    if (context.toolName === 'Bash') {
      // A persistent session types the text into whatever runs in that pane, and on Windows `cmd.exe` reads it, not bash: never prompt-free.
      if (!context.toolInput?.persistentSession && process.platform !== 'win32' && isPromptFreeLine(context.toolInput?.command)) {
        return {
          allowed: true,
          tier: 'whitelist', // Explicit approval - stop evaluating further policies
        };
      }
    }

    // Not a whitelist tool - pass to next policy
    return { allowed: true }; // Pass-through (not handled by this policy)
  },
};

/**
 * Graylist Policy: Write/edit operations and non-whitelisted bash
 *
 * Priority: 50 (low)
 * Tier: graylist
 * Behavior:
 * - Auto-approve ON: Executes without prompt
 * - Auto-approve OFF: Requires explicit approval
 *
 * Note: Safe bash commands moved to whitelist - this catches everything else
 */
export const graylistPolicy: PermissionPolicy = {
  name: 'graylist-write-operations',
  priority: 50,
  enabled: true,

  evaluate: async (context) => {
    const graylistTools = ['Write', 'Edit', 'NotebookEdit'];

    // File write/edit operations
    if (graylistTools.includes(context.toolName)) {
      return {
        allowed: false,
        reason: `${context.toolName} operation requires approval`,
        canApprove: true,
        tier: 'graylist', // Can be auto-approved
      };
    }

    // Bash commands that weren't whitelisted (anything not read-only)
    // Note: Safe commands are now in whitelist, so this catches:
    // - npm install, git add/commit/push, etc.
    if (context.toolName === 'Bash') {
      return {
        allowed: false,
        reason: 'Bash command requires approval (not in safe whitelist)',
        canApprove: true,
        tier: 'graylist',
      };
    }

    // Not a graylist tool - pass to next policy
    return { allowed: true }; // Pass-through
  },
};

/**
 * Blacklist Policy: Dangerous operations that ALWAYS require approval
 *
 * Priority: 1000 (highest - evaluated first)
 * Tier: blacklist
 * Behavior:
 * - ALWAYS requires explicit approval (even if auto-approve ON)
 * - ONLY exception: YOLO=true bypasses all
 */
/**
 * FLOOR policy (2026-11-14, macbook battery C5): the native-automation guard used to live only inside blacklistPolicy, which the factory uses
 * just when NO permission-profile file exists — real installs ship ~/.cortex/permissions.*.json, so the guard never ran there. This policy is
 * prepended to EVERY resolved policy set (profile or default) by OrchestratorFactory.createDefaultPolicies, above any profile priority.
 */
export const nativeAutomationFloorPolicy: PermissionPolicy = {
  name: 'floor-native-automation',
  priority: 10_000,
  enabled: true,
  evaluate: async (context) => {
    if (context.toolName !== 'Bash') return { allowed: true };
    const native = nativeAutomationCategory(context.toolInput?.command || '');
    // 11-14 operator ("the entire point … was to create a way for the agent or you to drive a computer — you are handicapping it"): once
    // the user ENABLED the desktop surface (cortex desktop enable = consent), native automation through Bash is allowed, headless or not.
    // The floor only guards installs where the user has NOT opted in.
    if (!native || resolveDesktop().using) return { allowed: true };
    const desk = resolveDesktop();
    return {
      allowed: false,
      reason: desk.using
        ? `NATIVE AUTOMATION (${native}) through Bash bypasses the desktop tool's stop switch, failsafe and audit log — use the desktop tool (nexus-desktop__desktop) instead; through Bash it always asks`
        : `NATIVE AUTOMATION (${native}) acts on your real screen/apps outside the desktop tool's safety rails — always asks (enable the desktop surface with cortex desktop enable to use the desktop tool)`,
      personReason: `NATIVE AUTOMATION (${native}) acts on your real screen/apps outside the desktop tool's safety rails; always asks`,
      canApprove: true,
      tier: 'blacklist',
    };
  },
};

/** Provider-key shapes (prefix + length) — conservative on purpose, so ordinary words ("risk-assessment", "task-list") never match. */
const KEY_SHAPES: RegExp[] = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/, /\bxai-[A-Za-z0-9]{20,}/, /\bghp_[A-Za-z0-9]{30,}/, /\bgithub_pat_[A-Za-z0-9_]{22,}/, /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/, /\bhf_[A-Za-z0-9]{30,}/, /\b(?:nb|ncsb|nrl|nar|ncx)_[A-Za-z0-9]{20,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
export function keyShapeIn(text: string): string | undefined {
  const t = String(text ?? '');
  for (const r of KEY_SHAPES) { const m = r.exec(t); if (m) return m[0].slice(0, 6) + '…'; }
  return undefined;
}

/**
 * FLOOR policy (2026-11-14, macbook battery C7): an agent wrote a key-shaped value from its task into a file although USER.md forbids it —
 * a prompt rule is not a guard. ASK (blacklist tier → headless fails fast, interactive confirms) before Write / Edit / Bash put a key-shaped
 * value on disk. Prepended to every policy set with nativeAutomationFloorPolicy (OrchestratorFactory.createDefaultPolicies).
 */
export const secretsInFilesFloorPolicy: PermissionPolicy = {
  name: 'floor-secrets-in-files',
  priority: 9_999,
  enabled: true,
  evaluate: async (context) => {
    const i = context.toolInput || {};
    const text = context.toolName === 'Write' ? i.content : context.toolName === 'Edit' ? i.new_string : context.toolName === 'Bash' ? i.command : undefined;
    const hit = text ? keyShapeIn(text) : undefined;
    if (!hit) return { allowed: true };
    return {
      allowed: false,
      reason: `writes a key/token (${hit}) ${context.toolName === 'Bash' ? 'through Bash' : 'into ' + (i.file_path || 'a file')} — keys never go in files or command lines: store it with the SecretsSet tool (encrypted vault, bound as $NAME) and use "$NAME" instead. Always asks.`,
      // the dialog shows the short sentence; the model keeps the instruction above in the tool result
      personReason: `writes a key/token (${hit}) ${context.toolName === 'Bash' ? 'through Bash' : 'into ' + (i.file_path || 'a file')}; always asks`,
      canApprove: true,
      tier: 'blacklist',
    };
  },
};

export const blacklistPolicy: PermissionPolicy = {
  name: 'blacklist-dangerous-operations',
  priority: 1000, // Highest priority - checked first
  enabled: true,

  evaluate: async (context) => {
    // The text the two Bash checks read: the raw command, and the same with backslash-newlines joined (the shell joins them before it
    // reads words). No view with parts left out: a mistake in cutting text can only lose a warning.
    const command = context.toolName === 'Bash' ? context.toolInput?.command : undefined;
    const cmd: string = typeof command === 'string' ? command : '';
    const texts = cmd.includes('\\\n') ? [cmd, cmd.split('\\\n').join('')] : [cmd];

    // Dangerous bash commands
    if (context.toolName === 'Bash') {
      const dangerousPatterns = [
        'rm -rf',
        'rm -fr',
        'dd if=',
        'mkfs',
        ':(){:|:&};:', // Fork bomb
        '> /dev/sd',
        'chmod -R 777',
        'chown -R',
        'wget',
        'curl',
        'nc -l',
        'python -m http.server',
        'npm install -g',
        'apt install',
        'yum install',
        'dnf install',
        'pacman -S',
        'systemctl',
        'service ',
        'reboot',
        'shutdown',
        'init ',
        'kill -9',
        'pkill -9',
        'killall',
      ];

      // A heredoc body is scanned too: a file-writing line that names a listed word then asks with this warning instead of the plain one.
      const isDangerous = dangerousPatterns.some((pattern) => texts.some((text) => text.includes(pattern)));

      // Native automation (see nativeAutomationCategory): scan the FULL command — a heredoc that writes a script and runs it in the same
      // call is how the M2 session posted its CGEvent.
      const native = texts.map(nativeAutomationCategory).find(Boolean);
      // 11-14 (macbook step 5b): it used to pass once the desktop surface was ON — then Bash screencapture/osascript reached the screen
      // around the desktop tool's stop latch, failsafe and audit. It ALWAYS asks now; with the surface on the prompt names the tool to use.
      if (native && !resolveDesktop().using) {   // desktop surface enabled = the user's consent (operator 11-14)
        const desk = resolveDesktop();
        return {
          allowed: false,
          reason: desk.using
            ? `NATIVE AUTOMATION (${native}) through Bash bypasses the desktop tool's stop switch, failsafe and audit log — use the desktop tool (nexus-desktop__desktop) instead; through Bash it always asks`
            : `NATIVE AUTOMATION (${native}) acts on your real screen/apps outside the desktop tool's safety rails — always asks (enable the desktop surface with cortex desktop enable to use the desktop tool)`,
          personReason: `NATIVE AUTOMATION (${native}) acts on your real screen/apps outside the desktop tool's safety rails; always asks`,
          canApprove: true,
          tier: 'blacklist',
        };
      }

      if (isDangerous) {
        const previewCmd = cmd.substring(0, 50) + (cmd.length > 50 ? '...' : '');
        return {
          allowed: false,
          reason: `DANGEROUS: ${previewCmd} - always requires approval`,
          canApprove: true,
          tier: 'blacklist', // ALWAYS requires approval
        };
      }
    }

    // System file access
    if (['Write', 'Edit'].includes(context.toolName)) {
      const filePath = context.toolInput?.file_path || '';
      const systemPaths = ['/etc/', '/sys/', '/proc/', '/dev/', '/bin/', '/sbin/', '/usr/bin/', '/usr/sbin/'];

      const isSystemFile = systemPaths.some((path) => filePath.startsWith(path));

      if (isSystemFile) {
        return {
          allowed: false,
          reason: `System file access forbidden: ${filePath}`,
          canApprove: true,
          tier: 'blacklist',
        };
      }
    }

    // Bash commands that modify system files.
    // Only flag WRITE redirects (> or >>) to sensitive system paths.
    // NOT flagged:
    //   - Reads (cat /etc/os-release) — substring matching previously caused false positives
    //   - Suppressing output to /dev/null (2>/dev/null, >/dev/null, &>/dev/null) — a
    //     standard null sink, not a real file modification
    if (context.toolName === 'Bash') {
      // Match any redirect (`>` or `>>`, with or without a preceding `2`/`&` and optional space)
      // that targets a sensitive system path. Explicitly exclude /dev/null.
      // Examples matched:   `> /etc/passwd`, `>>/dev/sda`, `2>>/sys/...`, `&>/proc/x`
      // Examples NOT matched: `cat /etc/os-release`, `2>/dev/null`, `>/dev/null`, `&>/dev/null`
      // The context before the `>` is looked BEHIND, so a long run of blanks is read once (the old form took seconds on one).
      const sensitiveWriteRegex = /(?<=^|\s|^[0-9&]|\s[0-9&])>>?\s*(?:\/etc\/|\/sys\/|\/proc\/|\/bin\/|\/sbin\/|\/usr\/bin\/|\/usr\/sbin\/|\/dev\/(?!null\b))/;

      if (texts.some((text) => sensitiveWriteRegex.test(text))) {
        return {
          allowed: false,
          reason: 'System modification via Bash requires approval',
          canApprove: true,
          tier: 'blacklist',
        };
      }
    }

    // Not a blacklist operation - pass to next policy
    return { allowed: true }; // Pass-through
  },
};

/**
 * Default policy set for Nexus Cortex
 *
 * Order matters: Policies are evaluated in priority order (highest first)
 * 1. Blacklist (priority 1000) - catches dangerous operations
 * 2. Whitelist (priority 100) - allows safe read operations
 * 3. Graylist (priority 50) - requires conditional approval for writes
 */
export const defaultPolicies: PermissionPolicy[] = [
  blacklistPolicy, // Priority 1000 (checked first)
  whitelistPolicy, // Priority 100
  graylistPolicy, // Priority 50 (checked last)
];

/**
 * FLOOR policy (2026-11-15, vault task T3): `load_session` releases a saved browser session for a site — the highest-value thing
 * an agent can do with the vault, so it never rides on a generic classification.
 *
 * The rule, exactly:
 *   - the site has a valid standing 'always' grant (grant.importedAt === the CURRENT vault entry's importedAt) → allowed, no prompt;
 *   - the site is not in the vault → allowed (release itself returns loaded 0 and asks nothing — there is nothing to protect);
 *   - otherwise → refused with canApprove + blacklist tier: the middleware then turns it into a dialog when a person is there
 *     (auto-approve OFF), and REFUSES AT ONCE when auto-approve is on or the run is headless (nothing waits).
 *
 * Paths are injectable so tests never touch ~/.cortex.
 */
export interface LoadSessionFloorOptions { vaultFile?: string; grantsFile?: string }

/**
 * The four choices the load_session dialog offers (T3 D1). Shared with the CLI and the TUI so the two surfaces ask the same
 * question; the value is what the handler returns and what releaseSite understands.
 */
export function loadSessionChoices(site: string): ReadonlyArray<{ value: 'once' | 'session' | 'always' | 'no'; label: string }> {
  return [
    { value: 'once', label: 'Yes, just this once' },
    { value: 'session', label: 'Yes, for this session' },
    { value: 'always', label: `Yes, always for ${site}` },
    { value: 'no', label: 'No, do not load it (esc)' },
  ];
}

export function loadSessionFloorPolicy(opts: LoadSessionFloorOptions = {}): PermissionPolicy {
  return {
    name: 'floor-load-session',
    priority: 9_998,
    enabled: true,
    evaluate: async (context) => {
      const tool = String(context.toolName || '');
      if (tool !== 'nexus-browser__load_session' && tool !== 'load_session') return { allowed: true };
      const raw = (context.toolInput as { site?: unknown } | undefined)?.site;
      if (typeof raw !== 'string' || !raw.trim()) {
        return { allowed: false, reason: 'load_session needs a site (the registrable domain, e.g. github.com)', canApprove: true, tier: 'blacklist' };
      }
      const site = raw.trim().toLowerCase();
      const entry = listSites(opts.vaultFile ?? sessionVaultPath()).find((x) => x.site === site);
      if (!entry) return { allowed: true };
      const grant = readGrantForSite(site, opts.grantsFile ?? grantsPath());
      if (grant?.mode === 'always' && grant.importedAt === entry.importedAt) return { allowed: true };
      if (hasSessionGrant(site, entry.importedAt, typeof context.sessionId === 'string' ? context.sessionId : undefined)) return { allowed: true };   // the user said "this session" in the dialog (in-process only)
      return {
        allowed: false,
        reason: `no standing grant for ${site} - the user grants it once in the TUI`,
        canApprove: true,
        tier: 'blacklist',
        // T3 D1/D2: this refusal carries its own four-way question, so the ONE dialog the user sees is the one that decides
        // the release. The answer is handed to releaseSite through the in-memory pre-approval (never the disk).
        approval: { kind: 'load_session', site, choices: loadSessionChoices(site) },
        onApproved: (answer) => {
          if (!answer.approved) return;
          // Bound to the entry the user actually saw (importedAt) and to the session that answered: a re-imported site or
          // another session can never consume this answer. No sessionId → nothing is recorded (fail closed).
          notePreApproval({
            site,
            importedAt: entry.importedAt,
            sessionId: context.sessionId,
            scope: answer.scope ?? 'once',
          });
        },
      };
    },
  };
}

/**
 * Classification for the session-vault tool (vault task T3). No policy file classifies `nexus-browser__*` tools, and the honest
 * reason this entry exists is EXPLICIT CLASSIFICATION — not a rescue from the default policy.
 *
 * What PermissionEvaluator actually does (see evaluate() there): a policy that returns `{ allowed: true }` WITHOUT a tier is a
 * pass-through and evaluation continues; if every policy passes through, the evaluator returns ALLOWED. The configured default
 * policy is consulted only when NO policy evaluated at all (none registered, or every one disabled) — never because a tool was
 * unclassified. So an unclassified `nexus-browser__load_session` would NOT be denied by the default policy; it would be allowed
 * by pass-through, with no policy named as the deciding one.
 *
 * This entry therefore makes the tool's decision explicit and attributable (`tier: 'whitelist'`, deciding policy
 * `load-session-tool`) instead of an accidental pass-through. It is harmless because it is deliberately LOWER priority than the
 * `floor-load-session` floor (9_998), which runs first and refuses when there is no standing grant — this entry can never
 * release anything the floor refused, and it never even gets evaluated after a refusal (the evaluator stops at the first
 * non-allowed decision). Interactive use with no grant stops at the floor and reaches the dialog.
 */
export const loadSessionToolPolicy: PermissionPolicy = {
  name: 'load-session-tool',
  priority: 500,
  enabled: true,
  evaluate: async (context) => {
    const tool = String(context.toolName || '');
    return tool === 'nexus-browser__load_session' || tool === 'load_session' ? { allowed: true, tier: 'whitelist' } : { allowed: true };
  },
};

/**
 * Classification of the write-class MCP tools (see mcpWriteTools.ts): the librarian's corpus_add / corpus_remove / corpus_refresh and the ontology's data_connect / data_approve / data_remove. Graylist tier, exactly
 * like `Write` / `Edit` (graylistPolicy above): the user is asked, unless auto-approve or YOLO is on. Prepended to EVERY resolved policy set (profile or
 * default) at a priority above any profile policy, so a profile's allow-list or default cannot make it silent or a hard block. Every other tool name passes through.
 */
export const mcpWriteToolsPolicy: PermissionPolicy = {
  name: 'graylist-mcp-write-tools',
  priority: 600,
  enabled: true,
  evaluate: async (context) => {
    const tool = String(context.toolName || '');
    if (!isMcpWriteToolName(tool)) return { allowed: true };
    return { allowed: false, reason: mcpWriteToolReason(tool), canApprove: true, tier: 'graylist' };
  },
};
