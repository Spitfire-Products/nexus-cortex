/**
 * researchGate — CORTEX_RESEARCH_GATE: the gate, and (at the end) the SHADOW driver the orchestrator wires into both turn loops.
 *
 * An AREA of a project (a package, a module) is RED until, in this session, a file in it was read AND a prior-art search named it. A
 * write into a RED area is refused with the search results, at most MAX_REFUSALS times a turn; GREEN ends after GREEN_MS, at a
 * compaction, and when a test that had passed fails or a reviewer rejects the turn.
 *
 * The gate does no I/O of its own: the file system, the shell read parser and the recall search are injected (`nodeGateFs` at the end is
 * the file system the wiring hands in). State is a list of dated records, so it can be rebuilt from a persisted transcript (`rebuild`)
 * and area membership is derived when asked, not when recorded.
 */
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { redactLogText } from '../config/logRedaction.js';
import { splitShellSegments } from '../middleware/permissions/bashCommandView.js';
import { normalizeToolName } from './toolAllowlist.js';

export const RESEARCH_GATE_TAG = 'research-gate';
export const GREEN_MS = 3 * 60 * 60 * 1000;
export const MAX_REFUSALS = 3;
/**
 * The labels a refusal may quote (decision 4: this project's own memory, history, commits). A second line only: `discoverCorpora` also gives
 * the label `memory` to the user-wide `~/.cortex/memory`, and history is machine-wide, so the injected search must pick its corpora itself.
 */
export const BOUNCE_CORPUS_LABELS: ReadonlySet<string> = new Set(['memory', 'history', 'commits']);

const MAX_HITS = 3;
const MAX_HIT_BLOCK = 2400;
const MAX_HIT_LINE = 750;
const MAX_QUERY = 500;
const MIN_QUERY = 8;
/** A longer command line is not read (the scans below are not all linear): it counts as unclassified. */
export const MAX_SHELL_CHARS = 32_768;

export interface GateFs { isFile(p: string): boolean; isDirectory(p: string): boolean; /** entry names of a folder; [] when unreadable */ list(dir: string): string[] }
export type ShellReadParser = (command: string) => { reads: string[]; writes: string[] };
export interface GateCall { id: string; name: string; input: any }
export interface GateResult { tool_use_id: string; content?: unknown; is_error?: boolean; metadata?: any }
export interface RecallHitLike { label: string; tag?: string; file: string; start: number; end: number; text: string }
export type RecallState =
  | { state: 'absent'; reason: string }
  | { state: 'not_ready'; reason: string }
  | { state: 'ready'; hits: RecallHitLike[] };
export interface ResearchGateDeps {
  fs: GateFs;
  /** `parseBashFileAccess` of the executors package (given one simple command at a time). */
  parseShellAccess: ShellReadParser;
  /** The gate's own local search. It never counts as the agent's search. */
  recall(query: string, area: string): Promise<RecallState>;
  now?: () => number;
  /** An area just turned RED. */
  onRed?(area: string, by: 'test' | 'endturn'): void;
}
export type SearchSource = 'tool' | 'gitlog' | 'engine';
export interface ResearchGateOptions {
  searchSources?: SearchSource[];
  redOn?: Array<'test' | 'endturn'>;
  /** Shadow: decide only. No search, no refusal text, no notes; a RED area is a `bounce` decision. */
  judgeOnly?: boolean;
}
export type EndTurnRejection = 'judge_veto' | 'failed_requirement' | 'citation_format';

// ── recall state ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface RecallProbe {
  corpora: number;
  query: string;
  hits: RecallHitLike[];
  mode?: 'sgrep' | 'sgrep-partial' | 'lexical-fallback';
  warmLockHeld?: boolean;
  timedOut?: boolean;
  error?: string;
  /** Only derived corpora (history, commits) exist and their build is behind. */
  derivedOnlyAndBehind?: boolean;
}

/** Tell "no corpus" from "cannot answer now" from a real answer. Only a `ready` state may block or speak of an empty result. */
export function classifyRecall(p: RecallProbe): RecallState {
  if (p.corpora <= 0) return { state: 'absent', reason: 'no recall corpus' };
  const notReady = (reason: string): RecallState => ({ state: 'not_ready', reason });
  if (p.error) return notReady('the recall search failed');
  if (p.timedOut) return notReady('the recall search timed out');
  if (p.warmLockHeld) return notReady('the recall index is still building');
  if (p.derivedOnlyAndBehind) return notReady('the derived recall corpora are behind');
  if (p.query.trim().length < MIN_QUERY) return notReady('the recall query is too short');
  if (!p.hits.length && p.mode && p.mode !== 'sgrep') return notReady('the recall search did not finish');
  return { state: 'ready', hits: p.hits };
}

// ── areas ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const EXEMPT_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'target', '.cortex', '.claude']);
const MANIFESTS = new Set(['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'setup.py', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'composer.json', 'Gemfile', 'mix.exs']);
const MANIFEST_EXT = /\.(?:csproj|fsproj|gemspec)$/;
export type AreaResult = { area: string } | { exempt: 'outside' | 'excluded' };

/** The git top level of the project path, else the project path. */
export function findRoot(projectPath: string, fs: GateFs): string {
  const start = path.resolve(projectPath);
  for (let dir = start; ; dir = path.dirname(dir)) {
    const git = path.join(dir, '.git');
    if (fs.isDirectory(git) || fs.isFile(git)) return dir;
    if (path.dirname(dir) === dir) return start;
  }
}

/** The target relative to the root ('' = the root itself), or null when it lies outside. */
function relInside(root: string, target: string): string | null {
  const rel = path.relative(root, target);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) ? null : rel.split(path.sep).join('/');
}

function isExcluded(rel: string, target: string, fs: GateFs): boolean {
  const parts = rel.split('/');
  if (fs.isFile(target)) parts.pop();
  return parts.some((p) => EXEMPT_DIRS.has(p));
}

export function deriveArea(target: string, root: string, fs: GateFs): AreaResult {
  const rel = relInside(root, target);
  if (rel === null) return { exempt: 'outside' };
  if (isExcluded(rel, target, fs)) return { exempt: 'excluded' };
  let dir = fs.isDirectory(target) ? target : path.dirname(target);
  while (dir !== root && !fs.isDirectory(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const segs = (relInside(root, dir) ?? '').split('/').filter(Boolean);
  for (let n = segs.length; n > 0; n--) {
    if (!fs.list(path.join(root, ...segs.slice(0, n))).some((f) => MANIFESTS.has(f) || MANIFEST_EXT.test(f))) continue;
    const under = segs.slice(n);
    return { area: segs.slice(0, under.length >= 2 && (under[0] === 'src' || under[0] === 'lib') ? n + 2 : n).join('/') };
  }
  return { area: segs.slice(0, 2).join('/') || '.' };
}

const inArea = (rel: string, area: string): boolean => (area === '.' ? !rel.includes('/') : rel === area || rel.startsWith(area + '/'));

/** Files of an area, relative to the root (bounded walk). The root area holds only the root's own files. */
function areaFiles(area: string, root: string, fs: GateFs, limit = 2000): string[] {
  const out: string[] = [];
  const walk = (rel: string, depth: number): void => {
    for (const name of fs.list(path.join(root, rel))) {
      if (out.length >= limit) return;
      const child = rel ? `${rel}/${name}` : name;
      const abs = path.join(root, child);
      if (fs.isFile(abs)) out.push(child);
      else if (area !== '.' && depth < 5 && !EXEMPT_DIRS.has(name) && fs.isDirectory(abs)) walk(child, depth + 1);
    }
  };
  walk(area === '.' ? '' : area, 0);
  return out;
}

const GENERIC_DIRS = new Set(['src', 'lib', 'libs', 'utils', 'util', 'common', 'shared', 'types', 'helpers', 'internal', 'test', 'tests', '__tests__', 'spec', 'app', 'apps',
  'packages', 'modules', 'services', 'components', 'workers', 'commands', 'scripts', 'docs', 'config', 'tools', 'pkg', 'cmd', 'main', 'public', 'dist', 'build', 'core', 'api',
  'server', 'client', 'web', 'index']);
const GENERIC_FILES = /^(?:(?:index|main|types|utils?|helpers?|config|constants|mod|lib|app|__init__|readme|changelog|license)(?:\.[\w.]+)?|package(?:-lock)?\.json|tsconfig[\w.]*\.json|cargo\.(?:toml|lock)|go\.(?:mod|sum)|pyproject\.toml)$/i;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Everything that names the area, as one pattern: its path, its own folder name, and the files in it. Generic names are left out. */
function namePattern(area: string, files: string[]): RegExp {
  const names = new Set<string>();
  if (area !== '.') {
    names.add(area);
    const last = area.slice(area.lastIndexOf('/') + 1);
    if (last.length >= 3 && !GENERIC_DIRS.has(last.toLowerCase())) names.add(last);
  }
  for (const rel of files) {
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    const generic = GENERIC_FILES.test(base);
    // At the root there is no folder name to say, so the full file name counts even when it is a common one.
    if ((area === '.' || !generic) && base.includes('.')) names.add(base);
    const stem = base.replace(/\.[^.]+$/, '');
    if (!generic && stem.length >= 6 && /[a-z][A-Z]|[-_]/.test(stem)) names.add(stem);
  }
  return names.size ? new RegExp(`(?<![A-Za-z0-9_-])(?:${[...names].map(escapeRe).join('|')})(?![A-Za-z0-9_-])`, 'i') : /(?!)/;
}

/** Does a free-text query NAME the area? */
export function queryNamesArea(query: string, area: string, root: string, fs: GateFs, targets: string[] = []): boolean {
  return namePattern(area, [...targets.filter((t) => inArea(t, area)), ...areaFiles(area, root, fs)]).test(query);
}

// ── the shell ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface ShellWrite { path: string; how: 'target' | 'tree' | 'inline' }
export type ShellSearch = { kind: 'gitlog'; paths: string[]; loose: string[]; grep: string[] } | { kind: 'tool'; text: string };
export interface ShellClass {
  writes: ShellWrite[];
  reads: string[];
  searches: ShellSearch[];
  /** Something in the line may write and cannot be told before it runs. */
  unclassified: boolean;
  /** `<cwd>$ <test command>` when the line's exit status is that of a test run. */
  testKey?: string;
}

interface Heredocs { view: string; bodies: string[] }

/**
 * Command text ready to split: heredoc bodies and comments removed, each marker rewritten to `<<__hdN` (N = its body), and `[[ ]]` /
 * `(( ))` blanked (their `<` `>` compare, they do not redirect). `analyzeBashCommand(...).view` is not used here: it drops every command
 * that FOLLOWS a heredoc, which for this gate would hide writes.
 */
function splitHeredocs(command: string): Heredocs {
  const lines = command.replace(/\\\r?\n/g, '').split('\n');
  const view: string[] = []; const bodies: string[] = [];
  let quote = '';
  const substitutions: number[] = [];   // open `$(` inside double quotes, each with its own parenthesis depth: code again, not text
  for (let l = 0; l < lines.length; l++) {
    const line = lines[l]!;
    const pending: Array<{ delim: string; dash: boolean }> = [];
    let kept = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (c === '\\' && quote !== "'") { kept += c + (line[i + 1] ?? ''); i++; continue; }
      if (quote) {
        if (quote === '"' && c === '$' && line[i + 1] === '(' && line[i + 2] !== '(') { substitutions.push(0); quote = ''; kept += '$('; i++; continue; }
        if (c === quote) quote = '';
        kept += c; continue;
      }
      if (c === '"' || c === "'") { quote = c; kept += c; continue; }
      if (c === '#' && (i === 0 || /[\s;|&(]/.test(line[i - 1]!))) break;
      // Plain string searches, not lazy patterns: a line of thousands of `((` must not take seconds.
      const open = c === '(' && line[i + 1] === '(' ? i + 2 : c === '$' && line[i + 1] === '(' && line[i + 2] === '(' ? i + 3 : -1;
      const arithmeticEnd = open < 0 ? -1 : line.indexOf('))', open);
      if (arithmeticEnd >= 0) { kept += c === '$' ? '$((0))' : 'true'; i = arithmeticEnd + 1; continue; }
      const testEnd = c === '[' && line[i + 1] === '[' && /\s/.test(line[i + 2] ?? '') ? line.indexOf(']]', i + 3) : -1;
      if (testEnd >= 0 && (i === 0 || /[\s;|&(!]/.test(line[i - 1]!))) { kept += 'true'; i = testEnd + 1; continue; }
      if (substitutions.length) {
        const top = substitutions.length - 1;
        if (c === '(') substitutions[top]!++;
        else if (c === ')') { if (substitutions[top]! === 0) { substitutions.pop(); quote = '"'; } else substitutions[top]!--; }
      }
      if (c === '<' && line[i + 1] === '<') {
        if (line[i + 2] === '<') { kept += '<<<'; i += 2; continue; }
        const m = /^<<(-?)\s*\\?(["']?)([A-Za-z_][\w.-]*)\2/.exec(line.slice(i));
        if (m) { kept += `<<__hd${bodies.length + pending.length}`; pending.push({ delim: m[3]!, dash: m[1] === '-' }); i += m[0].length - 1; continue; }
      }
      kept += c;
    }
    view.push(kept);
    for (const h of pending) {
      const body: string[] = [];
      while (++l < lines.length) {
        const b = h.dash ? lines[l]!.replace(/^\t+/, '') : lines[l]!;
        if (b === h.delim) break;
        body.push(b);
      }
      bodies.push(body.join('\n'));
    }
  }
  return { view: view.join('\n'), bodies };
}

interface Word { v: string; literal: boolean }
interface Redirect { op: string; fd: string; target?: Word }

/** A brace expansion opens at `i`: the text up to the next `}` holds a comma or `..`. */
function expands(segment: string, i: number): boolean {
  const close = segment.indexOf('}', i + 1);
  return close > 0 && /,|\.\./.test(segment.slice(i + 1, close));
}

/** Quote-aware words and redirections of one simple command. `literal` is false when the shell would expand the word. */
function lex(segment: string): { words: Word[]; redirects: Redirect[] } {
  const words: Word[] = []; const redirects: Redirect[] = [];
  let cur = ''; let literal = true; let started = false; let quote = '';
  let waiting: Redirect | null = null;
  const push = (): void => {
    if (!started) return;
    const w = { v: cur, literal };
    if (waiting) { waiting.target = w; waiting = null; } else words.push(w);
    cur = ''; literal = true; started = false;
  };
  const balanced = (from: number): number => {
    for (let i = from, depth = 0; i < segment.length; i++) {
      if (segment[i] === '(') depth++;
      else if (segment[i] === ')' && --depth === 0) return i;
    }
    return segment.length - 1;
  };
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!; const next = segment[i + 1];
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && c === '\\' && next !== undefined && '"\\$`'.includes(next)) { cur += next; i++; }
      else { if (quote === '"' && (c === '$' || c === '`')) literal = false; cur += c; }
      continue;
    }
    if (c === '"' || c === "'") { quote = c; started = true; continue; }
    if (c === '\\' && next !== undefined) { cur += next; started = true; i++; continue; }
    if ((c === '$' || c === '<' || c === '>') && next === '(') {
      const end = balanced(i + 1);
      cur += segment.slice(i, end + 1); literal = false; started = true; i = end; continue;
    }
    if (/\s/.test(c)) { push(); continue; }
    if (c === '<' || c === '>' || (c === '&' && next === '>')) {
      const fd = started && /^\d+$/.test(cur) ? cur : '';
      if (fd) { cur = ''; started = false; } else push();
      const op = /^(?:<<<|<<-|<<|<>|<&|<|&>>|&>|>>|>\||>&|>)/.exec(segment.slice(i))![0];
      i += op.length - 1;
      waiting = { op, fd }; redirects.push(waiting); continue;
    }
    if (c === '$' || c === '`' || c === '*' || c === '?' || c === '[' || (c === '~' && !started) || (c === '{' && expands(segment, i))) literal = false;
    cur += c; started = true;
  }
  push();
  return { words, redirects };
}

const READERS = new Set(['cat', 'head', 'tail', 'nl', 'less', 'more', 'sed']);
const HARMLESS = new Set(['ls', 'cat', 'head', 'tail', 'nl', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'echo', 'printf', 'pwd', 'wc', 'true', 'false', 'test', '[', '[[', 'which',
  'type', 'file', 'stat', 'du', 'df', 'date', 'printenv', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'jq', 'tree', 'realpath', 'basename', 'dirname', 'xxd', 'od', 'sha256sum', 'md5sum',
  'sed', 'export', 'set', 'sleep', 'mkdir', 'cd', 'exit', 'fi', 'done', 'esac']);
const GIT_HARMLESS = new Set(['status', 'diff', 'show', 'log', 'branch', 'ls-files', 'blame', 'grep', 'rev-parse', 'remote', 'fetch', 'add', 'commit', 'push', 'tag', 'merge-base', 'describe', 'config']);
const CODE_FLAG: Record<string, RegExp> = { python: /^-c$/, python2: /^-c$/, python3: /^-c$/, node: /^(?:-e|-p|--eval|--print)$/, deno: /^eval$/, bun: /^(?:-e|--eval)$/, ruby: /^-e$/, perl: /^-[a-zA-Z]*[eE]$/ };
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const TEST_RUN = /^(?:(?:npx|bunx)(?: --?[\w-]+)* |pnpm exec |yarn )?(?:(?:vitest|jest|mocha|pytest|rspec|phpunit)(?= |$)|(?:npm|pnpm|yarn|bun) (?:run )?(?:test[\w:-]*|t)(?= |$)|(?:cargo|go|dotnet|mvn|gradle|make) test(?= |$)|\.\/gradlew test|python3? -m (?:pytest|unittest)(?= |$)|(?:node|tsx) --test(?= |$))/;

const L = String.raw`\s*['"\x60]([^'"\x60\n]+)['"\x60]\s*`;
const WRITE_CALL = /\bopen\s*\([^)\n]{0,300},\s*(?:mode\s*=\s*)?['"][wax]|\.write_(?:text|bytes)\s*\(|\b(?:writeFile|appendFile)(?:Sync)?\s*\(|\bcreateWriteStream\s*\(|\b(?:unlink|rename|rm|copyFile|truncate)(?:Sync)?\s*\(|\bos\.(?:remove|unlink|rename|replace)\s*\(|\bshutil\.(?:move|copy\w*|rmtree)\s*\(|\bFile\.(?:write|delete|rename)\b/;
const WRITE_PATH: RegExp[] = [
  new RegExp(String.raw`\bopen\s*\(${L},\s*(?:mode\s*=\s*)?['"][wax]`, 'g'),
  new RegExp(String.raw`\bPath\s*\(${L}\)\s*\.\s*(?:write_text|write_bytes|unlink|rename|replace|touch)\s*\(`, 'g'),
  new RegExp(String.raw`\b(?:writeFile|appendFile|unlink|rm|truncate|createWriteStream)(?:Sync)?\s*\(${L}`, 'g'),
  new RegExp(String.raw`\b(?:os\.(?:remove|unlink)|shutil\.rmtree|File\.(?:write|delete))\s*\(${L}`, 'g'),
  new RegExp(String.raw`\b(?:os\.(?:rename|replace)|shutil\.move|renameSync|fs\.rename)\s*\(${L},${L}`, 'g'),
  new RegExp(String.raw`\b(?:shutil\.copy\w*|copyFileSync|fs\.copyFile)\s*\([^,\n]+,${L}`, 'g'),
];

/** Literal paths a script passes to a write call; when the call takes a variable, the path-like literals of the script. */
function scriptTargets(code: string): string[] {
  if (!WRITE_CALL.test(code)) return [];
  const found = WRITE_PATH.flatMap((re) => [...code.matchAll(re)].flatMap((m) => m.slice(1)));
  if (found.length) return found;
  return [...code.matchAll(/['"]((?:[\w.-]+\/)+[\w.-]+\.\w{1,8})['"]/g)].map((m) => m[1]!);
}

interface Ctx { cwd: string | undefined; heredocs: string[]; out: ShellClass; parse: ShellReadParser; depth: number }

/** What one command line reads, writes and searches. Biased to let through: what cannot be known is marked `unclassified`. */
export function classifyShell(command: string, cwd: string | undefined, parse: ShellReadParser): ShellClass {
  const out: ShellClass = { writes: [], reads: [], searches: [], unclassified: false };
  if (command.length > MAX_SHELL_CHARS) return { ...out, unclassified: true };
  runScript(command, { cwd: cwd === undefined ? undefined : path.resolve(cwd), heredocs: [], out, parse, depth: 0 });
  return out;
}

function runScript(script: string, outer: Ctx): void {
  const { view, bodies } = splitHeredocs(script);
  const ctx: Ctx = { ...outer, heredocs: bodies };
  const { segments, hasSubstitution } = splitShellSegments(view);
  if (hasSubstitution) ctx.out.unclassified = true;
  segments.forEach((segment, i) => runSegment(segment, ctx, outer.depth === 0 && i === segments.length - 1));
}

const resolveIn = (cwd: string | undefined, p: string): string | null => (path.isAbsolute(p) ? path.resolve(p) : cwd ? path.resolve(cwd, p) : null);

function addWrite(ctx: Ctx, word: Word | string | undefined, how: ShellWrite['how'], base = ctx.cwd): void {
  if (word === undefined) return;
  const w = typeof word === 'string' ? { v: word, literal: true } : word;
  const abs = w.literal && w.v ? resolveIn(base, w.v) : null;
  if (!abs) { ctx.out.unclassified = true; return; }
  if (abs === '/dev' || abs.startsWith('/dev/') || abs.startsWith('/proc/')) return;
  ctx.out.writes.push({ path: abs, how });
}

/** Positional words; `valued` names the flags whose value is the next word. */
function positionals(args: Word[], valued: string[] = []): { pos: Word[]; values: Map<string, Word> } {
  const pos: Word[] = []; const values = new Map<string, Word>();
  let flags = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (flags && a.v === '--') { flags = false; continue; }
    if (flags && a.v.length > 1 && a.v.startsWith('-')) {
      const eq = /^(--[\w-]+)=(.*)$/.exec(a.v);
      if (eq) values.set(eq[1]!, { v: eq[2]!, literal: a.literal });
      else if (valued.includes(a.v) && args[i + 1]) values.set(a.v, args[++i]!);
      continue;
    }
    pos.push(a);
  }
  return { pos, values };
}

function stripWrappers(words: Word[]): Word[] {
  let w = words.slice();
  if (w[0]?.v.startsWith('(')) w[0] = { ...w[0], v: w[0].v.replace(/^\(+/, '') };
  const last = w.length - 1;
  if (last >= 0 && w[last]!.v.endsWith(')') && !w[last]!.v.includes('(')) w[last] = { ...w[last]!, v: w[last]!.v.replace(/\)+$/, '') };
  w = w.filter((x) => x.v !== '');
  for (;;) {
    const c = w[0]?.v;
    if (c === undefined) return w;
    if (/^[A-Za-z_]\w*=/.test(c) || /^(?:if|then|else|elif|do|while|until|!|\{|\}|time|nohup|command|setsid|env)$/.test(c)) { w = w.slice(1); continue; }
    if (c === 'sudo' || c === 'nice' || c === 'stdbuf' || c === 'timeout') {
      let i = 1;
      while (w[i]?.v.startsWith('-')) i += /^(?:-u|-n|-s|-k|--signal|--kill-after|--user)$/.test(w[i]!.v) ? 2 : 1;
      w = w.slice(c === 'timeout' ? i + 1 : i); continue;
    }
    return w;
  }
}

function runSegment(segment: string, ctx: Ctx, isLast: boolean): void {
  const lexed = lex(segment);
  const words = stripWrappers(lexed.words);
  const heredocs = lexed.redirects.flatMap((r) => { const n = r.op === '<<' ? /^__hd(\d+)$/.exec(r.target?.v ?? '') : null; return n ? [ctx.heredocs[Number(n[1])] ?? ''] : []; });
  let stdoutToFile = false;
  for (const r of lexed.redirects) {
    if (!r.op.includes('>') || r.op === '<&') continue;
    if (r.op === '>&' && /^(?:\d+|-)$/.test(r.target?.v ?? '')) continue;
    if (r.fd === '' || r.fd === '1') stdoutToFile = true;
    addWrite(ctx, r.target, 'target');
  }
  if (!words.length) return;
  const cmd = words[0]!.v.slice(words[0]!.v.lastIndexOf('/') + 1);
  const args = words.slice(1);
  const has = (re: RegExp): boolean => args.some((a) => re.test(a.v));
  const each = (list: Word[], how: ShellWrite['how'], base = ctx.cwd): void => { for (const a of list) addWrite(ctx, a, how, base); };

  const testLine = words.map((w) => w.v).join(' ');
  if (isLast && ctx.cwd && TEST_RUN.test(testLine)) ctx.out.testKey = `${ctx.cwd}$ ${testLine}`;

  if (cmd === 'cd' || cmd === 'pushd') {
    const to = positionals(args).pos[0];
    ctx.cwd = to && to.literal && to.v !== '-' ? resolveIn(ctx.cwd, to.v) ?? undefined : undefined;
    return;
  }

  // Reads: the executors' parser, one clean command at a time (it does not split lines and takes a redirect target for an operand).
  if (READERS.has(cmd) && !stdoutToFile) {
    const clean = words.filter((w) => w.literal).map((w) => (/[\s|;&<>]/.test(w.v) ? `"${w.v}"` : w.v)).join(' ');
    for (const r of ctx.parse(clean).reads) { const abs = resolveIn(ctx.cwd, r); if (abs) ctx.out.reads.push(abs); }
  }

  const canon = /^(?:(?:npx|bunx) )?(?:cortex|nexus-cortex) canon find (.+)$/.exec(testLine);
  if (canon) { ctx.out.searches.push({ kind: 'tool', text: canon[1]! }); return; }

  switch (cmd) {
    case 'tee': case 'rm': each(positionals(args).pos, 'target'); return;
    case 'touch': each(positionals(args, ['-d', '-r', '-t', '--date', '--reference']).pos, 'target'); return;
    case 'truncate': each(positionals(args, ['-s', '-r', '--size', '--reference']).pos, 'target'); return;
    case 'dd': for (const a of args) if (a.v.startsWith('of=')) addWrite(ctx, { v: a.v.slice(3), literal: a.literal }, 'target'); return;
    case 'sed': {
      if (!has(/^(?:-[nErsz]*i|--in-place)/)) return;
      const { pos, values } = positionals(args, ['-e', '-f', '--expression', '--file']);
      each(values.size ? pos : pos.slice(1), 'target'); return;
    }
    case 'cp': case 'mv': case 'ln': case 'install': case 'rsync': {
      if (cmd === 'rsync' && has(/^(?:--dry-run|-[a-zA-Z]*n[a-zA-Z]*)$/)) return;
      if (cmd === 'install' && has(/^-d$/)) return;
      const valued = cmd === 'install' ? ['-m', '-o', '-g', '-t', '--target-directory'] : cmd === 'rsync' ? ['-e', '-f', '--exclude', '--include', '--filter', '--rsh'] : ['-t', '--target-directory'];
      const { pos, values } = positionals(args, valued);
      const into = values.get('-t') ?? values.get('--target-directory');
      if (into) { addWrite(ctx, into, 'target'); if (cmd === 'mv') each(pos, 'target'); return; }
      if (pos.length < 2) return;
      const dest = pos[pos.length - 1]!;
      if (cmd === 'rsync' && /^[^/]*:/.test(dest.v)) return;
      if (cmd === 'mv') each(pos.slice(0, -1), 'target');
      addWrite(ctx, dest, 'target'); return;
    }
    case 'patch': {
      if (has(/^--dry-run$/)) return;
      const { pos, values } = positionals(args, ['-d', '-i', '-o', '-p', '--directory', '--input', '--output']);
      const dir = values.get('-d') ?? values.get('--directory');
      const base = dir ? resolveIn(ctx.cwd, dir.v) ?? undefined : ctx.cwd;
      const file = values.get('-o') ?? values.get('--output') ?? pos[0];
      addWrite(ctx, file ?? '.', 'tree', base); return;
    }
    case 'git': runGit(args, ctx); return;
    case 'npm': case 'pnpm': case 'yarn': case 'bun': case 'pip': case 'pip3': case 'cargo': case 'go': case 'poetry': case 'uv': {
      if (cmd === 'bun' && args[0] && CODE_FLAG.bun!.test(args[0].v)) break;
      const { pos, values } = positionals(args, ['--prefix', '-C', '-w', '--workspace', '--filter']);
      const sub = pos[0]?.v;
      const adds: Record<string, RegExp> = {
        npm: /^(?:install|i|add|ci|uninstall|remove|rm|un)$/, pnpm: /^(?:install|i|add|remove|rm)$/, yarn: /^(?:install|add|remove)$/, bun: /^(?:install|i|add|remove|rm)$/,
        pip: /^(?:install|uninstall)$/, pip3: /^(?:install|uninstall)$/, cargo: /^(?:add|remove)$/, go: /^get$/, poetry: /^(?:add|remove|install)$/, uv: /^(?:add|remove)$/,
      };
      const adding = sub === undefined ? cmd === 'yarn' && !args.length : adds[cmd]!.test(sub);
      if (!adding) { ctx.out.unclassified = true; return; }
      if (has(/^(?:-g|--global|--user|--dry-run)$/)) return;
      const dir = values.get('--prefix') ?? values.get('-C');
      addWrite(ctx, '.', 'tree', dir ? resolveIn(ctx.cwd, dir.v) ?? undefined : ctx.cwd); return;
    }
  }

  // Interpreters: inline code, or code fed by a heredoc.
  if (SHELLS.has(cmd) || cmd in CODE_FLAG) {
    const flag = args.findIndex((a) => (SHELLS.has(cmd) ? /^-[a-z]*c$/ : CODE_FLAG[cmd]!).test(a.v));
    if (cmd === 'perl' && has(/^-[a-zA-Z0-9]*i/)) {
      const { pos, values } = positionals(args, ['-e', '-pe', '-pie', '-ne', '-E']);
      each(values.size ? pos : pos.slice(1), 'target'); return;
    }
    const code = flag >= 0 ? args[flag + 1]?.v : heredocs.join('\n') || undefined;
    if (code === undefined) { ctx.out.unclassified = true; return; }
    if (SHELLS.has(cmd)) {
      if (ctx.depth >= 2) { ctx.out.unclassified = true; return; }
      const before = ctx.out.writes.length;
      runScript(code, { ...ctx, depth: ctx.depth + 1 });
      for (const w of ctx.out.writes.slice(before)) w.how = 'inline';
      return;
    }
    const targets = scriptTargets(code);
    for (const t of targets) addWrite(ctx, t, 'inline');
    if (!targets.length) ctx.out.unclassified = true;
    return;
  }

  if (!HARMLESS.has(cmd) && !(cmd === 'find' && !has(/^-(?:delete|exec|execdir|ok|fprint)/))) ctx.out.unclassified = true;
}

function runGit(args: Word[], ctx: Ctx): void {
  let base = ctx.cwd; let i = 0;
  for (; i < args.length && args[i]!.v.startsWith('-'); i++) {
    if (args[i]!.v === '-C' && args[i + 1]) base = resolveIn(base, args[++i]!.v) ?? undefined;
    else if (args[i]!.v === '-c') i++;
  }
  const sub = args[i]?.v ?? '';
  const rest = args.slice(i + 1);
  const has = (...flags: string[]): boolean => rest.some((a) => flags.includes(a.v));
  const tree = (list: Array<Word | string>): void => { for (const p of list.length ? list : ['.']) addWrite(ctx, p, 'tree', base); };
  const after = rest.findIndex((a) => a.v === '--');
  switch (sub) {
    case 'log': {
      const { pos, values } = positionals(after >= 0 ? rest.slice(0, after) : rest, ['-n', '-S', '-G', '--grep', '--since', '--until', '--author', '--format', '--pretty']);
      const abs = (list: Word[]): string[] => list.filter((w) => w.literal).map((w) => resolveIn(base, w.v)).filter((p): p is string => !!p);
      const grep = values.get('--grep');
      ctx.out.searches.push({ kind: 'gitlog', paths: abs(after >= 0 ? rest.slice(after + 1) : []), loose: abs(pos), grep: grep ? [grep.v] : [] });
      return;
    }
    case 'apply': {
      if ((has('--check', '--stat', '--numstat', '--summary') && !has('--apply')) || has('--cached')) return;
      const dir = rest.find((a) => a.v.startsWith('--directory='));
      tree(dir ? [dir.v.slice('--directory='.length)] : []); return;
    }
    case 'am': case 'revert': case 'merge': case 'cherry-pick': tree([]); return;
    case 'checkout': if (after >= 0) tree(rest.slice(after + 1)); else ctx.out.unclassified = true; return;
    case 'restore': if (!has('--staged', '-S') || has('--worktree', '-W')) tree(positionals(rest, ['-s', '--source']).pos); return;
    case 'reset': if (has('--hard')) tree([]); return;
    case 'mv': tree(positionals(rest).pos); return;
    case 'rm': if (!has('--cached')) tree(positionals(rest).pos); return;
    default: if (!GIT_HARMLESS.has(sub)) ctx.out.unclassified = true;
  }
}

// ── text that goes back to the model ────────────────────────────────────────────────────────────────────────────────────────────────
const KEY_SHAPES = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AIza[\w-]{20,}|xai-[A-Za-z0-9]{16,}|nar_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+)/g;
const NAMED_SECRET = /((?:api[_-]?key|token|secret|password|passwd)["']?\s*[:=]\s*["']?)[^\s"'«]{8,}/gi;
const mask = (text: string): string => redactLogText(text).replace(KEY_SHAPES, '«redacted»').replace(NAMED_SECRET, '$1«redacted»');
const oneLine = (text: string): string => text.replace(new RegExp(`</?${RESEARCH_GATE_TAG}[^>]*>`, 'gi'), ' ').replace(/\s+/g, ' ').trim();
const cut = (t: string, max: number): string => (t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`);
const wrap = (body: string[]): string => [`<${RESEARCH_GATE_TAG}>`, ...body, `</${RESEARCH_GATE_TAG}>`].join('\n');
const REFUSAL_HEAD = `<${RESEARCH_GATE_TAG}>\nNOT RUN`;

/** A result the gate refused: it ran nothing and is never a read, a search or a write. */
export function isResearchGateResult(r: { content?: unknown; metadata?: any }): boolean {
  return r.metadata?.researchGate?.action === 'bounce' || (typeof r.content === 'string' && r.content.startsWith(REFUSAL_HEAD));
}

/** Error results the harness writes for a call it did not run. */
const NOT_RUN = ['formatRejected', 'planFieldsRejected', 'loopToolBlock', 'sliceBlock', 'hookBlocked', 'refusedByAgentPolicy', 'userRefusal', 'closedToolRefusal'];
const neverRan = (r: GateResult): boolean => !!r.is_error && NOT_RUN.some((k) => !!r.metadata?.[k]);

export type Missing = 'read' | 'search';
export interface GreenCredit { read: string | null; readWasTarget: boolean; search: SearchSource }
export interface AreaStatus { read: boolean; search: boolean; green: boolean; credit?: GreenCredit }
export interface AreaDecision {
  area: string;
  action: 'green' | 'bounce' | 'passed_red' | 'skipped';
  ids: string[];
  missing: Missing[];
  attempt?: number;
  reason?: string;
  hits?: number;
  credit?: GreenCredit;
  /** Basenames of the files the calls write in this area. */
  files?: string[];
}
export interface RefusedResult { tool_use_id: string; tool_name: string; content: string; is_error: true; metadata: { researchGate: { action: 'bounce'; areas: string[]; missing: Missing[]; attempt: number } } }
export interface BatchPlan {
  refused: RefusedResult[];
  /** Text to append to the own result of a call that ran without the check (once per session and reason). */
  notes: Array<{ id: string; text: string }>;
  areas: AreaDecision[];
  unclassified: string[];
  /** Calls that hand work to a sub-agent: its writes are not judged. */
  delegated: string[];
}

const missingText: Record<Missing, string> = { read: 'no file in it was read', search: 'no prior-art search names it' };

function hitLines(hits: RecallHitLike[]): string[] {
  const own = hits.filter((h) => BOUNCE_CORPUS_LABELS.has(h.label) && !h.tag).slice(0, MAX_HITS);
  if (!own.length) return ['Prior work: no passage scored above the floor.'];
  const lines = ['Prior work found for your planned change (leads, verify them):',
    ...own.map((h) => cut(mask(`- ${h.label} ${oneLine(h.file)}:${h.start}-${h.end} ${oneLine(h.text)}`), MAX_HIT_LINE))];
  while (lines.join('\n').length > MAX_HIT_BLOCK) lines.pop();
  return lines;
}

// ── the gate ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
interface Stamp { at: number; seq: number }
interface ReadRecord extends Stamp { rel: string }
interface SearchRecord extends Stamp { kind: SearchSource; text?: string; paths?: string[] }
interface WriteRecord { rel: string; seq: number }
export interface LedgerSnapshot { reads: ReadRecord[]; searches: SearchRecord[]; writes: WriteRecord[]; reds: Record<string, number>; passedTests: Record<string, number>; compactedAt: number }

interface Target { rel: string; area: string }
interface CallTargets { targets: Target[]; unclassified: boolean; content: string }

const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit']);
const SEARCH_TOOLS = new Set(['memoryrecall', 'searchconversationhistory', 'requesthistoricalcontext']);
const DELEGATE_TOOLS = new Set(['task', 'agent', 'dispatchagent']);

export class ResearchGate {
  readonly root: string;
  private readonly cwd: string;
  private readonly sources: Set<SearchSource>;
  private readonly redOn: Set<'test' | 'endturn'>;
  private readonly judgeOnly: boolean;
  private seq = 0;
  private compactedAt = 0;
  private reads: ReadRecord[] = [];
  private searches: SearchRecord[] = [];
  private writes: WriteRecord[] = [];
  private reds = new Map<string, number>();
  private passedTests = new Map<string, number>();
  private attempts = new Map<string, number>();
  private turnWrites = new Set<string>();
  private saidInactive = new Set<string>();

  constructor(projectPath: string, private readonly deps: ResearchGateDeps, options: ResearchGateOptions = {}) {
    this.cwd = path.resolve(projectPath);
    this.root = findRoot(this.cwd, deps.fs);
    this.sources = new Set(options.searchSources ?? ['tool', 'gitlog', 'engine']);
    this.redOn = new Set(options.redOn ?? ['test', 'endturn']);
    this.judgeOnly = options.judgeOnly ?? false;
  }

  /** Call at the start of each user turn: the refusal count and the turn's writes start over. */
  beginTurn(): void { this.attempts.clear(); this.turnWrites.clear(); }

  /** What was read is gone from the context: earlier reads and searches no longer count. */
  noteCompaction(): void { this.compactedAt = ++this.seq; }

  /** A prompt-recall or work-recall search. It counts only when its query named the area (judged later) and it delivered a hit. */
  noteEngineSearch(query: string, hitCount: number, at = this.now()): void {
    if (hitCount > 0) this.searches.push({ kind: 'engine', text: query, at, seq: ++this.seq });
  }

  /** The turn was rejected. Returns the areas turned RED (the ones written this turn); a citation-format rejection turns none. */
  noteEndTurnRejection(kind: EndTurnRejection): string[] {
    if (kind === 'citation_format' || !this.redOn.has('endturn')) return [];
    const areas = this.areasOf(this.turnWrites);
    for (const a of areas) this.turnRed(a, 'endturn');
    return areas;
  }

  status(area: string, targets: string[] = []): AreaStatus {
    const since = Math.max(this.compactedAt, this.reds.get(area) ?? 0);
    const now = this.now();
    const live = (r: Stamp): boolean => r.seq > since && now - r.at < GREEN_MS;
    const reads = this.reads.filter((r) => live(r) && inArea(r.rel, area));
    const hit = reads.find((r) => targets.includes(r.rel)) ?? reads[reads.length - 1];
    const read = !!hit || areaFiles(area, this.root, this.deps.fs, 1).length === 0;
    let pattern: RegExp | undefined;   // one walk and one pattern per judgement, built only when a text query has to be read
    const names = (text: string): boolean => (pattern ??= namePattern(area, [...targets.filter((t) => inArea(t, area)), ...areaFiles(area, this.root, this.deps.fs)])).test(text);
    const found = this.searches.filter((s) => live(s) && this.sources.has(s.kind)).reverse().find((s) => this.namesArea(s, area, names));
    return {
      read, search: !!found, green: read && !!found,
      ...(read && found ? { credit: { read: hit?.rel ?? null, readWasTarget: !!hit && targets.includes(hit.rel), search: found.kind } } : {}),
    };
  }

  /**
   * Judge one assistant message's calls, BEFORE any of them runs: state is what it was at batch start, and every write into a RED area
   * is refused together as one attempt. The caller leaves out calls that will not run anyway (loop-blocked, format-rejected).
   */
  async planBatch(calls: GateCall[]): Promise<BatchPlan> {
    const plan: BatchPlan = { refused: [], notes: [], areas: [], unclassified: [], delegated: [] };
    const perCall = new Map<string, CallTargets>();
    const byArea = new Map<string, { calls: GateCall[]; targets: Set<string> }>();
    for (const call of calls) {
      if (DELEGATE_TOOLS.has(normalizeToolName(call.name))) plan.delegated.push(call.id);
      const t = this.targetsOf(call);
      if (t.unclassified) plan.unclassified.push(call.id);
      if (!t.targets.length) continue;
      perCall.set(call.id, t);
      for (const { rel, area } of t.targets) {
        const entry = byArea.get(area) ?? { calls: [], targets: new Set<string>() };
        if (!entry.calls.includes(call)) entry.calls.push(call);
        entry.targets.add(rel);
        byArea.set(area, entry);
      }
    }

    const hits = new Map<string, RecallHitLike[]>();
    for (const [area, entry] of byArea) {
      const ids = entry.calls.map((c) => c.id);
      const state = this.status(area, [...entry.targets]);
      const files = [...entry.targets].map((t) => path.posix.basename(t));
      const missing: Missing[] = [...(state.read ? [] : ['read' as const]), ...(state.search ? [] : ['search' as const])];
      if (state.green) { plan.areas.push({ area, action: 'green', ids, missing, files, credit: state.credit }); continue; }
      const before = this.attempts.get(area) ?? 0;
      if (before >= MAX_REFUSALS) { plan.areas.push({ area, action: 'passed_red', ids, missing, files, attempt: before + 1 }); continue; }
      if (this.judgeOnly) { this.attempts.set(area, before + 1); plan.areas.push({ area, action: 'bounce', ids, missing, files, attempt: before + 1 }); continue; }
      const recall = await this.askRecall(area, [...entry.targets], perCall.get(ids[0]!)!.content);
      if (recall.state !== 'ready') { plan.areas.push({ area, action: 'skipped', ids, missing, files, reason: recall.reason }); continue; }
      this.attempts.set(area, before + 1);
      hits.set(area, recall.hits);
      plan.areas.push({ area, action: 'bounce', ids, missing, files, attempt: before + 1, hits: recall.hits.length });
    }

    if (this.judgeOnly) return plan;
    const quoted = new Set<string>();
    for (const call of calls) {
      const red = plan.areas.filter((a) => a.action === 'bounce' && a.ids.includes(call.id));
      if (red.length) plan.refused.push(this.refusal(call, red, perCall.get(call.id)!, hits, quoted));
    }
    const refused = new Set(plan.refused.map((r) => r.tool_use_id));
    for (const a of plan.areas) {
      const id = a.ids.find((x) => !refused.has(x));
      if (a.action !== 'skipped' || !id || this.saidInactive.has(a.reason!)) continue;
      this.saidInactive.add(a.reason!);
      plan.notes.push({ id, text: wrap([`research gate inactive: ${a.reason}. The write into ${a.area} was not checked.`]) });
    }
    return plan;
  }

  /** Call with a batch's results once it ran. Refused and failed calls credit nothing. */
  noteResults(calls: GateCall[], results: GateResult[], at = this.now()): void {
    const byId = new Map(results.map((r) => [r.tool_use_id, r]));
    for (const call of calls) {
      const result = byId.get(call.id);
      if (!result || isResearchGateResult(result) || neverRan(result)) continue;
      const name = normalizeToolName(call.name);
      const ok = !result.is_error;
      const input: any = call.input ?? {};
      if (name === 'bash') {
        // The shell tool reports a failing command as a SUCCESSFUL call: the outcome is its exit code. A run that went to the background
        // has no outcome yet.
        const meta = result.metadata ?? {};
        const background = !!(meta.promotedToBackground || meta.bash_id || meta.timedOut);
        const passed = ok && (typeof meta.exitCode !== 'number' || meta.exitCode === 0);
        this.noteShell(background ? { ...input, run_in_background: true } : input, passed, at);
        continue;
      }
      if (!ok) continue;
      if (name === 'read') this.noteRead(input.file_path, at);
      else if (WRITE_TOOLS.has(name)) this.noteWrite(input.file_path ?? input.notebook_path);
      else if (SEARCH_TOOLS.has(name)) {
        const text = input.query ?? input.name;
        if (typeof text === 'string' && text) this.searches.push({ kind: 'tool', text, at, seq: ++this.seq });
      }
    }
  }

  /**
   * Replace the state by what a persisted transcript shows. Besides tool calls and results it reads compaction boundaries, and two
   * things only the caller knows and must stamp: a message's `metadata.researchGate.engineSearch` ({query, hits}) and a result's
   * `metadata.researchGate.red` (the areas `noteEndTurnRejection` returned).
   */
  rebuild(messages: any[]): void {
    this.seq = 0; this.compactedAt = 0; this.reads = []; this.searches = []; this.writes = [];
    this.reds.clear(); this.passedTests.clear(); this.saidInactive.clear(); this.beginTurn();
    const calls = new Map<string, GateCall>();
    for (const m of messages) {
      if (m?.type === 'system' && m.subtype === 'compact_boundary') { this.noteCompaction(); continue; }
      const stamped = Date.parse(m?.timestamp ?? '');
      const at = Number.isFinite(stamped) ? stamped : 0;
      const engine = m?.metadata?.researchGate?.engineSearch;
      if (engine) this.noteEngineSearch(String(engine.query), Number(engine.hits), at);
      const content = m?.message?.content ?? m?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        // The stored history holds canonical blocks ({type, toolUse}); flat wire blocks are read too.
        if (b?.type === 'tool_use') { const u = b.toolUse ?? b; calls.set(u.id, { id: u.id, name: u.name, input: u.input }); }
        else if (b?.type === 'tool_result') {
          const r = b.toolResult ?? b;
          const call = calls.get(r.tool_use_id);
          if (call) this.noteResults([call], [r], at);
          for (const area of r.metadata?.researchGate?.red ?? []) this.turnRed(area, 'endturn');
        }
      }
    }
  }

  snapshot(): LedgerSnapshot {
    return structuredClone({ reads: this.reads, searches: this.searches, writes: this.writes, reds: Object.fromEntries(this.reds), passedTests: Object.fromEntries(this.passedTests), compactedAt: this.compactedAt });
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  private turnRed(area: string, by: 'test' | 'endturn'): void { this.reds.set(area, ++this.seq); this.deps.onRed?.(area, by); }

  /** Root-relative path of a tool's target; null for exempt and outside targets. */
  private relOf(target: unknown): string | null {
    if (typeof target !== 'string' || !target) return null;
    const abs = path.resolve(this.cwd, target);
    const rel = relInside(this.root, abs);
    return rel === null || isExcluded(rel, abs, this.deps.fs) ? null : rel;
  }

  private noteRead(target: unknown, at: number): void {
    const rel = this.relOf(target);
    if (rel) this.reads.push({ rel, at, seq: ++this.seq });
  }

  private noteWrite(target: unknown): void {
    const rel = this.relOf(target);
    if (rel === null) return;
    this.writes.push({ rel, seq: ++this.seq });
    this.turnWrites.add(rel);
  }

  private areasOf(rels: Iterable<string>): string[] {
    const areas = new Set<string>();
    for (const rel of rels) {
      const d = deriveArea(path.join(this.root, rel), this.root, this.deps.fs);
      if ('area' in d) areas.add(d.area);
    }
    return [...areas];
  }

  /** Where a shell call starts. A persistent session is wherever its last command left it: unknown. */
  private shellDir(input: any): string | undefined {
    if (typeof input.directory === 'string' && input.directory) return path.resolve(this.cwd, input.directory);
    return input.persistentSession ? undefined : this.cwd;
  }

  private noteShell(input: any, ok: boolean, at: number): void {
    if (typeof input.command !== 'string') return;
    const dir = this.shellDir(input);
    const sh = classifyShell(input.command, dir, this.deps.parseShellAccess);
    // Writes are kept even when the line failed (they may have happened before it did); they only ever feed RED.
    for (const w of sh.writes) this.noteWrite(w.path);
    if (input.run_in_background) return;
    if (ok) {
      for (const r of sh.reads) this.noteRead(r, at);
      for (const s of sh.searches) {
        if (s.kind === 'tool') { this.searches.push({ kind: 'tool', text: s.text, at, seq: ++this.seq }); continue; }
        const found = [...s.paths, ...s.loose.filter((p) => this.deps.fs.isFile(p) || this.deps.fs.isDirectory(p))];
        const paths = found.map((p) => this.relOf(p)).filter((p): p is string => !!p);
        if (paths.length || s.grep.length) this.searches.push({ kind: 'gitlog', paths, ...(s.grep.length ? { text: s.grep.join(' ') } : {}), at, seq: ++this.seq });
      }
    }
    if (!sh.testKey) return;
    if (ok) { this.passedTests.set(sh.testKey, ++this.seq); return; }
    const passed = this.passedTests.get(sh.testKey);
    if (passed === undefined || !this.redOn.has('test')) return;
    let areas = this.areasOf(this.writes.filter((w) => w.seq > passed).map((w) => w.rel));
    if (!areas.length) {
      const ran = deriveArea(sh.testKey.slice(0, sh.testKey.indexOf('$ ')), this.root, this.deps.fs);
      areas = 'area' in ran ? [ran.area] : [];
    }
    for (const a of areas) this.turnRed(a, 'test');
  }

  private namesArea(s: SearchRecord, area: string, names: (text: string) => boolean): boolean {
    // At the root: one file of it (also one not written yet), never a folder.
    if (s.paths?.some((p) => (area === '.' ? p !== '' && !p.includes('/') && !this.deps.fs.isDirectory(path.join(this.root, p)) : inArea(p, area)))) return true;
    return !!s.text && names(s.text);
  }

  private targetsOf(call: GateCall): CallTargets {
    const name = normalizeToolName(call.name);
    const input: any = call.input ?? {};
    let paths: string[] = []; let unclassified = false; let content = '';
    if (WRITE_TOOLS.has(name)) {
      paths = [input.file_path ?? input.notebook_path];
      content = String(input.new_string ?? input.content ?? input.new_source ?? input.edits?.[0]?.new_string ?? '');
    } else if (name === 'bash' && typeof input.command === 'string') {
      const sh = classifyShell(input.command, this.shellDir(input), this.deps.parseShellAccess);
      paths = sh.writes.map((w) => w.path);
      unclassified = sh.unclassified;
      content = input.command;
    }
    const targets: Target[] = [];
    for (const p of paths) {
      const rel = this.relOf(p);
      if (rel === null) continue;
      const d = deriveArea(path.join(this.root, rel), this.root, this.deps.fs);
      if ('area' in d && !targets.some((t) => t.rel === rel)) targets.push({ rel, area: d.area });
    }
    return { targets, unclassified, content };
  }

  /** The bounce's own search: the area, the file names, then the start of the new text, secrets masked. */
  private async askRecall(area: string, targets: string[], content: string): Promise<RecallState> {
    const names = targets.map((t) => t.slice(t.lastIndexOf('/') + 1));
    const query = mask([area === '.' ? '' : area, ...names, content.slice(0, 2000)].join(' ')).replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY);
    try { return await this.deps.recall(query, area); } catch { return { state: 'not_ready', reason: 'the recall search failed' }; }
  }

  private refusal(call: GateCall, red: AreaDecision[], t: CallTargets, hits: Map<string, RecallHitLike[]>, quoted: Set<string>): RefusedResult {
    const areas = red.map((a) => a.area);
    const shown = t.targets.filter((x) => areas.includes(x.area)).map((x) => x.rel || '.');
    const first = red[0]!;
    // `git log -- .` names nothing at the root: suggest one of its files.
    const rootFile = (): string | undefined => [...shown, ...areaFiles('.', this.root, this.deps.fs)].find((f) => !f.includes('/') && this.deps.fs.isFile(path.join(this.root, f)));
    const named = first.area === '.' ? rootFile() ?? shown[0]! : first.area;
    const body = [
      mask(`NOT RUN: ${call.name} on ${cut(shown.join(', '), 300)}. ${areas.length === 1 ? `The area ${areas[0]} is` : `The areas ${areas.join(', ')} are`} RED.`),
      `Missing: ${red.map((a) => (red.length > 1 ? `${a.area}: ` : '') + a.missing.map((m) => missingText[m]).join('; ')).join('. ')}.`,
      `Read the code you are changing and what calls it, search prior work naming "${named}"`,
      `(git log --oneline -- ${named}; MemoryRecall or SearchConversationHistory), then send the call again.`,
    ];
    const fresh = red.find((a) => !quoted.has(a.area));
    if (fresh) { quoted.add(fresh.area); body.push(...hitLines(hits.get(fresh.area) ?? [])); }
    else body.push('Prior work: listed in the refusal of the first refused call of this area.');
    return {
      tool_use_id: call.id, tool_name: call.name, content: wrap(body), is_error: true,
      metadata: { researchGate: { action: 'bounce', areas, missing: [...new Set(red.flatMap((a) => a.missing))], attempt: first.attempt! } },
    };
  }
}

// ── shadow ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// SHADOW records what the gate would have done. It refuses nothing, searches nothing and adds nothing to anything the model sees.

/** `shadow` and `on` both run as shadow (nothing refuses yet); anything else is off. */
export function researchGateMode(env: NodeJS.ProcessEnv = process.env): 'off' | 'shadow' {
  const v = (env.CORTEX_RESEARCH_GATE ?? '').trim().toLowerCase();
  return v === 'shadow' || v === 'on' ? 'shadow' : 'off';
}

export const nodeGateFs: GateFs = {
  isFile: (p) => { try { return statSync(p).isFile(); } catch { return false; } },
  isDirectory: (p) => { try { return statSync(p).isDirectory(); } catch { return false; } },
  list: (dir) => { try { return readdirSync(dir); } catch { return []; } },
};

/** Synchronous work the gate may spend on one batch, before it and again on its results. */
export const SHADOW_BOX_MS = 35;
/** Shell text of one batch that is read at all. */
export const SHADOW_MAX_BATCH_CHARS = 65_536;

class OutOfTime extends Error {}

export interface ResearchGateShadowDeps {
  projectPath: string;
  /** Write one `research_gate` event. Its detail holds areas, basenames and counts; never a query, a passage or a full path. */
  record(detail: Record<string, unknown>): void;
  /** `parseBashFileAccess`, or undefined when the executors package does not export it (shell reads then give no credit). */
  loadParser(): Promise<ShellReadParser | undefined>;
  fs?: GateFs;
  now?: () => number;
}

export class ResearchGateShadow {
  private readonly gate: ResearchGate;
  private parser: ShellReadParser | undefined;
  private loading: Promise<void> | undefined;
  private deadline = 0;
  private rebuilding = false;
  private readonly said = new Set<string>();
  private readonly seen = { file: new Map<string, boolean>(), dir: new Map<string, boolean>(), list: new Map<string, string[]>() };

  constructor(private readonly deps: ResearchGateShadowDeps) {
    const fs = deps.fs ?? nodeGateFs;
    // One answer per path and phase, and no more file system work once the box is over.
    const boxed = <T>(cache: Map<string, T>, ask: (p: string) => T) => (p: string): T => {
      if (this.deadline && performance.now() > this.deadline) throw new OutOfTime();
      let v = cache.get(p);
      if (v === undefined) cache.set(p, v = ask(p));
      return v;
    };
    this.gate = new ResearchGate(deps.projectPath, {
      fs: { isFile: boxed(this.seen.file, (p) => fs.isFile(p)), isDirectory: boxed(this.seen.dir, (p) => fs.isDirectory(p)), list: boxed(this.seen.list, (p) => fs.list(p)) },
      parseShellAccess: (command) => this.parser?.(command) ?? { reads: [], writes: [] },
      recall: async () => ({ state: 'absent', reason: 'shadow runs no search' }),
      ...(deps.now ? { now: deps.now } : {}),
      onRed: (area, by) => { if (!this.rebuilding) this.record({ action: 'red', area, by }); },
    }, { judgeOnly: true });
  }

  beginTurn(): void { this.safely(() => this.gate.beginTurn()); }

  compaction(): void { this.safely(() => this.gate.noteCompaction()); }

  /** A recall the engine ran itself; it counts when the query names the area and something was delivered. */
  engineSearch(query: string, hitCount: number): void { this.safely(() => this.gate.noteEngineSearch(query, hitCount)); }

  /** Say once that a part of the gate has no input here. */
  notWired(reason: string): void { this.once(reason, { action: 'skipped', reason }); }

  /** Resume: the state is what the stored transcript shows. */
  async rebuild(messages: any[]): Promise<void> {
    await this.ready();
    this.rebuilding = true;
    this.safely(() => { this.forget(); this.gate.rebuild(messages); });
    this.rebuilding = false;
  }

  /** Judge one batch, run it, note its results. `run`'s value is returned untouched and only its errors pass through. */
  async around<R extends GateResult>(calls: GateCall[], run: () => Promise<R[]>): Promise<R[]> {
    let judged: GateCall[] = [];
    try {
      await this.ready();
      judged = this.readable(calls);
      await this.judge(judged);
    } catch (e) { this.failed(e, 'calls', calls.length); }
    this.deadline = 0;
    const results = await run();
    try {
      this.arm();
      this.gate.noteResults(judged, results);
    } catch (e) { this.failed(e, 'results', judged.length); }
    this.deadline = 0;
    return results;
  }

  private async judge(calls: GateCall[]): Promise<void> {
    if (!calls.length) return;
    const started = performance.now();
    this.arm();
    const plan = await this.gate.planBatch(calls);
    const ms = Math.round((performance.now() - started) * 10) / 10;
    for (const a of plan.areas) {
      const credit = a.credit && { ...a.credit, read: a.credit.read === null ? null : path.posix.basename(a.credit.read) };
      this.record({
        action: a.action === 'bounce' ? 'would_bounce' : a.action === 'passed_red' ? 'would_pass_red' : a.action,
        area: a.area, missing: a.missing, files: a.files, ...(a.attempt ? { attempt: a.attempt } : {}), ...(credit ? { credit } : {}), ms,
      });
    }
    if (plan.unclassified.length) this.record({ action: 'skipped', reason: 'unclassified', calls: plan.unclassified.length });
    if (plan.delegated.length) this.record({ action: 'skipped', reason: 'delegated', calls: plan.delegated.length });
  }

  /** The calls of a batch whose shell text fits in what the gate reads. */
  private readable(calls: GateCall[]): GateCall[] {
    let chars = 0;
    const kept = calls.filter((c) => {
      const n = typeof c.input?.command === 'string' ? c.input.command.length : 0;
      if (n > MAX_SHELL_CHARS) return true;   // the gate does not read it either; it counts it as unclassified
      return (chars += n) <= SHADOW_MAX_BATCH_CHARS;
    });
    if (kept.length < calls.length) this.record({ action: 'skipped', reason: 'batch too large', calls: calls.length - kept.length });
    return kept;
  }

  private async ready(): Promise<void> {
    this.loading ??= (async () => {
      try { this.parser = await this.deps.loadParser(); } catch { this.parser = undefined; }
      if (!this.parser) this.notWired('shell reads: parser not available');
    })();
    await this.loading;
  }

  private forget(): void { this.seen.file.clear(); this.seen.dir.clear(); this.seen.list.clear(); }

  /** Files change between phases: ask again, and start the box. */
  private arm(): void { this.forget(); this.deadline = performance.now() + SHADOW_BOX_MS; }

  private safely(work: () => void): void {
    this.deadline = 0;
    try { work(); } catch (e) { this.failed(e, 'note', 0); }
  }

  private failed(e: unknown, phase: string, calls: number): void {
    if (e instanceof OutOfTime) this.record({ action: 'skipped', reason: 'time box', phase, calls });
    else this.once('error', { action: 'skipped', reason: 'error', phase });
  }

  private once(key: string, detail: Record<string, unknown>): void {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.record(detail);
  }

  private record(detail: Record<string, unknown>): void {
    try { this.deps.record(detail); } catch { /* observability never breaks the turn */ }
  }
}
