/**
 * NEXUS_LIBRARIAN=auto wired into the orchestrator (startProjectLibrary / recallLibrarySlot / dataSourcesForInit / notices), driven through the prototype with a fake
 * `self` — no model, no real MCP: a fake in-process librarian server answers through `mcpManager.callTool`, the same call path the tool loop uses.
 * DARK: unset / on / a sub-agent / a headless context ⇒ no MCP call, no state file, no event, no notice.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const state = vi.hoisted(() => ({ lib: { on: false, using: false, mode: 'off' } as { on: boolean; using: boolean; mode: string }, onto: { on: false, using: false } as { on: boolean; using: boolean } }));
vi.mock('../../config/localLibrarian.js', async (orig) => ({ ...(await orig<object>()), resolveLibrarian: () => state.lib }));
vi.mock('../../config/localOntology.js', async (orig) => ({ ...(await orig<object>()), resolveOntology: () => state.onto }));

import { CortexOrchestrator } from '../CortexOrchestrator.js';
import { libraryStatePath, libraryDirHash } from '../../config/projectLibrary.js';

const proto = CortexOrchestrator.prototype as any;
let tmp: string; let proj: string; let home: string;
const keep: Record<string, string | undefined> = {};
const ENVS = ['HOME', 'CORTEX_HOME', 'NEXUS_LIBRARIAN', 'CORTEX_SUBAGENT', 'CORTEX_AGENT_DEPTH', 'CORTEX_AGENT_MODE', 'CORTEX_SURFACE', 'CORTEX_RECALL_LIBRARY_TIMEOUT_MS'];
let ttyIn: PropertyDescriptor | undefined; let ttyOut: PropertyDescriptor | undefined;
const setTTY = (v: boolean) => { Object.defineProperty(process.stdin, 'isTTY', { value: v, configurable: true }); Object.defineProperty(process.stdout, 'isTTY', { value: v, configurable: true }); };

interface Calls { server: string; tool: string; args: Record<string, unknown> }
function fakeSelf(o: { connected?: string[]; surface?: string; ontologyText?: string; corpora?: Array<{ id: string; root: string }>; dry?: object } = {}) {
  const calls: Calls[] = []; const events: any[] = []; const notices: string[] = [];
  const corpora = o.corpora ?? [];
  const mcpManager = {
    isServerConnected: (n: string) => (o.connected ?? ['nexus-librarian']).includes(n),
    callTool: async (server: string, tool: string, args: Record<string, unknown>) => {
      calls.push({ server, tool, args });
      const text = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });
      if (server === 'nexus-ontology') return text({ candidates: [{ kind: 'sqlite', path: 'data/app.db' }] });
      if (tool === 'corpus_list') return text([{ id: 'cortex-docs', builtin: true, paths: ['/pkg'] }, ...corpora.map((c) => ({ ...c, paths: [c.root], inScope: true }))]);
      if (tool === 'corpus_add' && args.dry_run) return text(o.dry ?? { files: 8, chunks: 30, bytes: 900, dryRun: true });
      if (tool === 'corpus_add') { corpora.push({ id: 'project', root: String(args.path) }); return text({ id: 'project', files: 8, chunks: 30, bytes: 900, dryRun: false }); }
      if (tool === 'corpus_refresh') return text({ refreshed: [{ id: args.id, files: 8 }] });
      return text([]);
    },
  };
  const self: any = {
    config: { surface: o.surface ?? 'neoncortex', projectPath: proj }, currentSessionId: 'sess-1', mcpManager, noticeCallback: undefined, pendingNotices: [],
    getDecisionStore: () => ({ recordEvent: async (e: unknown) => { events.push(e); } }),
  };
  for (const m of ['libraryCaller', 'emitUserNotice', 'setNoticeCallback', 'recallLibrarySlot', 'dataSourcesForInit', 'startProjectLibrary']) self[m] = proto[m].bind(self);
  return { self, calls, events, notices, corpora };
}
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'libwire-')); proj = path.join(tmp, 'project'); home = path.join(tmp, 'home'); fs.mkdirSync(proj); fs.mkdirSync(home);
  for (const k of ENVS) keep[k] = process.env[k]; for (const k of ENVS) delete process.env[k];
  process.env.HOME = home; process.env.CORTEX_HOME = home;
  ttyIn = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'); ttyOut = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'); setTTY(true);
  state.lib = { on: false, using: false, mode: 'off' }; state.onto = { on: false, using: false };
});
afterEach(() => {
  for (const k of ENVS) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
  if (ttyIn) Object.defineProperty(process.stdin, 'isTTY', ttyIn); else delete (process.stdin as any).isTTY; if (ttyOut) Object.defineProperty(process.stdout, 'isTTY', ttyOut); else delete (process.stdout as any).isTTY;
  fs.rmSync(tmp, { recursive: true, force: true });
});
const settle = () => new Promise((r) => setTimeout(r, 60));
const auto = () => { process.env.NEXUS_LIBRARIAN = 'auto'; state.lib = { on: true, using: true, mode: 'auto' }; };

describe('DARK: nothing runs outside auto + a main interactive session', () => {
  const nothing = async (f: ReturnType<typeof fakeSelf>) => {
    f.self.startProjectLibrary(proj, 'new'); await settle();
    expect(f.calls).toEqual([]); expect(f.events).toEqual([]); expect(f.self.pendingNotices).toEqual([]); expect(fs.existsSync(libraryStatePath())).toBe(false);
  };
  it('switch unset ⇒ no MCP call, no state file, no event, no notice', async () => { await nothing(fakeSelf()); });
  it('switch `on` (today\'s behaviour) ⇒ the same nothing', async () => { process.env.NEXUS_LIBRARIAN = 'on'; state.lib = { on: true, using: true, mode: 'on' }; await nothing(fakeSelf()); });
  it('auto but a SUB-AGENT (CORTEX_SUBAGENT=1 / depth > 0) ⇒ nothing', async () => {
    auto(); process.env.CORTEX_SUBAGENT = '1'; await nothing(fakeSelf());
    delete process.env.CORTEX_SUBAGENT; process.env.CORTEX_AGENT_DEPTH = '1'; await nothing(fakeSelf());
  });
  it('auto but headless: the server / cli surface, no surface, no TTY ⇒ nothing', async () => {
    auto(); await nothing(fakeSelf({ surface: 'cortexserver' })); await nothing(fakeSelf({ surface: 'cli' }));
    const none = fakeSelf(); none.self.config.surface = undefined; await nothing(none);
    setTTY(false); await nothing(fakeSelf());
  });
  it('auto but the librarian server is not connected (package missing / connect failed) ⇒ nothing', async () => { auto(); await nothing(fakeSelf({ connected: [] })); });
  it('a scheduled session ⇒ nothing', async () => { auto(); const f = fakeSelf(); f.self.startProjectLibrary(proj, 'schedule'); await settle(); expect(f.calls).toEqual([]); });
  it('the recall slot does not exist unless auto + connected; data detection is off with the ontology off', async () => {
    expect(fakeSelf().self.recallLibrarySlot()).toBeUndefined();
    process.env.NEXUS_LIBRARIAN = 'on'; expect(fakeSelf().self.recallLibrarySlot()).toBeUndefined();
    auto(); expect(fakeSelf({ connected: [] }).self.recallLibrarySlot()).toBeUndefined(); expect(typeof fakeSelf().self.recallLibrarySlot()).toBe('function');
    const f = fakeSelf(); expect(await f.self.dataSourcesForInit(proj, {})).toEqual([]); expect(f.calls).toEqual([]);
  });
});

describe('auto + main + interactive: the background build', () => {
  it('first contact: list, dry run, add (working directory only), one event, one notice, state remembered; the first prompt does not wait for it', async () => {
    auto(); const f = fakeSelf(); const got: string[] = []; f.self.setNoticeCallback((t: string) => got.push(t));
    const ret = f.self.startProjectLibrary(proj, 'new'); expect(ret).toBeUndefined();   // fire-and-forget: nothing to await
    await vi.waitFor(() => expect(f.events.length).toBe(1));
    expect(f.calls.map((c) => `${c.server}:${c.tool}${c.args.dry_run ? ':dry' : ''}`)).toEqual(['nexus-librarian:corpus_list', 'nexus-librarian:corpus_add:dry', 'nexus-librarian:corpus_add']);
    for (const c of f.calls.filter((x) => x.tool === 'corpus_add')) expect(c.args.path).toBe(fs.realpathSync(proj));
    expect(f.calls.some((c) => 'force' in c.args || 'project' in c.args || 'everywhere' in c.args)).toBe(false);
    expect(got).toEqual(['Library ready for this folder: 8 documents indexed (docs only, nothing written here). Ask with /ask; remove with: cortex librarian remove project']);
    const e = f.events[0]; expect(e.kind).toBe('library_auto'); expect(e.sessionId).toBe('sess-1');
    expect(Object.keys(e.detail).sort()).toEqual(['action', 'dir_hash', 'files', 'ms', 'reason']);
    expect(e.detail).toMatchObject({ action: 'added', reason: 'created', files: 8, dir_hash: libraryDirHash(proj) });
    const text = JSON.stringify(e); for (const leak of [proj, tmp, 'project', 'libwire']) expect(text).not.toContain(leak);   // no path text
    expect(JSON.parse(fs.readFileSync(libraryStatePath(), 'utf8')).dirs[fs.realpathSync(proj)]).toMatchObject({ state: 'added', id: 'project' });
    expect(fs.readdirSync(proj)).toEqual([]);
  });
  it('the next session: the corpus exists -> an incremental refresh event, and NO notice', async () => {
    auto(); const f = fakeSelf(); const got: string[] = []; f.self.setNoticeCallback((t: string) => got.push(t));
    f.self.startProjectLibrary(proj, 'new'); await vi.waitFor(() => expect(f.events.length).toBe(1));
    const g = fakeSelf({ corpora: f.corpora }); g.self.setNoticeCallback((t: string) => got.push(t));
    g.self.startProjectLibrary(proj, 'resume'); await vi.waitFor(() => expect(g.events.length).toBe(1));
    expect(g.calls.map((c) => c.tool)).toEqual(['corpus_list', 'corpus_refresh']);
    expect(g.events[0].detail).toMatchObject({ action: 'refreshed', reason: 'incremental', files: 8 });
    expect(got.length).toBe(1);
  });
  it('a notice that arrives before any display is attached waits, and is delivered once when one is set', async () => {
    auto(); const f = fakeSelf(); f.self.startProjectLibrary(proj, 'new'); await vi.waitFor(() => expect(f.events.length).toBe(1));
    expect(f.self.pendingNotices.length).toBe(1);
    const got: string[] = []; f.self.setNoticeCallback((t: string) => got.push(t)); expect(got.length).toBe(1); expect(f.self.pendingNotices).toEqual([]);
    f.self.setNoticeCallback(() => { throw new Error('display broke'); }); f.self.emitUserNotice('x');   // a failing display never throws into the session
  });
  it('over the cap: the one line says so, nothing added; the next session says nothing', async () => {
    auto(); const f = fakeSelf({ dry: { files: 9000, chunks: 0, bytes: 1, dryRun: true, overCap: 'over' } }); const got: string[] = []; f.self.setNoticeCallback((t: string) => got.push(t));
    f.self.startProjectLibrary(proj, 'new'); await vi.waitFor(() => expect(f.events.length).toBe(1));
    expect(got.length).toBe(1); expect(got[0]).toMatch(/cortex librarian add <sub-folder>/); expect(f.calls.some((c) => c.tool === 'corpus_add' && !c.args.dry_run)).toBe(false);
    const g = fakeSelf({ dry: { files: 9000, overCap: 'over' } }); g.self.setNoticeCallback((t: string) => got.push(t)); g.self.startProjectLibrary(proj, 'new'); await vi.waitFor(() => expect(g.events.length).toBe(1));
    expect(got.length).toBe(1); expect(g.events[0].detail).toMatchObject({ action: 'skipped', reason: 'too-large' }); expect(g.calls.map((c) => c.tool)).toEqual(['corpus_list']);
  });
  it('a store that cannot record (decision recording off) still builds and notifies; nothing throws', async () => {
    auto(); const f = fakeSelf(); f.self.getDecisionStore = () => undefined; const got: string[] = []; f.self.setNoticeCallback((t: string) => got.push(t));
    f.self.startProjectLibrary(proj, 'new'); await vi.waitFor(() => expect(got.length).toBe(1));
  });
});

describe('the recall slot guard on the orchestrator', () => {
  it('a slot call slower than the time box pauses the slot for 3 prompts (no MCP call), a second one switches it off for the session', async () => {
    auto(); process.env.CORTEX_RECALL_LIBRARY_TIMEOUT_MS = '20';
    const f = fakeSelf({ corpora: [{ id: 'project', root: proj }] });
    const slow = f.self.mcpManager.callTool; let delay = 60;
    f.self.mcpManager.callTool = async (...a: any[]) => { const t = Date.now(); while (Date.now() - t < delay) { /* a synchronous package search blocks like this */ } return slow(...a); };
    const slot = f.self.recallLibrarySlot();
    const first = await slot('refund policy for invoices'); expect(first.skipped).not.toBe('slow-pause');   // the first (cold) call runs
    const before = f.calls.length;
    for (let i = 0; i < 3; i++) expect((await slot('refund policy for invoices')).skipped).toBe('slow-pause');
    expect(f.calls.length).toBe(before);                         // paused prompts never reach the server
    await slot('refund policy for invoices');                    // asked again, slow again: the second strike
    for (let i = 0; i < 5; i++) expect((await slot('refund policy for invoices')).skipped).toBe('slow-disabled');
  });
  it('fast calls never strike', async () => {
    auto(); const f = fakeSelf({ corpora: [{ id: 'project', root: proj }] }); const slot = f.self.recallLibrarySlot();
    for (let i = 0; i < 6; i++) expect(String((await slot('refund policy for invoices')).skipped ?? '')).not.toMatch(/slow/);
  });
});

describe('the CORTEX.md data-sources line (ontology surface)', () => {
  it('only with the ontology on+connected AND a library in scope: data_detect {dir}, names only', async () => {
    state.onto = { on: true, using: true };
    const reg = (c: unknown[]) => { fs.mkdirSync(path.join(home, '.cortex'), { recursive: true }); fs.writeFileSync(path.join(home, '.cortex', 'corpora.json'), JSON.stringify({ corpora: c })); };
    state.lib = { on: true, using: true, mode: 'on' };
    const none = fakeSelf({ connected: ['nexus-librarian', 'nexus-ontology'] }); expect(await none.self.dataSourcesForInit(proj, {})).toEqual([]); expect(none.calls).toEqual([]);   // no library in scope: nothing asked
    reg([{ id: 'docs', paths: [proj], root: proj }]);
    const f = fakeSelf({ connected: ['nexus-librarian', 'nexus-ontology'] });
    expect(await f.self.dataSourcesForInit(proj, {})).toEqual(['sqlite data/app.db']); expect(f.calls).toEqual([{ server: 'nexus-ontology', tool: 'data_detect', args: { dir: proj } }]);
    expect(await f.self.dataSourcesForInit(proj, { scope: 'global' })).toEqual([]);
    const off = fakeSelf({ connected: ['nexus-librarian'] }); expect(await off.self.dataSourcesForInit(proj, {})).toEqual([]);   // ontology server not connected
  });
});
