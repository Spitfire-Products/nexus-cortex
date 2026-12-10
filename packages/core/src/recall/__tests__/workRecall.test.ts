/**
 * Mid-loop WORK RECALL, the deterministic prior-context reminder (2026-12-09, docs/RECALL_STANDING_RULES_SPEC.md). No model anywhere: real temp
 * memory trees, a fake clock, a counting / throwing fs. Dark by default: lever off => the SAME object back, no file read, nothing recorded.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import type { RecallHit, RecallResult } from '../promptRecall.js';
import {
  workRecallEnabled, WorkRecallState, setWorkRecallPrompt, activitySnippet, noteToolCall, applyWorkRecall, workRecallDue,
  workRecallEvery, workRecallSessionMax, workRecallMinIntervalS, formatWorkRecallReminder, taskTerms, collectEntries, collectEntriesDetailed, matchEntries,
  checkpointStamp, stripLinkTargets,
  workRecallSearchEnabled, workRecallStepText, setWorkRecallStatement, buildSearchQuery, selectRefHits, fitPassage, formatWorkRecallRefs, WORK_RECALL_REFS,
  isLessonHit, isHistoryHeaderHit, CAUTION_WORDS, LESSON_FILE_PREFIXES, RAW_QUOTE_PREFIX, WORK_RECALL_OTHER_MIN_SHARED, WORK_RECALL_OTHER_MIN_RARE,
  stripRecordBoilerplate, WORK_RECALL_MIN_BODY_CHARS, subjectTerms, identifierTokens, newestCheckpointResolver, WORK_RECALL_MIN_QUERY_TERMS, WORK_RECALL_MIN_SHARED, WORK_RECALL_MIN_SHARED_RAW, WORK_RECALL_MAX_RAW, WORK_RECALL_RARE_FRAC, WORK_RECALL_RARE_MIN_RAW,
  type WorkRecallSearchEvent, type WorkRecallRefsEvent, type RefHit,
  defaultWorkRecallIO, _resetWorkRecallCacheForTests, WORK_RECALL_LINES, type WorkRecallIO, type WorkRecallReminderEvent, type WorkRecallPassReport,
} from '../workRecall.js';

const ON = { CORTEX_RECALL: 'true', CORTEX_WORK_RECALL: 'true' } as NodeJS.ProcessEnv;
let home = ''; let proj = ''; let cortex = '';
beforeEach(() => {
  _resetWorkRecallCacheForTests();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-home-')); proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-proj-'));
  cortex = path.join(home, '.cortex'); fs.mkdirSync(path.join(cortex, 'memory'), { recursive: true });
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); });

// The legacy (index reminder) tests run with the reference search OFF so none of them can reach the real recall engine; the search tests turn it on.
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...ON, HOME: home, CORTEX_WORK_RECALL_EVERY: '3', CORTEX_WORK_RECALL_MIN_INTERVAL_S: '60', CORTEX_WORK_RECALL_SEARCH: 'false', ...extra }) as NodeJS.ProcessEnv;
const FILLER = [
  'deploy script rsyncs production files after a commit', 'canvas panning uses trackpad scroll jank guard', 'news ticker pulls rss feeds through a proxy worker',
  'spacetime publish needs the rust toolchain pinned', 'billing tiers decide window quotas per account', 'chart indicators render through webgl layers',
  'authentication adapters cover several providers', 'sidebar settings persist in indexeddb storage', 'terminal colors follow the theme palette tokens',
  'command registry lists asset classes and categories', 'window manager reducer owns page zoom state', 'module loader discovers manifests by glob import',
];
const writeIndex = (lines: string[], file = 'MEMORY.md', dir = cortex): void => fs.writeFileSync(path.join(dir, file), `# Memory\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`);
const writeMem = (name: string, description: string, body = 'body', dir = cortex, extraHead = ''): string => {
  const f = path.join(dir, 'memory', `${name}.md`);
  fs.writeFileSync(f, `---\nname: ${name}\ndescription: ${description}\ntype: project\n---\n${extraHead}${body}\n`); return f;
};
const baseIndex = (): string[] => FILLER.map((t, i) => `[filler-${i}](memory/filler-${i}.md) — ${t}`);
/** archive index lines (the harness's own spill file by default) */
const writeArchive = (lines: string[], file = 'MEMORY.archive.md', dir = cortex): void => writeIndex(lines, file, dir);
/** n archive lines with unique, topic-free words (so they raise N without sharing a term with any task) */
const letters = (i: number): string => { let o = ''; let x = i; do { o = String.fromCharCode(97 + (x % 26)) + o; x = Math.floor(x / 26); } while (x > 0); return o.padStart(3, 'a'); };
const fillers = (n: number): string[] => Array.from({ length: n }, (_, i) => { const w = letters(i); return `[fl-${w}](memory/fl-${w}.md) — ${w}ish ${w}ness ${w}tion`; });
const RARE = 'zephyrine quillon marlowe tessera oriel';

type CollectResultLike = { entries: Array<{ base: string; missing: boolean }> };
let clock = 1_000_000;
const now = (): number => clock;
const adv = (s: number): void => { clock += s * 1000; };
interface Rig { s: WorkRecallState; fired: WorkRecallReminderEvent[]; passes: WorkRecallPassReport[]; step: (content?: any, meta?: any) => any }
function rig(e = env(), io?: WorkRecallIO, prompt = `work on ${RARE} handling`): Rig {
  clock = 1_000_000;
  const s = new WorkRecallState(); setWorkRecallPrompt(s, prompt);
  const fired: WorkRecallReminderEvent[] = []; const passes: WorkRecallPassReport[] = [];
  let i = 0;
  const step = (content: any = 'out', metadata?: any) => {
    noteToolCall(s, { name: 'Bash', input: { command: `step ${i++}` } }, { env: e });
    return applyWorkRecall({ env: e, result: { content, metadata }, state: s, projectDir: proj, now, io, onFire: (x) => fired.push(x), onPass: (x) => passes.push(x) });
  };
  return { s, fired, passes, step };
}
const callsUntilFire = (r: Rig, max = 10): any => { for (let i = 0; i < max; i++) { const o = r.step(); if (o.content !== 'out') return o; } return null; };

describe('lever and tunables', () => {
  it('needs BOTH CORTEX_WORK_RECALL and CORTEX_RECALL', () => {
    expect(workRecallEnabled({ CORTEX_WORK_RECALL: 'true' } as any)).toBe(false);
    expect(workRecallEnabled({ CORTEX_RECALL: 'true' } as any)).toBe(false);
    expect(workRecallEnabled({ CORTEX_WORK_RECALL: '1', CORTEX_RECALL: 'true' } as any)).toBe(false);
    expect(workRecallEnabled(ON)).toBe(true);
  });
  it('off: same object back, nothing recorded, NO file touched', () => {
    const reads: string[] = [];
    const spy: WorkRecallIO = { readdir: (d) => { reads.push(d); return []; }, stat: (p) => { reads.push(p); return null; }, read: (p) => { reads.push(p); return null; } };
    for (const e of [{} as NodeJS.ProcessEnv, { CORTEX_WORK_RECALL: 'true' } as NodeJS.ProcessEnv, { CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv]) {
      const s = new WorkRecallState(); s.sinceFire = 99;
      const r = { content: 'out' };
      for (let i = 0; i < 30; i++) noteToolCall(s, { name: 'Bash', input: { command: 'x' } }, { env: e });
      expect(applyWorkRecall({ env: e, result: r, state: s, projectDir: proj, io: spy, now, injectedFiles: () => { throw new Error('must not be called'); } })).toBe(r);
      expect(s.ring.length).toBe(0); expect(s.calls).toBe(0); expect(s.injections).toBe(0);
    }
    expect(reads).toEqual([]);
  });
  it('tunables parse safely; the retired knobs are gone', () => {
    expect(workRecallEvery({} as any)).toBe(6);
    expect(workRecallEvery({ CORTEX_WORK_RECALL_EVERY: '1' } as any)).toBe(6);
    expect(workRecallEvery({ CORTEX_WORK_RECALL_EVERY: '4' } as any)).toBe(4);
    expect(workRecallEvery({ CORTEX_WORK_RECALL_EVERY: 'abc' } as any)).toBe(6);
    expect(workRecallMinIntervalS({} as any)).toBe(90);
    expect(workRecallMinIntervalS({ CORTEX_WORK_RECALL_MIN_INTERVAL_S: '0' } as any)).toBe(0);
    expect(workRecallSessionMax({} as any)).toBe(12);
    expect(workRecallSessionMax({ CORTEX_WORK_RECALL_SESSION_MAX: '0' } as any)).toBe(12);
    expect(WORK_RECALL_LINES).toBe(3);
  });
});

describe('activity ring and task', () => {
  it('snippets take the most informative short field', () => {
    expect(activitySnippet('Task', { description: 'audit the proxy', prompt: 'long' })).toBe('Task: audit the proxy');
    expect(activitySnippet('Bash', { command: `echo   a\n\n  b ${'x'.repeat(500)}` })!.length).toBeLessThanOrEqual(240);
    expect(activitySnippet('Bash', { command: 'echo   a\n b' })).toBe('Bash: echo a b');
    expect(activitySnippet('Read', { file_path: '/a/b.ts' })).toBe('Read: /a/b.ts');
    expect(activitySnippet('Grep', { pattern: 'foo' })).toBe('Grep: foo');
    expect(activitySnippet('Noop', null)).toBe('Noop');
  });
  it('the ring is bounded to 12 and the prompt capped at 400 chars', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'p'.repeat(1000));
    for (let i = 0; i < 100; i++) s.record(`Bash: step ${i}`);
    expect(s.ring.length).toBe(12); expect(s.ring[11]).toBe('Bash: step 99');
    expect(s.prompt.length).toBe(400);
  });
  it('a new, different prompt resets the per-task fields only; the same prompt is a no-op', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'task one');
    s.record('a'); s.calls = 4; s.sinceFire = 4; s.taskFires = 2; s.lastFireAt = 5; s.injections = 3; s.shown.add('k');
    setWorkRecallPrompt(s, 'task one'); expect(s.ring.length).toBe(1); expect(s.taskFires).toBe(2);
    setWorkRecallPrompt(s, 'task two');
    expect(s.ring).toEqual([]); expect(s.calls).toBe(0); expect(s.sinceFire).toBe(0); expect(s.taskFires).toBe(0); expect(s.prompt).toBe('task two');
    expect(s.lastFireAt).toBe(5); expect(s.injections).toBe(3); expect(s.shown.has('k')).toBe(true);
  });
  it('a machine-only prompt (a background notice) is not a new task', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'real task'); s.taskFires = 1;
    setWorkRecallPrompt(s, '<task-notification>bg done</task-notification>'); expect(s.prompt).toBe('real task'); expect(s.taskFires).toBe(1);
    setWorkRecallPrompt(s, '<system-reminder>x</system-reminder> next real task'); expect(s.prompt).toBe('next real task'); expect(s.taskFires).toBe(0);
  });
  it('task terms: stemmed, >= 4 chars, no tool-name noise, no numbers', () => {
    const t = taskTerms('Bash: grep -rn cacheKey src/proxy 2026 files restarting checks checked');
    expect([...t]).toEqual(expect.arrayContaining(['cach', 'proxy']));
    for (const bad of ['bash', 'grep', 'file', '2026', 'key', 'src', 'restart', 'check']) expect(t.has(bad)).toBe(false);   // check/restart verbs are noise (field 2026-12-09)
    expect(taskTerms('recall slow').has('recall')).toBe(true);                                                            // recall is a real topic word
  });
});

describe('trigger', () => {
  it('fires on the EVERY-th call with the head alone when nothing matches; earlier calls are untouched', () => {
    writeIndex(baseIndex());
    const r = rig();
    expect(r.step().content).toBe('out'); expect(r.step().content).toBe('out');
    const out = r.step();
    expect(out.content.startsWith('<system-reminder>PRIOR CONTEXT CHECK (automatic, after several tool calls on one task): your memory index is already in front of you')).toBe(true);
    expect(out.content.endsWith('</system-reminder>\n\nout')).toBe(true);
    expect(out.content).not.toContain('Archived or unindexed memories');
    expect(r.s.injections).toBe(1); expect(r.fired).toHaveLength(1); expect(r.fired[0]).toMatchObject({ calls: 3, matched: 0, shown: [], loaded: 12, sources: { archive: 0, unindexed: 0 }, dangling: 0 });
  });
  it('does not fire again before EVERY more calls AND the interval; respects the session max', () => {
    writeIndex(baseIndex());
    const r = rig(env({ CORTEX_WORK_RECALL_SESSION_MAX: '2' }));
    expect(callsUntilFire(r)).not.toBeNull();                              // fire 1 (task's first: always emits)
    for (let i = 0; i < 5; i++) expect(r.step().content).toBe('out');       // due by count, inside the interval
    expect(r.s.taskFires).toBe(1);
    adv(61);
    r.step();                                                              // fire 2: later in the task, nothing new => nothing emitted
    expect(r.s.taskFires).toBe(2); expect(r.passes).toHaveLength(1);
    // session cap counts injections: make the new task's first fire the 2nd injection, then the 3rd is refused
    setWorkRecallPrompt(r.s, `a different task about ${RARE}`); adv(61);
    expect(callsUntilFire(r)).not.toBeNull(); expect(r.s.injections).toBe(2);
    setWorkRecallPrompt(r.s, 'yet another task entirely'); adv(61);
    for (let i = 0; i < 8; i++) expect(r.step().content).toBe('out');
    expect(r.s.injections).toBe(2);
  });
  it('the interval is respected even when the call count is due', () => {
    writeIndex(baseIndex());
    const r = rig(); callsUntilFire(r);
    setWorkRecallPrompt(r.s, 'next task');
    for (let i = 0; i < 6; i++) expect(r.step().content).toBe('out');       // 6 calls, but < 60 s since the last fire
    adv(60); expect(r.step().content).not.toBe('out');
  });
  it('workRecallDue is pure and agrees', () => {
    const s = new WorkRecallState(); const e = env();
    expect(workRecallDue(s, e, 0)).toBe(false);
    s.sinceFire = 3; expect(workRecallDue(s, e, 0)).toBe(true);
    s.lastFireAt = 1000; expect(workRecallDue(s, e, 1000 + 59_000)).toBe(false); expect(workRecallDue(s, e, 1000 + 60_000)).toBe(true);
    s.injections = 12; expect(workRecallDue(s, e, 10_000_000)).toBe(false);
  });
  it('no exclusion by prompt kind: a poll-style prompt that turns into >= EVERY tool calls fires', () => {
    writeIndex(baseIndex());
    const r = rig(env(), undefined, '[scheduled [mail poll]] [mail poll] check the inbox');
    expect(callsUntilFire(r)).not.toBeNull();
  });
});

describe('candidate sources: only what is NOT already in context', () => {
  it('a hot-index line is never quoted (it is already in front of the agent), only its links count as loaded', () => {
    writeIndex([...baseIndex(), `[h1](memory/h1.md) — ${RARE} hot entry`]);
    writeArchive(fillers(20));
    const r = rig(); const c: string = callsUntilFire(r).content;
    expect(c).toContain('PRIOR CONTEXT CHECK'); expect(c).not.toContain('hot entry'); expect(c).not.toContain('Archived or unindexed');
    expect(r.fired[0]).toMatchObject({ matched: 0, loaded: 13, sources: { archive: 20, unindexed: 0 }, dangling: 20 });
  });
  it('an archive line whose file is NOT linked from the hot index is quoted, without its link target, with one path', () => {
    writeIndex(baseIndex());
    writeArchive([...fillers(20), `[e1](memory/e1.md) — ${RARE} full story of the verdict`]);
    const c: string = callsUntilFire(rig()).content;
    expect(c).toContain('Archived or unindexed memories that share terms with this task:');
    expect(c).toContain(`- e1 — ${RARE} full story of the verdict → memory/e1.md`);
    expect(c).not.toContain(']('); expect(c).not.toContain('[e1]');
    expect((c.match(/memory\/e1\.md/g) ?? []).length).toBe(1);
  });
  it('an archive line whose file IS linked from the hot index is not quoted, and neither is its frontmatter entry', () => {
    writeIndex([...baseIndex(), `[loaded](memory/loaded.md) — short hot wording`]);
    writeArchive([...fillers(20), `[loaded](memory/loaded.md) — ${RARE} archived wording of a loaded memory`]);
    writeMem('loaded', `${RARE} frontmatter wording of a loaded memory`);
    const r = rig(); const c: string = callsUntilFire(r).content;
    expect(c).not.toContain('archived wording'); expect(c).not.toContain('frontmatter wording'); expect(c).not.toContain('loaded.md');
    expect(r.fired[0]!.matched).toBe(0);
  });
  it('a memory file no hot-index line links is found through its frontmatter name + description', () => {
    writeIndex(baseIndex()); writeArchive(fillers(20));
    writeMem('orphan-note', `${RARE} orphan description`);
    const r = rig(); const c: string = callsUntilFire(r).content;
    expect(c).toContain(`- orphan-note — ${RARE} orphan description → memory/orphan-note.md`);
    expect(r.fired[0]!.sources).toEqual({ archive: 20, unindexed: 1 }); expect(r.fired[0]!.dangling).toBe(20);
  });
  it('a file the per-prompt recall injected this session is skipped (absolute path or basename)', () => {
    writeIndex(baseIndex()); writeArchive(fillers(20));
    const a = writeMem('inj-a', `${RARE} injected by prompt recall`); writeMem('inj-b', `${RARE} also injected`); writeMem('keep-c', `${RARE} not injected`);
    const e = env(); clock = 1_000_000;
    const out = collectEntries(e, proj, defaultWorkRecallIO, { injected: [a, 'inj-b.md'] });
    const bases = out.map((x) => x.base);
    expect(bases).toContain('keep-c.md'); expect(bases).not.toContain('inj-a.md'); expect(bases).not.toContain('inj-b.md'); expect(bases).toHaveLength(21);
    // through the lens: the getter is read at fire time
    const r = (() => { const s = new WorkRecallState(); setWorkRecallPrompt(s, `work on ${RARE} handling`); return s; })();
    const fired: WorkRecallReminderEvent[] = [];
    let res: any = { content: 'out' };
    for (let i = 0; i < 3; i++) { noteToolCall(r, { name: 'Bash', input: { command: `s${i}` } }, { env: e }); res = applyWorkRecall({ env: e, result: { content: 'out' }, state: r, projectDir: proj, now, injectedFiles: () => [a, 'inj-b.md'], onFire: (x) => fired.push(x) }); }
    expect(res.content).toContain('keep-c'); expect(res.content).not.toContain('inj-a'); expect(res.content).not.toContain('inj-b'); expect(fired[0]!.shown).toEqual(['keep-c.md']);
  });
  it('a throwing injected-files getter loses nothing: the lens just does not exclude', () => {
    writeIndex(baseIndex()); writeArchive(fillers(20)); writeMem('keep-c', `${RARE} not injected`);
    const s = new WorkRecallState(); setWorkRecallPrompt(s, `work on ${RARE} handling`);
    let res: any = null;
    for (let i = 0; i < 3; i++) { noteToolCall(s, { name: 'Bash', input: { command: `s${i}` } }, { env: env() }); res = applyWorkRecall({ env: env(), result: { content: 'out' }, state: s, projectDir: proj, now, injectedFiles: () => { throw new Error('x'); } }); }
    expect(res.content).toContain('keep-c');
  });
  it('MEMORY.archive.md and ARCHIVE_INDEX.md are both read (and the project root too); a file listed in both is one entry', () => {
    writeIndex(baseIndex());
    writeArchive([...fillers(20), `[a1](memory/a1.md) — ${RARE} spilled by the harness`, `[both](memory/both.md) — ${RARE} listed twice`]);
    writeArchive([`[a2](memory/a2.md) — ${RARE} hand kept archive`, `[both](memory/both.md) — ${RARE} listed twice again`], 'ARCHIVE_INDEX.md');
    fs.mkdirSync(path.join(proj, '.cortex', 'memory'), { recursive: true });
    writeArchive([`[pj](memory/pj.md) — ${RARE} project level`], 'MEMORY.archive.md', path.join(proj, '.cortex'));
    const all = collectEntries(env(), proj).map((e) => e.base);
    for (const f of ['a1.md', 'a2.md', 'pj.md', 'both.md']) expect(all.filter((b) => b === f)).toHaveLength(1);
    const c: string = callsUntilFire(rig()).content;
    expect(c).toContain('spilled by the harness'); expect(c).toContain('hand kept archive');
    expect(collectEntries(env(), proj).find((e) => e.base === 'pj.md')!.rel).toBe('.cortex/memory/pj.md');
  });
  it('an archive line with no file link stays eligible, keyed by its text: shown once, its path is the archive file', () => {
    writeIndex(baseIndex());
    writeArchive([...fillers(20), `Older note: ${RARE} was decided differently last spring`]);
    const r = rig(); const first = callsUntilFire(r).content as string;
    expect(first).toContain(`- Older note: ${RARE} was decided differently last spring → MEMORY.archive.md`);
    expect(r.s.shown.has(`line:Older note: ${RARE} was decided differently last spring`)).toBe(true);
    setWorkRecallPrompt(r.s, `again ${RARE} later`); adv(61);
    expect(callsUntilFire(r).content).not.toContain('Older note');
  });
  it('stripLinkTargets removes only the target and the label brackets', () => {
    expect(stripLinkTargets('[name](memory/name.md) — d [[wiki]] [x](a.md#h) tail')).toBe('name — d [[wiki]] x tail');
    expect(stripLinkTargets('plain — text')).toBe('plain — text');
    expect(stripLinkTargets('[AUDIT (11-21): rule [[feedback-x]] kept](memory/a.md) — tail')).toBe('AUDIT (11-21): rule [[feedback-x]] kept — tail');
    expect(stripLinkTargets('[[wiki]] first — [n](m.md)')).toBe('[[wiki]] first — n');
  });
});

describe('dangling archive links and history lines (field: 14 of 16 archive lines on one machine linked to moved files)', () => {
  it('a surviving archive line whose file is missing is quoted as text with "(file not found)"; an existing one is not annotated; dangling is counted', () => {
    writeIndex(baseIndex());
    writeArchive([...fillers(20), `[gone](memory/gone.md) — ${RARE} moved away note`, `[here](memory/here.md) — ${RARE} present note`]);
    writeMem('here', 'present');
    const fl = fillers(20).length;
    const r = rig(); const c: string = callsUntilFire(r).content;
    expect(c).toContain(`- gone — ${RARE} moved away note → memory/gone.md (file not found)`);
    expect(c).toContain(`- here — ${RARE} present note → memory/here.md`);
    expect(c).not.toContain('here.md (file not found)');
    expect(r.fired[0]!.dangling).toBe(fl + 1);                       // the 20 filler lines link to files that do not exist either
    expect(r.fired[0]!.sources.archive).toBe(fl + 2);
  });
  it('a line whose text says HISTORY ONLY or SUPERSEDED is dropped, with or without a link or a file', () => {
    writeIndex(baseIndex());
    writeArchive([...fillers(20),
      `[h1](memory/h1.md) — ${RARE} HISTORY ONLY old verdict`, `[h2](memory/h2.md) — ${RARE} SUPERSEDED by another`,
      `Plain note ${RARE} HISTORY ONLY and unlinked`, `[ok](memory/ok.md) — ${RARE} still valid`]);
    writeMem('h1', 'x');
    const all = collectEntries(env(), proj);
    expect(all.some((e) => /HISTORY ONLY|SUPERSEDED/.test(e.text))).toBe(false);
    const c: string = callsUntilFire(rig()).content;
    expect(c).toContain('still valid'); for (const bad of ['old verdict', 'another', 'unlinked']) expect(c).not.toContain(bad);
  });
  it('a checkpoint-named link that is not the newest by parsed date is dropped whether or not the file exists', () => {
    writeIndex(baseIndex());
    writeArchive([...fillers(20),
      `[a](memory/session-resume-2026-01-01.md) — ${RARE} old missing checkpoint`,
      `[b](memory/session-resume-2026-02-01.md) — ${RARE} newest present checkpoint`,
      `[c](memory/resume-0123abcd-x.md) — ${RARE} other missing checkpoint`,
      `[d](memory/session-resume-2026-01-05.md) — ${RARE} old present checkpoint`]);
    fs.utimesSync(writeMem('session-resume-2026-02-01', 'new'), 1000, 1000); fs.utimesSync(writeMem('session-resume-2026-01-05', 'old'), 9_000_000, 9_000_000);
    const bases = collectEntries(env(), proj).map((e) => e.base).filter((b) => /resume-/.test(b));
    expect(bases).toEqual(['session-resume-2026-02-01.md']);
  });
  it('the newest checkpoint by name may itself be a missing file: it stays (marked) and older existing ones are retired', () => {
    writeIndex(baseIndex());
    writeArchive([...fillers(20), `[n](memory/session-resume-2026-03-01.md) — ${RARE} newest but moved`]);
    writeMem('session-resume-2026-01-05', `${RARE} older present`);
    const e = collectEntries(env(), proj).filter((x) => /resume-/.test(x.base));
    expect(e.map((x) => x.base)).toEqual(['session-resume-2026-03-01.md']); expect(e[0]!.missing).toBe(true);
  });
  it('a missing linked file never throws, and a stat that throws on it is not reported as missing', () => {
    writeIndex(baseIndex()); writeArchive([...fillers(5), `[gone](memory/gone.md) — ${RARE} moved`]);
    const calls: string[] = [];
    const flaky: WorkRecallIO = { ...defaultWorkRecallIO, stat: (p) => { if (p.endsWith('gone.md')) { calls.push(p); throw new Error('EIO'); } return defaultWorkRecallIO.stat(p); } };
    let res: CollectResultLike | null = null;
    expect(() => { res = collectEntriesDetailed(env(), proj, flaky) as unknown as CollectResultLike; }).not.toThrow();
    expect(calls.length).toBeGreaterThan(0);
    expect(res!.entries.find((e) => e.base === 'gone.md')!.missing).toBe(false);
    const plain = collectEntriesDetailed(env(), proj);
    expect(plain.entries.find((e) => e.base === 'gone.md')!.missing).toBe(true);
  });
});

describe('document-frequency cap', () => {
  it('a term in more than max(2, ceil(0.2 N)) candidates does not count: one rare + one common term no longer matches', () => {
    writeIndex(baseIndex());
    const common = Array.from({ length: 10 }, (_, i) => `[c${i}](memory/c${i}.md) — commonish word number ${letters(i)}ish`);
    writeArchive([...fillers(18), ...common, `[x1](memory/x1.md) — commonish zephyrine single rare`, `[x2](memory/x2.md) — zephyrine quillon two rare words`]);   // N = 18 + 10 + 2 = 30, cap 6
    const entries = collectEntries(env(), proj); expect(entries.length).toBe(30);
    const hits = matchEntries(entries, taskTerms('commonish zephyrine quillon'), new Set()).map((e) => e.base);
    expect(hits).toEqual(['x2.md']);                                      // x1 shares commonish (11 entries > 6, ignored) + zephyrine => one counted term only
    // same data, no cap pressure (few entries): x1 matches again, so the cap is what removed it
    const few = entries.filter((e) => ['x1.md', 'x2.md', 'c0.md'].includes(e.base));
    expect(matchEntries(few, taskTerms('commonish zephyrine quillon'), new Set()).map((e) => e.base)).toContain('x1.md');
  });
  it('the cap floor is 2 (a pair of entries sharing two terms still matches in a small store)', () => {
    writeIndex(baseIndex()); writeArchive([`[p1](memory/p1.md) — zephyrine quillon alpha`, `[p2](memory/p2.md) — zephyrine quillon beta`, ...fillers(3)]);
    expect(matchEntries(collectEntries(env(), proj), taskTerms('zephyrine quillon'), new Set()).map((e) => e.base).sort()).toEqual(['p1.md', 'p2.md']);
  });
});

describe('matching and quoting', () => {
  const lines = (): string[] => [
    ...fillers(30),
    `[e1](memory/e1.md) — ${RARE} full story of the verdict`,
    `[e2](memory/e2.md) — zephyrine quillon marlowe tessera hook`,
    `[e3](memory/e3.md) — zephyrine quillon marlowe notes`,
    `[e4](memory/e4.md) — zephyrine quillon pair only`,
    `[e5](memory/e5.md) — zephyrine alone and filler words`,
  ];
  it('quotes candidates sharing >= 2 rare terms, best first, at most 3; the single-term entry is not listed', () => {
    writeIndex(baseIndex()); writeArchive(lines());
    const out = callsUntilFire(rig());
    const c: string = out.content;
    expect(c).toContain(`- e1 — ${RARE} full story of the verdict → memory/e1.md`);
    expect(c.indexOf('- e1')).toBeLessThan(c.indexOf('- e2')); expect(c.indexOf('- e2')).toBeLessThan(c.indexOf('- e3'));
    expect(c).not.toContain('- e4'); expect(c).not.toContain('- e5'); expect(c).not.toContain('filler-');
    expect((c.match(/^- /gm) ?? []).length).toBe(3);
    expect(c).not.toContain('](');
  });
  it('the event counts what matched, names basenames only, and carries loaded + sources', () => {
    writeIndex(baseIndex()); writeArchive(lines());
    const r = rig(); const out = callsUntilFire(r);
    const e = r.fired[0]!;
    expect(e).toMatchObject({ matched: 4, shown: ['e1.md', 'e2.md', 'e3.md'], chars: out.content.length - 'out'.length, loaded: 12, sources: { archive: lines().length, unindexed: 0 }, dangling: lines().length });
    expect(e.entriesScanned).toBe(lines().length);
    expect(e.sha256).toBe(createHash('sha256').update(out.content.slice(0, -3)).digest('hex').slice(0, 16));
    expect(e.sha256).toMatch(/^[0-9a-f]{16}$/);
    expect(typeof e.ms).toBe('number');
    const json = JSON.stringify(e);
    expect(json).not.toMatch(/zephyrine|story|verdict|PRIOR CONTEXT/);
    expect(Object.keys(e).sort()).toEqual(['calls', 'chars', 'dangling', 'entriesScanned', 'loaded', 'matched', 'ms', 'sha256', 'shown', 'sources']);
  });
  it('an archive line and its own memory file are one entry (the archive line text wins)', () => {
    writeIndex(baseIndex()); writeArchive([...fillers(20), `[dup](memory/dup.md) — index wording ${RARE}`]);
    writeMem('dup', `frontmatter wording ${RARE}`);
    const c: string = callsUntilFire(rig()).content;
    expect(c).toContain('index wording'); expect(c).not.toContain('frontmatter wording');
    expect((c.match(/dup\.md/g) ?? []).length).toBe(1);
  });
  it('retired checkpoints and HISTORY ONLY memories are not shown; the newest checkpoint (by name date) may be', () => {
    writeIndex(baseIndex());
    writeArchive([...fillers(20),
      `[old](memory/session-resume-2026-01-01.md) — ${RARE} old checkpoint`,
      `[new](memory/session-resume-2026-02-01.md) — ${RARE} newest checkpoint`,
      `[other](memory/resume-0123abcd-x.md) — ${RARE} other session checkpoint`,
      `[hist](memory/hist.md) — ${RARE} retired note`]);
    const a = writeMem('session-resume-2026-01-01', 'old'); const b = writeMem('session-resume-2026-02-01', 'new');
    const o = writeMem('resume-0123abcd-x', 'other'); const h = writeMem('hist', 'h', 'b', cortex, 'HISTORY ONLY - superseded\n');
    fs.utimesSync(a, 1000, 1000); fs.utimesSync(o, 1500, 1500); fs.utimesSync(b, 5000, 5000); fs.utimesSync(h, 9000, 9000);
    const c: string = callsUntilFire(rig()).content;
    expect(c).toContain('newest checkpoint');
    for (const bad of ['old checkpoint', 'other session checkpoint', 'retired note']) expect(c).not.toContain(bad);
    fs.utimesSync(writeMem('session-resume-2026-01-02', `${RARE} unindexed old checkpoint`), 2000, 2000);
    _resetWorkRecallCacheForTests();
    expect(collectEntries(env(), proj).some((e) => e.base === 'session-resume-2026-01-02.md')).toBe(false);
  });
  it('the arrow path is relative to the memory root; a long entry is cut at 200 chars with an ellipsis', () => {
    writeIndex(baseIndex()); writeArchive([...fillers(20), `[long](memory/long.md) — ${RARE} ${'word '.repeat(80)}`]); writeMem('long', 'exists');
    const out = callsUntilFire(rig(env({ CORTEX_WORK_RECALL_EVERY: '3' }))).content as string;
    const line = out.split('\n').find((l) => l.startsWith('- long'))!.replace('</system-reminder>', '');
    expect(line.endsWith('→ memory/long.md')).toBe(true);
    expect(line).toContain('…'); expect(line.length).toBeLessThan(260);
  });
  it('the whole prepended string stays within 900 chars even with three huge entries and long paths', () => {
    const big = (n: number): string => `[huge-${n}](memory/${'very-long-directory-name-'.repeat(2)}${n}.md) — ${RARE} ${'x'.repeat(600)}`;
    writeIndex(baseIndex()); writeArchive([...fillers(20), big(1), big(2), big(3), big(4)]);
    const out = callsUntilFire(rig()).content as string;
    expect(out.length - 'out'.length).toBeLessThanOrEqual(900);
    expect(out.startsWith('<system-reminder>')).toBe(true);
    for (const n of [0, 1, 2, 3]) {
      const f = formatWorkRecallReminder(Array.from({ length: n }, (_, i) => ({ text: 'z'.repeat(1000), rel: `memory/f${i}.md` })));
      expect(f.text.length).toBeLessThanOrEqual(900); expect(f.text.endsWith('</system-reminder>\n\n')).toBe(true);
    }
  });
});

describe('reminder format', () => {
  it('three entries are shown only when each keeps >= 120 chars of room; otherwise two, then one', () => {
    const long = 'w'.repeat(600);
    const shortRel = formatWorkRecallReminder(Array.from({ length: 3 }, (_, i) => ({ text: long, rel: `memory/e${i}.md` })));
    expect(shortRel.shown).toBe(3);
    const longRel = formatWorkRecallReminder(Array.from({ length: 3 }, (_, i) => ({ text: long, rel: `memory/${'long-directory-name-'.repeat(2)}e${i}.md` })));
    expect(longRel.shown).toBe(2);
    const quoted = longRel.text.split('\n').filter((l) => l.startsWith('- '));
    expect(quoted).toHaveLength(2);
    for (const q of quoted) { const body = q.slice(2, q.indexOf(' → ')); expect(body.length).toBeGreaterThanOrEqual(120); expect(body.endsWith('…')).toBe(true); }
    expect(longRel.text.length).toBeLessThanOrEqual(900);
    const hugeRel = formatWorkRecallReminder(Array.from({ length: 3 }, (_, i) => ({ text: long, rel: `…${'d'.repeat(79)}${i}` })));
    expect(hugeRel.shown).toBeGreaterThanOrEqual(1); expect(hugeRel.text.length).toBeLessThanOrEqual(900);
  });
  it('the head is the new wording', () => {
    const t = formatWorkRecallReminder([]).text;
    expect(t.startsWith('<system-reminder>PRIOR CONTEXT CHECK (automatic, after several tool calls on one task): your memory index is already in front of you — before you derive, diagnose or rebuild further, check what is NOT: the memory archive, memories outside the index, and past sessions. Search them for the subject at hand; open a memory before relying on it.</system-reminder>')).toBe(true);
  });
});

describe('newest checkpoint by the date in its name', () => {
  const bases = (): string[] => collectEntries(env(), proj).map((e) => e.base).filter((b) => /resume-/.test(b)).sort();
  const mk = (name: string, mtime: number): void => { fs.utimesSync(writeMem(name, `${name} summary`), mtime, mtime); };
  it('checkpointStamp parses the date and suffix; names without one never win', () => {
    expect(checkpointStamp('session-resume-2026-12-06m.md')).toEqual({ date: '2026-12-06', suffix: 'm' });
    expect(checkpointStamp('session-resume-battery-2026-11-14.md')).toEqual({ date: '2026-11-14', suffix: '' });
    expect(checkpointStamp('session-resume-2026-12-09.md')).toEqual({ date: '2026-12-09', suffix: '' });
    expect(checkpointStamp('resume-0123abcd-2026-12-30-x.md')).toBeNull();
    expect(checkpointStamp('session-resume-notes.md')).toBeNull();
    expect(checkpointStamp('session-resume-2026-13-45.md')).toBeNull();
  });
  it('an older checkpoint edited later (newer mtime) does not become the newest', () => {
    mk('session-resume-2026-11-01', 9_000_000); mk('session-resume-2026-12-01', 1000);
    expect(bases()).toEqual(['session-resume-2026-12-01.md']);
  });
  it('session-resume-battery-2026-11-14 is older than session-resume-2026-12-06m (a lexicographic sort would get it wrong)', () => {
    mk('session-resume-battery-2026-11-14', 9_000_000); mk('session-resume-2026-12-06m', 1000);
    expect(bases()).toEqual(['session-resume-2026-12-06m.md']);
  });
  it('same date: suffix order decides (a < b < … < z < aa < none-before), then mtime for an identical date and suffix', () => {
    mk('session-resume-2026-12-06', 9_000_000); mk('session-resume-2026-12-06b', 500); mk('session-resume-2026-12-06m', 1000);
    expect(bases()).toEqual(['session-resume-2026-12-06m.md']);
    mk('session-resume-battery-2026-12-06m', 2000);                                    // same date and suffix as 06m, newer mtime
    expect(bases()).toEqual(['session-resume-battery-2026-12-06m.md']);
  });
  it('resume-<hex> never wins; with no parsable date nothing is kept', () => {
    mk('resume-0123abcd-2026-12-30-x', 9_000_000); mk('session-resume-2026-01-01', 1000);
    expect(bases()).toEqual(['session-resume-2026-01-01.md']);
    fs.rmSync(path.join(cortex, 'memory', 'session-resume-2026-01-01.md')); _resetWorkRecallCacheForTests();
    expect(bases()).toEqual([]);
  });
});

describe('later fires, shown entries, new task', () => {
  it('a later fire with no NEW entry emits nothing, returns the same result and banks no-new-entries', () => {
    writeIndex(baseIndex()); writeArchive([...fillers(20), `[e1](memory/e1.md) — ${RARE} story`]);
    const r = rig(); const first = callsUntilFire(r); expect(first.content).toContain('- e1 —');
    adv(61); for (let i = 0; i < 2; i++) r.step();
    const res = { content: 'plain' };
    noteToolCall(r.s, { name: 'Bash', input: { command: 'again' } }, { env: env() });
    const out = applyWorkRecall({ env: env(), result: res, state: r.s, projectDir: proj, now, onPass: (x) => r.passes.push(x) });
    expect(out).toBe(res);
    expect(r.passes).toHaveLength(1);
    expect(r.passes[0]).toMatchObject({ outcome: 'no-new-entries', matched: 0 });
    expect(Object.keys(r.passes[0]!).sort()).toEqual(['calls', 'entriesScanned', 'matched', 'ms', 'outcome']);
    expect(r.s.injections).toBe(1);                                         // not counted as an injection
  });
  it('a later fire DOES emit when a new matching entry appeared, and never repeats the shown one', () => {
    writeIndex(baseIndex()); writeArchive([...fillers(20), `[e1](memory/e1.md) — ${RARE} story`]);
    const r = rig(); callsUntilFire(r);
    writeMem('fresh-find', `zephyrine quillon marlowe fresh`);
    adv(61); let out: any = null; for (let i = 0; i < 3; i++) out = r.step();
    expect(out.content).toContain('fresh-find'); expect(out.content).not.toContain('- e1 —');
    expect(r.s.injections).toBe(2);
  });
  it('shown entries are not repeated in a new task; its first fire still emits the head', () => {
    writeIndex(baseIndex()); writeArchive([...fillers(20), `[e1](memory/e1.md) — ${RARE} story`]);
    const r = rig(); expect(callsUntilFire(r).content).toContain('- e1 —');
    setWorkRecallPrompt(r.s, `another task on ${RARE} again`); adv(61);
    const out = callsUntilFire(r);
    expect(out.content).toContain('PRIOR CONTEXT CHECK'); expect(out.content).not.toContain('- e1 —');
  });
  it('a new user prompt starts a new task whose first fire emits again', () => {
    writeIndex(baseIndex()); const r = rig(); callsUntilFire(r);
    setWorkRecallPrompt(r.s, 'something else'); adv(61);
    expect(callsUntilFire(r)).not.toBeNull(); expect(r.s.injections).toBe(2);
  });
});

describe('result handling', () => {
  it('loopToolBlock and non-string results are untouched and do not consume the fire', () => {
    writeIndex(baseIndex()); const r = rig();
    r.step(); r.step();
    const blocked = { content: 'blocked', metadata: { loopToolBlock: true } };
    noteToolCall(r.s, { name: 'Bash', input: { command: 'q' } }, { env: env() });
    expect(applyWorkRecall({ env: env(), result: blocked, state: r.s, projectDir: proj, now })).toBe(blocked);
    const odd = { content: ['a'] as unknown as string };
    expect(applyWorkRecall({ env: env(), result: odd, state: r.s, projectDir: proj, now })).toBe(odd);
    expect(r.s.taskFires).toBe(0);
    expect(r.step().content).toContain('PRIOR CONTEXT CHECK');
  });
  it('never mutates the input result', () => {
    writeIndex(baseIndex()); const r = rig(); const input = { content: 'out', is_error: false };
    for (let i = 0; i < 3; i++) noteToolCall(r.s, { name: 'Bash', input: { command: `c${i}` } }, { env: env() });
    const out = applyWorkRecall({ env: env(), result: input, state: r.s, projectDir: proj, now });
    expect(out).not.toBe(input); expect(input.content).toBe('out'); expect(out.is_error).toBe(false);
  });
});

describe('fs: caching, caps, fail open', () => {
  const counting = (): { io: WorkRecallIO; reads: Array<{ p: string; max: number }> } => {
    const reads: Array<{ p: string; max: number }> = [];
    return { reads, io: { ...defaultWorkRecallIO, read: (p, max) => { reads.push({ p, max }); return defaultWorkRecallIO.read(p, max); } } };
  };
  it('an unchanged file is never re-read; a changed one is', () => {
    writeIndex(baseIndex()); writeArchive([`[e1](memory/e1.md) — ${RARE} story`]); writeMem('e1', 'e1 desc'); writeMem('e2', 'e2 desc');
    const { io, reads } = counting(); const r = rig(env(), io);
    callsUntilFire(r); const first = reads.length; expect(first).toBeGreaterThan(0);
    adv(61); for (let i = 0; i < 3; i++) r.step();
    expect(reads.length).toBe(first);                                       // second fire: stat only
    const f = writeMem('e2', 'e2 desc changed and longer'); fs.utimesSync(f, 9e6, 9e6);
    adv(61); for (let i = 0; i < 3; i++) r.step();
    expect(reads.length).toBe(first + 1);
  });
  it('reads at most 256 KB of an index and the first 1200 bytes of a memory file; a half line is never used', () => {
    const big = Array.from({ length: 6000 }, (_, i) => `[b${i}](memory/b${i}.md) — filler line number ${i} with some words`);
    writeIndex(big); writeArchive(big); writeMem('m1', 'desc', 'x'.repeat(5000));
    const { io, reads } = counting(); const r = rig(env(), io); callsUntilFire(r);
    expect(reads.find((x) => x.p.endsWith('MEMORY.md'))!.max).toBe(256 * 1024);
    expect(reads.find((x) => x.p.endsWith('MEMORY.archive.md'))!.max).toBe(256 * 1024);
    expect(reads.find((x) => x.p.endsWith('m1.md'))!.max).toBe(1200);
  });
  it('indexes at most 1500 memory files (the newest win)', () => {
    writeIndex([]);
    for (let i = 0; i < 1520; i++) { const f = writeMem(`mem-${String(i).padStart(4, '0')}`, `d ${i}`); fs.utimesSync(f, 1000 + i, 1000 + i); }
    const entries = collectEntries(env(), undefined);
    expect(entries.length).toBe(1500);
    expect(entries.some((e) => e.base === 'mem-1519.md')).toBe(true); expect(entries.some((e) => e.base === 'mem-0000.md')).toBe(false);
  });
  it('a throwing fs never throws out and never loses the tool result', () => {
    const boom = (): never => { throw new Error('disk gone'); };
    const io: WorkRecallIO = { readdir: boom, stat: boom, read: boom };
    const r = rig(env(), io);
    let out: any; expect(() => { for (let i = 0; i < 4; i++) out = r.step(); }).not.toThrow();
    expect(String(out.content).endsWith('out')).toBe(true);
    const throwingClock = applyWorkRecall({ env: env(), result: { content: 'c' }, state: Object.assign(new WorkRecallState(), { sinceFire: 9 }), now: () => { throw new Error('clock'); } });
    expect(throwingClock.content).toBe('c');
  });
  it('a throwing observer never breaks the result', () => {
    writeIndex(baseIndex()); const r = rig(); let out: any;
    for (let i = 0; i < 3; i++) {
      noteToolCall(r.s, { name: 'Bash', input: { command: `c${i}` } }, { env: env() });
      out = applyWorkRecall({ env: env(), result: { content: 'out' }, state: r.s, projectDir: proj, now, onFire: () => { throw new Error('obs'); } });
    }
    expect(out.content).toContain('PRIOR CONTEXT CHECK');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Second part: the reference search keyed on the agent's own statement (no model, no judge)
// ---------------------------------------------------------------------------------------------------------------------------------------------
const senv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => env({ CORTEX_WORK_RECALL_SEARCH: 'true', ...extra });
const STATEMENT = 'I will check why the session compacts right after resume by reading the compaction threshold and the output cap reserve.';
const memFile = (name: string): string => path.join(cortex, 'memory', name);
const hit = (over: Partial<RecallHit> = {}): RecallHit => {
  const abs = over.abs ?? memFile('feedback-compaction.md');
  return { label: 'memory', file: abs, abs, start: 3, end: 18, score: 0.9, text: 'Compaction fires at the threshold minus the reserve. If the cap is raised, the reserve must grow too.', ...over };
};
/** a second, DIFFERENT passage (shares session / compact / resum / reserv with the query, and `reserv` with `hit()`), so two quoted hits keep a rare term each */
/** body filler so a short test passage clears the 60-char minimum body (WORK_RECALL_MIN_BODY_CHARS); it shares no term with any query here */
const PAD = ' Never mind: unrelated filler sentence so the passage clears the body-length minimum.';   // (carries a caution word: such a passage is a LESSON, which takes the normal gate)
const PLAIN = ' Additional unrelated filler sentence so the passage clears the body-length minimum.';   // (no caution word: an OTHER passage)
const hitB = (over: Partial<RecallHit> = {}): RecallHit => hit({ abs: memFile('b.md'), file: memFile('b.md'), score: 0.8, text: 'The session compacts right after resume when the reserve is too small for the output cap. Never ignore it.', ...over });
/** hits that share the compaction / threshold / reserve vocabulary of `hit()` and each carry ONE word of the task prompt only they have (a rare term per hit) */
const UNIQ = ['zephyrine', 'quillon', 'marlowe', 'tessera', 'oriel'];
const hitN = (i: number, over: Partial<RecallHit> = {}): RecallHit => hit({ abs: memFile(`n${i}.md`), file: memFile(`n${i}.md`), score: 0.9 - i * 0.01, text: `Compaction threshold and reserve notes, ${UNIQ[i % UNIQ.length]} case number ${i}. Never skip this.`, ...over });
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
interface SRig {
  s: WorkRecallState; queries: string[]; opts: Array<{ includeCheckpoints: boolean }>; searches: WorkRecallSearchEvent[]; refs: WorkRecallRefsEvent[]; fired: WorkRecallReminderEvent[]; injected: string[];
  step: (statement?: string, content?: any, meta?: any) => any; answer: { fn: (q: string) => Promise<RecallResult> | RecallResult };
  sid: { v: string | undefined };
}
function srig(e = senv(), prompt = `work on ${RARE} handling`, cmds?: string[]): SRig {
  clock = 1_000_000;
  const s = new WorkRecallState(); setWorkRecallPrompt(s, prompt);
  const r: SRig = { s, queries: [], opts: [], searches: [], refs: [], fired: [], injected: [], answer: { fn: () => ({ hits: [], mode: 'sgrep' as const }) }, sid: { v: undefined }, step: () => null };
  let i = 0;
  const search = (q: string, o: { includeCheckpoints: boolean }): Promise<RecallResult> => { r.queries.push(q); r.opts.push(o); return Promise.resolve(r.answer.fn(q)); };
  r.step = (statement?: string, content: any = 'out', metadata?: any) => {
    noteToolCall(s, { name: 'Bash', input: { command: cmds ? cmds[i++ % cmds.length]! : `step ${i++}` } }, { env: e });
    return applyWorkRecall({
      env: e, result: { content, metadata }, state: s, projectDir: proj, now, search, statement, injectedFiles: () => r.injected, sessionId: () => r.sid.v,
      onFire: (x) => r.fired.push(x), onSearch: (x) => r.searches.push(x), onRefs: (x) => r.refs.push(x),
    });
  };
  return r;
}
/** run steps until the first due fire (calls 1..3), returning that step's result */
const fireOnce = (r: SRig, statement: string | undefined = STATEMENT): any => { r.step(statement); r.step(statement); return r.step(statement); };
const isContextRefs = (c: string): boolean => c.startsWith('<system-reminder>PRIOR CONTEXT (automatic: a search of your memory and past sessions for what you just said you are doing found these passages;');
const isLessonRefs = (c: string): boolean => c.startsWith('<system-reminder>PRIOR LESSON (automatic: a search keyed on your recent tool calls found an earlier lesson or failure on this subject — quoted verbatim; open the cited lines before relying on it, ignore it if it is not about this task):');
const isRefs = (c: string): boolean => isContextRefs(c) || isLessonRefs(c);

describe('search part: dark and switches', () => {
  it('workRecallSearchEnabled: on with the lever unless CORTEX_WORK_RECALL_SEARCH=false', () => {
    expect(workRecallSearchEnabled(ON)).toBe(true);
    expect(workRecallSearchEnabled({ ...ON, CORTEX_WORK_RECALL_SEARCH: 'false' } as any)).toBe(false);
    expect(workRecallSearchEnabled({ CORTEX_WORK_RECALL_SEARCH: 'true' } as any)).toBe(false);   // the lever itself is off
    expect(workRecallSearchEnabled({ CORTEX_WORK_RECALL: 'true' } as any)).toBe(false);          // CORTEX_RECALL missing
  });
  it('lever off: same object back, the search is never called, no file read, no statement kept, no pending result', () => {
    const reads: string[] = [];
    const spy: WorkRecallIO = { readdir: (d) => { reads.push(d); return []; }, stat: (p) => { reads.push(p); return null; }, read: (p) => { reads.push(p); return null; } };
    const boom = (): Promise<RecallResult> => { throw new Error('search must not run'); };
    for (const e of [{} as NodeJS.ProcessEnv, { CORTEX_WORK_RECALL: 'true', CORTEX_WORK_RECALL_SEARCH: 'true' } as NodeJS.ProcessEnv, { CORTEX_RECALL: 'true', CORTEX_WORK_RECALL_SEARCH: 'true' } as NodeJS.ProcessEnv]) {
      const s = new WorkRecallState(); s.sinceFire = 99;
      const res = { content: 'out' };
      expect(applyWorkRecall({ env: e, result: res, state: s, projectDir: proj, io: spy, now, statement: STATEMENT, search: boom, sessionId: () => { throw new Error('no'); }, injectedFiles: () => { throw new Error('no'); } })).toBe(res);
      expect(s.statement).toBe(''); expect(s.pendingRefs).toBeNull(); expect(s.searchStartedAt).toBeNull(); expect(s.searchToken).toBe(0);
    }
    expect(reads).toEqual([]);
  });
  it('workRecallStepText stores nothing when dark: null for lever off, search off and sub-agents; visible text blocks only (thinking never read)', () => {
    const content = [
      { type: 'thinking', thinking: 'SECRET REASONING about zebra', signature: 'sig' },
      { type: 'text', text: '  I will check\n the compaction  threshold. <system-reminder>machine wrapper</system-reminder>' },
      { type: 'redacted_thinking', data: 'xx' },
      { type: 'tool_use', toolUse: { id: 'a', name: 'Read', input: { file_path: '/x' } } },
      { type: 'text', text: 'and the reserve.' },
    ];
    expect(workRecallStepText(content, {} as any)).toBeNull();
    expect(workRecallStepText(content, { CORTEX_WORK_RECALL: 'true' } as any)).toBeNull();
    expect(workRecallStepText(content, { ...ON, CORTEX_WORK_RECALL_SEARCH: 'false' } as any)).toBeNull();
    expect(workRecallStepText(content, { ...ON, CORTEX_AGENT_DEPTH: '1' } as any)).toBeNull();
    expect(workRecallStepText('not an array', ON)).toBeNull();
    const t = workRecallStepText(content, ON)!;
    expect(t).toBe('I will check the compaction threshold. and the reserve.');
    expect(t).not.toContain('zebra'); expect(t).not.toContain('machine wrapper');
    expect(workRecallStepText([{ type: 'tool_use', toolUse: {} }], ON)).toBe('');                 // no visible text: empty, never invented
  });
  it('CORTEX_WORK_RECALL_SEARCH=false: the index reminder is unchanged and no search ever starts', async () => {
    writeIndex(baseIndex());
    const r = srig(senv({ CORTEX_WORK_RECALL_SEARCH: 'false' }));
    const out = fireOnce(r);
    expect(out.content.startsWith('<system-reminder>PRIOR CONTEXT CHECK')).toBe(true);
    await flush(); expect(r.queries).toEqual([]); expect(r.s.statement).toBe(''); expect(r.s.pendingRefs).toBeNull(); expect(r.searches).toEqual([]);
  });
});

const ringOf = (s: WorkRecallState, ...snips: string[]): void => { for (const x of snips) s.record(x); };
const MAIL_RING = ['Bash: python3 ~/scripts/mail.py send peer "$(cat /tmp/body.txt)"', 'Write: /tmp/body.txt', 'Bash: grep -n backtick notes.md'];
const SCHEDULED = '[scheduled [mail poll]] [mail poll] check mail and reply to anything waiting for an answer';

describe('subject terms (E2: a stance is not a subject)', () => {
  it('stemmed content words count; grammar, tool noise, short and numeric tokens do not', () => {
    const t = subjectTerms('Checking compaction thresholds in 2026 with the grep tool, reading output');
    expect([...t]).toEqual(expect.arrayContaining(['compaction', 'threshold']));
    for (const bad of ['with', 'grep', 'tool', '2026', 'the', 'in']) expect(t.has(bad)).toBe(false);
  });
  it('stance and process words never count, whatever their form (E2 concession paragraph)', () => {
    const t = subjectTerms("That's a fair and needed challenge. You're right, your explanation is better than mine; I agree and concede the point. Thanks, noted, I think so; going to start working on the next step, first things first.");
    expect([...t]).toEqual([]);
    for (const w of ['mine', 'challenge', 'agree', 'agreed', 'concede', 'fair', 'right', 'wrong', 'better', 'worse', 'explanation', 'hypothesis', 'point', 'reply', 'answer', 'question', 'thanks', 'sorry', 'understood', 'noted', 'think', 'believe', 'seems', 'look', 'looks', 'going', 'doing', 'done', 'next', 'first', 'then', 'now', 'will', 'want', 'need', 'start', 'starting', 'continue', 'finish', 'step', 'steps', 'work', 'working', 'thing', 'things', 'something', 'anything'])
      expect(subjectTerms(`${w} ${w}s ${w}ing`).has(w)).toBe(false);
  });
  it('identifier-shaped tokens of the ORIGINAL text always count, whole: file names, lever names, commands, versions, dotfiles, paths (last segment)', () => {
    expect(identifierTokens('Read: packages/core/src/recall/workRecall.ts then CORTEX_OUTPUT_CAP_TOKENS in .env and job.sh v4.141.28 via mail-poll, utf8')).toEqual(['workrecall.ts', 'cortex_output_cap_tokens', '.env', 'job.sh', 'v4.141.28', 'mail-poll']);
    const t = subjectTerms('run job.sh, then check .env and 4.141.28');   // (a bare version)
    for (const id of ['job.sh', '.env', '4.141.28']) expect(t.has(id)).toBe(true);               // their parts alone (job, sh, env) would all be too short or noise
    expect(identifierTokens('python3 utf8 and e.g. etc. the end. -n --json ~/x/ plain words only')).toEqual([]);
    expect(subjectTerms('python3 utf8 sha256 base64').size).toBe(0);                              // interpreter / encoding names are not subject matter
  });
});

describe('search part: the query is THE WORK', () => {
  it('tools only when the agent wrote no text; a scheduled prompt contributes nothing (E1)', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, SCHEDULED); ringOf(s, ...MAIL_RING);
    const q = buildSearchQuery(s)!;
    expect(q.source).toBe('tools'); expect(q.query).toBe(MAIL_RING.join(' ')); expect(q.query).not.toMatch(/mail poll|scheduled|check mail/);
    expect(q.terms.has('mail.py')).toBe(true); expect(q.terms.has('body.txt')).toBe(true); expect(q.terms.has('backtick')).toBe(true);
  });
  it('a poll prompt without the scheduled wrapper is not a typed request either', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, '[mail poll] read the mail now and act on it'); ringOf(s, ...MAIL_RING);
    expect(buildSearchQuery(s)!.source).toBe('tools');
  });
  it('a typed prompt adds its FIRST 200 chars: tools+prompt', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, `why is fuzzycortex compacting constantly ${'p'.repeat(300)}`); ringOf(s, ...MAIL_RING);
    const q = buildSearchQuery(s)!;
    expect(q.source).toBe('tools+prompt'); expect(q.query.startsWith(MAIL_RING.join(' '))).toBe(true);
    expect(q.query).toContain('why is fuzzycortex compacting constantly'); expect(q.query).not.toContain('p'.repeat(200));   // 200 chars of prompt, of which the lead is words
    expect(q.query.length).toBeLessThanOrEqual(500);
  });
  it('a statement that names subject terms is appended: tools+statement, and tools+statement+prompt with a typed prompt', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'investigate the session compaction problem'); ringOf(s, ...MAIL_RING);
    setWorkRecallStatement(s, 'Checking why the session compacts right after resume: reading the compaction threshold.');
    const q = buildSearchQuery(s)!;
    expect(q.source).toBe('tools+statement+prompt');
    expect(q.query.indexOf('grep -n backtick')).toBeLessThan(q.query.indexOf('Checking why the session')); expect(q.query.indexOf('Checking why the session')).toBeLessThan(q.query.indexOf('investigate the session'));
    const t = new WorkRecallState(); setWorkRecallPrompt(t, SCHEDULED); ringOf(t, ...MAIL_RING); setWorkRecallStatement(t, 'Checking why the session compacts right after resume: reading the compaction threshold.');
    expect(buildSearchQuery(t)!.source).toBe('tools+statement');
  });
  it('a concession statement (< 2 subject terms) is NOT in the query (E2) and, alone, does not start a search', () => {
    const concession = 'That is a fair and needed challenge. You are right, your explanation is better than mine.';
    const s = new WorkRecallState(); setWorkRecallPrompt(s, SCHEDULED); ringOf(s, ...MAIL_RING); setWorkRecallStatement(s, concession);
    const q = buildSearchQuery(s)!; expect(q.source).toBe('tools'); expect(q.query).not.toContain('challenge');
    const lone = new WorkRecallState(); setWorkRecallPrompt(lone, SCHEDULED); setWorkRecallStatement(lone, concession);
    expect(buildSearchQuery(lone)).toBeNull();
    const short = new WorkRecallState(); setWorkRecallPrompt(short, SCHEDULED); setWorkRecallStatement(short, 'Checking compaction.');   // < 20 chars would not count either
    expect(buildSearchQuery(short)).toBeNull();
  });
  it('the ring is too short: statement+prompt, statement alone, prompt alone; nothing qualifies: null', () => {
    const mk = (prompt: string, st: string, ring: string[] = ['Bash: ls']): WorkRecallState => { const s = new WorkRecallState(); setWorkRecallPrompt(s, prompt); ringOf(s, ...ring); setWorkRecallStatement(s, st); return s; };
    const ST = 'Reading the compaction threshold and the output cap reserve for fuzzycortex.';
    expect(buildSearchQuery(mk('why is fuzzycortex compacting constantly', ST))!.source).toBe('statement+prompt');
    expect(buildSearchQuery(mk(SCHEDULED, ST))!.source).toBe('statement');
    expect(buildSearchQuery(mk('why is fuzzycortex compacting constantly after the resume', ''))!.source).toBe('prompt');
    expect(buildSearchQuery(mk('why is fuzzycortex compacting constantly', ''))).toBeNull();                          // 3 subject terms: too thin to search on (WORK_RECALL_MIN_QUERY_TERMS = 4)
    expect(buildSearchQuery(mk(SCHEDULED, ''))).toBeNull();
    expect(buildSearchQuery(mk('ok go ahead', '', ['Bash: ls', 'Bash: git status']))).toBeNull();                       // tools + prompt hold < 2 subject terms: no search
    expect(buildSearchQuery(new WorkRecallState())).toBeNull();
  });
  it('the whole query is <= 500 chars; the most recent snippets win the tool-call room; statement keeps its LAST chars; the prompt its first', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, `${'zephyrine '.repeat(60)}`);
    for (let i = 0; i < 9; i++) s.record(`Bash: step number ${i} ${'x'.repeat(100)} compaction${i}`);
    setWorkRecallStatement(s, `${'alpha '.repeat(100)} the final compaction threshold reserve`);
    const q = buildSearchQuery(s)!;
    expect(q.query.length).toBeLessThanOrEqual(500); expect(q.source).toBe('tools+statement+prompt');
    expect(q.query).toContain('compaction8'); expect(q.query).not.toContain('compaction2'); expect(q.query).toContain('final compaction threshold reserve');
  });
  it('the state keeps the most recent NON-EMPTY statement, the LAST 600 chars of it; empty input changes nothing', () => {
    const s = new WorkRecallState();
    setWorkRecallStatement(s, 'first statement'); setWorkRecallStatement(s, '   '); setWorkRecallStatement(s, undefined); expect(s.statement).toBe('first statement');
    setWorkRecallStatement(s, `${'a'.repeat(500)} ${'b'.repeat(500)}`); expect(s.statement.length).toBe(600); expect(s.statement.endsWith('b'.repeat(500))).toBe(true);
  });
  it('a new task clears the statement', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'task one'); setWorkRecallStatement(s, STATEMENT); const g = s.generation;
    setWorkRecallPrompt(s, 'task one'); expect(s.statement).toBe(STATEMENT); expect(s.generation).toBe(g);
    setWorkRecallPrompt(s, 'task two'); expect(s.statement).toBe(''); expect(s.generation).toBe(g + 1);
  });
  it('through the lens: a tool-first agent (no text at all, scheduled prompt) searches with its tool calls only (E1); a ring without subject terms starts no search', async () => {
    writeIndex(baseIndex());
    const r = srig(senv(), SCHEDULED, ['python3 ~/scripts/mail.py send peer "$(cat /tmp/body.txt)"', 'grep -n backtick notes.md', 'cat /tmp/body.txt']); r.answer.fn = () => ({ hits: [], mode: 'sgrep' });
    fireOnce(r, ''); await flush();
    expect(r.queries).toHaveLength(1); expect(r.queries[0]).toContain('mail.py send peer'); expect(r.queries[0]).not.toMatch(/mail poll|scheduled/);
    expect(r.searches[0]).toMatchObject({ outcome: 'no-hits', querySource: 'tools' });
    const none = srig(senv(), SCHEDULED); fireOnce(none, ''); await flush();                  // three `step N` snippets: no subject term, no statement, no typed prompt
    expect(none.queries).toEqual([]); expect(none.searches).toEqual([]); expect(none.s.searchStartedAt).toBeNull();
  });
  it('through the lens: statement + typed prompt + tools: querySource, queryChars, subjectTerms; the engine is called with includeCheckpoints', async () => {
    writeIndex(baseIndex());
    const a = srig(); fireOnce(a); await flush();
    expect(a.queries).toHaveLength(1); expect(a.queries[0]).toContain(STATEMENT); expect(a.queries[0]).toContain(RARE.split(' ')[0]!);
    expect(a.searches[0]).toMatchObject({ querySource: 'tools+statement+prompt', queryChars: a.queries[0]!.length });
    expect(a.searches[0]!.subjectTerms).toBe(subjectTerms(a.queries[0]!).size); expect(a.searches[0]!.subjectTerms).toBeGreaterThanOrEqual(WORK_RECALL_MIN_QUERY_TERMS); expect(WORK_RECALL_MIN_QUERY_TERMS).toBe(4);
    expect(a.opts).toEqual([{ includeCheckpoints: true }]);
  });
});

describe('search part: trigger, single flight, never awaited', () => {
  it('starts only on a due fire (not on earlier calls)', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.step(STATEMENT); r.step(STATEMENT); await flush(); expect(r.queries).toEqual([]);
    r.step(STATEMENT); await flush(); expect(r.queries.length).toBe(1);
  });
  it('a content-free ring + prompt starts no search (fewer than WORK_RECALL_MIN_QUERY_TERMS subject terms); one that names its subject does', async () => {
    writeIndex(baseIndex());
    const poor = srig(senv(), 'ok go ahead'); fireOnce(poor, ''); await flush();
    expect(poor.queries).toEqual([]); expect(poor.searches).toEqual([]); expect(poor.s.searchStartedAt).toBeNull();
    const withSt = srig(senv(), 'ok go ahead'); fireOnce(withSt, 'Checking mail and the running jobs.'); await flush();     // two subject terms (mail, job): the statement may join, the query is still too thin
    expect(withSt.queries).toEqual([]); expect(withSt.searches).toEqual([]);
    const four = srig(senv(), 'ok go ahead'); fireOnce(four, 'Checking the mail jobs, the compaction threshold and the reserve.'); await flush();
    expect(four.queries.length).toBe(1); expect(four.searches[0]).toMatchObject({ outcome: 'no-hits', querySource: 'tools+statement' });
    const rich = srig(); fireOnce(rich, ''); await flush(); expect(rich.queries.length).toBe(1);                              // the typed task prompt carries terms
  });
  it('a due fire that emitted NO index reminder still starts a search', async () => {
    writeIndex(baseIndex());
    const r = srig(); fireOnce(r); await flush();                                  // fire 1 (head)
    adv(61); for (let i = 0; i < 3; i++) r.step(STATEMENT);                         // fire 2: nothing new => no reminder
    await flush(); expect(r.queries.length).toBe(2);
  });
  it('is single-flight: while one search is unresolved a due fire starts no second one; after it settles a new one may', async () => {
    writeIndex(baseIndex());
    let release: (v: RecallResult) => void = () => {};
    const r = srig(); r.answer.fn = () => new Promise<RecallResult>((res) => { release = res; });
    fireOnce(r); expect(r.queries.length).toBe(1);
    adv(61); for (let i = 0; i < 3; i++) r.step(STATEMENT); expect(r.queries.length).toBe(1);
    release({ hits: [], mode: 'sgrep' }); await flush();
    adv(61); for (let i = 0; i < 3; i++) r.step(STATEMENT); expect(r.queries.length).toBe(2);
  });
  it('an in-flight search that never settles stops blocking after 5 minutes (no timer is used)', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => new Promise<RecallResult>(() => {});
    fireOnce(r); adv(61); for (let i = 0; i < 3; i++) r.step(STATEMENT); expect(r.queries.length).toBe(1);
    adv(300); for (let i = 0; i < 3; i++) r.step(STATEMENT); expect(r.queries.length).toBe(2);
  });
  it('the firing tool result is NOT held for the search: it comes back synchronously, without references', () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => new Promise<RecallResult>(() => {});
    const out = fireOnce(r);
    expect(out.content.startsWith('<system-reminder>PRIOR CONTEXT CHECK')).toBe(true); expect(out.content).not.toContain('found these passages');
  });
});

describe('search part: floor and filters', () => {
  const run = async (hits: RecallHit[], tweak?: (r: SRig) => void): Promise<SRig> => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => ({ hits, mode: 'sgrep' }); tweak?.(r); fireOnce(r); await flush(); return r;
  };
  it('no hits, below the floor, isolated-top exception, all filtered: the outcomes', async () => {
    expect((await run([])).searches[0]).toMatchObject({ outcome: 'no-hits', hits: 0, kept: 0 });
    const low = await run([hit({ score: 0.5 }), hitB({ score: 0.4 })]);
    expect(low.searches[0]).toMatchObject({ outcome: 'below-floor', hits: 2, kept: 0, topScore: 0.5 }); expect(low.s.pendingRefs).toBeNull();
    const iso = await run([hit({ score: 0.7 }), hitB({ score: 0.2 })]);          // 0.7 >= 0.65 and 0.5 ahead of #2: admitted (same rule as the per-prompt recall)
    expect(iso.searches[0]).toMatchObject({ outcome: 'queued', kept: 1 });
    const crowd = await run([hit({ score: 0.7 }), hitB({ score: 0.6 })]);       // top is not isolated: needs the 0.65 floor => 0.7 passes on its own, 0.6 does not
    expect(crowd.searches[0]).toMatchObject({ outcome: 'queued', kept: 1 });
    const crowd2 = await run([hit({ score: 0.64 }), hitB({ score: 0.6 })]);
    expect(crowd2.searches[0]!.outcome).toBe('below-floor');
    const floor = await run([hit({ score: 0.64 })], undefined); expect(floor.searches[0]!.outcome).toBe('below-floor');   // a lone 0.64 is neither >= 0.65 nor isolated
  });
  it('the CORTEX_RECALL_MIN_SCORE floor applies (the shared rule)', async () => {
    const r = await run([hit({ score: 0.8 }), hitB({ score: 0.75 })]);
    expect(r.searches[0]!.kept).toBe(2);
    clock = 0; writeIndex(baseIndex());
    const hi = srig(senv({ CORTEX_RECALL_MIN_SCORE: '0.9' })); hi.answer.fn = () => ({ hits: [hit({ score: 0.8 }), hitB({ score: 0.75 })], mode: 'sgrep' }); fireOnce(hi); await flush();
    expect(hi.searches[0]!.outcome).toBe('below-floor');
  });
  it('files the per-prompt recall injected (absolute path or basename) are dropped', async () => {
    const a = await run([hit()], (r) => { r.injected.push(memFile('feedback-compaction.md')); }); expect(a.searches[0]).toMatchObject({ outcome: 'all-filtered', hits: 1, kept: 0 });
    const b = await run([hit()], (r) => { r.injected.push('feedback-compaction.md'); }); expect(b.searches[0]!.outcome).toBe('all-filtered');
  });
  it('files this lens already showed are dropped', async () => {
    const a = await run([hit()], (r) => { r.s.shown.add(memFile('feedback-compaction.md')); }); expect(a.searches[0]!.outcome).toBe('all-filtered');
  });
  it('a file the agent is reading or editing right now (ring) is dropped by basename', async () => {
    const a = await run([hit()], (r) => { r.s.record('Read: /somewhere/else/feedback-compaction.md'); }); expect(a.searches[0]!.outcome).toBe('all-filtered');
    const b = await run([hit()], (r) => { r.s.record('Read: /somewhere/else/other.md'); }); expect(b.searches[0]!.outcome).toBe('queued');
  });
  it('retired checkpoints, HISTORY ONLY memories and the hot index are dropped; skills and knowledge are not memory-filtered', async () => {
    const hist = memFile('feedback-old.md'); fs.writeFileSync(hist, '---\nname: old\ndescription: d\n---\nHISTORY ONLY: superseded\nbody\n');
    const mk = (i: number, abs: string, over: Partial<RecallHit> = {}): RecallHit => hitN(i, { abs, file: abs, ...over });
    // (no checkpoint file exists on disk here, so no checkpoint is "the newest": all are dropped)
    const a = await run([mk(0, memFile('session-resume-2026-12-06a.md')), mk(1, memFile('resume-0123abcd-x.md'), { score: 0.88 }), mk(2, hist, { score: 0.87 }), mk(3, memFile('MEMORY.md'), { score: 0.86 })]);
    expect(a.searches[0]).toMatchObject({ outcome: 'all-filtered', hits: 4, kept: 0 });
    const sk = path.join(home, 'SKILL.md');
    const b = await run([mk(0, sk, { label: 'skill' })]); expect(b.searches[0]!.outcome).toBe('queued');
  });
  it('a history hit of the CURRENT session is dropped (by the session id in the doc name); another session stays', async () => {
    const doc = (sid8: string): string => path.join(home, `2026-12-09-claude-code-${sid8}-seg0001.md`);
    const mk = (sid8: string, score = 0.9): RecallHit => hitN(0, { label: 'history', abs: doc(sid8), file: doc(sid8), score, text: `${hitN(0).text} Compaction threshold reserve session resume compact handling.` });
    const a = await run([mk('8a2db62f')], (r) => { r.sid.v = '8a2db62f-d070-4fc3-8a09-16e8379bc901'; }); expect(a.searches[0]!.outcome).toBe('all-filtered');
    const b = await run([mk('11111111')], (r) => { r.sid.v = '8a2db62f-d070-4fc3-8a09-16e8379bc901'; }); expect(b.searches[0]!.outcome).toBe('queued');
  });
  it('keeps at most 2 hits, best score first, one per file', () => {
    const e = senv();
    const mk = (i: number, n: string, score: number): RecallHit => hitN(i, { abs: memFile(n), file: memFile(n), score });
    const sel = selectRefHits([mk(0, 'a.md', 0.95), mk(0, 'a.md', 0.94), mk(1, 'b.md', 0.93), mk(2, 'c.md', 0.92)], { env: e, shown: new Set(), ring: [], injected: [], queryTerms: subjectTerms(`compaction threshold reserve ${RARE}`) });
    expect(sel.kept.map((h) => h.base)).toEqual(['a.md', 'b.md']); expect(WORK_RECALL_REFS).toBe(2);
  });
  it('a throwing injected-files getter or session-id getter loses nothing', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => ({ hits: [hit()], mode: 'sgrep' });
    clock = 1_000_000; const s = r.s; let i = 0;
    for (let k = 0; k < 3; k++) { noteToolCall(s, { name: 'Bash', input: { command: `s ${i++}` } }, { env: senv() }); applyWorkRecall({ env: senv(), result: { content: 'out' }, state: s, projectDir: proj, now, statement: STATEMENT, search: async () => ({ hits: [hit()], mode: 'sgrep' as const }), injectedFiles: () => { throw new Error('x'); }, sessionId: () => { throw new Error('y'); }, onSearch: (x) => r.searches.push(x) }); }
    await flush(); expect(r.searches[0]!.outcome).toBe('queued');
  });
});

describe('search part: the agreement gate (lexical confirmation of the semantic match)', () => {
  const sel = (hits: RecallHit[], query: string, extra: Partial<Parameters<typeof selectRefHits>[1]> = {}) =>
    selectRefHits(hits, { env: senv(), shown: new Set(), ring: [], injected: [], queryTerms: subjectTerms(query), ...extra });
  const mem = (n: string, text: string, score = 0.9, over: Partial<RecallHit> = {}): RecallHit => hit({ abs: memFile(n), file: memFile(n), score, text: text.trim() ? text + PAD : text, ...over });
  const QUERY = 'compaction threshold reserve for fuzzycortex, CORTEX_OUTPUT_CAP_TOKENS in job.sh';
  it('constants: >= 2 shared terms, raw records need 3 and take one slot, rare = 10% of the raw hits (half under 20)', () => {
    expect(WORK_RECALL_MIN_SHARED).toBe(2); expect(WORK_RECALL_MIN_SHARED_RAW).toBe(3); expect(WORK_RECALL_MAX_RAW).toBe(1); expect(WORK_RECALL_RARE_FRAC).toBe(0.1); expect(WORK_RECALL_RARE_MIN_RAW).toBe(20);
  });
  it('a floor-passing hit sharing < 2 subject terms with the query is dropped and counted as disagreed', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => ({ hits: [hit({ text: `The compaction of the zebra herd is slow in winter.${PAD}` })], mode: 'sgrep' }); fireOnce(r); await flush();
    expect(r.searches[0]).toMatchObject({ outcome: 'all-filtered', hits: 1, kept: 0, disagreed: 1 }); expect(r.s.pendingRefs).toBeNull();
    const s1 = sel([mem('a.md', 'The compaction of the zebra herd is slow in winter.')], QUERY); expect(s1).toMatchObject({ kept: [], disagreed: 1 });
  });
  it('a rhetorical match shares nothing: stance words never count (E2)', () => {
    const q = 'Checking the index audit: the memory archive entries'; const passage = "That's a fair and needed challenge. You're right, I agree, that is the better explanation and I concede the point.";
    expect(sel([mem('a.md', passage)], 'a fair challenge, you are right, the better explanation, I agree and concede the point')).toMatchObject({ kept: [], disagreed: 1 });
    expect(sel([mem('a.md', passage)], q).disagreed).toBe(1);
  });
  it('two shared terms, one of them rare, keeps the hit', () => {
    const out = sel([mem('a.md', 'Compaction threshold notes for the session reserve.')], QUERY);       // single raw hit: no contrast, every term is rare
    expect(out.kept.map((h) => h.base)).toEqual(['a.md']); expect(out.disagreed).toBe(0); expect(out.rareTerms).toBeGreaterThanOrEqual(2);
  });
  it('rarity is judged against the STORE: with >= 20 raw hits a term must occur in at most 10% of them (field: "macbook", "memory", "work")', () => {
    const noise = Array.from({ length: 24 }, (_, i) => mem(`z${i}.md`, `Compaction reserve zebra ${letters(i)}ish unrelated passage ${i}.`, 0.2));
    const cand = mem('cand.md', 'Compaction reserve explained for the zebra case.');                                  // shares compaction + reserv, both in all 25 raw hits
    const a = sel([cand, ...noise], QUERY); expect(a.passing).toBe(1); expect(a.kept).toEqual([]); expect(a.disagreed).toBe(1);
    expect(a.rareTerms).toBe(0);                                                                           // ... and the query has no rare term at all (threshold / ids occur nowhere)
    const withRare = mem('cand2.md', 'Compaction reserve explained, see CORTEX_OUTPUT_CAP_TOKENS in the tuning notes.');   // + an identifier only this hit has: rare
    const b = sel([withRare, ...noise], QUERY); expect(b.kept.map((h) => h.base)).toEqual(['cand2.md']); expect(b.rareTerms).toBeGreaterThanOrEqual(1);   // the whole lever name and its parts (cortex, token) occur in 1 of 25
    // exactly 10% of 20 raw hits = 2 hits: still rare; 3 hits: not
    const bunch = (n: number): RecallHit[] => [...Array.from({ length: n }, (_, i) => mem(`r${i}.md`, `Threshold reserve story ${letters(i)}ish.`, i === 0 ? 0.9 : 0.2)), ...Array.from({ length: 20 - n }, (_, i) => mem(`q${i}.md`, `Unrelated ${letters(i + 9)}ish text ${i}.`, 0.2))];
    expect(sel(bunch(2), 'threshold reserve story').kept).toHaveLength(1); expect(sel(bunch(3), 'threshold reserve story').kept).toEqual([]);
  });
  it('under 20 raw hits the rule is "at most half" (a lone raw hit makes every term rare: nothing to contrast)', () => {
    const q = 'compaction threshold reserve';
    const same = (n: number): RecallHit[] => Array.from({ length: n }, (_, i) => mem(`s${i}.md`, 'Compaction threshold reserve rules.', 0.9 - i * 0.01));
    expect(sel(same(1), q).kept).toHaveLength(1);
    expect(sel(same(2), q).kept).toEqual([]);                                                              // every shared term is in 2 of 2: not rare
    const mixed = [mem('m0.md', 'Compaction threshold reserve rules for zephyrine.'), mem('m1.md', 'Compaction threshold reserve rules.'), mem('m2.md', 'Compaction threshold reserve rules.')];
    expect(sel(mixed, `${q} zephyrine`).kept.map((h) => h.base)).toEqual(['m0.md']);                       // zephyrine: 1 of 3 (<= 1.5): rare; the rest: 3 of 3
  });
  it('identifier-shaped tokens are subject terms of query AND passage (a lever name, a file name)', () => {
    const out = sel([mem('a.md', 'Set CORTEX_OUTPUT_CAP_TOKENS in job.sh, nothing else.')], 'Edit job.sh to set CORTEX_OUTPUT_CAP_TOKENS');
    expect(out.kept).toHaveLength(1);
    expect(sel([mem('a.md', 'Short notes.')], 'Edit job.sh to set CORTEX_OUTPUT_CAP_TOKENS')).toMatchObject({ kept: [], disagreed: 1 });
  });
  it('a hit with no text (or only whitespace) has no body: dropped as boilerplate, never quoted', () => {
    expect(sel([mem('a.md', ''), mem('b.md', '   ', 0.89)], QUERY)).toMatchObject({ kept: [], boilerplate: 2, disagreed: 0 });
  });
  it('raw records (history, commits) need >= 3 shared terms, and at most ONE may be quoted; curated hits fill first', () => {
    const q = 'compaction threshold reserve session resume zephyrine'; const doc = (n: string): string => path.join(home, n);
    const h2 = mem('h2.md', 'Compaction threshold talk.', 0.9, { label: 'history', abs: doc('2026-12-08-claude-code-0a1b2c3d-seg0001.md'), file: doc('2026-12-08-claude-code-0a1b2c3d-seg0001.md') });
    expect(sel([h2], q)).toMatchObject({ kept: [], disagreed: 1 });                                      // 2 shared: enough for memory, not for history
    const h3 = (n: string, score: number): RecallHit => mem('x.md', `Compaction threshold reserve talk ${n}.`, score, { label: 'history', abs: doc(`2026-12-08-claude-code-${n}-seg0001.md`), file: doc(`2026-12-08-claude-code-${n}-seg0001.md`) });
    expect(sel([h3('0a1b2c3d', 0.9)], q).kept).toHaveLength(1);
    expect(sel([h3('0a1b2c3d', 0.9), h3('1a1b2c3d', 0.89)], q + ' talk').kept.length).toBeLessThanOrEqual(1);   // (not rare when both carry it; one at most either way)
    const one = sel([h3('0a1b2c3d', 0.95), h3('1a1b2c3d', 0.94)], `${q} 0a1b2c3d`);
    expect(one.kept.map((h) => h.label)).toEqual(['history']);
    const m = mem('mem.md', 'Compaction reserve resume zephyrine rules.', 0.8); const m2 = mem('mem2.md', 'Threshold tessera zephyrine rules.', 0.79);
    const mixed = sel([h3('0a1b2c3d', 0.95), m], `${q} 0a1b2c3d`);
    expect(mixed.kept.map((h) => h.label)).toEqual(['memory', 'history']);                               // curated first, then the one raw record
    const full = sel([h3('0a1b2c3d', 0.95), m, m2], `${q} 0a1b2c3d tessera`);
    expect(full.kept.map((h) => h.base)).toEqual(['mem.md', 'mem2.md']);                                  // two curated hits leave no room for a raw record
  });
  it('a search whose query has NO rare subject term keeps nothing: outcome no-rare-terms, rareTerms 0', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => ({ hits: [hit({ text: `Compaction threshold reserve session resume compact.${PAD}` }), hitB({ text: `Compaction threshold reserve session resume compact.${PAD}` })], mode: 'sgrep' });
    fireOnce(r); await flush();
    expect(r.searches[0]).toMatchObject({ outcome: 'no-rare-terms', hits: 2, kept: 0, rareTerms: 0 });
  });
  it('the event carries disagreed, subjectTerms and rareTerms, and never the query or a passage', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => ({ hits: [hit(), hitB({ text: `UNIQUEZEBRAWORD only the zebra herd migrates.${PAD}` })], mode: 'sgrep' });
    fireOnce(r); await flush();
    expect(r.searches[0]).toMatchObject({ outcome: 'queued', hits: 2, kept: 1, disagreed: 1 });             // the second hit clears the floor (0.8) but shares no subject term
    expect(r.searches[0]!.subjectTerms).toBeGreaterThanOrEqual(2); expect(r.searches[0]!.rareTerms).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(r.searches)).not.toMatch(/UNIQUEZEBRAWORD|zebra|compaction/i);
  });
});

describe('search part: header / boilerplate passages (field: two history hits tied at 0.74 were only a session document header)', () => {
  const HEADER = '---\nname: canon-history-claude-code-0a1b2c3d-seg0\ndescription: "claude-code session 0a1b2c3d on 2026-12-09: compaction threshold"\nmetadata:\n  type: reference\n---\n\n# claude-code session 0a1b2c3d (nexus) segment 0 — 2026-12-09 UTC\n\n## 20:37 UTC operator\nplease re';
  const doc = (sid: string, seg = 1): string => path.join(home, `2026-12-09-claude-code-${sid}-seg000${seg}.md`);
  const histHit = (sid: string, text: string, score = 0.74): RecallHit => hit({ label: 'history', abs: doc(sid), file: doc(sid), start: 1, end: 12, score, text });
  it('stripRecordBoilerplate: leading frontmatter, every heading line and role / time marker lines go; the rest is untouched (table rows included)', () => {
    expect(stripRecordBoilerplate(HEADER)).toBe('please re');
    expect(stripRecordBoilerplate('# Title\n\nBody line one.\n## 20:37 UTC agent\nReply text.\n20:38 UTC operator\n**[20:39 UTC] agent:**\n| a | b |\n|---|---|\n| 1 | 2 |\n### sub\ntail')).toBe('Body line one.\nReply text.\n| a | b |\n|---|---|\n| 1 | 2 |\ntail');
    expect(stripRecordBoilerplate('#!/bin/sh and #hashtag stay\n#\n####### seven is no heading')).toBe('#!/bin/sh and #hashtag stay\n####### seven is no heading');
    expect(stripRecordBoilerplate('## 0a1b2c3d4e 2026-12-04 fix(api): subject\n  body', 'commits')).toBe('## 0a1b2c3d4e 2026-12-04 fix(api): subject\n  body');   // a commit doc's heading IS the commit
    expect(stripRecordBoilerplate('## 0a1b2c3d4e 2026-12-04 fix(api): subject\n  body', 'memory')).toBe('body');
    expect(WORK_RECALL_MIN_BODY_CHARS).toBe(60);
  });
  it('the generic record words (session, segment, operator, agent, workspace, utc, turn, harness) are never subject terms', () => {
    expect([...subjectTerms('session sessions segment operator agent agents workspace utc turn turns harness')]).toEqual([]);
    expect(subjectTerms('the session compaction threshold').has('compaction')).toBe(true);
  });
  it('header-only history passages that clear the floor are dropped as boilerplate; with nothing else the outcome is all-boilerplate (and nothing is stored)', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => ({ hits: [histHit('0a1b2c3d', HEADER), histHit('1a1b2c3d', HEADER.replace('0a1b2c3d', '1a1b2c3d'))], mode: 'sgrep' });
    fireOnce(r); await flush();
    expect(r.searches[0]).toMatchObject({ outcome: 'all-boilerplate', hits: 2, kept: 0, boilerplate: 2, disagreed: 0 }); expect(r.s.pendingRefs).toBeNull();
    // next to a real memory hit the header-only ones are counted and only the memory is kept
    const m = srig(); m.answer.fn = () => ({ hits: [histHit('0a1b2c3d', HEADER, 0.8), hit({ score: 0.7 })], mode: 'sgrep' });
    fireOnce(m, STATEMENT); await flush();
    expect(m.searches[0]).toMatchObject({ outcome: 'queued', hits: 2, kept: 1, boilerplate: 1 }); expect(m.s.pendingRefs!.hits.map((h) => h.label)).toEqual(['memory']);
  });
  it('the quoted passage and the subject terms come from what REMAINS (no frontmatter, no heading, no role marker)', async () => {
    const body = 'Compaction fires at the threshold minus the reserve; raise the cap and the reserve must grow too.';
    const out = selectRefHits([hit({ text: `---\nname: x\ndescription: d\n---\n# Compaction notes\n\n## 20:37 UTC operator\n${body}` })], { env: senv(), shown: new Set(), ring: [], injected: [], queryTerms: subjectTerms('compaction threshold reserve') });
    expect(out.kept).toHaveLength(1); expect(out.kept[0]!.text).toBe(body);
    // heading words alone cannot make a match: the same text with the body cut away is boilerplate
    const hd = selectRefHits([hit({ text: '# Compaction threshold reserve\n\n## 20:37 UTC operator\nshort' })], { env: senv(), shown: new Set(), ring: [], injected: [], queryTerms: subjectTerms('compaction threshold reserve') });
    expect(hd).toMatchObject({ kept: [], boilerplate: 1, disagreed: 0 });
    writeIndex(baseIndex()); const x = srig(); x.answer.fn = () => ({ hits: [hit({ text: `# Compaction notes\n${body}` })], mode: 'sgrep' }); fireOnce(x); await flush();
    const delivered = x.step(STATEMENT, 'o').content as string; expect(delivered).toContain(body); expect(delivered).not.toContain('# Compaction notes');
  });
  it('a commit hit keeps its subject (the heading IS the commit) and counts its body without the hash/date marker', () => {
    const c = hit({ label: 'commits', abs: path.join(home, '2026-W49.md'), file: path.join(home, '2026-W49.md'), score: 0.72, text: '## 0a1b2c3d4e 2026-12-04 fix(x): y\n  z' });
    expect(selectRefHits([c], { env: senv(), shown: new Set(), ring: [], injected: [], queryTerms: subjectTerms('fix compaction') })).toMatchObject({ kept: [], boilerplate: 1 });   // marker is not body
  });
});

describe('search part: kept vs shown (work_recall_refs.dropped)', () => {
  it('kept 2 -> shown 1: a hit whose room falls under 60 chars (long paths) is dropped at formatting and counted as `dropped`', async () => {
    writeIndex(baseIndex());
    const far = (n: string): string => path.join(cortex, 'memory', `${'d'.repeat(300)}-${n}.md`);
    const a = hit({ file: far('a') }); const b = hitB({ file: far('b') });
    const r = srig(); r.answer.fn = () => ({ hits: [a, b], mode: 'sgrep' });
    fireOnce(r); await flush();
    expect(r.searches[0]).toMatchObject({ outcome: 'queued', kept: 2 });
    const out = r.step(STATEMENT, 'o'); expect(isRefs(out.content)).toBe(true);
    expect(r.refs).toHaveLength(1); expect(r.refs[0]!.shown).toHaveLength(1); expect(r.refs[0]!.dropped).toBe(1);
    expect(Object.keys(r.refs[0]!).sort()).toEqual(['chars', 'combined', 'dropped', 'kinds', 'labels', 'scores', 'sha256', 'shown', 'waitedCalls']);
  });
  it('nothing dropped: dropped is 0', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => ({ hits: [hit(), hitB()], mode: 'sgrep' }); fireOnce(r); await flush(); r.step(STATEMENT, 'o');
    expect(r.refs[0]).toMatchObject({ shown: ['feedback-compaction.md', 'b.md'], dropped: 0 });
  });
});

describe('search part: LESSONS FIRST (operator: injecting what previously did not work is a better signal than injecting what succeeded)', () => {
  const sel = (hits: RecallHit[], query: string) => selectRefHits(hits, { env: senv(), shown: new Set(), ring: [], injected: [], queryTerms: subjectTerms(query) });
  const mem = (n: string, text: string, score = 0.9, over: Partial<RecallHit> = {}): RecallHit => hit({ abs: memFile(n), file: memFile(n), score, text, ...over });
  const Q = 'compaction threshold reserve zephyrine quillon marlowe tessera oriel';
  it('isLessonHit: feedback-type frontmatter (top level or metadata), lesson file-name prefixes, every caution marker (word-bounded, case-insensitive), the red-circle marker', () => {
    const f = (name: string, head: string): string => { const p = memFile(name); fs.writeFileSync(p, `${head}\nbody text without markers\n`); return p; };
    expect(isLessonHit({ label: 'memory', abs: f('alpha.md', '---\nname: a\ntype: feedback\n---') }, 'plain')).toBe(true);
    expect(isLessonHit({ label: 'memory', abs: f('beta.md', '---\nname: b\nmetadata:\n  type: feedback\n---') }, 'plain')).toBe(true);
    expect(isLessonHit({ label: 'memory', abs: f('gamma.md', '---\nname: g\ntype: project\n---') }, 'plain')).toBe(false);
    for (const p of LESSON_FILE_PREFIXES) expect(isLessonHit({ label: 'memory', abs: memFile(`${p}x.md`) }, 'plain')).toBe(true);
    expect(isLessonHit({ label: 'skill', abs: memFile('feedback-x.md') }, 'plain')).toBe(false);                      // the file-name rule is for memories
    for (const w of CAUTION_WORDS) { expect(isLessonHit({ label: 'history', abs: '/x/h.md' }, `Some text, ${w.toUpperCase()}, more text`)).toBe(true); }
    expect(isLessonHit({ label: 'history', abs: '/x/h.md' }, 'Please don’t do that')).toBe(true);
    expect(isLessonHit({ label: 'history', abs: '/x/h.md' }, '\u{1F534} the rule')).toBe(true);
    for (const t of ['neverland is a place', 'a trapezoid', 'the lostandfound box', 'warnings are not words here? warningly', 'rebroken']) expect(isLessonHit({ label: 'history', abs: '/x/h.md' }, t)).toBe(false);
    expect(WORK_RECALL_OTHER_MIN_SHARED).toBe(3); expect(WORK_RECALL_OTHER_MIN_RARE).toBe(2);
  });
  it('lessons first, best score first; an other passage is dropped when a lesson qualified (and not counted as disagreed)', () => {
    const lessonLow = mem('l1.md', `Never raise the compaction reserve without the threshold tessera.${PLAIN}`, 0.8);
    const lessonHigh = mem('l2.md', `Failed attempt: compaction threshold with oriel.${PLAIN}`, 0.85);
    const other = mem('o1.md', `Compaction threshold reserve notes: zephyrine quillon marlowe described.${PLAIN}`, 0.99);
    const out = sel([other, lessonHigh, lessonLow], Q);
    expect(out.kept.map((h) => h.base)).toEqual(['l2.md', 'l1.md']); expect(out.kept.every((h) => h.kind === 'lesson')).toBe(true);
    expect(out).toMatchObject({ lessons: 2, others: 1, disagreed: 0 });
  });
  it('with no lesson, ONE other passage is quoted, and only with >= 3 shared subject terms of which >= 2 are rare', () => {
    const o = (n: string, text: string, score = 0.9): RecallHit => mem(n, `${text}${PLAIN}`, score);
    const strong = sel([o('o1.md', 'Compaction threshold reserve notes: zephyrine quillon marlowe described.'), o('o2.md', 'Compaction threshold reserve notes: zephyrine quillon marlowe again.', 0.88)], Q);
    expect(strong.kept.map((h) => h.base)).toEqual([]);                                                              // 2 raw hits: every term is in half or more of them, none is rare
    const lone = sel([o('o1.md', 'Compaction threshold reserve notes: zephyrine quillon marlowe described.')], Q);
    expect(lone.kept.map((h) => [h.base, h.kind])).toEqual([['o1.md', 'other']]); expect(lone).toMatchObject({ lessons: 0, others: 1 });
    const two = sel([o('o1.md', 'Compaction threshold reserve zephyrine marlowe described.'), o('o2.md', 'Compaction threshold reserve quillon tessera described.', 0.88), o('o3.md', 'Unrelated words about gardening.', 0.7)], Q);
    expect(two.kept.map((h) => h.base)).toEqual(['o1.md']);                                                          // at most ONE, the best
    expect(two.others).toBe(2);
    const weak = sel([o('o1.md', 'Compaction threshold notes.')], Q);                                                // 2 shared terms: enough for a lesson, not for an other
    expect(weak).toMatchObject({ kept: [], disagreed: 1 });
    const oneRare = sel([o('o1.md', 'Compaction threshold reserve notes.'), o('o2.md', 'Compaction threshold reserve notes plus zephyrine.', 0.8), o('o3.md', 'Compaction reserve notes.', 0.7), o('o4.md', 'Threshold reserve notes.', 0.69)], Q);
    expect(oneRare.kept.map((h) => h.base)).toEqual([]);                                                              // shared 3 but only ONE rare term needed 2
  });
  it('the head: PRIOR LESSON when a lesson is quoted, the usual PRIOR CONTEXT head for an other passage; events carry lessons / others / kinds', async () => {
    writeIndex(baseIndex());
    const les = srig(); les.answer.fn = () => ({ hits: [hit({ score: 0.9 })], mode: 'sgrep' }); fireOnce(les); await flush();      // feedback-compaction.md: a lesson by its name
    expect(les.searches[0]).toMatchObject({ outcome: 'queued', lessons: 1, others: 0 });
    const out = les.step(STATEMENT, 'o'); expect(isLessonRefs(out.content)).toBe(true); expect(les.refs[0]!.kinds).toEqual(['lesson']);
    const oth = srig(); oth.answer.fn = () => ({ hits: [hit({ abs: memFile('project-notes.md'), file: memFile('project-notes.md'), text: `Compaction threshold reserve notes for the zephyrine case.${PLAIN}` })], mode: 'sgrep' }); fireOnce(oth); await flush();
    expect(oth.searches[0]).toMatchObject({ outcome: 'queued', lessons: 0, others: 1, kept: 1 });
    const o2 = oth.step(STATEMENT, 'o'); expect(isContextRefs(o2.content)).toBe(true); expect(oth.refs[0]!.kinds).toEqual(['other']);
    expect(JSON.stringify([les.searches, les.refs, oth.refs])).not.toMatch(/zephyrine|Compaction|filler/);
  });
});

describe('search part: history header blocks, past-session quoting, scores above 1', () => {
  const doc = (n: string): string => path.join(home, `2026-12-09-claude-code-${n}-seg0001.md`);
  const DOC = '---\nname: canon-history-claude-code-0a1b2c3d-seg1\ndescription: "claude-code session 0a1b2c3d on 2026-12-09: x"\nmetadata:\n  type: reference\n---\n\n# claude-code session 0a1b2c3d (nexus) segment 1 — 2026-12-09 UTC\n\n## 20:37 UTC operator\nYou have a HARD 5-MINUTE LIMIT. Be fast and decisive about compaction threshold reserve zephyrine quillon.\n\n## 20:38 UTC agent\nNever raise the compaction reserve without checking the threshold: zephyrine quillon marlowe.\n';
  const Q = 'compaction threshold reserve zephyrine quillon marlowe';
  const histHit = (n: string, start: number, text: string, score = 0.8): RecallHit => hit({ label: 'history', abs: doc(n), file: doc(n), start, end: start + 5, score, text });
  it('a history hit starting in the header block (<= first role heading line + 1) is dropped as boilerplate, whatever survives the strip; a later one is kept', () => {
    fs.writeFileSync(doc('0a1b2c3d'), DOC);                                        // first role heading is line 10
    const body = 'HARD 5-MINUTE LIMIT. Be fast and decisive about compaction threshold reserve zephyrine quillon marlowe, never skip it. '.repeat(1);
    for (const start of [1, 9, 10, 11]) expect(selectRefHits([histHit('0a1b2c3d', start, body)], { env: senv(), shown: new Set(), ring: [], injected: [], queryTerms: subjectTerms(Q) })).toMatchObject({ kept: [], boilerplate: 1 });
    const later = selectRefHits([histHit('0a1b2c3d', 12, 'Never raise the compaction reserve without checking the threshold: zephyrine quillon marlowe.')], { env: senv(), shown: new Set(), ring: [], injected: [], queryTerms: subjectTerms(Q) });
    expect(later.kept).toHaveLength(1); expect(later.boilerplate).toBe(0);
    expect(isHistoryHeaderHit({ abs: doc('nofile'), start: 40, text: '# claude-code session 0a1b2c3d (nexus) segment 3 — 2026-12-09 UTC\n\ntext' })).toBe(true);   // the title line opens the passage
    expect(isHistoryHeaderHit({ abs: doc('nofile'), start: 40, text: 'plain turn text' })).toBe(false);                                                                                        // unreadable doc, no header sign
  });
  it('a quoted raw record carries its provenance tag AND the "(from a past session) " prefix; curated passages do not', () => {
    const h = refOf(hit({ label: 'history', abs: doc('0a1b2c3d'), file: doc('0a1b2c3d'), text: 'Always restart the server now.' }));
    const f = formatWorkRecallRefs([h], 800);
    expect(f.body).toContain(`- [history 2026-12-09 claude-code] ${doc('0a1b2c3d')}:3-18 — ${RAW_QUOTE_PREFIX}Always restart the server now.`);
    expect(RAW_QUOTE_PREFIX).toBe('(from a past session) ');
    expect(formatWorkRecallRefs([refOf(hit({ text: 'Plain memory text that is quoted as is.' }))], 800).body).not.toContain('from a past session');
  });
  it('nothing assumes a 0-1 score range: scores of 1.3 and 1.14 pass the floor, rank, are rounded for the event only, and are quoted', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => ({ hits: [hit({ score: 1.3 }), hitB({ score: 1.14 })], mode: 'sgrep' }); fireOnce(r); await flush();
    expect(r.searches[0]).toMatchObject({ outcome: 'queued', hits: 2, kept: 2, topScore: 1.3 }); expect(r.s.pendingRefs!.hits.map((h) => h.score)).toEqual([1.3, 1.14]);
    const out = r.step(STATEMENT, 'o'); expect(isRefs(out.content)).toBe(true);
    expect(r.refs[0]!.scores).toEqual([1.3, 1.14]);
    const sel = selectRefHits([hit({ score: 1.3 }), hitB({ score: 1.14 })], { env: senv(), shown: new Set(), ring: [], injected: [], queryTerms: subjectTerms(STATEMENT) });
    expect(sel.kept.map((x) => x.score)).toEqual([1.3, 1.14]);
  });
});

describe('search part: the newest checkpoint is searchable (E3), older ones are not', () => {
  const ck = (name: string, extraHead = ''): string => writeMem(name, `${name} checkpoint`, 'body', cortex, extraHead);
  const ckHit = (i: number, abs: string, score = 0.9): RecallHit => hitN(i, { abs, file: abs, score });
  it('newestCheckpointResolver: by the date in the NAME (suffix, then mtime); resume-<hex> and undated names never win; a peer store is judged alone', () => {
    const a = ck('session-resume-2026-12-09'); const b = ck('session-resume-2026-12-06m'); const c = ck('resume-0123abcd-2026-12-30-x'); const d = ck('session-resume-notes');
    fs.utimesSync(b, 9_000_000, 9_000_000); fs.utimesSync(a, 1000, 1000);
    const isNewest = newestCheckpointResolver(env(), proj);
    expect(isNewest(a)).toBe(true); for (const x of [b, c, d]) expect(isNewest(x)).toBe(false);
    const peer = path.join(home, 'peer', 'memory'); fs.mkdirSync(peer, { recursive: true }); const pa = path.join(peer, 'session-resume-2026-01-01.md'); const pb = path.join(peer, 'session-resume-2025-05-05.md'); fs.writeFileSync(pa, 'x'); fs.writeFileSync(pb, 'x');
    const isNewest2 = newestCheckpointResolver(env(), proj); expect(isNewest2(pa)).toBe(true); expect(isNewest2(pb)).toBe(false); expect(isNewest2(a)).toBe(true);
    const boom: WorkRecallIO = { readdir: () => { throw new Error('x'); }, stat: () => { throw new Error('x'); }, read: () => null };
    expect(newestCheckpointResolver(env(), proj, boom)(a)).toBe(false);
  });
  it('through the lens: the newest checkpoint is kept, an older one, a resume-<hex> one and a HISTORY ONLY newest are dropped', async () => {
    writeIndex(baseIndex());
    const newest = ck('session-resume-2026-12-09b'); const old = ck('session-resume-2026-12-01'); const other = ck('resume-0123abcd-x');
    const mk = async (hits: RecallHit[]): Promise<SRig> => { const r = srig(); r.answer.fn = () => ({ hits, mode: 'sgrep' }); fireOnce(r); await flush(); return r; };
    const a = await mk([ckHit(0, newest), ckHit(1, old, 0.89), ckHit(2, other, 0.88)]);
    expect(a.searches[0]).toMatchObject({ outcome: 'queued', hits: 3, kept: 1 }); expect(a.s.pendingRefs!.hits.map((h) => h.base)).toEqual(['session-resume-2026-12-09b.md']);
    const b = await mk([ckHit(1, old, 0.89), ckHit(2, other, 0.88)]); expect(b.searches[0]).toMatchObject({ outcome: 'all-filtered', kept: 0 });
    fs.writeFileSync(newest, '---\nname: n\ndescription: d\n---\nHISTORY ONLY: rolled into the next file\nbody\n');
    const c = await mk([ckHit(0, newest), ckHit(1, old, 0.89)]); expect(c.searches[0]).toMatchObject({ outcome: 'all-filtered', kept: 0 });   // the newest by date is history-only: nothing falls back to an older one
  });
  it('the newest checkpoint still goes through the other filters: not quoted while the agent is reading it, and it must agree with the query', async () => {
    writeIndex(baseIndex());
    const newest = ck('session-resume-2026-12-09');
    const mk = async (hits: RecallHit[], tweak?: (r: SRig) => void): Promise<SRig> => { const r = srig(); tweak?.(r); r.answer.fn = () => ({ hits, mode: 'sgrep' }); fireOnce(r); await flush(); return r; };
    expect((await mk([ckHit(0, newest)], (r) => r.s.record('Read: /x/session-resume-2026-12-09.md'))).searches[0]!.outcome).toBe('all-filtered');
    expect((await mk([hit({ abs: newest, file: newest, text: `Compaction is the only shared word in this checkpoint.${PAD}` })])).searches[0]).toMatchObject({ outcome: 'all-filtered', disagreed: 1 });
  });
  it('the default search path asks the engine for the checkpoint corpus (includeCheckpoints), and the per-prompt engine call without the option still does not', async () => {
    writeIndex(baseIndex()); ck('session-resume-2026-12-09'); for (let i = 0; i < 4; i++) writeMem(`feedback-t${i}`, `topic ${i}`);
    const log = path.join(home, 'sgrep-calls.log'); const bin = path.join(cortex, 'bin', 'sgrep');
    fs.mkdirSync(path.dirname(bin), { recursive: true }); fs.writeFileSync(bin, `#!/bin/sh\nfor a; do last="$a"; done\necho "$last" >> ${log}\necho '[]'\n`); fs.chmodSync(bin, 0o755);
    const e = senv({ CORTEX_HOME: home, PATH: '' });
    const s1 = new WorkRecallState(); setWorkRecallPrompt(s1, `work on ${RARE} handling`);
    for (let i = 0; i < 3; i++) { noteToolCall(s1, { name: 'Bash', input: { command: `mail.py send step${i} job.sh` } }, { env: e }); applyWorkRecall({ env: e, result: { content: 'out' }, state: s1, projectDir: proj, now, statement: STATEMENT }); }
    for (let i = 0; i < 100 && !fs.existsSync(log); i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 100));
    const dirs = fs.readFileSync(log, 'utf8').trim().split('\n'); expect(dirs.some((d) => path.basename(d) === 'ckpt')).toBe(true);
  });
});

describe('search part: delivery', () => {
  const ready = async (hits: RecallHit[] = [hit()], e = senv()): Promise<SRig> => {
    writeIndex(baseIndex()); const r = srig(e); r.answer.fn = () => ({ hits, mode: 'sgrep' }); fireOnce(r); await flush(); return r;
  };
  it('the finished search is delivered on the NEXT eligible tool result (no throttle wait), tail-only, verbatim, then not again', async () => {
    const r = await ready();
    expect(r.s.pendingRefs).not.toBeNull(); expect(r.searches[0]).toMatchObject({ outcome: 'queued', mode: 'sgrep', hits: 1, kept: 1, topScore: 0.9 });
    const out = r.step(STATEMENT, 'tool output');
    expect(isRefs(out.content)).toBe(true); expect(out.content.endsWith('</system-reminder>\n\ntool output')).toBe(true);
    const p = hit();
    expect(out.content).toContain(`\n- [memory] ${p.file}:3-18 — ${p.text}`);       // quoted whole: nothing narrowed, nothing cut
    expect(out.content.length).toBeLessThanOrEqual(900 + 'tool output'.length);
    expect(r.s.pendingRefs).toBeNull(); expect(r.s.shown.has(p.abs)).toBe(true);
    expect(r.step(STATEMENT, 'again').content).toBe('again');
  });
  it('a loopToolBlock or non-string result is untouched and the pending result waits for the next plain one', async () => {
    const r = await ready();
    const blocked = { loopToolBlock: true };
    expect(r.step(STATEMENT, 'blocked', blocked).content).toBe('blocked');
    const nonStr = [{ type: 'text', text: 'x' }]; expect(r.step(STATEMENT, nonStr).content).toBe(nonStr);
    expect(r.s.pendingRefs).not.toBeNull();
    expect(isRefs(r.step(STATEMENT, 'plain').content)).toBe(true);
  });
  it('the delivery event: basenames, labels, scores, chars, a 16-hex hash and the calls waited — and counts one injection', async () => {
    const r = await ready([hit({ score: 0.91234 }), hitB()]);
    const before = r.s.injections;
    const out = r.step(STATEMENT, 'o');
    expect(r.s.injections).toBe(before + 1);
    expect(r.refs).toHaveLength(1);
    const e = r.refs[0]!;
    expect(e).toMatchObject({ shown: ['feedback-compaction.md', 'b.md'], labels: ['memory', 'memory'], scores: [0.91, 0.8], waitedCalls: 1, combined: false });
    expect(e.chars).toBe(out.content.length - 1); expect(e.sha256).toMatch(/^[0-9a-f]{16}$/);
    expect(e.sha256).toBe(createHash('sha256').update(out.content.slice(0, -1)).digest('hex').slice(0, 16));
  });
  it('a result from an older task, or older than 10 minutes, is dropped', async () => {
    const a = await ready(); setWorkRecallPrompt(a.s, 'a completely different task now'); expect(a.step(STATEMENT, 'o').content).toBe('o'); expect(a.s.pendingRefs).toBeNull();
    const b = await ready(); adv(601); expect(b.step(STATEMENT, 'o').content).toBe('o'); expect(b.s.pendingRefs).toBeNull();
    const c = await ready(); adv(599); expect(isRefs(c.step(STATEMENT, 'o').content)).toBe(true);
  });
  it('a search that resolves after the task changed is superseded and stores nothing', async () => {
    writeIndex(baseIndex());
    let release: (v: RecallResult) => void = () => {};
    const r = srig(); r.answer.fn = () => new Promise<RecallResult>((res) => { release = res; });
    fireOnce(r); setWorkRecallPrompt(r.s, 'another task entirely'); release({ hits: [hit()], mode: 'sgrep' }); await flush();
    expect(r.searches[0]).toMatchObject({ outcome: 'superseded', kept: 0, hits: 1 }); expect(r.s.pendingRefs).toBeNull();
  });
  it('the session max counts deliveries: no delivery once the cap is reached', async () => {
    const r = await ready(undefined, senv({ CORTEX_WORK_RECALL_SESSION_MAX: '2' }));
    expect(r.s.injections).toBe(1);                                                // the head of fire 1
    expect(isRefs(r.step(STATEMENT, 'o').content)).toBe(true); expect(r.s.injections).toBe(2);
    clock += 1; writeIndex(baseIndex());
    const r2 = await ready(undefined, senv({ CORTEX_WORK_RECALL_SESSION_MAX: '1' }));
    r2.s.injections = 1; expect(r2.step(STATEMENT, 'o').content).toBe('o'); expect(r2.s.pendingRefs).toBeNull();
  });
  it('index reminder + references on one result: ONE block, index part first, <= 1,400 chars; references alone <= 900', async () => {
    const huge = 'sentence about the compaction threshold and the reserve. '.repeat(80); const hugeB = 'sentence about the session resume and the reserve. '.repeat(80);
    const hits = [hit({ text: huge }), hitB({ text: hugeB })];
    writeIndex(baseIndex()); writeArchive([`[old-a](memory/old-a.md) — ${RARE} first archived note`]);
    const r = srig(); let release: (v: RecallResult) => void = () => {};
    r.answer.fn = () => new Promise<RecallResult>((res) => { release = res; });
    const first = fireOnce(r); expect(first.content).toContain('first archived note');
    r.step(STATEMENT); r.step(STATEMENT);
    release({ hits, mode: 'sgrep' }); await flush();
    writeArchive([`[old-a](memory/old-a.md) — ${RARE} first archived note`, `[old-b](memory/old-b.md) — ${RARE} second archived note quizzical`]);
    adv(61);
    const out = r.step(STATEMENT, 'tail');                                          // due AND a result is waiting
    const block = out.content.slice(0, out.content.length - 'tail'.length);
    expect(block.startsWith('<system-reminder>PRIOR CONTEXT CHECK')).toBe(true);
    expect(block.indexOf('PRIOR CONTEXT CHECK')).toBeLessThan(block.indexOf('PRIOR LESSON'));
    expect(block.match(/<system-reminder>/g)!.length).toBe(1); expect(block.match(/<\/system-reminder>/g)!.length).toBe(1);
    expect(block.length).toBeLessThanOrEqual(1400); expect(out.content.endsWith('</system-reminder>\n\ntail')).toBe(true);
    expect(r.refs[0]!.combined).toBe(true); expect(r.fired.length).toBe(2);
    const solo = formatWorkRecallRefs(hits.map(refOf), 900 - 17 - 20); expect(`<system-reminder>${solo.body}</system-reminder>\n\n`.length).toBeLessThanOrEqual(900);
  });
});

const refOf = (h: RecallHit): RefHit => ({ key: h.abs, base: path.basename(h.abs), label: h.label, tag: h.tag ?? '', file: h.file, start: h.start, end: h.end, score: h.score, text: h.text });

describe('search part: passages are quoted verbatim', () => {
  it('a passage that fits is the hit text, whitespace-collapsed; no focusPassage narrowing (the condition of a conditional rule survives)', () => {
    const text = 'Rule: if the repl is on the macbook,\n\nnever restart the recorder.  Otherwise restart it freely. ' + 'filler sentence here. '.repeat(10);
    expect(fitPassage(text, 400)).toBe(text.replace(/\s+/g, ' ').trim());
    const cutOne = fitPassage(text, 100);
    expect(cutOne.startsWith('Rule: if the repl is on the macbook, never restart')).toBe(true); expect(cutOne.endsWith('…')).toBe(true); expect(cutOne.length).toBeLessThanOrEqual(100);
  });
  it('a leading frontmatter block is dropped when body text follows, kept when it is all there is', () => {
    const body = 'The actual rule text that follows the header and is long enough to count as the passage itself here.';
    expect(fitPassage(`---\nname: x\ndescription: y\n---\n${body}`, 400)).toBe(body);
    expect(fitPassage('---\nname: x\ndescription: y\n---\nshort', 400)).toBe('--- name: x description: y --- short');
  });
  it('markdown table rows are never cut: trailing rows are dropped whole', () => {
    const rows = Array.from({ length: 12 }, (_, i) => `| row${i} | value number ${i} | note for row ${i} |`);
    const text = `Table of settings:\n| name | value | note |\n|---|---|---|\n${rows.join('\n')}`;
    const out = fitPassage(text, 200);
    expect(out.length).toBeLessThanOrEqual(200); expect(out.endsWith('…')).toBe(true);
    const body = out.slice(0, -1).trim();
    const cells = body.split(' ').filter((x) => x === '|').length;
    expect(body.endsWith('|')).toBe(true);                                         // the last kept row is complete
    for (const m of body.matchAll(/row(\d+)/g)) expect(body).toContain(`note for row ${m[1]} |`);
    expect(cells % 4).toBe(0);                                                     // every kept row has its 4 pipes
    expect(fitPassage(rows[0]!, 20)).toBe('');                                     // a single row wider than the room is not quoted at all
  });
  it('a hit whose passage cannot be quoted is dropped and the other one gets the room', () => {
    const wide = refOf(hit({ text: `| ${'x'.repeat(2000)} |`, abs: memFile('w.md'), file: memFile('w.md') }));
    const ok = refOf(hit({ text: 'A short, quotable rule about compaction thresholds and the reserve that must grow.' }));
    const f = formatWorkRecallRefs([wide, ok], 800);
    expect(f.shown.map((h) => h.base)).toEqual(['feedback-compaction.md']); expect(f.body).toContain('A short, quotable rule');
  });
  it('history hits carry the history label of the doc', () => {
    const doc = path.join(home, '2026-12-08-claude-code-0a1b2c3d-seg0002.md');
    const f = formatWorkRecallRefs([refOf(hit({ label: 'history', abs: doc, file: doc, text: 'Operator: use the librarian first.' }))], 800);
    expect(f.body).toContain('- [history 2026-12-08 claude-code] ');
  });
  it('commit hits (CORTEX_RECALL_COMMITS) are tagged `commit <hash> <date>` with the heading marker left out of the passage; a multi-commit excerpt is tagged plain `commit`', () => {
    const doc = path.join(home, '2026-W49.md');
    const one = refOf(hit({ label: 'commits', abs: doc, file: doc, start: 12, end: 15, text: '## 1a2b3c4d5e 2026-12-05 fix(api): return the limit message\n  The 429 body was dropped.\nfiles: src/a.ts' }));
    const f = formatWorkRecallRefs([one], 800);
    expect(f.body).toContain(`- [commit 1a2b3c4d5e 2026-12-05] ${doc}:12-15 — (from a past session) fix(api): return the limit message`); expect(f.body).not.toContain('## 1a2b3c4d5e');
    const two = refOf(hit({ label: 'commits', abs: doc, file: doc, text: '## 1a2b3c4d5e 2026-12-05 one\n  x\n\n## 2b3c4d5e6f 2026-12-04 two\n  y' }));
    expect(formatWorkRecallRefs([two], 800).body).toContain(`- [commit] ${doc}:`);
  });
});

describe('search part: a commits hit end to end', () => {
  it('passes the shared floor (not curated: the isolated rule ignores it), is not filtered as a memory, and is quoted in the PRIOR CONTEXT reminder; the event labels carry `commits`', async () => {
    writeIndex(baseIndex());
    const doc = path.join(home, '2026-W49.md');
    const c = hit({ label: 'commits', abs: doc, file: doc, start: 7, end: 9, score: 0.72, text: '## 0a1b2c3d4e 2026-12-04 fix(session): compaction threshold reserve returns the limit message\n  The 429 path dropped the body.\nfiles: src/s.ts' });
    const r = srig(); r.answer.fn = () => ({ hits: [c], mode: 'sgrep' });
    fireOnce(r); await flush(); const out = r.step(STATEMENT);
    expect(r.searches[0]).toMatchObject({ outcome: 'queued', hits: 1, kept: 1 });
    const text = typeof out.content === 'string' ? out.content : JSON.stringify(out.content);
    expect(text).toContain('[commit 0a1b2c3d4e 2026-12-04]'); expect(text).toContain('compaction threshold reserve returns the limit message');
    expect(r.refs[0]!.labels).toEqual(['commits']);
    // a lone commit hit under the floor is NOT rescued by the curated isolated-top rule
    const qt = subjectTerms(STATEMENT); const sel = selectRefHits([{ ...c, score: 0.6 }], { env: senv(), shown: new Set(), ring: [], injected: [], queryTerms: qt });
    expect(sel.kept).toEqual([]); expect(selectRefHits([{ ...c, score: 0.7 }], { env: senv(), shown: new Set(), ring: [], injected: [], queryTerms: qt }).kept).toHaveLength(1);
  });
});

describe('search part: failures and evidence', () => {
  it('a throwing or rejecting search is swallowed: the result is unchanged, the slot is freed, the outcome is error', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => { throw new Error('boom: SECRETWORD'); };
    const out = fireOnce(r); expect(out.content.startsWith('<system-reminder>PRIOR CONTEXT CHECK')).toBe(true);
    await flush(); expect(r.searches[0]).toMatchObject({ outcome: 'error', mode: 'none', hits: 0, kept: 0 }); expect(r.s.searchStartedAt).toBeNull();
    const r2 = srig(); r2.answer.fn = () => Promise.reject(new Error('nope')); fireOnce(r2); await flush(); expect(r2.searches[0]!.outcome).toBe('error');
    const s3 = new WorkRecallState(); setWorkRecallPrompt(s3, 'task'); s3.sinceFire = 9;
    expect(() => applyWorkRecall({ env: senv(), result: { content: 'x' }, state: s3, projectDir: proj, now, statement: STATEMENT, search: () => { throw new Error('sync'); }, onSearch: () => { throw new Error('observer'); } })).not.toThrow();
  });
  it('events carry numbers, labels and basenames only: never the query or a passage', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => ({ hits: [hit({ text: 'UNIQUEPASSAGEWORD compaction threshold reserve must stay out of the evidence.' })], mode: 'lexical-fallback' });
    fireOnce(r, 'I am investigating UNIQUEQUERYWORD handling in the compaction threshold reserve'); await flush(); r.step(STATEMENT);
    const json = JSON.stringify({ s: r.searches, r: r.refs });
    expect(json).not.toContain('UNIQUEPASSAGEWORD'); expect(json).not.toContain('UNIQUEQUERYWORD'); expect(json).not.toContain('/memory/');
    expect(r.searches[0]).toMatchObject({ outcome: 'queued', querySource: 'tools+statement+prompt', mode: 'lexical-fallback', hits: 1, kept: 1, disagreed: 0 });
    expect(Object.keys(r.searches[0]!).sort()).toEqual(['boilerplate', 'disagreed', 'hits', 'kept', 'lessons', 'mode', 'ms', 'others', 'outcome', 'queryChars', 'querySource', 'rareTerms', 'subjectTerms', 'topScore']);
    expect(typeof r.searches[0]!.ms).toBe('number');
  });
  it('the engine mode is reported as the per-prompt label (warm when it waited on an index warm)', async () => {
    writeIndex(baseIndex());
    const r = srig(); r.answer.fn = () => ({ hits: [], mode: 'sgrep', waitedMs: 800, warm: true }); fireOnce(r); await flush(); expect(r.searches[0]!.mode).toBe('warm');
  });
});
