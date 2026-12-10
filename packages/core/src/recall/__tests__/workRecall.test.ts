/**
 * Mid-loop WORK RECALL, the deterministic prior-context reminder (2026-12-09, docs/RECALL_STANDING_RULES_SPEC.md). No model anywhere: real temp
 * memory trees, a fake clock, a counting / throwing fs. Dark by default: lever off => the SAME object back, no file read, nothing recorded.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import {
  workRecallEnabled, WorkRecallState, setWorkRecallPrompt, activitySnippet, noteToolCall, applyWorkRecall, workRecallDue,
  workRecallEvery, workRecallSessionMax, workRecallMinIntervalS, formatWorkRecallReminder, taskTerms, collectEntries,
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

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...ON, HOME: home, CORTEX_WORK_RECALL_EVERY: '3', CORTEX_WORK_RECALL_MIN_INTERVAL_S: '60', ...extra }) as NodeJS.ProcessEnv;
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
const RARE = 'zephyrine quillon marlowe tessera oriel';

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
      expect(applyWorkRecall({ env: e, result: r, state: s, projectDir: proj, io: spy, now })).toBe(r);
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
    const t = taskTerms('Bash: grep -rn cacheKey src/proxy 2026 files restarting');
    expect([...t]).toEqual(expect.arrayContaining(['cach', 'proxy', 'restart']));
    for (const bad of ['bash', 'grep', 'file', '2026', 'key', 'src']) expect(t.has(bad)).toBe(false);
  });
});

describe('trigger', () => {
  it('fires on the EVERY-th call with the head alone when nothing matches; earlier calls are untouched', () => {
    writeIndex(baseIndex());
    const r = rig();
    expect(r.step().content).toBe('out'); expect(r.step().content).toBe('out');
    const out = r.step();
    expect(out.content.startsWith('<system-reminder>PRIOR CONTEXT CHECK (automatic, after several tool calls on one task): before you derive')).toBe(true);
    expect(out.content.endsWith('</system-reminder>\n\nout')).toBe(true);
    expect(out.content).not.toContain('Index entries that share terms');
    expect(r.s.injections).toBe(1); expect(r.fired).toHaveLength(1); expect(r.fired[0]).toMatchObject({ calls: 3, matched: 0, shown: [] });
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

describe('matching and quoting', () => {
  const lines = (): string[] => [
    ...baseIndex(),
    `[e1](memory/e1.md) — ${RARE} full story of the verdict`,
    `[e2](memory/e2.md) — zephyrine quillon marlowe tessera hook`,
    `[e3](memory/e3.md) — zephyrine quillon marlowe notes`,
    `[e4](memory/e4.md) — zephyrine quillon pair only`,
    `[e5](memory/e5.md) — zephyrine alone and filler words`,
  ];
  it('quotes entries sharing >= 2 rare terms verbatim, best first, at most 3; the single-term entry is not listed', () => {
    writeIndex(lines());
    const out = callsUntilFire(rig());
    const c: string = out.content;
    expect(c).toContain('Index entries that share terms with this task:');
    expect(c).toContain(`- [e1](memory/e1.md) — ${RARE} full story of the verdict → memory/e1.md`);
    expect(c.indexOf('[e1]')).toBeLessThan(c.indexOf('[e2]')); expect(c.indexOf('[e2]')).toBeLessThan(c.indexOf('[e3]'));
    expect(c).not.toContain('[e4]'); expect(c).not.toContain('[e5]'); expect(c).not.toContain('filler-');
    expect((c.match(/^- /gm) ?? []).length).toBe(3);
  });
  it('the event counts what matched and names basenames only', () => {
    writeIndex(lines());
    const r = rig(); const out = callsUntilFire(r);
    const e = r.fired[0]!;
    expect(e).toMatchObject({ matched: 4, shown: ['e1.md', 'e2.md', 'e3.md'], chars: out.content.length - 'out'.length });
    expect(e.entriesScanned).toBe(lines().length);
    expect(e.sha256).toBe(createHash('sha256').update(out.content.slice(0, -3)).digest('hex').slice(0, 16));
    expect(e.sha256).toMatch(/^[0-9a-f]{16}$/);
    expect(typeof e.ms).toBe('number');
    const json = JSON.stringify(e);
    expect(json).not.toMatch(/zephyrine|story|verdict|PRIOR CONTEXT/);
    expect(Object.keys(e).sort()).toEqual(['calls', 'chars', 'entriesScanned', 'matched', 'ms', 'sha256', 'shown']);
  });
  it('a memory no index line points to is found through its frontmatter name + description', () => {
    writeIndex(baseIndex());
    writeMem('orphan-note', `${RARE} orphan description`);
    const c: string = callsUntilFire(rig()).content;
    expect(c).toContain(`- orphan-note — ${RARE} orphan description → memory/orphan-note.md`);
  });
  it('an index line and its own memory file are one entry (the index line text wins)', () => {
    writeIndex([...baseIndex(), `[dup](memory/dup.md) — index wording ${RARE}`]);
    writeMem('dup', `frontmatter wording ${RARE}`);
    const c: string = callsUntilFire(rig()).content;
    expect(c).toContain('index wording'); expect(c).not.toContain('frontmatter wording');
    expect((c.match(/dup\.md/g) ?? []).length).toBe(2);   // the link text once + the arrow once
  });
  it('the archive index next to MEMORY.md and the PROJECT index are read too', () => {
    writeIndex(baseIndex());
    writeIndex([`[arch](memory/arch.md) — ${RARE} archived`], 'ARCHIVE_INDEX.md');
    fs.mkdirSync(path.join(proj, '.cortex', 'memory'), { recursive: true });
    writeIndex([`[pj](memory/pj.md) — ${RARE} project level`], 'MEMORY.md', path.join(proj, '.cortex'));
    const c: string = callsUntilFire(rig()).content;
    expect(c).toContain('archived'); expect(c).toContain('project level');
    expect(c).toContain('→ .cortex/memory/pj.md');
  });
  it('retired checkpoints and HISTORY ONLY memories are not shown; the newest checkpoint may be', () => {
    writeIndex([...baseIndex(),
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
    // an unindexed retired file is dropped as well
    fs.utimesSync(writeMem('session-resume-2026-01-02', `${RARE} unindexed old checkpoint`), 2000, 2000);
    _resetWorkRecallCacheForTests();
    expect(collectEntries(env(), proj).some((e) => e.base === 'session-resume-2026-01-02.md')).toBe(false);
  });
  it('the arrow path is relative to the memory root; a long entry is cut at 200 chars with an ellipsis', () => {
    writeIndex([...baseIndex(), `[long](memory/long.md) — ${RARE} ${'word '.repeat(80)}`]);
    const out = callsUntilFire(rig(env({ CORTEX_WORK_RECALL_EVERY: '3' }))).content as string;
    const line = out.split('\n').find((l) => l.startsWith('- [long]'))!.replace('</system-reminder>', '');
    expect(line.endsWith('→ memory/long.md')).toBe(true);
    expect(line).toContain('…'); expect(line.length).toBeLessThan(260);
  });
  it('the whole prepended string stays within 900 chars even with three huge entries and long paths', () => {
    const big = (n: number): string => `[huge-${n}](memory/${'very-long-directory-name-'.repeat(2)}${n}.md) — ${RARE} ${'x'.repeat(600)}`;
    writeIndex([...baseIndex(), big(1), big(2), big(3), big(4)]);
    const out = callsUntilFire(rig()).content as string;
    expect(out.length - 'out'.length).toBeLessThanOrEqual(900);
    expect(out.startsWith('<system-reminder>')).toBe(true);
    for (const n of [0, 1, 2, 3]) {
      const f = formatWorkRecallReminder(Array.from({ length: n }, (_, i) => ({ text: 'z'.repeat(1000), rel: `memory/f${i}.md` })));
      expect(f.text.length).toBeLessThanOrEqual(900); expect(f.text.endsWith('</system-reminder>\n\n')).toBe(true);
    }
  });
});

describe('later fires, shown entries, new task', () => {
  it('a later fire with no NEW entry emits nothing, returns the same result and banks no-new-entries', () => {
    writeIndex([...baseIndex(), `[e1](memory/e1.md) — ${RARE} story`]);
    const r = rig(); const first = callsUntilFire(r); expect(first.content).toContain('[e1]');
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
    writeIndex([...baseIndex(), `[e1](memory/e1.md) — ${RARE} story`]);
    const r = rig(); callsUntilFire(r);
    writeMem('fresh-find', `zephyrine quillon marlowe fresh`);
    adv(61); let out: any = null; for (let i = 0; i < 3; i++) out = r.step();
    expect(out.content).toContain('fresh-find'); expect(out.content).not.toContain('[e1]');
    expect(r.s.injections).toBe(2);
  });
  it('shown entries are not repeated in a new task; its first fire still emits the head', () => {
    writeIndex([...baseIndex(), `[e1](memory/e1.md) — ${RARE} story`]);
    const r = rig(); expect(callsUntilFire(r).content).toContain('[e1]');
    setWorkRecallPrompt(r.s, `another task on ${RARE} again`); adv(61);
    const out = callsUntilFire(r);
    expect(out.content).toContain('PRIOR CONTEXT CHECK'); expect(out.content).not.toContain('[e1]');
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
    writeIndex([...baseIndex(), `[e1](memory/e1.md) — ${RARE} story`]); writeMem('e1', 'e1 desc'); writeMem('e2', 'e2 desc');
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
    writeIndex(big); writeMem('m1', 'desc', 'x'.repeat(5000));
    const { io, reads } = counting(); const r = rig(env(), io); callsUntilFire(r);
    expect(reads.find((x) => x.p.endsWith('MEMORY.md'))!.max).toBe(256 * 1024);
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
