/**
 * The AUTOMATIC PROJECT LIBRARY (NEXUS_LIBRARIAN=auto; config/projectLibrary.ts) — pure logic against a FAKE in-process librarian server (an injected caller).
 * No real package, no MCP, no model. Every gate, the preview / add / refresh decisions, the remembered per-directory state, the one-time notices, the
 * CORTEX.md section and the recall slot's search are covered here; the wiring into the orchestrator is in orchestrator/__tests__/projectLibraryWiring.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  projectLibraryAutoGate, runProjectLibraryAuto, readLibraryState, libraryStatePath, libraryStateFor, forgetLibraryDir, libraryDirHash, scopedLibraryCorpora,
  projectLibrarySection, librarySectionText, dataSourceNames, librarySlotSearch, librarySlotTimeoutMs, mcpLibraryCaller, isNexusCortexRepo,
  addedNotice, tooLargeNotice, MIN_DOCUMENTS, TOO_SMALL_RETRY_MS, LibrarySlotGuard, SLOT_PAUSE_PROMPTS, SLOT_MAX_STRIKES, type LibraryCaller, type LibraryToolResult,
} from '../projectLibrary.js';

let tmp: string; let home: string; let proj: string; let env: NodeJS.ProcessEnv;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'projlib-'));
  home = path.join(tmp, 'home'); proj = path.join(tmp, 'project'); fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  env = { HOME: home, CORTEX_HOME: home };
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const ok = (v: unknown): LibraryToolResult => ({ text: typeof v === 'string' ? v : JSON.stringify(v), isError: false });
const err = (text: string): LibraryToolResult => ({ text, isError: true });
interface Fake { call: LibraryCaller; calls: Array<{ tool: string; args: Record<string, unknown> }>; corpora: Array<{ id: string; root?: string; builtin?: boolean; paths?: string[]; inScope?: boolean }>; }
/** A fake nexus-librarian server. `dry` answers corpus_add dry_run, `add` the real add, `refresh` corpus_refresh, `search` corpus_search. */
function fake(o: { corpora?: Fake['corpora']; dry?: LibraryToolResult; add?: LibraryToolResult; refresh?: LibraryToolResult; search?: LibraryToolResult; list?: LibraryToolResult; delayMs?: Record<string, number> } = {}): Fake {
  const f: Fake = { calls: [], corpora: o.corpora ?? [], call: async () => err('unset') };
  f.call = async (tool, args) => {
    f.calls.push({ tool, args });
    const wait = o.delayMs?.[tool]; if (wait) await new Promise((r) => setTimeout(r, wait));
    if (tool === 'corpus_list') return o.list ?? ok([{ id: 'cortex-docs', title: 'nexus-cortex documentation (built-in)', paths: ['/pkg/corpus'], builtin: true }, ...f.corpora.map((c) => ({ title: c.id, paths: c.paths ?? (c.root ? [c.root] : []), ...c }))]);
    if (tool === 'corpus_add' && args.dry_run) return o.dry ?? ok({ files: 12, chunks: 40, bytes: 5000, dryRun: true, id: 'project' });
    if (tool === 'corpus_add') { const r = o.add ?? ok({ id: 'project', files: 12, chunks: 40, bytes: 5000, dryRun: false }); if (!r.isError) f.corpora.push({ id: 'project', root: String(args.path) }); return r; }
    if (tool === 'corpus_refresh') return o.refresh ?? ok({ refreshed: [{ id: args.id, files: 12, chunks: 40 }] });
    if (tool === 'corpus_search') return o.search ?? ok([]);
    return err('unknown tool');
  };
  return f;
}
const run = (f: Fake, extra: Partial<Parameters<typeof runProjectLibraryAuto>[0]> = {}) => runProjectLibraryAuto({ cwd: proj, call: f.call, env, ...extra });

describe('the gate: auto only, a main interactive session only', () => {
  const live = { on: true, using: true };
  const base = { env: {} as NodeJS.ProcessEnv, surface: 'neoncortex', source: 'new', isTTY: true };
  it('auto + main + TUI surface + TTY passes', () => {
    expect(projectLibraryAutoGate({ ...base, resolved: { ...live, mode: 'auto' } })).toEqual({ ok: true });
    expect(projectLibraryAutoGate({ ...base, surface: 'fuzzycortex', resolved: { ...live, mode: 'auto' } })).toEqual({ ok: true });
  });
  it('off / on / not usable never pass (and `on` keeps today\'s behaviour: nothing automatic)', () => {
    expect(projectLibraryAutoGate({ ...base, resolved: { on: false, using: false, mode: 'off' } })).toEqual({ ok: false, reason: 'mode-off' });
    expect(projectLibraryAutoGate({ ...base, resolved: { ...live, mode: 'on' } })).toEqual({ ok: false, reason: 'mode-on' });
    expect(projectLibraryAutoGate({ ...base, resolved: { on: true, using: false, mode: 'auto' } })).toEqual({ ok: false, reason: 'not-using' });
    expect(projectLibraryAutoGate({ ...base, resolved: { ...live } })).toEqual({ ok: false, reason: 'mode-on' });   // a resolved object without a mode reads as plain on
  });
  it('a sub-agent never passes (CORTEX_SUBAGENT=1, CORTEX_AGENT_DEPTH>0, agent mode), whatever else is true', () => {
    for (const e of [{ CORTEX_SUBAGENT: '1' }, { CORTEX_AGENT_DEPTH: '1' }, { CORTEX_AGENT_MODE: 'true' }]) expect(projectLibraryAutoGate({ ...base, env: e, resolved: { ...live, mode: 'auto' } })).toEqual({ ok: false, reason: 'sub-agent' });
  });
  it('headless contexts never pass: no TTY, the server / cli / no surface, a scheduled session', () => {
    const r = { ...live, mode: 'auto' as const };
    expect(projectLibraryAutoGate({ ...base, isTTY: false, resolved: r })).toEqual({ ok: false, reason: 'not-interactive' });
    for (const surface of ['cortexserver', 'cli', 'bench', undefined]) expect(projectLibraryAutoGate({ ...base, surface, resolved: r })).toEqual({ ok: false, reason: 'not-interactive' });
    expect(projectLibraryAutoGate({ ...base, source: 'schedule', resolved: r })).toEqual({ ok: false, reason: 'scheduled' });
    expect(projectLibraryAutoGate({ ...base, surface: undefined, env: { CORTEX_SURFACE: 'neoncortex' }, resolved: r })).toEqual({ ok: true });   // CORTEX_SURFACE is the fallback, like the approval resolver
  });
  it('the real switch resolves off without touching the disk when unset', () => {
    expect(projectLibraryAutoGate({ env: {}, surface: 'neoncortex', isTTY: true })).toEqual({ ok: false, reason: 'mode-off' });
  });
});

describe('runProjectLibraryAuto: preview, then the one real add', () => {
  it('within the caps with enough files: dry run first, then the real add with the WORKING DIRECTORY only; state + one notice', async () => {
    const f = fake();
    const o = await run(f);
    expect(f.calls.map((c) => `${c.tool}${c.args.dry_run ? ':dry' : ''}`)).toEqual(['corpus_list', 'corpus_add:dry', 'corpus_add']);
    const adds = f.calls.filter((c) => c.tool === 'corpus_add');
    for (const a of adds) { expect(Object.keys(a.args).sort()).toEqual(a.args.dry_run ? ['dry_run', 'path'] : ['path']); expect(a.args.path).toBe(fs.realpathSync(proj)); }   // never force / project / everywhere / id / title
    expect(o).toMatchObject({ action: 'added', reason: 'created', files: 12, id: 'project', notice: addedNotice(12, 'project') });
    expect(libraryStateFor(proj, env)).toMatchObject({ state: 'added', id: 'project', counts: { files: 12, chunks: 40, bytes: 5000 } });
    expect(fs.existsSync(libraryStatePath(env))).toBe(true);
    expect(libraryStatePath(env).startsWith(home)).toBe(true);   // under the cortex home, never in the project
    expect(fs.readdirSync(proj)).toEqual([]);                    // nothing written in the project
  });
  it('the notice text', () => {
    expect(addedNotice(212, 'docs')).toBe('Library ready for this folder: 212 documents indexed (docs only, nothing written here). Ask with /ask; remove with: cortex librarian remove docs');
    expect(addedNotice(1, 'x')).toMatch(/: 1 document indexed/);
    expect(tooLargeNotice()).toMatch(/over its size limit.*cortex librarian add <sub-folder>/);
  });
  it('over the cap (dry run says overCap): nothing added, remembered as too-large, the one line says so', async () => {
    const f = fake({ dry: ok({ files: 5001, chunks: 0, bytes: 1, dryRun: true, overCap: '5001+ files (limit 5,000 files or 200 MB of text); a real add needs force' }) });
    const o = await run(f);
    expect(f.calls.some((c) => c.tool === 'corpus_add' && !c.args.dry_run)).toBe(false);
    expect(o).toMatchObject({ action: 'skipped', reason: 'too-large', notice: tooLargeNotice() });
    expect(libraryStateFor(proj, env)?.state).toBe('too-large');
  });
  it('fewer than 3 files: nothing added, remembered as too-small, no notice', async () => {
    const f = fake({ dry: ok({ files: MIN_DOCUMENTS - 1, chunks: 5, bytes: 1, dryRun: true }) });
    const o = await run(f);
    expect(o).toMatchObject({ action: 'skipped', reason: 'too-small' }); expect(o.notice).toBeUndefined();
    expect(f.calls.some((c) => c.tool === 'corpus_add' && !c.args.dry_run)).toBe(false);
    expect(libraryStateFor(proj, env)?.state).toBe('too-small');
    const exactly = fake({ dry: ok({ files: MIN_DOCUMENTS, chunks: 5, bytes: 1, dryRun: true }) });
    expect((await run(exactly, { cwd: fs.mkdtempSync(path.join(tmp, 'p3-')) })).action).toBe('added');   // 3 is enough
  });
  it('the package\'s refusals are respected silently and remembered: home / system / root are never retried, never forced', async () => {
    for (const text of ['Refusing /home/x: that is your home directory itself: too broad and full of private files.', 'Refusing /etc: /etc is a system directory, not documents.', 'Refusing /: that is the filesystem root: far too broad']) {
      const dir = fs.mkdtempSync(path.join(tmp, 'ref-')); const f = fake({ dry: err(text) });
      const o = await run(f, { cwd: dir });
      expect(o).toMatchObject({ action: 'skipped', reason: 'refused-path' }); expect(o.notice).toBeUndefined();
      expect(libraryStateFor(dir, env)?.state).toBe('refused');
      expect(f.calls.every((c) => c.args.force === undefined)).toBe(true);
      const again = fake({ dry: err(text) }); await run(again, { cwd: dir }); expect(again.calls.map((c) => c.tool)).toEqual(['corpus_list']);   // remembered: not even a preview
    }
  });
  it('read-only (LIBRARIAN_READONLY) is respected and NOT remembered; so are other transient errors', async () => {
    const f = fake({ dry: err('The librarian is read-only here (LIBRARIAN_READONLY is set), so it will not add a corpus.') });
    expect(await run(f)).toMatchObject({ action: 'skipped', reason: 'read-only' });
    expect(libraryStateFor(proj, env)).toBeUndefined();
    const g = fake({ dry: err('boom') }); expect(await run(g)).toMatchObject({ action: 'skipped', reason: 'error' }); expect(libraryStateFor(proj, env)).toBeUndefined();
  });
  it('the real add failing with too-large (the numbers changed between preview and add) is remembered like an over-cap preview', async () => {
    const f = fake({ add: err('/x holds 6000 files — over the limit of 5,000 files or 200 MB of text. Nothing was added.') });
    expect(await run(f)).toMatchObject({ action: 'skipped', reason: 'too-large', notice: tooLargeNotice() });
    expect(libraryStateFor(proj, env)?.state).toBe('too-large');
  });
  it('an unreadable list / preview never throws and writes nothing', async () => {
    expect((await run(fake({ list: err('x') }))).reason).toBe('list-failed');
    expect((await run(fake({ list: ok('not json') }))).reason).toBe('list-failed');
    expect((await run(fake({ dry: ok('not json') }))).reason).toBe('preview-unreadable');
    const boom: LibraryCaller = async () => { throw new Error('boom'); };
    expect((await runProjectLibraryAuto({ cwd: proj, call: boom, env })).action).toBe('skipped');
    expect(fs.existsSync(libraryStatePath(env))).toBe(false);
  });
});

describe('remembered state', () => {
  it('a remembered directory is not scanned again: no preview, no add, no notice on later sessions', async () => {
    await run(fake());
    const again = fake({ corpora: [] });   // the corpus is gone (user removed it) -> declined, never re-added
    const o = await run(again);
    expect(o).toMatchObject({ action: 'skipped', reason: 'declined' }); expect(o.notice).toBeUndefined();
    expect(again.calls.map((c) => c.tool)).toEqual(['corpus_list']);
    expect(libraryStateFor(proj, env)).toMatchObject({ state: 'declined', reason: 'removed', id: 'project' });
    const third = fake({ corpora: [] }); expect((await run(third)).reason).toBe('declined'); expect(third.calls.map((c) => c.tool)).toEqual(['corpus_list']);
  });
  it('too-large and refused stay until forgotten; `forget` clears them and automatic mode can try again', async () => {
    const f = fake({ dry: ok({ files: 9999, chunks: 0, bytes: 1, dryRun: true, overCap: 'over' }) }); await run(f);
    const again = fake(); expect((await run(again)).reason).toBe('too-large'); expect(again.calls.length).toBe(1);
    expect(forgetLibraryDir(proj, env)).toBe(true); expect(libraryStateFor(proj, env)).toBeUndefined(); expect(forgetLibraryDir(proj, env)).toBe(false);
    expect((await run(fake())).action).toBe('added');
  });
  it('too-small is looked at again after a week (the folder may have grown)', async () => {
    let now = Date.parse('2026-12-10T12:00:00Z');
    const small = fake({ dry: ok({ files: 1, chunks: 1, bytes: 1, dryRun: true }) }); await run(small, { now: () => now });
    expect((await run(fake(), { now: () => now + 60_000 })).reason).toBe('too-small');
    now += TOO_SMALL_RETRY_MS + 1000;
    expect((await run(fake(), { now: () => now })).action).toBe('added');
  });
  it('keyed by the real path; a corrupt or foreign state file is read as empty and never throws', async () => {
    const link = path.join(tmp, 'link'); fs.symlinkSync(proj, link);
    await run(fake(), { cwd: link });
    expect(Object.keys(readLibraryState(env).dirs)).toEqual([fs.realpathSync(proj)]);
    fs.writeFileSync(libraryStatePath(env), '{ nope'); expect(readLibraryState(env)).toEqual({ version: 1, dirs: {} });
    fs.writeFileSync(libraryStatePath(env), JSON.stringify({ version: 1, dirs: { x: { state: 'bogus', at: 'now' }, y: 7 } })); expect(readLibraryState(env).dirs).toEqual({});
  });
  it('a hashed path carries no path text', () => {
    const h = libraryDirHash(proj); expect(h).toMatch(/^[0-9a-f]{12}$/); expect(h).not.toContain('project');
  });
});

describe('an existing corpus: short-circuit to an incremental refresh', () => {
  it('a corpus whose root contains the directory is refreshed (id only), nothing is previewed or added, no notice', async () => {
    const f = fake({ corpora: [{ id: 'mine', root: path.dirname(proj) }] });   // the parent directory covers the project
    const o = await run(f);
    expect(f.calls.map((c) => `${c.tool}`)).toEqual(['corpus_list', 'corpus_refresh']);
    expect(f.calls[1]!.args).toEqual({ id: 'mine' });
    expect(o).toMatchObject({ action: 'refreshed', reason: 'incremental', files: 12, id: 'mine' }); expect(o.notice).toBeUndefined();
    expect(fs.existsSync(libraryStatePath(env))).toBe(false);   // a corpus we did not add: no state written
  });
  it('the built-in docs and a corpus rooted elsewhere do NOT count as covering', async () => {
    const f = fake({ corpora: [{ id: 'other', root: path.join(tmp, 'elsewhere') }] }); fs.mkdirSync(path.join(tmp, 'elsewhere'));
    expect((await run(f)).action).toBe('added');
  });
  it('refresh failures are recorded as a skip with a reason, never thrown', async () => {
    const root = path.dirname(proj);
    expect(await run(fake({ corpora: [{ id: 'mine', root }], refresh: err('Failed: boom') }))).toMatchObject({ action: 'skipped', reason: 'refresh-error' });
    expect(await run(fake({ corpora: [{ id: 'mine', root }], refresh: err('The librarian is read-only here') }))).toMatchObject({ action: 'skipped', reason: 'refresh-read-only' });
    expect(await run(fake({ corpora: [{ id: 'mine', root }], refresh: ok({ refreshed: [{ id: 'mine', error: 'gone' }] }) }))).toMatchObject({ action: 'skipped', reason: 'refresh-error' });
  });
  it('a refresh that outlives its box is a recorded timeout, not a hang', async () => {
    const f = fake({ corpora: [{ id: 'mine', root: path.dirname(proj) }], delayMs: { corpus_refresh: 300 } });
    const o = await run(f, { refreshTimeoutMs: 30 });
    expect(o).toMatchObject({ action: 'skipped', reason: 'refresh-timeout' });
  });
  it('an auto-added corpus keeps its remembered count current after a refresh', async () => {
    await run(fake());   // added with 12
    const f = fake({ corpora: [{ id: 'project', root: proj }], refresh: ok({ refreshed: [{ id: 'project', files: 30 }] }) });
    expect((await run(f)).files).toBe(30);
    expect(libraryStateFor(proj, env)?.counts.files).toBe(30);
  });
});

describe('the CORTEX.md pointer section', () => {
  const reg = (corpora: unknown[]) => { fs.mkdirSync(path.join(home, '.cortex'), { recursive: true }); fs.writeFileSync(path.join(home, '.cortex', 'corpora.json'), JSON.stringify({ corpora })); };
  const using = { using: true };
  it('exact text: one short section, tool name, /ask, no document content', () => {
    expect(librarySectionText(['docs'], 212)).toBe('## Library\n\nThis project has a searchable document library (`docs`, 212 documents). Use the `nexus-librarian__corpus_search` tool for questions about the project\'s documents; the user can ask with `/ask`.');
    expect(librarySectionText(['docs'])).toContain('(`docs`).');
    expect(librarySectionText(['a', 'b'])).toContain('(`a`, `b`)');
    expect(librarySectionText(['docs'], 1, ['sqlite data/app.db'])).toMatch(/\nData sources found here \(not connected\): sqlite data\/app\.db$/);
  });
  it('present when a corpus is in scope (root contains the directory, a rootless entry, an everywhere entry); the count comes from the remembered add', async () => {
    reg([{ id: 'docs', paths: [proj], root: proj }]);
    expect(projectLibrarySection(proj, { env, resolved: using })).toContain('(`docs`).');
    await run(fake());   // remembers {id:'project', files: 12}: only used when ids match
    reg([{ id: 'project', paths: [proj], root: proj }]);
    expect(projectLibrarySection(proj, { env, resolved: using })).toContain('(`project`, 12 documents)');
    reg([{ id: 'handwritten', paths: ['/somewhere'] }]); expect(projectLibrarySection(proj, { env, resolved: using })).toContain('`handwritten`');
    reg([{ id: 'sops', paths: ['/sops'], root: '/sops', everywhere: true }]); expect(projectLibrarySection(proj, { env, resolved: using })).toContain('`sops`');
  });
  it('ABSENT (null) when no corpus is in scope, the surface is not usable, or there is no registry — so the generated output is untouched', () => {
    expect(projectLibrarySection(proj, { env, resolved: using })).toBeNull();                                   // no registry
    reg([{ id: 'elsewhere', paths: ['/x'], root: path.join(tmp, 'elsewhere') }]); expect(projectLibrarySection(proj, { env, resolved: using })).toBeNull();
    reg([{ id: 'docs', paths: [proj], root: proj }]); expect(projectLibrarySection(proj, { env, resolved: { using: false } })).toBeNull();
    expect(projectLibrarySection(proj, { env: { ...env, NEXUS_LIBRARIAN: '' } })).toBeNull();                   // the real switch: off
  });
  it('dataSourceNames: kind + relative path only, deduped, capped, never anything else', () => {
    const text = JSON.stringify({ candidates: [{ kind: 'sqlite', path: 'data/app.db', secret: 'hunter2' }, { kind: 'connection-variables', path: '.env', names: ['DB_PASSWORD'] }, { kind: 'sqlite', path: 'data/app.db' }, { nope: 1 }], summary: 'x' });
    expect(dataSourceNames(text)).toEqual(['sqlite data/app.db', 'connection-variables .env']);
    expect(dataSourceNames('not json')).toEqual([]);
    expect(dataSourceNames(JSON.stringify({ candidates: Array.from({ length: 9 }, (_, i) => ({ kind: 'sqlite', path: `d${i}.db` })) })).length).toBe(5);
  });
  it('scopedLibraryCorpora: later files win by id, a project registry is read, the built-in id is never returned', () => {
    reg([{ id: 'docs', paths: [proj], root: proj }, { id: 'cortex-docs', paths: ['/pkg'], root: proj }]);
    fs.mkdirSync(path.join(proj, '.cortex')); fs.writeFileSync(path.join(proj, '.cortex', 'corpora.json'), JSON.stringify({ corpora: [{ id: 'mine', paths: ['..'], root: '..' }] }));
    expect(scopedLibraryCorpora(proj, env).map((c) => c.id).sort()).toEqual(['docs', 'mine']);
  });
});

describe('the recall slot search (corpus_list + corpus_search under one box)', () => {
  const row = (o: object = {}) => ({ n: 1, corpus: 'project', file: 'guide/setup.md', heading: 'Install', lines: '12-30', score: 0.03, passage: 'Run npm install then npm run build.', ...o });
  it('asks corpus_search {query, k: 3, cwd, lexical} for an in-scope user corpus and maps the rows (root joins in)', async () => {
    const f = fake({ corpora: [{ id: 'project', root: proj, paths: [proj], inScope: true }], search: ok([row(), row({ file: 'b.md' })]) });
    const r = await librarySlotSearch({ query: 'how do I install', cwd: proj, call: f.call, timeoutMs: 500, nexusRepo: false });
    expect(f.calls.map((c) => c.tool)).toEqual(['corpus_list', 'corpus_search']);
    expect(f.calls[1]!.args).toEqual({ query: 'how do I install', k: 3, cwd: proj, lexical: true });   // words-only: the slot never waits on the semantic leg
    expect(r).toMatchObject({ asked: true, hits: [{ corpus: 'project', file: 'guide/setup.md', heading: 'Install', start: 12, end: 30, root: proj }, { file: 'b.md' }] });
    expect(r.skipped).toBeUndefined();
  });
  it('package 0.1.1 returns { searched, notSearched, hits }: the slot reads the hits from it exactly as from the old bare array', async () => {
    const f = fake({ corpora: [{ id: 'project', root: proj, paths: [proj], inScope: true }], search: ok({ searched: ['project'], notSearched: [], hits: [row()] }) });
    const r = await librarySlotSearch({ query: 'how do I install', cwd: proj, call: f.call, timeoutMs: 500, nexusRepo: false });
    expect(r).toMatchObject({ asked: true, hits: [{ corpus: 'project', file: 'guide/setup.md', start: 12, end: 30 }] }); expect(r.skipped).toBeUndefined();
  });
  it('the built-in cortex-docs corpus is never used: only the built-in in scope -> no search at all; its rows are dropped when mixed', async () => {
    const onlyBuiltin = fake({ corpora: [] });
    expect(await librarySlotSearch({ query: 'q q q', cwd: proj, call: onlyBuiltin.call, nexusRepo: false })).toMatchObject({ hits: [], asked: false, skipped: 'no-corpus' });
    expect(onlyBuiltin.calls.map((c) => c.tool)).toEqual(['corpus_list']);
    const mixed = fake({ corpora: [{ id: 'project', root: proj, paths: [proj] }], search: ok([row({ corpus: 'cortex-docs' }), row()]) });
    expect((await librarySlotSearch({ query: 'q q q', cwd: proj, call: mixed.call, nexusRepo: false })).hits.map((h) => h.corpus)).toEqual(['project']);
  });
  it('...unless the working directory IS the nexus-cortex repo', async () => {
    const f = fake({ corpora: [], search: ok([row({ corpus: 'cortex-docs' })]) });
    const r = await librarySlotSearch({ query: 'q q q', cwd: proj, call: f.call, nexusRepo: true });
    expect(r.hits.map((h) => h.corpus)).toEqual(['cortex-docs']);
    fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'nexus-cortex-monorepo' }));
    expect(isNexusCortexRepo(proj)).toBe(true); expect(isNexusCortexRepo(path.join(tmp, 'home'))).toBe(false);
  });
  it('a corpus not in scope (inScope false) is not asked', async () => {
    const f = fake({ corpora: [{ id: 'far', root: '/far', paths: ['/far'], inScope: false }] });
    expect((await librarySlotSearch({ query: 'q q q', cwd: proj, call: f.call, nexusRepo: false })).skipped).toBe('no-corpus');
  });
  it('failure and timeout: nothing is returned and the reason is recorded (never throws)', async () => {
    const c = [{ id: 'project', root: proj, paths: [proj] }];
    expect((await librarySlotSearch({ query: 'q q q', cwd: proj, call: fake({ corpora: c, search: err('x') }).call, nexusRepo: false })).skipped).toBe('error');
    expect((await librarySlotSearch({ query: 'q q q', cwd: proj, call: fake({ corpora: c, search: ok('not json') }).call, nexusRepo: false })).skipped).toBe('error');
    expect((await librarySlotSearch({ query: 'q q q', cwd: proj, call: fake({ list: err('x') }).call, nexusRepo: false })).skipped).toBe('list-failed');
    const slow = fake({ corpora: c, search: ok([row()]), delayMs: { corpus_search: 400 } });
    const t0 = Date.now(); const r = await librarySlotSearch({ query: 'q q q', cwd: proj, call: slow.call, timeoutMs: 40, nexusRepo: false });
    expect(r).toMatchObject({ hits: [], asked: true, skipped: 'timeout' }); expect(Date.now() - t0).toBeLessThan(300);
    const boom: LibraryCaller = async () => { throw new Error('boom'); };
    expect((await librarySlotSearch({ query: 'q q q', cwd: proj, call: boom, nexusRepo: false })).hits).toEqual([]);
  });
  it('the time box is tunable (CORTEX_RECALL_LIBRARY_TIMEOUT_MS), default 800', () => {
    expect(librarySlotTimeoutMs({})).toBe(800); expect(librarySlotTimeoutMs({ CORTEX_RECALL_LIBRARY_TIMEOUT_MS: '250' })).toBe(250);
    expect(librarySlotTimeoutMs({ CORTEX_RECALL_LIBRARY_TIMEOUT_MS: 'x' })).toBe(800); expect(librarySlotTimeoutMs({ CORTEX_RECALL_LIBRARY_TIMEOUT_MS: '0' })).toBe(800);
  });
});

describe('LibrarySlotGuard (the package search is synchronous: a slow call can only be noticed afterwards)', () => {
  it('a call within the box is no strike; a slow one pauses the next prompts; a second strike disables the slot for the session', () => {
    const g = new LibrarySlotGuard();
    expect(g.allow()).toBeNull(); g.record(100, 800); expect(g.strikes).toBe(0); expect(g.allow()).toBeNull();
    g.record(1200, 800); expect(g.strikes).toBe(1);
    for (let i = 0; i < SLOT_PAUSE_PROMPTS; i++) expect(g.allow()).toBe('slow-pause');
    expect(g.allow()).toBeNull();                       // asked again after the pause
    g.record(5000, 800); expect(g.strikes).toBe(SLOT_MAX_STRIKES);
    for (let i = 0; i < 20; i++) expect(g.allow()).toBe('slow-disabled');
  });
});

describe('mcpLibraryCaller', () => {
  it('maps an MCP result to text + isError, and a thrown error to an error result', async () => {
    const mgr = { callTool: async (s: string, t: string) => (t === 'boom' ? Promise.reject(new Error('down')) : { content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }], isError: t === 'bad' }) };
    const call = mcpLibraryCaller(mgr);
    expect(await call('x', {})).toEqual({ text: 'a\nb', isError: false });
    expect((await call('bad', {})).isError).toBe(true);
    expect(await call('boom', {})).toEqual({ text: 'down', isError: true });
  });
});

describe('parity with the real package (skipped when it is not built here)', () => {
  const pkg = path.resolve(__dirname, '../../../../librarian/dist/index.js');
  const has = fs.existsSync(pkg);
  it.skipIf(!has)('scopedLibraryCorpora agrees with the package\'s describeScope on rooted / rootless / everywhere / elsewhere corpora', async () => {
    const mod = await import(pkg) as { describeScope?: (cwd: string, o: object) => { corpora: Array<{ id: string; inScope: boolean; builtin?: boolean }> } };
    if (!mod.describeScope) return;   // an older build without the setup core
    fs.mkdirSync(path.join(home, '.cortex'), { recursive: true });
    const elsewhere = path.join(tmp, 'elsewhere'); fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(home, '.cortex', 'corpora.json'), JSON.stringify({ builtin: false, corpora: [
      { id: 'here', paths: [proj], root: proj }, { id: 'parent', paths: [tmp], root: tmp }, { id: 'away', paths: [elsewhere], root: elsewhere },
      { id: 'sops', paths: [elsewhere], root: elsewhere, everywhere: true }, { id: 'rootless', paths: [elsewhere] }] }));
    const theirs = mod.describeScope(proj, { env, builtinDir: null }).corpora.filter((c) => c.inScope && !c.builtin).map((c) => c.id).sort();
    expect(scopedLibraryCorpora(proj, env).map((c) => c.id).sort()).toEqual(theirs);
    expect(theirs).toEqual(['here', 'parent', 'rootless', 'sops']);
  });
});
