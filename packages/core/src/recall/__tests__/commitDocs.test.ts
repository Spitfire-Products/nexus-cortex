/**
 * Git commit messages as a recall corpus (CORTEX_RECALL_COMMITS, dark) — the builder. NO real git: every test injects `runGit`.
 * Invariants (docs/RECALL_STANDING_RULES_SPEC.md §6): off ⇒ no git call and no file touched; weekly docs, newest first, shard by week; bodies/files capped;
 * secrets scrubbed; incremental `<last>..HEAD` rewrites only the affected weeks; the state file round-trips; single-flight; hard time cap; numbers-only result.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildCommitDocs, commitsEnabled, commitsDays, commitsMax, commitDocsDirFor, commitDocsRoot, findGitToplevel, isoWeekKey, weekShard, parseGitLog, formatCommitBlock,
  parseWeekDoc, renderWeekDoc, scrubCommitText, makeRunGit, _resetCommitsCacheForTests, COMMITS_BODY_MAX, COMMITS_FILES_MAX, type CommitRec, type RunGit,
} from '../commitDocs.js';
import { kickCommitsBuild, maybeKickCommitsBuild, _resetWarmStateForTests } from '../promptRecall.js';

let home: string; let proj: string;
const H = (n: number): string => n.toString(16).padEnd(40, 'a');             // a 40-hex commit id (distinct 10-char prefixes)
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ HOME: home, PATH: '', CORTEX_RECALL: 'true', CORTEX_RECALL_COMMITS: 'true', ...extra } as NodeJS.ProcessEnv);
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'commits-')); proj = path.join(home, 'proj'); fs.mkdirSync(path.join(proj, '.git'), { recursive: true }); _resetCommitsCacheForTests(); _resetWarmStateForTests(); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

/** `git log --format=<RS>%H<US>%ad<US>%s<US>%b<US> --name-only` output for these commits. */
const logOut = (cs: Array<Partial<CommitRec> & { n: number; date: string }>): string => cs.map((c) => `\x1e${H(c.n)}\x1f${c.date}\x1f${c.subject ?? `subject ${c.n}`}\x1f${c.body ?? ''}\x1f\n\n${(c.files ?? []).join('\n')}\n`).join('');
interface Fake { calls: string[][]; run: RunGit; head: string }
/** A scripted git: rev-parse answers, the first `log` answers `full`, a `<last>..HEAD` log answers `inc` (or throws when `inc` is null). */
function fakeGit(o: { top?: string | null; head?: string | null; full?: string; inc?: string | null }): Fake {
  const f: Fake = { calls: [], head: o.head ?? H(1), run: async (args) => {
    f.calls.push(args);
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') { if (o.top === null) throw new Error('not a git repository'); return `${o.top ?? proj}\n`; }
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') { if (o.head === null) throw new Error('no commits'); return `${f.head}\n`; }
    if (args[0] === 'log') { const range = args.find((a) => a.includes('..')); if (range) { if (o.inc === null) throw new Error('bad revision'); return o.inc ?? ''; } return o.full ?? ''; }
    throw new Error(`unexpected git ${args.join(' ')}`);
  } };
  return f;
}
const root = (): string => commitDocsRoot(env(), proj);
const weekFiles = (): string[] => { const out: string[] = []; for (const s of ['00', '01', '02', '03']) { try { for (const n of fs.readdirSync(path.join(root(), s))) out.push(`${s}/${n}`); } catch { /* none */ } } return out.sort(); };
const readWeek = (key: string): string => fs.readFileSync(path.join(root(), weekShard(key), `${key}.md`), 'utf8');

describe('the lever', () => {
  it('needs CORTEX_RECALL_COMMITS === "true" AND CORTEX_RECALL === "true"', () => {
    expect(commitsEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(commitsEnabled({ CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv)).toBe(false);
    expect(commitsEnabled({ CORTEX_RECALL_COMMITS: 'true' } as NodeJS.ProcessEnv)).toBe(false);
    expect(commitsEnabled({ CORTEX_RECALL: 'true', CORTEX_RECALL_COMMITS: '1' } as NodeJS.ProcessEnv)).toBe(false);
    expect(commitsEnabled({ CORTEX_RECALL: 'true', CORTEX_RECALL_COMMITS: 'true' } as NodeJS.ProcessEnv)).toBe(true);
  });
  it('days / max defaults and overrides', () => {
    expect(commitsDays(env())).toBe(120); expect(commitsMax(env())).toBe(3000);
    expect(commitsDays(env({ CORTEX_RECALL_COMMITS_DAYS: '30' }))).toBe(30); expect(commitsMax(env({ CORTEX_RECALL_COMMITS_MAX: '50' }))).toBe(50);
    expect(commitsDays(env({ CORTEX_RECALL_COMMITS_DAYS: 'x' }))).toBe(120); expect(commitsMax(env({ CORTEX_RECALL_COMMITS_MAX: '0' }))).toBe(3000);
  });
  it('OFF: no git call, no file read or written, no directory made — for the builder and for both kicks', async () => {
    for (const e of [env({ CORTEX_RECALL_COMMITS: 'false' }), env({ CORTEX_RECALL: 'false' }), { HOME: home, PATH: '' } as NodeJS.ProcessEnv]) {
      const git = fakeGit({ full: logOut([{ n: 1, date: '2026-12-01' }]) });
      expect((await buildCommitDocs({ env: e, projectDir: proj, runGit: git.run })).status).toBe('off');
      const k = kickCommitsBuild({ env: e, projectDir: proj, runGit: git.run }); expect(k.started).toBe(false); await k.done;
      const m = maybeKickCommitsBuild({ env: e, projectDir: proj, runGit: git.run }); expect(m.started).toBe(false);
      expect(git.calls).toEqual([]);
      expect(commitDocDirOrNull(e)).toBeNull();
    }
    expect(fs.existsSync(path.join(home, '.cache'))).toBe(false);          // nothing was created under the home
    expect(fs.readdirSync(home)).toEqual(['proj']);
  });
  it('OFF: the real git runner is never constructed (execFile is not reached) — the builder returns before makeRunGit', async () => {
    const r = await buildCommitDocs({ env: { HOME: home, PATH: '' } as NodeJS.ProcessEnv, projectDir: proj });
    expect(r.status).toBe('off'); expect(fs.existsSync(path.join(home, '.cache'))).toBe(false);
  });
});
const commitDocDirOrNull = (e: NodeJS.ProcessEnv): string | null => commitDocsDirFor(e, proj);

describe('the repository', () => {
  it('findGitToplevel walks up to the nearest .git entry (directory or worktree file) without a git process', () => {
    const deep = path.join(proj, 'a', 'b'); fs.mkdirSync(deep, { recursive: true });
    expect(findGitToplevel(deep)).toBe(fs.realpathSync(proj));
    const wt = path.join(home, 'wt'); fs.mkdirSync(wt); fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /x/y\n');
    expect(findGitToplevel(wt)).toBe(fs.realpathSync(wt));
    expect(findGitToplevel(undefined)).toBeNull();
    const none = fs.mkdtempSync(path.join(os.tmpdir(), 'nogit-')); try { expect(findGitToplevel(none)).toBeNull(); } finally { fs.rmSync(none, { recursive: true, force: true }); }
  });
  it('not a repo / git missing ⇒ the build does nothing and writes nothing', async () => {
    const git = fakeGit({ top: null });
    const r = await buildCommitDocs({ env: env(), projectDir: proj, runGit: git.run });
    expect(r.status).toBe('not-a-repo'); expect(git.calls).toEqual([['rev-parse', '--show-toplevel']]);
    expect(fs.existsSync(path.join(home, '.cache'))).toBe(false);
  });
  it('a repo with no commits yet ⇒ nothing is written', async () => {
    const r = await buildCommitDocs({ env: env(), projectDir: proj, runGit: fakeGit({ head: null }).run });
    expect(r.status).toBe('no-commits'); expect(fs.existsSync(path.join(home, '.cache'))).toBe(false);
  });
  it('the real runner refuses a subcommand that could write', async () => {
    const run = makeRunGit(proj, env());
    for (const sub of ['gc', 'fetch', 'commit', 'config', 'add', 'reset']) await expect(run([sub])).rejects.toThrow(/not allowed/);
  });
});

describe('weeks and shards', () => {
  it('ISO week keys (year boundary, Monday/Sunday) and a stable shard 00..03', () => {
    expect(isoWeekKey('2026-12-09')).toBe('2026-W50'); expect(isoWeekKey('2026-12-07')).toBe('2026-W50'); expect(isoWeekKey('2026-12-06')).toBe('2026-W49');
    expect(isoWeekKey('2025-12-29')).toBe('2026-W01'); expect(isoWeekKey('2027-01-01')).toBe('2026-W53'); expect(isoWeekKey('2026-01-01')).toBe('2026-W01');
    for (const k of ['2026-W01', '2026-W49', '2026-W50']) { expect(weekShard(k)).toMatch(/^0[0-3]$/); expect(weekShard(k)).toBe(weekShard(k)); }
  });
});

describe('first build', () => {
  it('writes one doc per ISO week, newest first, with the heading / body / files shape and frontmatter', async () => {
    const git = fakeGit({ head: H(3), full: logOut([
      { n: 3, date: '2026-12-09', subject: 'fix(api): return the limit message on /session/provision', body: 'The 429 body was dropped.\n\nSee the limiter.', files: ['src/a.ts', 'src/b.ts'] },
      { n: 2, date: '2026-12-02', subject: 'feat: second', body: '', files: ['x.md'] },
      { n: 1, date: '2026-12-01', subject: 'chore: first', files: [] },
    ]) });
    const r = await buildCommitDocs({ env: env(), projectDir: proj, runGit: git.run });
    expect(r).toMatchObject({ status: 'built', commits: 3, weeks: 2, incremental: false, added: 3 });
    expect(Object.keys(r).sort()).toEqual(['added', 'commits', 'incremental', 'ms', 'status', 'weeks']);   // numbers + a status word only
    const args = git.calls.find((c) => c[0] === 'log')!;
    expect(args).toContain('--no-merges'); expect(args).toContain('--name-only'); expect(args).toContain('--date=short'); expect(args).toContain('--since=120 days ago'); expect(args.slice(args.indexOf('-n'), args.indexOf('-n') + 2)).toEqual(['-n', '3000']);
    expect(weekFiles().map((f) => path.basename(f))).toEqual(['2026-W49.md', '2026-W50.md'].sort());
    const w49 = readWeek('2026-W49');
    expect(w49.startsWith('---\nname: commits-2026-W49\ndescription: git commits 2026-12-01..2026-12-02 (2 commits)\n---\n')).toBe(true);
    expect(parseWeekDoc(w49).map((b) => b.date)).toEqual(['2026-12-02', '2026-12-01']);                       // newest first
    const w50 = parseWeekDoc(readWeek('2026-W50'));
    expect(w50[0]!.text).toBe(`## ${H(3).slice(0, 10)} 2026-12-09 fix(api): return the limit message on /session/provision\n  The 429 body was dropped.\n\n  See the limiter.\nfiles: src/a.ts, src/b.ts`);
    expect(parseWeekDoc(w49)[0]!.text).toBe(`## ${H(2).slice(0, 10)} 2026-12-02 feat: second\nfiles: x.md`);
    expect(w49).toContain(`## ${H(1).slice(0, 10)} 2026-12-01 chore: first`); expect(parseWeekDoc(w49)[1]!.text).not.toContain('files:');
    const st = JSON.parse(fs.readFileSync(path.join(root(), 'state.json'), 'utf8'));
    expect(st).toMatchObject({ v: 1, toplevel: proj, last: H(3), days: 120, max: 3000, weekCounts: { '2026-W49': 2, '2026-W50': 1 } });
  });
  it('days and max reach git', async () => {
    const git = fakeGit({ full: logOut([{ n: 1, date: '2026-12-01' }]) });
    await buildCommitDocs({ env: env({ CORTEX_RECALL_COMMITS_DAYS: '30', CORTEX_RECALL_COMMITS_MAX: '77' }), projectDir: proj, runGit: git.run });
    const args = git.calls.find((c) => c[0] === 'log')!; expect(args).toContain('--since=30 days ago'); expect(args[args.indexOf('-n') + 1]).toBe('77');
  });
  it('caps a body at 1200 chars and the files line at 12 paths then "+N more"; body lines can never read as a heading', () => {
    const b = formatCommitBlock({ hash: H(9), date: '2026-12-01', subject: 's', body: `# not a heading\n## 1234567 2026-01-01 fake\n${'word '.repeat(600)}`, files: Array.from({ length: 15 }, (_, i) => `f${i}.ts`) });
    const body = b.text.split('\n').slice(1, -1).join('\n'); expect(body.length).toBeLessThanOrEqual(COMMITS_BODY_MAX + 2 * 5); expect(body.endsWith('…')).toBe(true);
    const lines = b.text.split('\n'); expect(lines.filter((l) => /^## /.test(l))).toHaveLength(1);
    expect(lines[lines.length - 1]).toBe(`files: ${Array.from({ length: COMMITS_FILES_MAX }, (_, i) => `f${i}.ts`).join(', ')}, +3 more`);
    expect(parseWeekDoc(renderWeekDoc('2026-W49', [b]))).toEqual([b]);   // the doc parses back to the same block
  });
  it('a parse of git output drops garbage records', () => {
    expect(parseGitLog(`junk\x1e${H(1)}\x1f2026-12-01\x1fs\x1fb\x1f\n\nf.ts\n\x1enothex\x1f2026-12-01\x1fs\x1fb\x1f\n\x1e${H(2)}\x1fbad-date\x1fs\x1fb\x1f\n`).map((c) => c.hash)).toEqual([H(1)]);
  });
});

describe('secrets never reach the docs (one case per pattern)', () => {
  const cases: Array<[string, string]> = [
    ['sk- key', 'key sk-abcdefghijklmnopqrstuvwx1234 here'], ['ghp_ token', 'tok ghp_abcdefghijklmnopqrstuvwxyz0123456789 end'], ['github_pat_', 'github_pat_11ABCDEFG0abcdefghijklmnopqrst_uvwxyz'],
    ['xox token', 'slack xoxb-1234567890-abcdefghij'], ['AKIA key', 'aws AKIAABCDEFGHIJKLMNOP end'], ['bearer', 'Authorization: Bearer abcdef1234567890XYZ.tok'],
    ['url credentials', 'clone https://user:hunter2pass@example.com/x.git'], ['long hex', 'digest 0123456789abcdef0123456789abcdef01234567 end'],
    ['long base64', 'blob QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVoxMjM0NTY3ODkw end'],
  ];
  for (const [name, text] of cases) {
    it(name, () => {
      const out = scrubCommitText(text); expect(out).toContain('[redacted]');
      for (const secret of ['abcdefghijklmnopqrstuvwx1234', 'abcdefghijklmnopqrstuvwxyz0123456789', '11ABCDEFG0abcdefghijklmnopqrst', '1234567890-abcdefghij', 'AKIAABCDEFGHIJKLMNOP', 'abcdef1234567890XYZ', 'hunter2pass', '0123456789abcdef0123456789abcdef', 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVoxMjM0NTY3ODkw']) expect(out).not.toContain(secret);
    });
  }
  it('is applied to subject, body and file paths, and ordinary text, short hashes and identifiers survive', () => {
    const b = formatCommitBlock({ hash: H(1), date: '2026-12-01', subject: 'rotate sk-abcdefghijklmnopqrstuvwx1234', body: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789\nrevert a1b2c3d (see packages/core/src/recall/promptRecall.ts)', files: ['keys/AKIAABCDEFGHIJKLMNOP.txt'] });
    expect(b.text).not.toMatch(/sk-abc|ghp_abc|AKIAABC/); expect(b.text).toContain('a1b2c3d'); expect(b.text).toContain('packages/core/src/recall/promptRecall.ts');
    expect(scrubCommitText('feat(recall): CORTEX_RECALL_COMMITS_DAYS and /session/provision return 429')).toBe('feat(recall): CORTEX_RECALL_COMMITS_DAYS and /session/provision return 429');
  });
});

describe('incremental build', () => {
  it('asks git only for <last>..HEAD and rewrites only the affected weeks', async () => {
    const first = fakeGit({ head: H(3), full: logOut([{ n: 3, date: '2026-12-09', subject: 'newer in w50' }, { n: 2, date: '2026-12-02', subject: 'old in w49' }, { n: 1, date: '2026-11-20', subject: 'older w47' }]) });
    await buildCommitDocs({ env: env(), projectDir: proj, runGit: first.run });
    const before = Object.fromEntries(weekFiles().map((f) => [f, fs.statSync(path.join(root(), f)).mtimeMs]));
    await new Promise((r) => setTimeout(r, 20));
    const second = fakeGit({ head: H(4), inc: logOut([{ n: 4, date: '2026-12-10', subject: 'brand new in w50' }]) });
    const r = await buildCommitDocs({ env: env(), projectDir: proj, runGit: second.run });
    expect(r).toMatchObject({ status: 'built', incremental: true, added: 1, commits: 4, weeks: 3 });
    const logCalls = second.calls.filter((c) => c[0] === 'log'); expect(logCalls).toHaveLength(1);
    expect(logCalls[0]![logCalls[0]!.length - 1]).toBe(`${H(3)}..HEAD`); expect(logCalls[0]!.some((a) => a.startsWith('--since'))).toBe(false);
    expect(parseWeekDoc(readWeek('2026-W50')).map((b) => b.hash)).toEqual([H(4).slice(0, 10), H(3).slice(0, 10)]);   // the new commit first, the old one kept
    for (const f of weekFiles()) { const touched = fs.statSync(path.join(root(), f)).mtimeMs !== before[f]; expect(touched).toBe(f.endsWith('2026-W50.md')); }   // W47 and W49 untouched
    expect(JSON.parse(fs.readFileSync(path.join(root(), 'state.json'), 'utf8')).last).toBe(H(4));
  });
  it('HEAD unchanged ⇒ up-to-date: one rev-parse pair, no log, no write', async () => {
    const git = fakeGit({ head: H(2), full: logOut([{ n: 2, date: '2026-12-09' }, { n: 1, date: '2026-12-08' }]) });
    await buildCommitDocs({ env: env(), projectDir: proj, runGit: git.run });
    const stamp = fs.statSync(path.join(root(), 'state.json')).mtimeMs; await new Promise((r) => setTimeout(r, 20));
    const again = fakeGit({ head: H(2) });
    const r = await buildCommitDocs({ env: env(), projectDir: proj, runGit: again.run });
    expect(r).toMatchObject({ status: 'up-to-date', commits: 2 }); expect(again.calls.some((c) => c[0] === 'log')).toBe(false);
    expect(fs.statSync(path.join(root(), 'state.json')).mtimeMs).toBe(stamp);
  });
  it('a vanished last commit (rebase) falls back to a full rebuild that drops weeks it no longer produces', async () => {
    await buildCommitDocs({ env: env(), projectDir: proj, runGit: fakeGit({ head: H(2), full: logOut([{ n: 2, date: '2026-12-09' }, { n: 1, date: '2026-11-20' }]) }).run });
    expect(weekFiles()).toHaveLength(2);
    const r = await buildCommitDocs({ env: env(), projectDir: proj, runGit: fakeGit({ head: H(5), inc: null, full: logOut([{ n: 5, date: '2026-12-09' }]) }).run });
    expect(r).toMatchObject({ status: 'built', incremental: false, commits: 1, weeks: 1 }); expect(weekFiles().map((f) => path.basename(f))).toEqual(['2026-W50.md']);
  });
  it('weeks older than the window are pruned', async () => {
    const old = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
    await buildCommitDocs({ env: env({ CORTEX_RECALL_COMMITS_DAYS: '30' }), projectDir: proj, runGit: fakeGit({ head: H(1), full: logOut([{ n: 1, date: old }]) }).run });
    expect(weekFiles()).toEqual([]);
  });
});

describe('state file round-trip', () => {
  it('a state written by one build is read by the next (same toplevel ⇒ incremental; another toplevel ⇒ full)', async () => {
    await buildCommitDocs({ env: env(), projectDir: proj, runGit: fakeGit({ head: H(1), full: logOut([{ n: 1, date: '2026-12-09' }]) }).run });
    const st = JSON.parse(fs.readFileSync(path.join(root(), 'state.json'), 'utf8')); expect(st.toplevel).toBe(proj);
    const same = fakeGit({ head: H(2), inc: logOut([{ n: 2, date: '2026-12-09' }]) });
    expect((await buildCommitDocs({ env: env(), projectDir: proj, runGit: same.run })).incremental).toBe(true);
    fs.writeFileSync(path.join(root(), 'state.json'), '{ not json');
    const broken = fakeGit({ head: H(3), full: logOut([{ n: 3, date: '2026-12-09' }]) });
    const r = await buildCommitDocs({ env: env(), projectDir: proj, runGit: broken.run }); expect(r.incremental).toBe(false); expect(r.commits).toBe(1);
  });
});

describe('single-flight and the time cap', () => {
  it('a second kick while one runs does nothing; the lock is released afterwards', async () => {
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const git = fakeGit({ head: H(1), full: logOut([{ n: 1, date: '2026-12-09' }]) });
    const slow: RunGit = async (a) => { if (a[0] === 'log') await gate; return git.run(a); };
    const built: number[] = [];
    const a = kickCommitsBuild({ env: env(), projectDir: proj, runGit: slow, onBuilt: (r) => built.push(r.commits) });
    const b = kickCommitsBuild({ env: env(), projectDir: proj, runGit: slow, onBuilt: () => built.push(-1) });
    expect(a.started).toBe(true); expect(b.started).toBe(false);
    release(); await a.done; expect(built).toEqual([1]);
    const c = kickCommitsBuild({ env: env(), projectDir: proj, runGit: git.run }); expect(c.started).toBe(true); await c.done;
  });
  it('the prompt path re-checks at most once per 10 minutes', async () => {
    const git = fakeGit({ head: H(1), full: logOut([{ n: 1, date: '2026-12-09' }]) });
    const a = maybeKickCommitsBuild({ env: env(), projectDir: proj, runGit: git.run, nowMs: 1_000_000 }); expect(a.started).toBe(true); await a.done;
    expect(maybeKickCommitsBuild({ env: env(), projectDir: proj, runGit: git.run, nowMs: 1_000_000 + 9 * 60_000 }).started).toBe(false);
    const c = maybeKickCommitsBuild({ env: env(), projectDir: proj, runGit: git.run, nowMs: 1_000_000 + 10 * 60_000 }); expect(c.started).toBe(true); await c.done;
  });
  it('a hung git is cut at the cap: status time-cap, no doc, no state (the next kick retries)', async () => {
    const hang: RunGit = async (a) => (a[0] === 'log' ? new Promise<string>(() => { /* never */ }) : fakeGit({ head: H(1) }).run(a));
    const r = await buildCommitDocs({ env: env(), projectDir: proj, runGit: hang, capMs: 60 });
    expect(r.status).toBe('time-cap'); expect(weekFiles()).toEqual([]); expect(fs.existsSync(path.join(root(), 'state.json'))).toBe(false);
  });
  it('every failure is swallowed (a throwing git, a thrown onBuilt)', async () => {
    const boom: RunGit = async (a) => { if (a[0] === 'log') throw new Error('boom'); return fakeGit({ head: H(1) }).run(a); };
    expect((await buildCommitDocs({ env: env(), projectDir: proj, runGit: boom })).status).toBe('error');
    const k = kickCommitsBuild({ env: env(), projectDir: proj, runGit: fakeGit({ head: H(1), full: logOut([{ n: 1, date: '2026-12-09' }]) }).run, onBuilt: () => { throw new Error('x'); } }); await expect(k.done).resolves.toBeUndefined();
  });
});
