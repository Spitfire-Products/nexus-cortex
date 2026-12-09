/**
 * Mid-loop WORK RECALL (2026-12-09, docs/RECALL_STANDING_RULES_SPEC.md). Pure: fake helper, fake search, fake clock.
 * Dark by default: lever off => the SAME object back and nothing started.
 */
import { describe, it, expect } from 'vitest';
import {
  workRecallEnabled, WorkRecallState, setWorkRecallPrompt, activitySnippet, buildDigest, buildQueriesPrompt, parseQueries,
  buildJudgePrompt, parseJudge, formatWorkRecallReminder, noteToolCall, runPass, applyWorkRecall, workRecallEvery, workRecallMax,
  workRecallMinScore, workRecallMinIntervalS, workRecallSessionMax, type WorkRecallDeps,
} from '../workRecall.js';
import type { RecallHit } from '../promptRecall.js';

const ON = { CORTEX_RECALL: 'true', CORTEX_WORK_RECALL: 'true' } as NodeJS.ProcessEnv;
const hit = (file: string, start = 1, score = 0.9, text = 'We decided to keep the cache key stable across restarts because the proxy hashes it.'): RecallHit =>
  ({ label: 'memory', file, abs: `/nonexistent/${file}`, start, end: start + 5, score, text });

function fakes(over: Partial<WorkRecallDeps> = {}) {
  let t = 1_000_000;
  const calls = { queries: 0, judge: 0, search: 0 };
  const deps: WorkRecallDeps = {
    env: ON,
    now: () => t,
    queries: async () => { calls.queries++; return { task: 'fix the cache key', queries: ['cache key stability across restarts', 'proxy hashes cache key'] }; },
    search: async () => { calls.search++; return [hit('cache-key.md', 3)]; },
    judge: async () => { calls.judge++; return [{ id: 1, confidence: 'high', why: 'earlier decision on the same key' }]; },
    ...over,
  };
  return { deps, calls, advance: (ms: number) => { t += ms; } };
}
const tool = (name = 'Bash', command = 'grep -rn cacheKey src') => ({ name, input: { command } });
async function drive(state: WorkRecallState, deps: WorkRecallDeps, n: number, advance?: () => void) {
  let started: Promise<void> | null = null;
  for (let i = 0; i < n; i++) { advance?.(); const p = noteToolCall(state, tool('Bash', `cmd ${i}`), deps); if (p) started = p; }
  if (started) await started;
  return started;
}

describe('lever', () => {
  it('needs BOTH CORTEX_WORK_RECALL and CORTEX_RECALL', () => {
    expect(workRecallEnabled({ CORTEX_WORK_RECALL: 'true' } as any)).toBe(false);
    expect(workRecallEnabled({ CORTEX_RECALL: 'true' } as any)).toBe(false);
    expect(workRecallEnabled({ CORTEX_WORK_RECALL: '1', CORTEX_RECALL: 'true' } as any)).toBe(false);
    expect(workRecallEnabled(ON)).toBe(true);
  });
  it('off: applyWorkRecall returns the same object even with a pending pointer; noteToolCall records and starts nothing', () => {
    const s = new WorkRecallState(); s.pending = { picks: [], reminder: 'X' };
    const r = { content: 'out' };
    expect(applyWorkRecall({ env: {} as any, result: r, state: s })).toBe(r);
    expect(s.pending).not.toBeNull();
    const { deps, calls } = fakes({ env: {} as any });
    for (let i = 0; i < 30; i++) expect(noteToolCall(s, tool(), deps)).toBeNull();
    expect(s.ring.length).toBe(0); expect(s.calls).toBe(0); expect(calls.queries).toBe(0);
  });
  it('tunables parse safely', () => {
    expect(workRecallEvery({} as any)).toBe(6);
    expect(workRecallEvery({ CORTEX_WORK_RECALL_EVERY: '1' } as any)).toBe(6);   // below the minimum of 2 -> default
    expect(workRecallEvery({ CORTEX_WORK_RECALL_EVERY: '4' } as any)).toBe(4);
    expect(workRecallEvery({ CORTEX_WORK_RECALL_EVERY: 'abc' } as any)).toBe(6);
    expect(workRecallMinIntervalS({} as any)).toBe(90);
    expect(workRecallMinIntervalS({ CORTEX_WORK_RECALL_MIN_INTERVAL_S: '0' } as any)).toBe(0);
    expect(workRecallMinScore({} as any)).toBe(0.7);
    expect(workRecallMinScore({ CORTEX_WORK_RECALL_MIN_SCORE: '' } as any)).toBe(0.7);
    expect(workRecallMax({} as any)).toBe(2);
    expect(workRecallMax({ CORTEX_WORK_RECALL_MAX: '9' } as any)).toBe(3);
    expect(workRecallMax({ CORTEX_WORK_RECALL_MAX: '0' } as any)).toBe(2);
    expect(workRecallSessionMax({} as any)).toBe(12);
  });
});

describe('digest', () => {
  it('snippets take the most informative short field', () => {
    expect(activitySnippet('Task', { description: 'audit the proxy', prompt: 'long' })).toBe('Task: audit the proxy');
    expect(activitySnippet('Bash', { command: `echo   a\n\n  b ${'x'.repeat(500)}` })!.length).toBeLessThanOrEqual(240);
    expect(activitySnippet('Bash', { command: 'echo   a\n b' })).toBe('Bash: echo a b');
    expect(activitySnippet('Read', { file_path: '/a/b.ts' })).toBe('Read: /a/b.ts');
    expect(activitySnippet('Grep', { pattern: 'foo' })).toBe('Grep: foo');
    expect(activitySnippet('WebSearch', { query: 'q' })).toBe('WebSearch: q');
    expect(activitySnippet('Noop', null)).toBe('Noop');
  });
  it('is bounded, oldest first, with the prompt capped at 400 chars; the ring is bounded', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'p'.repeat(1000));
    for (let i = 0; i < 100; i++) s.record(`Bash: step ${i} ${'y'.repeat(150)}`);
    expect(s.ring.length).toBeLessThanOrEqual(12);
    const d = buildDigest(s);
    expect(d.length).toBeLessThanOrEqual(3000);
    expect(d).toContain('p'.repeat(400)); expect(d).not.toContain('p'.repeat(401));
    expect(d.indexOf('step 90')).toBeLessThan(d.indexOf('step 99'));
    expect(d).not.toContain('step 5 ');
  });
  it('a new prompt resets the ring and drops a pending pointer; the same prompt is a no-op', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'task one'); s.record('a'); s.pending = { picks: [], reminder: 'r' };
    setWorkRecallPrompt(s, 'task one'); expect(s.ring.length).toBe(1); expect(s.pending).not.toBeNull();
    setWorkRecallPrompt(s, 'task two'); expect(s.ring.length).toBe(0); expect(s.pending).toBeNull();
  });
});

describe('parsers', () => {
  it('parseQueries: good, capped at 2, tolerant of case and noise', () => {
    expect(parseQueries('TASK: fix cache key\nQUERY: cache key stability across restarts\nQUERY: proxy hashes cache key\nQUERY: a third one is dropped')).toEqual({
      task: 'fix cache key', queries: ['cache key stability across restarts', 'proxy hashes cache key'],
    });
    expect(parseQueries('noise\n task:  x y \nquery: some longer query here').queries).toEqual(['some longer query here']);
  });
  it('parseQueries: empty TASK, malformed or non-string => nothing', () => {
    expect(parseQueries('TASK:\n')).toEqual({ task: '', queries: [] });
    expect(parseQueries('TASK:\nQUERY: should be ignored when routine')).toEqual({ task: '', queries: [] });
    expect(parseQueries('I think you should search for things')).toEqual({ task: '', queries: [] });
    expect(parseQueries(undefined as any)).toEqual({ task: '', queries: [] });
    expect(parseQueries('TASK: t\nQUERY: tiny').queries).toEqual([]);
  });
  it('parseJudge: picks, confidence, bounds, duplicates, NONE and garbage', () => {
    expect(parseJudge('PICK: 2 | high | earlier decision on the key\nPICK: 1 | medium | related', 3)).toEqual([
      { id: 2, confidence: 'high', why: 'earlier decision on the key' }, { id: 1, confidence: 'medium', why: 'related' },
    ]);
    expect(parseJudge('PICK: 5 | high | out of range\nPICK: 0 | high | x\nPICK: 2 | high | a\nPICK: 2 | high | dup', 3).map((p) => p.id)).toEqual([2]);
    expect(parseJudge('NONE', 3)).toEqual([]);
    expect(parseJudge('pick: 1 | HIGH | ok', 2)[0]).toEqual({ id: 1, confidence: 'high', why: 'ok' });
    expect(parseJudge('PICK: 1 | certain | bad level', 2)).toEqual([]);
    expect(parseJudge(null as any, 2)).toEqual([]);
  });
  it('prompts carry the contract', () => {
    expect(buildQueriesPrompt('DIGEST')).toMatch(/TASK:[\s\S]*QUERY:[\s\S]*at most 2/);
    const j = buildJudgePrompt('the task', ['a', 'b']);
    expect(j).toMatch(/Topical similarity alone is NOT enough/); expect(j).toContain('1. a'); expect(j).toContain('2. b'); expect(j).toMatch(/NONE/);
  });
});

describe('formatWorkRecallReminder', () => {
  const pick = (i: number) => ({ key: `f${i}.md:1`, label: 'memory', file: `f${i}.md`, start: 1, end: 9, text: 'z'.repeat(1000), why: 'w'.repeat(200) });
  it('wraps in a system-reminder with file:start-end and stays within 900 chars', () => {
    for (const n of [1, 2, 3]) {
      const out = formatWorkRecallReminder(Array.from({ length: n }, (_, i) => pick(i)))!;
      expect(out.startsWith('<system-reminder>PRIOR CONTEXT (automatic:')).toBe(true);
      expect(out.endsWith('</system-reminder>\n\n')).toBe(true);
      expect(out).toContain('f0.md:1-9');
      expect(out.length).toBeLessThanOrEqual(900);
    }
    expect(formatWorkRecallReminder([])).toBeNull();
  });
});

describe('throttle', () => {
  it('starts a pass only every N calls, never inflight, respects the interval and the session cap', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'work');
    const { deps, calls, advance } = fakes({ env: { ...ON, CORTEX_WORK_RECALL_EVERY: '3', CORTEX_WORK_RECALL_MIN_INTERVAL_S: '60' } });
    expect(noteToolCall(s, tool(), deps)).toBeNull();
    expect(noteToolCall(s, tool(), deps)).toBeNull();
    const first = noteToolCall(s, tool(), deps);       // 3rd call
    expect(first).not.toBeNull(); expect(s.inflight).toBe(true);
    for (let i = 0; i < 5; i++) expect(noteToolCall(s, tool(), deps)).toBeNull();   // inflight
    await first; expect(s.inflight).toBe(false); expect(calls.queries).toBe(1);
    s.pending = null;
    for (let i = 0; i < 5; i++) expect(noteToolCall(s, tool(), deps)).toBeNull();   // due by count but inside the interval
    advance(61_000);
    const second = noteToolCall(s, tool(), deps); expect(second).not.toBeNull(); await second;
    expect(calls.queries).toBe(2);
    s.pending = null; s.injections = 12; advance(120_000);
    for (let i = 0; i < 6; i++) expect(noteToolCall(s, tool(), deps)).toBeNull();   // session cap
    expect(calls.queries).toBe(2);
  });
  it('does not start while a pointer is pending, or without a helper', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'work');
    const { deps } = fakes({ env: { ...ON, CORTEX_WORK_RECALL_EVERY: '2' } });
    s.pending = { picks: [], reminder: 'r' };
    for (let i = 0; i < 6; i++) expect(noteToolCall(s, tool(), deps)).toBeNull();
    s.pending = null;
    const noHelper = { ...deps, queries: undefined };
    for (let i = 0; i < 6; i++) expect(noteToolCall(s, tool(), noHelper)).toBeNull();
  });
  it('returns before the helper answers (never awaits the pass)', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'work');
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const { deps } = fakes({ env: { ...ON, CORTEX_WORK_RECALL_EVERY: '2' }, queries: async () => { await gate; return { task: 't', queries: [] }; } });
    noteToolCall(s, tool(), deps); const p = noteToolCall(s, tool(), deps);
    expect(p).not.toBeNull(); expect(s.inflight).toBe(true); expect(s.pending).toBeNull();
    release();
    return p!.then(() => expect(s.inflight).toBe(false));
  });
});

describe('pass -> pending -> lens', () => {
  const env = { ...ON, CORTEX_WORK_RECALL_EVERY: '2' };
  it('a high pick is prepended to the NEXT result once, and only once', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'make the cache key stable');
    const { deps } = fakes({ env });
    await drive(s, deps, 2);
    expect(s.pending).not.toBeNull();
    const fired: string[][] = [];
    const r = { content: 'tool output', is_error: false };
    const out = applyWorkRecall({ env, result: r, state: s, onFire: (k) => fired.push(k) });
    expect(out).not.toBe(r);
    expect(out.content.startsWith('<system-reminder>PRIOR CONTEXT')).toBe(true);
    expect(out.content.endsWith('tool output')).toBe(true);
    expect(out.content).toContain('cache-key.md:3-8');
    expect(out.content).toContain('earlier decision on the same key');
    expect(r.content).toBe('tool output');
    expect(fired).toEqual([['cache-key.md:3']]); expect(s.injections).toBe(1); expect(s.pending).toBeNull();
    const again = { content: 'next' };
    expect(applyWorkRecall({ env, result: again, state: s })).toBe(again);
  });
  it('medium-only picks queue nothing', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x');
    const { deps } = fakes({ env, judge: async () => [{ id: 1, confidence: 'medium', why: 'related' }] });
    await drive(s, deps, 2);
    expect(s.pending).toBeNull(); expect(s.inflight).toBe(false);
  });
  it('shown items are not repeated; below-floor, same-file and in-context hits are dropped; at most 8 candidates reach the judge', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x'); s.shown.add('seen.md:1');
    let judged: string[] = [];
    const hits = [hit('seen.md', 1), hit('low.md', 1, 0.3), hit('ctx.md', 1), hit('dup.md', 1), hit('dup.md', 20), ...Array.from({ length: 12 }, (_, i) => hit(`n${i}.md`, 1))];
    const { deps } = fakes({
      env, search: async () => hits, alreadyInContext: (f) => f === 'ctx.md',
      judge: async (_t, c) => { judged = c; return []; },
    });
    await drive(s, deps, 2);
    expect(judged.length).toBe(8);
    const joined = judged.join('\n');
    expect(joined).not.toMatch(/seen\.md|low\.md|ctx\.md/);
    expect((joined.match(/dup\.md/g) ?? []).length).toBe(1);
  });
  it('checkpoint files are never candidates', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x');
    let judged = 0;
    const { deps } = fakes({ env, search: async () => [hit('session-resume-2026-12-08.md'), hit('resume-0123abcd-x.md')], judge: async () => { judged++; return []; } });
    await drive(s, deps, 2);
    expect(judged).toBe(0);
  });
  it('keeps at most CORTEX_WORK_RECALL_MAX high picks', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x');
    const { deps } = fakes({ env: { ...env, CORTEX_WORK_RECALL_MAX: '1' }, search: async () => [hit('a.md'), hit('b.md')], judge: async () => [{ id: 1, confidence: 'high', why: 'a' }, { id: 2, confidence: 'high', why: 'b' }] });
    await drive(s, deps, 2);
    expect(s.pending!.picks.length).toBe(1);
  });
  it('a pass that outlives its prompt drops its result', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'one');
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const { deps } = fakes({ env, judge: async () => { await gate; return [{ id: 1, confidence: 'high', why: 'w' }]; } });
    noteToolCall(s, tool(), deps); const p = noteToolCall(s, tool(), deps)!;
    setWorkRecallPrompt(s, 'two'); release(); await p;
    expect(s.pending).toBeNull();
  });
  it('loopToolBlock and non-string content are untouched and keep the pointer for later', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x');
    const { deps } = fakes({ env }); await drive(s, deps, 2);
    const blocked = { content: 'blocked', metadata: { loopToolBlock: true } };
    expect(applyWorkRecall({ env, result: blocked, state: s })).toBe(blocked);
    const odd = { content: ['a'] as unknown as string };
    expect(applyWorkRecall({ env, result: odd, state: s })).toBe(odd);
    expect(s.pending).not.toBeNull();
    const ok = { content: 'fine' }; expect(applyWorkRecall({ env, result: ok, state: s }).content).toContain('PRIOR CONTEXT');
  });
  it('a throwing onFire does not break the result', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x');
    const { deps } = fakes({ env }); await drive(s, deps, 2);
    const out = applyWorkRecall({ env, result: { content: 'c' }, state: s, onFire: () => { throw new Error('boom'); } });
    expect(out.content).toContain('PRIOR CONTEXT');
  });
});

describe('fail open', () => {
  const env = { ...ON, CORTEX_WORK_RECALL_EVERY: '2' };
  it('a throwing helper never throws out and clears inflight', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x');
    const { deps } = fakes({ env, queries: async () => { throw new Error('helper down'); } });
    await expect(drive(s, deps, 2)).resolves.toBeUndefined();
    expect(s.inflight).toBe(false); expect(s.pending).toBeNull();
  });
  it('a throwing judge clears inflight', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x');
    const { deps } = fakes({ env, judge: async () => { throw new Error('judge down'); } });
    await drive(s, deps, 2);
    expect(s.inflight).toBe(false); expect(s.pending).toBeNull();
  });
  it('a throwing search is skipped; other queries still count', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x');
    let n = 0;
    const { deps } = fakes({ env, search: async () => { if (n++ === 0) throw new Error('search down'); return [hit('ok.md')]; } });
    await drive(s, deps, 2);
    expect(s.pending?.picks[0]?.file).toBe('ok.md');
  });
  it('a synchronously throwing dep never throws out of noteToolCall', () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x');
    const { deps } = fakes({ env, now: () => { throw new Error('clock'); } });
    expect(() => { for (let i = 0; i < 4; i++) noteToolCall(s, tool(), deps); }).not.toThrow();
    expect(s.inflight).toBe(false);
  });
  it('routine work (no queries) stops the pass', async () => {
    const s = new WorkRecallState(); setWorkRecallPrompt(s, 'x');
    const { deps, calls } = fakes({ env, queries: async () => ({ task: '', queries: [] }) });
    await drive(s, deps, 2);
    expect(calls.search).toBe(0); expect(calls.judge).toBe(0);
    await runPass(s, deps); expect(s.inflight).toBe(false);
  });
});

// 2026-12-09 field test: a pass that injected nothing left no trace. Every pass now reports its outcome (numbers only).
describe('pass report (engagement evidence)', () => {
  const mk = () => { const s = new WorkRecallState(); s.record('Bash: ls'); s.record('Bash: cat a'); return s; };
  const h = (f: string) => hit(f);
  it('reports queued with counts when a high pick is queued', async () => {
    const reps: any[] = [];
    await runPass(mk(), { env: ON, queries: async () => ({ task: 't', queries: ['q1'] }), search: async () => [h('a.md')],
      judge: async () => [{ id: 1, confidence: 'high', why: 'w' }], onPass: (r) => reps.push(r) });
    expect(reps).toHaveLength(1); expect(reps[0]).toMatchObject({ outcome: 'queued', queries: 1, candidates: 1, picks: 1 });
  });
  it('reports no-queries, no-candidates and no-high-pick', async () => {
    const env = ON; const out: string[] = [];
    const onPass = (r: any) => out.push(r.outcome);
    await runPass(mk(), { env, queries: async () => ({ task: '', queries: [] }), judge: async () => [], onPass });
    await runPass(mk(), { env, queries: async () => ({ task: 't', queries: ['q'] }), search: async () => [], judge: async () => [], onPass });
    await runPass(mk(), { env, queries: async () => ({ task: 't', queries: ['q'] }), search: async () => [h('b.md')], judge: async () => [{ id: 1, confidence: 'medium', why: 'w' }], onPass });
    expect(out).toEqual(['no-queries', 'no-candidates', 'no-high-pick']);
  });
  it('reports error when the helper throws, and never throws itself', async () => {
    const out: string[] = [];
    await runPass(mk(), { env: ON, queries: async () => { throw new Error('boom'); }, judge: async () => [], onPass: (r) => out.push(r.outcome) });
    expect(out).toEqual(['error']);
  });
});
