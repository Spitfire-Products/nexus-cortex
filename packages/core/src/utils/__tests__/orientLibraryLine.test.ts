/**
 * The orient script's `-- library:` / `-- data:` lines (CORTEX_ORIENT_LIBRARY, 2026-12-10) and the matching line of its mechanical CORTEX.md block.
 * Shell-level: the real docs/prompts/orient-scaffold.sh runs under `sh` (dash where that is /bin/sh) in a temp workspace with fake `nexus-librarian` /
 * `nexus-ontology` binaries on a temp PATH that print canned JSON in the SHAPE the real binaries print (captured once from the built packages; the
 * last describe runs the real built binaries through wrappers). The rule under test: with no library / data source in scope, or the binaries absent,
 * slow or unreadable, or the switch off, the output (and the CORTEX.md render) is byte-identical to the script before this change.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../../../', import.meta.url));
const SCRIPT = join(REPO, 'docs', 'prompts', 'orient-scaffold.sh');

// ---- canned output in the shape of the real binaries ----------------------------------------------------------------------------------------------
const scopeJson = (cwd: string, corpora: Array<{ id: string; builtin?: boolean; inScope: boolean; root?: string }>, reason = 'directory') => JSON.stringify({
  cwd, reason,
  corpora: corpora.map((c) => ({ id: c.id, title: c.builtin ? 'nexus-cortex documentation' : c.id, ...(c.root ? { root: c.root } : {}), ...(c.builtin ? { builtin: true } : {}), inScope: c.inScope })),
  message: 'From here, a question searches: x.',
}, null, 2);
const BUILTIN_ONLY = scopeJson('/w', [{ id: 'cortex-docs', builtin: true, inScope: true }], 'builtin');
const sourcesJson = (cwd: string, sources: Array<{ name: string; inScope: boolean; default?: boolean }>, reason: string, source: string | null) => JSON.stringify({
  configFile: sources.length ? '/h/.cortex/ontology.json' : null, demo: false,
  sources: sources.map((s) => ({ name: s.name, kind: 'sqlite', where: '/data/x.db', reviewed: false, default: !!s.default, inScope: s.inScope, root: '/data', addedAt: '2026-12-10T19:14:26.938Z', ontology: '/h/.cortex/ontology/x.draft.json' })),
  scope: { cwd, source, reason }, message: 'm',
}, null, 2);
const NO_SOURCES = sourcesJson('/w', [], 'none', null);

// ---- the sandbox ----
const made: string[] = [];   // every temp dir this file creates, removed (by exact path) when the file is done
const tmp = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); made.push(d); return d; };
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const sysPath = (process.env.PATH ?? '').split(delimiter).filter((d) => d && !existsSync(join(d, 'nexus-librarian')) && !existsSync(join(d, 'nexus-ontology')));
let HEAD_SCRIPT: string | null = null;   // HEAD's orient script, while HEAD predates this feature (then it is the byte-identity baseline)
beforeAll(() => {
  try {
    const s = execFileSync('git', ['show', 'HEAD:./docs/prompts/orient-scaffold.sh'], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (!s.includes('CORTEX_ORIENT_LIBRARY')) HEAD_SCRIPT = s;
  } catch { HEAD_SCRIPT = null; }
});

interface Bin { librarian?: string; ontology?: string }
interface Run { out: string; md: string | null; status: number | null; ms: number; calls: string; ws: string; parent: string }
interface Opts { bin?: Bin; env?: Record<string, string>; script?: string; path?: string[]; files?: Record<string, string>; preDoc?: string; keepParent?: string; noTimeout?: boolean }

/** Run orient once in a fresh workspace `<parent>/proj`. `bin` bodies are the fake binaries' shell (a canned JSON path or a raw script). */
function runOrient(o: Opts = {}): Run {
  const parent = o.keepParent ?? tmp('orient-lib-');
  const ws = join(parent, 'proj'); mkdirSync(ws, { recursive: true });
  const calls = join(parent, 'calls.log');
  const fake = join(parent, 'fakebin'); mkdirSync(fake, { recursive: true });
  const mk = (name: string, body: string) => { const f = join(fake, name); writeFileSync(f, `#!/bin/sh\necho "$0 $* ONTOLOGY_NO_DEMO=\${ONTOLOGY_NO_DEMO:-}" >> '${calls}'\n${body}\n`); chmodSync(f, 0o755); };
  if (o.bin?.librarian !== undefined) mk('nexus-librarian', o.bin.librarian);
  if (o.bin?.ontology !== undefined) mk('nexus-ontology', o.bin.ontology);
  for (const [f, c] of Object.entries(o.files ?? { 'README.md': '# demo\n', 'src/app.py': 'print(1)\n' })) { mkdirSync(join(ws, f.split('/').slice(0, -1).join('/') || '.'), { recursive: true }); writeFileSync(join(ws, f), c); }
  if (o.preDoc !== undefined) { mkdirSync(join(ws, '.cortex'), { recursive: true }); writeFileSync(join(ws, '.cortex', 'CORTEX.md'), o.preDoc); }
  let pathDirs = o.path ?? sysPath;
  if (o.noTimeout) {   // a PATH with the utilities orient needs but NOT `timeout` (the macOS shape): the background-and-kill fallback runs
    const farm = join(parent, 'farm'); mkdirSync(farm, { recursive: true });
    for (const c of ['ls', 'head', 'tail', 'sed', 'awk', 'tr', 'cut', 'cat', 'grep', 'wc', 'find', 'xargs', 'cksum', 'sort', 'mkdir', 'cmp', 'rm', 'diff', 'dirname', 'basename', 'sleep', 'kill', 'id', 'sha1sum', 'env', 'uname', 'date', 'mktemp', 'printf', 'echo', 'sh']) {
      const hit = pathDirs.map((d) => join(d, c)).find((p) => existsSync(p)); if (hit && !existsSync(join(farm, c))) symlinkSync(hit, join(farm, c));
    }
    pathDirs = [farm];
  }
  const env: Record<string, string> = { PATH: [fake, ...pathDirs].join(delimiter), HOME: join(parent, 'home'), LANG: 'C', ...(o.env ?? {}) };
  mkdirSync(env.HOME!, { recursive: true });
  const t0 = Date.now();
  const r = spawnSync('sh', [o.script ?? SCRIPT], { cwd: ws, env, encoding: 'utf8', timeout: 30000 });
  const ms = Date.now() - t0;
  const docPath = env.CORTEX_STATE_DIR ? join(env.CORTEX_STATE_DIR, 'CORTEX.md') : join(ws, '.cortex', 'CORTEX.md');
  return { out: norm(r.stdout, parent), md: existsSync(docPath) ? norm(readFileSync(docPath, 'utf8'), parent) : null, status: r.status, ms, calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '', ws, parent };
}
const norm = (s: string, parent: string): string => s.split(parent).join('<P>');
const lines = (s: string): string[] => s.split('\n');
const libLine = (out: string): string | undefined => lines(out).find((l) => l.startsWith('-- library:'));
const dataLine = (out: string): string | undefined => lines(out).find((l) => l.startsWith('-- data:'));

const LIB_BIN = (id = 'docs', extra: Array<{ id: string; inScope: boolean }> = []) => ({ librarian: `cat <<'JSON'\n${scopeJson('/w', [{ id, inScope: true, root: '/w' }, ...extra, { id: 'cortex-docs', builtin: true, inScope: false }])}\nJSON` });
const DATA_BIN = (sources: Parameters<typeof sourcesJson>[1] = [{ name: 'shop', inScope: true, default: true }], reason = 'directory', source: string | null = 'shop') => ({
  // the fake prints the built-in demo unless orient set ONTOLOGY_NO_DEMO=1, like the real binary
  ontology: `if [ "$ONTOLOGY_NO_DEMO" = 1 ]; then cat <<'JSON'\n${sourcesJson('/w', sources, reason, source)}\nJSON\nelse echo '{"demo":true,"sources":[{"name":"tube-shop-demo","inScope":true,"default":true}],"scope":{"source":"tube-shop-demo","reason":"default"}}'; fi`,
});
const SEARCH_RE = /^-- search:/;

describe('absent / empty ⇒ byte-identical to the script before this change', () => {
  it('(a) no binaries on PATH: output and CORTEX.md equal HEAD\'s script (while HEAD predates the feature)', () => {
    const now = runOrient(); expect(now.status).toBe(0); expect(libLine(now.out)).toBeUndefined(); expect(dataLine(now.out)).toBeUndefined();
    if (HEAD_SCRIPT === null) return;   // HEAD already carries the feature: the structural cases below carry the rule
    const headFile = join(tmp('orient-head-'), 'orient-head.sh'); writeFileSync(headFile, HEAD_SCRIPT);
    const head = runOrient({ script: headFile });
    expect(now.out).toBe(head.out); expect(now.md).toBe(head.md);
  });
  it('(b) binaries present, nothing in scope (built-in docs only, no data source): identical to no binaries, and the binaries were asked', () => {
    const base = runOrient();
    const r = runOrient({ bin: { librarian: `cat <<'JSON'\n${BUILTIN_ONLY}\nJSON`, ...DATA_BIN([], 'none', null) } });
    expect(r.out).toBe(base.out); expect(r.md).toBe(base.md); expect(r.status).toBe(0);
    expect(r.calls).toContain('scope --json'); expect(r.calls).toContain('sources --json');
  });
  it('a user library that does not cover this folder (not in scope) and a data source that is neither in scope nor the default: nothing', () => {
    const base = runOrient();
    const r = runOrient({ bin: { librarian: `cat <<'JSON'\n${scopeJson('/w', [{ id: 'elsewhere', inScope: false, root: '/x' }, { id: 'cortex-docs', builtin: true, inScope: true }], 'builtin')}\nJSON`, ...DATA_BIN([{ name: 'shop', inScope: false }], 'none', null) } });
    expect(r.out).toBe(base.out); expect(r.md).toBe(base.md);
  });
  it('(g) CORTEX_ORIENT_LIBRARY=0 / false / off / no with a library AND a data source present: identical to no binaries, and no binary is even called', () => {
    const base = runOrient();
    for (const v of ['0', 'false', 'off', 'no', 'OFF']) {
      const r = runOrient({ bin: { ...LIB_BIN(), ...DATA_BIN() }, env: { CORTEX_ORIENT_LIBRARY: v, NEXUS_LIBRARIAN: 'on', NEXUS_ONTOLOGY: 'on' } });
      expect(r.out, v).toBe(base.out); expect(r.md, v).toBe(base.md); expect(r.calls, v).toBe('');
    }
  });
  it('a binary that fails, prints garbage or prints nothing: no line, exit 0', () => {
    const base = runOrient();
    for (const body of ['exit 1', 'echo "not json at all"', 'echo "{}"', ':']) {
      const r = runOrient({ bin: { librarian: body, ontology: body } });
      expect(r.out, body).toBe(base.out); expect(r.status, body).toBe(0);
    }
  });
});

describe('a library in scope', () => {
  it('(c) surface off: ONE line, the FIRST line of the output (before the workspace map), the CLI form only', () => {
    const base = runOrient(); const r = runOrient({ bin: LIB_BIN('proj-docs') });
    expect(libLine(r.out)).toBe('-- library: this folder has a searchable document library ("proj-docs"). Ask it before grepping docs: `nexus-librarian ask "<question>"` (cited passages).');
    expect(r.out).not.toMatch(/corpus_search|corpus_answer|callable directly/);
    // the only difference from the plain output is that one line
    expect(lines(r.out).filter((l) => l !== libLine(r.out)).join('\n')).toBe(base.out);
    const ls = lines(r.out); const i = ls.findIndex((l) => l.startsWith('-- library:'));
    expect(i).toBe(0);   // FIRST line of the orient output: before the workspace map, so `| head -50` and the planner's first ~2000 chars always carry it
    expect(r.out.indexOf('-- library:')).toBe(0);
    expect(ls.findIndex((l) => l.startsWith('-- tooling:'))).toBeGreaterThan(i);   // the environment lines follow it
  });
  it('(d) surface on (on or auto, any case / spaces) adds the tools clause; any other value does not', () => {
    const clause = '(cited passages); after your first tool call the tools nexus-librarian__corpus_search / nexus-librarian__corpus_answer are callable directly.';
    for (const v of ['on', 'auto', 'ON', ' Auto ']) expect(libLine(runOrient({ bin: LIB_BIN(), env: { NEXUS_LIBRARIAN: v } }).out), v).toMatch(new RegExp(clause.replace(/[()/.]/g, '\\$&') + '$'));
    for (const v of ['', 'off', '1', 'true', 'onn']) expect(libLine(runOrient({ bin: LIB_BIN(), env: { NEXUS_LIBRARIAN: v } }).out), v).not.toMatch(/callable directly/);
  });
  it('several libraries: all named (at most 3), plural wording; ids are sanitised to a safe character set', () => {
    const r = runOrient({ bin: LIB_BIN('a-docs', [{ id: 'b.sop', inScope: true }, { id: 'c_x', inScope: true }, { id: 'd', inScope: true }, { id: 'weird"`$(id)', inScope: true }]) });
    expect(libLine(r.out)).toBe('-- library: this folder has searchable document libraries ("a-docs", "b.sop", "c_x"). Ask them before grepping docs: `nexus-librarian ask "<question>"` (cited passages).');
    const s = runOrient({ bin: LIB_BIN('wei"rd`$id') });
    expect(libLine(s.out)).toContain('("wei")');   // the id is cut at its first quote, then reduced to [A-Za-z0-9._-]
  });
  it('the mechanical CORTEX.md gains ONE short `## Library` line inside its markers (no tool clause, no path); with the fact absent it is what it was', () => {
    const base = runOrient(); const r = runOrient({ bin: LIB_BIN('proj-docs'), env: { NEXUS_LIBRARIAN: 'on' } });
    expect(r.md).toContain('<!-- orient:auto:begin -->'); expect(r.md).toContain('\n## Library\n- A searchable document library covers this folder ("proj-docs"): ask it with `nexus-librarian ask "<question>"` before grepping documents (cited passages).\n<!-- orient:auto:end -->');
    expect(r.md).not.toMatch(/corpus_search|callable|\/tmp|<P>/);
    expect(r.md!.replace(/\n## Library\n- [^\n]*\n/, '')).toBe(base.md);     // removing that section gives the old render back
    const begin = r.md!.indexOf('orient:auto:begin'), end = r.md!.indexOf('orient:auto:end'), lib = r.md!.indexOf('## Library');
    expect(lib).toBeGreaterThan(begin); expect(lib).toBeLessThan(end);
  });
});

describe('a data source in scope', () => {
  it('(f) in scope: ONE `-- data:` line, the CLI form; the built-in demo never counts (the binary is asked with ONTOLOGY_NO_DEMO=1)', () => {
    const r = runOrient({ bin: DATA_BIN() });
    expect(dataLine(r.out)).toBe('-- data: connected data source "shop": ask in plain language with `nexus-ontology ask "<question>"`.');
    expect(r.calls).toContain('ONTOLOGY_NO_DEMO=1'); expect(r.out).not.toMatch(/tube-shop-demo/);
    expect(runOrient({ bin: { ontology: 'echo "{\\"demo\\":true}"' } }).out).not.toContain('-- data:');
  });
  it('the configured default source counts too (reason "default", not in scope by folder); NEXUS_ONTOLOGY=on adds the data_query clause', () => {
    const r = runOrient({ bin: DATA_BIN([{ name: 'shop', inScope: false, default: true }], 'default', 'shop'), env: { NEXUS_ONTOLOGY: 'on' } });
    expect(dataLine(r.out)).toBe('-- data: connected data source "shop": ask in plain language with `nexus-ontology ask "<question>"`; after your first tool call nexus-ontology__data_query is callable directly.');
    expect(dataLine(runOrient({ bin: DATA_BIN(), env: { NEXUS_ONTOLOGY: 'auto' } }).out)).not.toMatch(/callable directly/);   // ontology: only `on`
  });
  it('library + data: both lines, library first; CORTEX.md carries both facts; the lines are adjacent', () => {
    const r = runOrient({ bin: { ...LIB_BIN(), ...DATA_BIN() } }); const ls = lines(r.out);
    const a = ls.findIndex((l) => l.startsWith('-- library:')), b = ls.findIndex((l) => l.startsWith('-- data:'));
    expect(a).toBe(0); expect(b).toBe(1);   // the two lines open the output
    expect(r.md).toContain('## Library\n- A searchable'); expect(r.md).toContain('\n## Data\n- Connected data source ("shop"): ask in plain language with `nexus-ontology ask "<question>"`.\n<!-- orient:auto:end -->');
  });
  it('several sources: plural wording', () => {
    const r = runOrient({ bin: DATA_BIN([{ name: 'shop', inScope: true, default: true }, { name: 'crm', inScope: true }]) });
    expect(dataLine(r.out)).toContain('connected data sources "shop", "crm":');
  });
});

describe('(h) a hanging binary never holds orient', () => {
  it('both binaries hang: orient finishes inside the 2 s limits, exits 0, prints no line, output equals the plain output', () => {
    const base = runOrient();
    const r = runOrient({ bin: { librarian: 'exec sleep 30', ontology: 'exec sleep 30' } });
    expect(r.status).toBe(0); expect(r.out).toBe(base.out); expect(r.ms).toBeLessThan(7000);
  }, 20000);
  it('a hanging binary that spawned a child holding the pipe open is killed with its process group (timeout path)', () => {
    const r = runOrient({ bin: { librarian: 'sleep 30 & wait' } });
    expect(r.status).toBe(0); expect(libLine(r.out)).toBeUndefined(); expect(r.ms).toBeLessThan(7000);
  }, 20000);
  it('without `timeout` on PATH the background-and-kill fallback gives the same limit, and the same line when the binary is quick', () => {
    const hang = runOrient({ noTimeout: true, bin: { librarian: 'exec sleep 30' } });
    expect(hang.status).toBe(0); expect(libLine(hang.out)).toBeUndefined(); expect(hang.ms).toBeLessThan(7000);
    const ok = runOrient({ noTimeout: true, bin: LIB_BIN('docs') });
    expect(libLine(ok.out)).toContain('("docs")');
  }, 20000);
  it('a quick binary adds well under a second to orient', () => {
    expect(runOrient({ bin: { ...LIB_BIN(), ...DATA_BIN() } }).ms).toBeLessThan(2500);
  });
});

describe('(i) the CORTEX.md render rules still hold', () => {
  it('regenerates identically: a second orient says "(CORTEX.md current)" with the fact in the block', () => {
    const first = runOrient({ bin: LIB_BIN() });
    const second = runOrient({ bin: LIB_BIN(), keepParent: first.parent, files: {} });
    expect(second.out).toContain('(CORTEX.md current)'); expect(second.md).toBe(first.md);
  });
  it('a library registered AFTER the doc was rendered: the block drifts, the new block is STAGED (.next + .diff), the live doc is not rewritten, one informational line', () => {
    const first = runOrient();
    const second = runOrient({ bin: LIB_BIN('docs'), keepParent: first.parent, files: {} });
    expect(second.out).toContain('(doctrine refresh staged for curation: machine sections drifted)');
    expect(second.md).toBe(first.md);
    const next = readFileSync(join(second.ws, '.cortex', 'CORTEX.md.next'), 'utf8'); expect(next).toContain('## Library\n- A searchable document library covers this folder ("docs")');
    expect(readFileSync(join(second.ws, '.cortex', 'CORTEX.md.diff'), 'utf8')).toContain('+## Library');
  });
  it('a hand-written CORTEX.md (no markers) is never touched or staged, library or not', () => {
    const hand = '# My notes\n\nhand written\n';
    const r = runOrient({ bin: LIB_BIN(), preDoc: hand });
    expect(r.md).toBe(hand); expect(existsSync(join(r.ws, '.cortex', 'CORTEX.md.next'))).toBe(false);
  });
  it('CORTEX_WORKSPACE_CLEAN=1: the render (with the fact) goes to the state dir, the workspace gains no .cortex', () => {
    const parent = tmp('orient-lib-'); const state = join(parent, 'state');
    const r = runOrient({ keepParent: parent, bin: LIB_BIN('docs'), env: { CORTEX_WORKSPACE_CLEAN: '1', CORTEX_STATE_DIR: state } });
    expect(r.md).toContain('## Library\n- A searchable document library covers this folder ("docs")');
    expect(existsSync(join(r.ws, '.cortex'))).toBe(false); expect(readdirSync(state)).toContain('CORTEX.md');
    const none = runOrient({ env: { CORTEX_WORKSPACE_CLEAN: '1', CORTEX_STATE_DIR: join(tmp('orient-lib-st-'), 's') } });
    expect(none.md).not.toContain('## Library');
  });
});

// The real built binaries, through wrappers (the shape the fakes above mimic). Skipped when the packages are not built in this checkout.
const LIB_CLI = join(REPO, 'packages', 'librarian', 'dist', 'cli.js'), ONT_CLI = join(REPO, 'packages', 'ontology', 'dist', 'cli.js');
describe.skipIf(!existsSync(LIB_CLI) || !existsSync(ONT_CLI))('real built binaries (wrappers)', () => {
  const home = tmp('orient-real-home-'); const elsewhere = tmp('orient-real-else-');
  const reg = (parent: string) => {
    mkdirSync(join(home, '.cortex'), { recursive: true });
    // a library rooted at the workspace, one `everywhere` library rooted elsewhere, and a data source rooted at the workspace (config files exactly as `add` / `connect` write them)
    writeFileSync(join(home, '.cortex', 'corpora.json'), JSON.stringify({ corpora: [
      { id: 'proj-docs', title: 'proj-docs', paths: [join(parent, 'proj')], root: join(parent, 'proj'), extensions: ['.md'], exclude: ['.git'] },
      { id: 'company-sops', title: 'sops', paths: [elsewhere], root: elsewhere, everywhere: true, extensions: ['.md'], exclude: [] },
    ] }));
    writeFileSync(join(home, '.cortex', 'ontology.json'), JSON.stringify({ sources: { shop: { source: { type: 'sqlite', path: join(parent, 'shop.db') }, ontology: join(home, '.cortex', 'ontology', 'shop.draft.json'), reviewed: false, addedAt: '2026-12-10T00:00:00.000Z', root: join(parent, 'proj') } }, default: 'shop' }));
  };
  const wrappers = (parent: string): Bin => ({ librarian: `exec node '${LIB_CLI}' "$@"`, ontology: `exec node '${ONT_CLI}' "$@"` });
  it('library rooted at the folder + data source rooted at the folder: both lines; the demo is off; the real parse matches the fakes', () => {
    const parent = tmp('orient-real-'); reg(parent);
    const r = runOrient({ keepParent: parent, bin: wrappers(parent), env: { HOME: home, CORTEX_HOME: home } });
    expect(libLine(r.out)).toBe('-- library: this folder has searchable document libraries ("proj-docs", "company-sops"). Ask them before grepping docs: `nexus-librarian ask "<question>"` (cited passages).');
    expect(dataLine(r.out)).toBe('-- data: connected data source "shop": ask in plain language with `nexus-ontology ask "<question>"`.');
    expect(r.status).toBe(0);
  }, 30000);
  it('(e) an `everywhere` library covers a folder it is not rooted in; a data source rooted elsewhere is named only as the default', () => {
    const parent = tmp('orient-real-'); reg(parent);
    const other = tmp('orient-real-other-');
    // run in a workspace that is NOT under the registered roots: only the `everywhere` library applies
    const r = runOrient({ keepParent: other, bin: wrappers(other), env: { HOME: home, CORTEX_HOME: home } });
    expect(libLine(r.out)).toBe('-- library: this folder has a searchable document library ("company-sops"). Ask it before grepping docs: `nexus-librarian ask "<question>"` (cited passages).');
    expect(dataLine(r.out)).toBe('-- data: connected data source "shop": ask in plain language with `nexus-ontology ask "<question>"`.');   // reason "default"
  }, 30000);
  it('no registry at all: the built-in docs never count, no demo, nothing printed (byte-identical to no binaries)', () => {
    const emptyHome = tmp('orient-real-empty-');
    const base = runOrient(); const parent = tmp('orient-real-');
    const r = runOrient({ keepParent: parent, bin: wrappers(parent), env: { HOME: emptyHome, CORTEX_HOME: emptyHome } });
    expect(r.out.split(parent).join('<P>')).toBe(base.out); expect(r.md).toBe(base.md);
  }, 30000);
});
