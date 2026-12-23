/**
 * askData — the ONE implementation behind `cortex data <question>` (packages/cli) and the TUI `/data <question>` (neoncortex + fuzzycortex),
 * and the data leg of `askAnything` (the `/ask` router, commands/askAnything.ts).
 *
 * It runs `nexus-ontology ask <question> --json` — the binary of the OPTIONAL, separately licensed @nexus-cortex/ontology package (plain-language
 * questions over databases through a semantic layer) — through the shared safe runner (runOptionalBinary: async argv ARRAY, own process group,
 * timeout, output cap, control sequences stripped, never throws). Core never imports the ontology package. The child's JSON is parsed here to get
 * the answer STATUS reliably (ok | ambiguous | unanswerable | refused) and rendered into readable text by `renderDataAnswer`; output that is not
 * JSON is shown raw with an undefined status. Nothing here reaches a model provider.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { findOnPath, runOptionalBinary, sanitizeForTerminal, ASK_EXIT_USAGE, type AskRunOptions } from './runOptionalBinary.js';

export const ONTOLOGY_BIN = 'nexus-ontology';
export const ONTOLOGY_NOT_INSTALLED = 'The ontology package is not installed. Install it with: npm install -g @nexus-cortex/ontology  (then connect a database: cortex ontology connect --sqlite <file> | --stdb <database>, or ask the agent; the config lives in ~/.cortex/ontology.json — see its README)';
export const DATA_USAGE = 'usage: /data [--source <name>] [--choose key=value] <question>';
/** The first words of the fixed sentence the ontology package puts in `warnings` for an unreviewed draft. */
const UNREVIEWED_PREFIX = 'These definitions were drafted automatically';
/** The first words of the 0.2.0 warning that names draft definitions an answer relied on. */
const DRAFT_PREFIX = 'DRAFT: ';
/** Rows of the result table shown in text (the rest is counted, not printed). */
export const DATA_MAX_ROWS_SHOWN = 20;

export type DataStatus = 'ok' | 'ambiguous' | 'unanswerable' | 'refused';
const STATUSES: readonly string[] = ['ok', 'ambiguous', 'unanswerable', 'refused'];

/**
 * The ontology package's `Answer` (packages/ontology/src/types.ts) as the JSON of `nexus-ontology ask --json` carries it. Mirrored here because
 * core must not import the package; every field except `status` is optional so an older/newer package cannot break the renderer.
 */
export interface DataAnswer {
  status: DataStatus;
  question?: string;
  columns?: Array<{ name: string; unit?: string }>;
  rows?: Array<Record<string, unknown>>;
  units?: Record<string, string>;
  explain?: string[];
  definitionsUsed?: Array<{ id: string; kind: string; definition: string }>;
  interpretedTime?: { from: string; to: string; kind: string; label?: string };
  interpretation?: string[];
  summary?: string;
  warnings?: string[];
  /** the source's ontology is an unapproved auto-draft: the figures are provisional (the warning sentence is in `warnings`) */
  unreviewed?: boolean;
  /** 0.2.0: the LOWEST trust level among the definitions the answer used (certified | reviewed | draft; status ok only) and the draft ones as `kind:id` */
  trust?: 'certified' | 'reviewed' | 'draft';
  draftDefinitions?: string[];
  /** 0.2.0: what the answer was derived from: tables and columns read, joins, each definition with its level, and the revision + content hash of the definitions */
  sources?: { tables?: string[]; columns?: string[]; joins?: string[]; definitions?: Array<{ kind: string; id: string; trust?: string }>; ontologyRevision?: number; ontologyHash?: string };
  /** words of the question were not used by any definition: the figure answers it WITHOUT them (the sentence is in `warnings`; `ignored` lists the words) */
  partial?: boolean;
  ignored?: string[];
  /** 0.2.1: the words nothing used, on an `unanswerable` answer that carries NO figure because of them (0.2.0 and older never send it) */
  droppedWords?: string[];
  clarifications?: Array<{ kind: string; mention: string; question: string; interpretations: Array<{ id: string; label: string; definition?: string }> }>;
  missing?: string[];
  reason?: string;
  semanticQuery?: {
    metric: string;
    filters?: Array<{ dimension: string; op: string; value: unknown; note?: string }>;
    groupBy?: string[];
    time?: { from: string; to: string; kind?: string; label?: string };
    orderBy?: string;
    limit?: number;
  };
}

export interface DataRequest {
  question: string;
  /** `--source NAME` of nexus-ontology (a source of ~/.cortex/ontology.json). */
  source?: string;
  /** `--choose key=value` answers to an earlier ambiguity (repeatable). */
  choose?: string[];
  /** `--allow-partial` (ontology 0.2.1): answer even though words of the question were not used. 0.2.0 ignores the flag (it answers that way anyway). */
  allowPartial?: boolean;
  /** Return the child's raw JSON as `text` instead of the rendered text (`cortex data --json`). The status is still parsed. */
  json?: boolean;
}

export interface DataResult {
  /** True only when the ontology answered (status ok); an ambiguous / unanswerable / refused answer is `ok:false` with a `status` and readable text. */
  ok: boolean;
  text: string;
  exitCode: number;
  /** The ontology status, when the child's output was JSON; undefined for a failure before an answer (not installed, timeout, bad config, non-JSON). */
  status?: DataStatus;
  /** The ontology's machine reason for an unanswerable / refused answer (e.g. `source_error` = the data source could not be read). */
  reason?: string;
  /** The words nothing used, when that is why there is no figure (ontology 0.2.1). */
  droppedWords?: string[];
}

/** The dropped words of an answer that is NOT ANSWERED because of them; empty for every other answer (and for packages that do not send the field). */
function droppedWordsOf(a: DataAnswer): string[] {
  return a.status === 'unanswerable' && Array.isArray(a.droppedWords) ? a.droppedWords.map(String).filter(Boolean) : [];
}

// ───────────── rendering ─────────────

/** A non-integer figure in the table keeps three significant digits, at least two decimals (the same rule as the headline: 1482.972222 → 1,482.97; 0.097 stays 0.097). */
export const figure = (v: number): string => { const a = Math.abs(v); const d = !a || !Number.isFinite(a) ? 2 : Math.min(6, Math.max(2, 2 - Math.floor(Math.log10(a)))); return v.toLocaleString('en-US', { maximumFractionDigits: d }); };
const cell = (v: unknown): string => {
  const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : typeof v === 'number' && !Number.isInteger(v) ? figure(v) : String(v);
  const one = s.replace(/\s+/g, ' ');
  return one.length > 40 ? one.slice(0, 39) + '…' : one;
};

function renderTable(a: DataAnswer, maxRows: number): string[] {
  const rows = a.rows ?? [];
  if (!rows.length) return [];
  const cols = (a.columns?.length ? a.columns : Object.keys(rows[0]!).map((name) => ({ name, unit: a.units?.[name] }))) as Array<{ name: string; unit?: string }>;
  const header = cols.map((c) => (c.unit ? `${c.name} (${c.unit})` : c.name));
  const shown = rows.slice(0, maxRows);
  const body = shown.map((r) => cols.map((c) => cell(r[c.name])));
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
  const line = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  const out = [line(header), widths.map((w) => '-'.repeat(w)).join('  '), ...body.map(line)];
  if (rows.length > shown.length) out.push(`... ${rows.length - shown.length} more row${rows.length - shown.length === 1 ? '' : 's'} (showing ${shown.length} of ${rows.length})`);
  return out;
}

function renderQuery(q: NonNullable<DataAnswer['semanticQuery']>): string {
  const parts = [`metric ${q.metric}`];
  for (const f of q.filters ?? []) parts.push(`${f.dimension} ${f.op} ${JSON.stringify(f.value)}`);
  if (q.groupBy?.length) parts.push(`by ${q.groupBy.join(', ')}`);
  if (q.time) parts.push(`time ${q.time.label ?? q.time.kind ?? ''} ${q.time.from}..${q.time.to}`.replace(/\s+/g, ' ').trim());
  if (q.orderBy) parts.push(`order ${q.orderBy}`);
  if (q.limit) parts.push(`limit ${q.limit}`);
  return parts.join('; ');
}

/**
 * Turn the ontology's `Answer` into text for a person: the summary, the result table (at most `maxRows` rows, the rest counted), how the time words
 * were resolved, the interpretation notes, how it was computed, the definitions used, the semantic query that ran and warnings. An ambiguous answer
 * hands the question back with each choice and the exact `--choose "mention=id"` to add; unanswerable / refused show their reason. Fields mirror the
 * ontology CLI's own `show()`. The result has terminal control sequences stripped (values come from a database).
 * An unanswerable answer with `droppedWords` (0.2.1) reads NOT ANSWERED with the package's message and the words, and shows nothing that could be
 * taken for a figure (no table, computation, definitions, query, source or trust line). "partial" is a word for answers that carry a figure only.
 */
export function renderDataAnswer(a: DataAnswer, opts: { maxRows?: number } = {}): string {
  const maxRows = opts.maxRows ?? DATA_MAX_ROWS_SHOWN;
  const L: string[] = [];
  const dropped = droppedWordsOf(a);
  if (dropped.length) {
    L.push(`[NOT ANSWERED] ${a.summary ?? ''}`.trimEnd(), `words not used: ${dropped.join(', ')}`);
  } else if (a.status === 'ambiguous' && a.clarifications?.length) {
    L.push('[ambiguous] I need one thing clarified before running this.');
    for (const c of a.clarifications) {
      L.push('', `? ${c.question}`);
      for (const i of c.interpretations) L.push(`   [${i.id}] ${i.label}${i.definition ? `  = ${i.definition}` : ''}`, `       -> add: --choose "${c.mention}=${i.id}"`);
    }
    L.push('', 'Ask again with the choice added, e.g. --choose "<mention>=<id>" before the question.');
  } else {
    const notUsed = a.partial && a.ignored?.length ? ` — not used: ${a.ignored.join(', ')}` : '';
    L.push(`[${a.status}${a.partial && a.status === 'ok' ? ', partial' : ''}${notUsed}] ${a.summary ?? ''}`.trimEnd());
    if ((a.status === 'unanswerable' || a.status === 'refused') && a.reason && !(a.summary ?? '').includes(a.reason)) L.push(`reason: ${a.reason}`);
    const table = renderTable(a, maxRows);
    if (table.length) L.push('', ...table);
    // The engine's summary usually names what is missing already; list it separately only when the summary does not.
    if (a.missing?.length && !a.missing.every((m) => (a.summary ?? '').includes(m))) L.push('', `missing: ${a.missing.join(', ')}`);
  }
  if (a.interpretedTime) L.push('', `time: ${a.interpretedTime.label ?? a.interpretedTime.kind} -> ${a.interpretedTime.from}..${a.interpretedTime.to}`);
  if (a.interpretation?.length) L.push('', 'interpretation:', ...a.interpretation.map((x) => `  - ${x}`));
  if (!dropped.length && a.explain?.length) L.push('', 'how it was computed:', ...a.explain.map((x) => `  ${x}`));
  if (!dropped.length && a.definitionsUsed?.length) L.push('', 'definitions used:', ...a.definitionsUsed.map((d) => `  ${d.kind} ${d.id}: ${d.definition}`));
  if (!dropped.length && a.semanticQuery?.metric) L.push('', `query: ${renderQuery(a.semanticQuery)}`);
  // 0.2.0: how far the definitions behind the figure are vouched for, and what it was derived from (the citation to give with the number)
  if (!dropped.length && a.sources && (a.sources.tables?.length || a.sources.definitions?.length)) {
    const defs = (a.sources.definitions ?? []).filter((d) => d.kind !== 'entity').map((d) => `${d.kind} ${d.id}${d.trust ? ` (${d.trust})` : ''}`).join(', ');
    L.push('', `from: tables ${(a.sources.tables ?? []).join(', ') || '(none)'}${a.sources.joins?.length ? `; joins ${a.sources.joins.join(', ')}` : ''}; definitions ${defs || '(none)'}; revision ${a.sources.ontologyRevision ?? 0}${a.sources.ontologyHash ? ` (${a.sources.ontologyHash.slice(0, 12)})` : ''}`);
  }
  // An unreviewed (auto-drafted) ontology: say so on its own line right under the headline, not buried in the warnings.
  const draftWarning = a.unreviewed ? a.warnings?.find((w) => w.startsWith(UNREVIEWED_PREFIX)) : undefined;
  if (draftWarning) L.splice(dropped.length ? 2 : 1, 0, '', `!! UNREVIEWED: ${draftWarning}`);   // the dropped words stay under NOT ANSWERED
  if (a.trust && a.status === 'ok') L.splice(1, 0, `trust: ${a.trust}${a.draftDefinitions?.length ? ` — draft: ${a.draftDefinitions.join(', ')}` : ''}`);
  const warnings = (a.warnings ?? []).filter((w) => w !== draftWarning);
  if (warnings.length) L.push('', 'warnings:', ...warnings.map((x) => `  ! ${x}`));
  return sanitizeForTerminal(L.join('\n'));
}

/** Parse the child's stdout as an ontology Answer; undefined when it is not one (non-JSON, other JSON, unknown status). */
export function parseDataAnswer(stdout: string): DataAnswer | undefined {
  try {
    const v = JSON.parse(stdout) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v) && STATUSES.includes((v as { status?: unknown }).status as string)) return v as DataAnswer;
  } catch { /* not JSON */ }
  return undefined;
}

// ───────────── input ─────────────

export interface ParsedDataInput extends DataRequest {
  /** Set when the flags were malformed (message ready to show). */
  error?: string;
}

/**
 * Parse the text after `/data`: `--source <name>` and `--choose <key=value>` (also `=` form; a value may be "double" or 'single' quoted; `--choose` is
 * repeatable) are taken only while they lead the line; everything from the first other token on is the question, verbatim.
 */
export function parseDataInput(text: string): ParsedDataInput {
  let rest = text.trim();
  const out: ParsedDataInput = { question: '' };
  const VALUE = '(?:"([^"]*)"|\'([^\']*)\'|(\\S+))(?:\\s+|$)';
  for (;;) {
    let m: RegExpMatchArray | null;
    if ((m = rest.match(new RegExp(`^--(source|choose)(?:=|\\s+)${VALUE}`)))) {
      const flag = m[1]!; const val = m[2] ?? m[3] ?? m[4] ?? '';
      if (flag === 'source') {
        if (!val || val.startsWith('-')) return { ...out, question: '', error: `--source expects a source name, got "${val}"` };
        out.source = val;
      } else {
        const i = val.indexOf('=');
        if (i < 1) return { ...out, question: '', error: `--choose expects key=value, got "${val}"` };
        (out.choose ??= []).push(val);
      }
      rest = rest.slice(m[0].length); continue;
    }
    if (/^--(?:source|choose)(?:=|\s|$)/.test(rest)) return { ...out, question: '', error: `${rest.startsWith('--source') ? '--source' : '--choose'} needs a value` };
    break;
  }
  out.question = rest.trim();
  return out;
}

/** The argv handed to `nexus-ontology` — the question is ONE element, exactly as typed. Always asks for `--json` (the status is read from it). */
export function buildOntologyArgs(req: DataRequest): string[] {
  const args = ['ask', req.question];
  if (req.source) args.push('--source', req.source);
  for (const c of req.choose ?? []) args.push('--choose', c);
  if (req.allowPartial) args.push('--allow-partial');
  args.push('--json');
  return args;
}

// ───────────── running ─────────────

/** Is the optional ontology package's binary on PATH? (sync, no child process) */
export function ontologyAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return findOnPath(ONTOLOGY_BIN, env) !== null;
}

/**
 * The places the ontology package reads its config from, in its own order ($ONTOLOGY_CONFIG, <cwd>/.cortex/ontology.json, ~/.cortex/ontology.json).
 * With ONTOLOGY_CONFIG set, 0.2.1 reads that file and NO other (a missing one is its error); 0.2.0 went on to the other two. See `namedOntologyConfig`.
 * Existence only: core does not read or interpret the package's config. (Without a config file the package falls back to a built-in SYNTHETIC
 * demo — which must never answer a real question, so routing treats "no config" as "no data source".)
 */
export function ontologyConfigFiles(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd(), home: string = env['CORTEX_HOME'] || os.homedir()): string[] {
  return [env['ONTOLOGY_CONFIG'], path.join(cwd, '.cortex', 'ontology.json'), path.join(home, '.cortex', 'ontology.json')].filter((x): x is string => !!x);
}
export function ontologyConfigured(env: NodeJS.ProcessEnv = process.env, cwd?: string, home?: string): boolean {
  return ontologyConfigFiles(env, cwd, home).some((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
}
/** The file ONTOLOGY_CONFIG names (resolved against `cwd`, as the package does) and whether it is there; undefined when the variable is not set. */
export function namedOntologyConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): { path: string; isFile: boolean } | undefined {
  const named = env['ONTOLOGY_CONFIG'];
  if (!named) return undefined;
  const file = path.resolve(cwd, named);
  try { return { path: file, isFile: fs.statSync(file).isFile() }; } catch { return { path: file, isFile: false }; }
}

/**
 * The package's "no data source is connected yet" answer names ITS OWN binary (`nexus-ontology detect|connect …`) — right for the package run by hand,
 * wrong for a person who reached it through the harness (`cortex data`, `cortex ask`, `/data`, `/ask`): they have `cortex ontology …`. Only the
 * `no_data_source` summary is reworded, only the command prefix; the package's own CLI text and the raw `--json` pass-through stay as they are.
 */
export function withHarnessSetupWording(a: DataAnswer): DataAnswer {
  const reword = (t: string): string => t.replace(/\bnexus-ontology (detect|connect|approve|remove|sources|certify|uncertify|proposals|review|learn|replay)\b/g, 'cortex ontology $1');
  // the unreviewed-draft warning names the approve command: same rewording (the user reached it through the harness)
  const warnings = a.warnings?.map((w) => (w.startsWith(UNREVIEWED_PREFIX) || w.startsWith(DRAFT_PREFIX) ? reword(w) : w));
  const out = warnings && a.warnings && warnings.some((w, i) => w !== a.warnings![i]) ? { ...a, warnings } : a;
  if (out.reason !== 'no_data_source' || !out.summary) return out;
  return { ...out, summary: reword(out.summary) };
}

/** Run `nexus-ontology ask …`; never throws. A question starting with `--` is refused: the child's parser has no `--` separator and would drop it as an option. */
export async function askData(req: DataRequest, opts: AskRunOptions = {}): Promise<DataResult> {
  const question = req.question.trim();
  if (!question) return { ok: false, text: opts.usage ?? DATA_USAGE, exitCode: ASK_EXIT_USAGE };
  if (question.startsWith('--')) return { ok: false, text: 'A data question cannot start with "--" (nexus-ontology would read it as an option). Rephrase it.', exitCode: ASK_EXIT_USAGE };
  // The harness never lets the package answer from its built-in synthetic demo (same rule as the in-process server): with no data source connected the
  // user gets "no data source yet" and how to connect one, not invented figures. `nexus-ontology` run by hand keeps its demo.
  const env = { ...(opts.env ?? process.env), ONTOLOGY_NO_DEMO: '1' };
  const r = await runOptionalBinary({ bin: ONTOLOGY_BIN, args: buildOntologyArgs({ ...req, question }), notInstalledText: ONTOLOGY_NOT_INSTALLED }, { ...opts, env });
  const answer = r.timedOut || r.notInstalled ? undefined : parseDataAnswer(r.stdout);
  if (!answer) return { ok: r.ok, text: r.text, exitCode: r.exitCode };
  const dropped = droppedWordsOf(answer);
  return { ok: answer.status === 'ok', text: req.json ? r.stdout : renderDataAnswer(withHarnessSetupWording(answer)), exitCode: r.exitCode, status: answer.status, ...(answer.reason ? { reason: answer.reason } : {}), ...(dropped.length ? { droppedWords: dropped } : {}) };
}

/** `/data <text>` as typed in a TUI: parse the flags + question, then run. Usage / bad flags / not installed all come back as `ok:false` text. */
export function askDataFromText(text: string, opts: AskRunOptions = {}): Promise<DataResult> {
  const parsed = parseDataInput(text);
  if (parsed.error) return Promise.resolve({ ok: false, text: `${parsed.error}\n${opts.usage ?? DATA_USAGE}`, exitCode: ASK_EXIT_USAGE });
  return askData(parsed, opts);
}
