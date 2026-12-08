import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHistoryDocs, historyShard, listNativeStreams, parseHistoryDocName, projectRecord } from '../canonHistory.js';
import { canonFind, parseTerms } from '../canonFind.js';
import { graphRelated, graphTimeline, graphWho, openGraphQuery } from '../canonGraphQuery.js';
import { main } from '../cli.js';

const SID_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SID_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const SID_C = 'cccccccc-3333-4333-8333-cccccccccccc';
const rec = (o: object): string => JSON.stringify(o) + '\n';
const ts = (m: number): string => new Date(Date.UTC(2026, 10, 3, 10, m)).toISOString();

let root: string; let store: string; let out: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'canon-history-'));
  store = join(root, 'store'); out = join(root, 'out');
  const dirA = join(store, 'native', 'harness-x', 'proj-one'); mkdirSync(dirA, { recursive: true });
  writeFileSync(join(dirA, `${SID_A}.jsonl`),
    rec({ type: 'user', timestamp: ts(1), sessionId: SID_A, message: { role: 'user', content: 'How does the zebra scheduler decide which queue to drain first?' } }) +
    rec({ type: 'assistant', timestamp: ts(2), message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'SECRET-THOUGHT', signature: 'SIG-XYZ' }, { type: 'text', text: 'The zebra scheduler drains the oldest queue first.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo TOOLCALL-MARKER' } }] } }) +
    rec({ type: 'user', timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'TOOLRESULT-MARKER' }] } }) +
    rec({ type: 'user', timestamp: ts(4), message: { role: 'user', content: '<system-reminder>machine words</system-reminder>[scheduled poll] wake up and check the mail' } }) +
    rec({ type: 'assistant', timestamp: ts(5), message: { role: 'assistant', content: [{ type: 'text', text: 'REPLY-TO-MACHINE-TURN' }] } }) +
    'this is not json {{{\n' +
    rec({ type: 'user', timestamp: ts(6), isSidechain: true, message: { role: 'user', content: 'sidechain turn that must be ignored entirely' } }) +
    rec({ type: 'user', timestamp: ts(7), message: { role: 'user', content: 'Second question about the zebra scheduler retry budget please.' } }) +
    rec({ type: 'assistant', timestamp: ts(8), message: { role: 'assistant', content: 'Retries are capped at three.' } }));
  // a stream stored as two parts, parts are concatenated in order
  const dirB = join(store, 'native', 'other-harness'); mkdirSync(dirB, { recursive: true });
  const line = rec({ type: 'user', timestamp: ts(10), message: { content: 'Question that spans the part boundary about giraffes and migration.' } });
  writeFileSync(join(dirB, `${SID_B}.jsonl.seg-0002.part-0001`), line);   // parts are cut on line boundaries in a real store
  writeFileSync(join(dirB, `${SID_B}.jsonl.seg-0002.part-0002`), rec({ type: 'assistant', timestamp: ts(11), message: { content: [{ type: 'text', text: 'Giraffes migrate in the spring.' }] } }));
  // things that are not transcripts
  mkdirSync(join(dirA, SID_A, 'subagents'), { recursive: true }); writeFileSync(join(dirA, SID_A, 'subagents', 'agent-1.jsonl'), rec({ type: 'user', timestamp: ts(1), message: { content: 'subagent zebra text that must not be indexed' } }));
  writeFileSync(join(dirA, `${SID_A}.events.jsonl`), rec({ type: 'user', timestamp: ts(1), message: { content: 'events sidecar zebra text' } }));
});
afterEach(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* temp */ } });

const allDocs = (): string[] => { const o: string[] = []; const walk = (d: string): void => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) { if (e.name !== '.state') walk(p); } else if (e.name.endsWith('.md')) o.push(p); } }; if (existsSync(out)) walk(out); return o; };

describe('listNativeStreams / projectRecord', () => {
  it('groups parts into one stream, skips sidecars and subagent dirs, any harness layout', () => {
    const s = listNativeStreams(store);
    expect(s.map((x) => x.session).sort()).toEqual([SID_A, SID_B]);
    const b = s.find((x) => x.session === SID_B)!;
    expect(b.parts.length).toBe(2); expect(b.seg).toBe(2); expect(b.harness).toBe('other-harness'); expect(b.project).toBe('');
    expect(s.find((x) => x.session === SID_A)!.project).toBe('proj-one');
  });
  it('projects only visible text; unknown shapes are null, never a throw', () => {
    expect(projectRecord(null)).toBeNull(); expect(projectRecord('x')).toBeNull(); expect(projectRecord({ type: 'weird' })).toBeNull(); expect(projectRecord({ type: 'user', message: 5 })).toMatchObject({ kind: 'machine' });
    expect(projectRecord({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'x' }] } })).toBeNull();
    expect(projectRecord({ type: 'user', timestamp: ts(1), origin: { kind: 'cron' }, message: { content: 'a scheduled thing' } })).toMatchObject({ kind: 'machine' });
  });
});

describe('buildHistoryDocs', () => {
  it('writes field-projected docs: operator + agent text only, no thinking / tool calls / results / machine turns', async () => {
    const r = await buildHistoryDocs({ store, outDir: out });
    expect(r.streams).toBe(2); expect(r.read).toBe(2); expect(r.docs).toBe(2); expect(r.partial).toBe(false);
    const text = allDocs().map((f) => readFileSync(f, 'utf8')).join('\n');
    expect(text).toContain('zebra scheduler drains the oldest queue first'); expect(text).toContain('Retries are capped at three');
    expect(text).toContain('giraffes and migration'); expect(text).toContain('Giraffes migrate in the spring');
    for (const bad of ['SECRET-THOUGHT', 'SIG-XYZ', 'TOOLCALL-MARKER', 'TOOLRESULT-MARKER', 'REPLY-TO-MACHINE-TURN', 'machine words', 'sidechain', 'subagent zebra', 'events sidecar']) expect(text).not.toContain(bad);
    const f = allDocs().find((x) => x.includes('harness-x'))!;
    const doc = readFileSync(f, 'utf8');
    expect(doc.startsWith('---\nname: canon-history-harness-x-aaaaaaaa-seg0\ndescription: "harness-x session aaaaaaaa on 2026-11-03')).toBe(true);
    expect(doc).toContain('## 10:01 UTC operator'); expect(doc).toContain('## 10:01 UTC agent');
    expect(parseHistoryDocName(f)).toEqual({ date: '2026-11-03', harness: 'harness-x', session8: 'aaaaaaaa' });
    expect(f).toContain(`${historyShard(SID_A)}`);
  });
  it('is idempotent: a second run reads nothing; an appended session is the only one re-read; removed streams take their docs', async () => {
    await buildHistoryDocs({ store, outDir: out });
    const again = await buildHistoryDocs({ store, outDir: out });
    expect(again.read).toBe(0); expect(again.unchanged).toBe(2); expect(again.written).toBe(0);
    appendFileSync(join(store, 'native', 'harness-x', 'proj-one', `${SID_A}.jsonl`), rec({ type: 'user', timestamp: ts(20), message: { content: 'A third question that arrived later on.' } }));
    const grown = await buildHistoryDocs({ store, outDir: out });
    expect(grown.read).toBe(1); expect(grown.written).toBe(1);
    rmSync(join(store, 'native', 'other-harness'), { recursive: true });
    const gone = await buildHistoryDocs({ store, outDir: out });
    expect(gone.removed).toBe(1); expect(allDocs().length).toBe(1);
  });
  it('splits a long session into several docs and stops at its budget (resumes next run)', async () => {
    const f = join(store, 'native', 'harness-x', 'proj-one', `${SID_C}.jsonl`);
    let body = ''; for (let i = 0; i < 450; i++) body += rec({ type: 'user', timestamp: ts(i % 50), message: { content: `question number ${i} about the llama pipeline` } }) + rec({ type: 'assistant', timestamp: ts(i % 50), message: { content: `answer ${i}` } });
    writeFileSync(f, body);
    const r = await buildHistoryDocs({ store, outDir: out, budgetMs: 0 });
    expect(r.partial).toBe(true);
    const full = await buildHistoryDocs({ store, outDir: out });
    expect(full.partial).toBe(false);
    const llama = allDocs().filter((x) => x.includes('cccccccc'));
    expect(llama.length).toBe(3);   // 450 turns, <= 200 per doc
    expect(llama.some((x) => /p2\.md$/.test(x))).toBe(true);
  });
  it('honours maxAgeDays and an absent store (no work, no throw)', async () => {
    const aged = await buildHistoryDocs({ store, outDir: out, maxAgeDays: 1 });
    expect(aged.docs).toBe(0);
    const none = await buildHistoryDocs({ store: join(root, 'nope'), outDir: join(root, 'out2') });
    expect(none.streams).toBe(0); expect(existsSync(join(root, 'out2'))).toBe(false);
  });
  it('a lock held by another builder means nothing is done', async () => {
    mkdirSync(join(out, '.state'), { recursive: true }); writeFileSync(join(out, '.state', 'build.lock'), '1');
    const r = await buildHistoryDocs({ store, outDir: out });
    expect(r.locked).toBe(true); expect(allDocs().length).toBe(0);
  });
});

describe('canonFind', () => {
  it('parses quoted phrases', () => { expect(parseTerms('zebra "retry budget" x')).toEqual(['zebra', 'retry budget']); });
  for (const noRg of [true, false]) {
    it(`ranks newest-first with an operator/agent excerpt (${noRg ? 'node scan' : 'rg when present'})`, async () => {
      const r = await canonFind({ store, terms: 'zebra scheduler', noRg });
      expect(r.hits.length).toBe(3);
      expect(r.hits.every((h) => h.allTerms)).toBe(true);
      expect(r.hits[0]!.ts).toBeGreaterThan(r.hits[1]!.ts);
      expect(r.hits.map((h) => h.role).sort()).toEqual(['agent', 'operator', 'operator']);
      const blob = JSON.stringify(r.hits);
      for (const bad of ['SECRET-THOUGHT', 'TOOLCALL-MARKER', 'TOOLRESULT-MARKER', 'subagent zebra', 'events sidecar']) expect(blob).not.toContain(bad);
      const one = await canonFind({ store, terms: '"retry budget"', noRg, session: 'aaaaaaaa' });
      expect(one.hits.length).toBe(1); expect(one.hits[0]!.session).toBe(SID_A);
      expect((await canonFind({ store, terms: 'giraffes', noRg, session: 'aaaaaaaa' })).hits.length).toBe(0);
      expect((await canonFind({ store, terms: 'giraffes migration', noRg })).hits.length).toBe(1);   // a stream stored as two parts
      expect((await canonFind({ store, terms: 'zebra giraffes', noRg })).hits.length).toBe(0);       // AND
      expect((await canonFind({ store, terms: 'zebra giraffes', noRg, any: true })).hits.length).toBeGreaterThan(2);   // OR
    });
  }
  it('an absent store returns nothing', async () => { expect((await canonFind({ store: join(root, 'nope'), terms: 'zebra' })).hits).toEqual([]); });
});

describe('graph queries (read-only; tree first, git objects second)', () => {
  beforeEach(() => {
    const g1 = { nodes: [], links: [
      { source: 'proj:p1', target: `sess:${SID_A}`, relation: 'contains' },
      { source: `sess:${SID_A}`, target: 'file:src/alpha/engine.ts', relation: 'touched', weight: 3 },
      { source: `sess:${SID_A}`, target: 'file:src/alpha/engine.test.ts', relation: 'touched', weight: 1 },
      { source: `sess:${SID_A}`, target: 'file:README.md', relation: 'touched', weight: 1 },
      { source: `sess:${SID_B}`, target: 'file:src/alpha/engine.ts', relation: 'touched', weight: 1 },
      { source: `sess:${SID_B}`, target: 'file:src/alpha/engine.test.ts', relation: 'touched', weight: 1 },
      { source: `sess:${SID_B}`, target: 'file:docs/engine.md', relation: 'touched', weight: 1 }] };
    mkdirSync(join(store, 'projects', 'p1'), { recursive: true }); writeFileSync(join(store, 'projects', 'p1', 'graph.json'), JSON.stringify(g1));
    // a second graph that exists ONLY in git objects (sparse working tree)
    const g2 = { nodes: [], links: [{ source: `sess:${SID_C}`, target: 'file:src/beta/only-in-git.ts', relation: 'touched', weight: 1 }] };
    mkdirSync(join(store, 'projects', 'p2'), { recursive: true }); writeFileSync(join(store, 'projects', 'p2', 'graph.json'), JSON.stringify(g2));
    const git = (...a: string[]): string => execFileSync('git', ['-C', store, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
    git('init', '-q'); git('add', 'projects'); git('commit', '-q', '-m', 'graphs');
    rmSync(join(store, 'projects', 'p2'), { recursive: true });
  });
  it('who / related / timeline read both sources and never write', async () => {
    process.env.CANON_GRAPH_CACHE_DIR = join(root, 'gcache');   // never the real home cache
    const before = readdirSync(join(store, 'projects')).sort();
    const q = openGraphQuery(store)!;
    expect(q.index.graphs).toEqual({ p1: 'tree', p2: 'git' });
    const w = graphWho(q, 'alpha/engine');
    expect(w.matchedFiles).toBe(2); expect(w.sessions).toBe(2);
    expect(w.rows.find((x) => x.session === SID_A)).toMatchObject({ files: 2, project: 'p1', transcript: true, harness: 'harness-x' });
    expect(w.rows.find((x) => x.session === SID_A)!.first).toBe('2026-11-03');
    expect(graphWho(q, 'only-in-git').sessions).toBe(1);
    const r = graphRelated(q, 'engine.ts');
    expect(r.sessions).toBe(2); expect(r.related.map((x) => x.file)).toContain('src/alpha/engine.test.ts');
    expect(r.related.find((x) => x.file === 'src/alpha/engine.test.ts')!.sessions).toBe(2);
    const t = graphTimeline(q, 'alpha');
    expect(t.sessions).toBe(2); expect(t.months).toEqual({ '2026-11': 2 });
    expect(readdirSync(join(store, 'projects')).sort()).toEqual(before);
    expect(openGraphQuery(join(root, 'nope'))).toBeNull();
  });
  it('a graph read out of git objects is cached by blob id and reused', async () => {
    process.env.CANON_GRAPH_CACHE_DIR = join(root, 'gcache2');
    expect(openGraphQuery(store)!.index.graphs).toEqual({ p1: 'tree', p2: 'git' });
    const cached = readdirSync(join(root, 'gcache2')).filter((f) => f.endsWith('.json'));
    expect(cached.length).toBe(1);                                   // only the git-only graph is cached
    writeFileSync(join(root, 'gcache2', 'deadbeef.json'), '{}');     // a stale blob from an older graph
    const again = openGraphQuery(store)!;
    expect(graphWho(again, 'only-in-git').sessions).toBe(1);
    expect(readdirSync(join(root, 'gcache2')).filter((f) => f.endsWith('.json'))).toEqual(cached);   // reused, stale one pruned
  });
  it('the verbs are reachable on the standalone bin entry and print JSON', async () => {
    const lines: string[] = []; const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
    try {
      expect(await main(['who', 'engine.ts', '--json', '--store', store])).toBe(0);
      expect(JSON.parse(lines.pop()!).sessions).toBe(2);
      expect(await main(['find', 'zebra', 'scheduler', '--json', '-n', '2', '--store', store])).toBe(0);
      expect(JSON.parse(lines.pop()!).length).toBe(2);
      expect(await main(['history-docs', '--out', out, '--store', store, '--json'])).toBe(0);
      expect(JSON.parse(lines.pop()!).docs).toBe(2);
      expect(await main(['who', '--store', store])).toBe(2);
    } finally { spy.mockRestore(); }
  });
});
