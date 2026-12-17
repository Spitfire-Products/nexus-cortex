/**
 * A due scheduled job must not be blocked forever by an abandoned draft (field ledger row 114). The decision is pure (scheduleDraft.ts); the
 * scheduler (schedule.ts) applies it before AND after the gate command, so a keystroke during the gate cancels the run.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DEFAULT_DRAFT_GRACE_MIN, DRAFT_BACK_LINE, DRAFT_GRACE_ENV, draftGraceMs, restoreDraftAfterTurn, scheduleRunDecision,
} from './scheduleDraft.js';
import { InSessionScheduler, saveJobs, loadJobs, type ScheduleJob } from './schedule.js';

const MIN = 60_000;
const IDLE = 60_000;

describe('draftGraceMs (the lever)', () => {
  const g = (v?: string) => draftGraceMs(v === undefined ? {} : { [DRAFT_GRACE_ENV]: v });
  it('defaults to 10 minutes when unset, blank, junk or negative', () => {
    expect(DEFAULT_DRAFT_GRACE_MIN).toBe(10);
    for (const v of [undefined, '', '   ', 'abc', '-1', 'NaN', 'Infinity']) expect(g(v)).toBe(10 * MIN);
  });
  it('0 is "never run over a draft"; other numbers are minutes, fractions allowed', () => {
    expect(g('0')).toBe(0);
    expect(g('2')).toBe(2 * MIN);
    expect(g(' 1.5 ')).toBe(90_000);
    expect(g('30')).toBe(30 * MIN);
  });
});

describe('scheduleRunDecision (table)', () => {
  type Row = { name: string; draftPresent: boolean; quietMs: number; draftGraceMs: number; want: 'run' | 'run-over-draft' | 'busy' };
  const rows: Row[] = [
    { name: 'empty box, quiet less than the idle grace: busy (someone is typing)', draftPresent: false, quietMs: 30_000, draftGraceMs: 10 * MIN, want: 'busy' },
    { name: 'empty box, quiet exactly the idle grace: run (as today)', draftPresent: false, quietMs: IDLE, draftGraceMs: 10 * MIN, want: 'run' },
    { name: 'empty box, quiet for hours: run', draftPresent: false, quietMs: 5 * 60 * MIN, draftGraceMs: 10 * MIN, want: 'run' },
    { name: 'empty box, long grace 0: run (the grace is about drafts only)', draftPresent: false, quietMs: 2 * MIN, draftGraceMs: 0, want: 'run' },
    { name: 'draft, typing now: busy', draftPresent: true, quietMs: 5_000, draftGraceMs: 10 * MIN, want: 'busy' },
    { name: 'draft, quiet past the idle grace but less than the long grace: busy', draftPresent: true, quietMs: 5 * MIN, draftGraceMs: 10 * MIN, want: 'busy' },
    { name: 'draft, quiet one ms short of the long grace: busy', draftPresent: true, quietMs: 10 * MIN - 1, draftGraceMs: 10 * MIN, want: 'busy' },
    { name: 'draft, quiet exactly the long grace: run over the draft', draftPresent: true, quietMs: 10 * MIN, draftGraceMs: 10 * MIN, want: 'run-over-draft' },
    { name: 'draft, quiet for 3 hours (the field incident): run over the draft', draftPresent: true, quietMs: 180 * MIN, draftGraceMs: 10 * MIN, want: 'run-over-draft' },
    { name: 'draft, long grace 0 = never: busy however long', draftPresent: true, quietMs: 180 * MIN, draftGraceMs: 0, want: 'busy' },
    { name: 'draft, long grace shorter than the idle grace: the idle grace still holds', draftPresent: true, quietMs: 30_000, draftGraceMs: 10_000, want: 'busy' },
    { name: 'draft, long grace shorter than the idle grace, quiet past both: run over the draft', draftPresent: true, quietMs: IDLE, draftGraceMs: 10_000, want: 'run-over-draft' },
  ];
  for (const r of rows) it(r.name, () => expect(scheduleRunDecision({ draftPresent: r.draftPresent, quietMs: r.quietMs, idleGraceMs: IDLE, draftGraceMs: r.draftGraceMs })).toBe(r.want));
});

describe('restoreDraftAfterTurn', () => {
  it('no draft: only what was typed during the turn (cursor at its end)', () => {
    expect(restoreDraftAfterTurn(null, '')).toEqual({ text: '', cursor: 0 });
    expect(restoreDraftAfterTurn(null, 'next')).toEqual({ text: 'next', cursor: 4 });
    expect(restoreDraftAfterTurn({ text: '', cursor: 0 }, 'next')).toEqual({ text: 'next', cursor: 4 });
  });
  it('a draft and nothing typed meanwhile: the draft, text and cursor exactly', () => {
    expect(restoreDraftAfterTurn({ text: 'ab', cursor: 1 }, '')).toEqual({ text: 'ab', cursor: 1 });
    expect(restoreDraftAfterTurn({ text: 'line one\nline two', cursor: 4 }, '')).toEqual({ text: 'line one\nline two', cursor: 4 });
  });
  it('a cursor outside the text is pulled inside', () => {
    expect(restoreDraftAfterTurn({ text: 'ab', cursor: 99 }, '').cursor).toBe(2);
    expect(restoreDraftAfterTurn({ text: 'ab', cursor: -3 }, '').cursor).toBe(0);
  });
  it('a draft and text typed during the turn: the draft first, one space between, the cursor at the end', () => {
    expect(restoreDraftAfterTurn({ text: 'ab', cursor: 1 }, 'cd')).toEqual({ text: 'ab cd', cursor: 5 });
    expect(restoreDraftAfterTurn({ text: 'ab ', cursor: 3 }, 'cd')).toEqual({ text: 'ab cd', cursor: 5 });
    expect(restoreDraftAfterTurn({ text: 'ab\n', cursor: 3 }, 'cd')).toEqual({ text: 'ab\ncd', cursor: 5 });
  });
});

describe('InSessionScheduler with a draft', () => {
  let dir: string; let file: string; let ownerFile: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-')); file = path.join(dir, 'schedules.json'); ownerFile = path.join(dir, 'owner.json'); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const job = (o: Partial<ScheduleJob> = {}): ScheduleJob => ({ tag: '[mail poll]', everyMin: 5, prompt: 'read your mail', ...o });
  const T0 = 10_000_000;

  function mk(over: { draft?: boolean; lastKey?: number; env?: NodeJS.ProcessEnv; when?: (c: string, t: number) => Promise<boolean>; draftGraceMs?: number; noDraftHook?: boolean } = {}) {
    const turns: Array<{ p: string; overDraft: boolean | undefined }> = []; const notes: string[] = [];
    const st = { draft: over.draft ?? true, lastKey: over.lastKey ?? 0, now: T0 };
    const s = new InSessionScheduler({
      isIdle: () => true,
      ...(over.noDraftHook ? {} : { draftPresent: () => st.draft }),
      lastUserActivityMs: () => st.lastKey,
      runTurn: async (p, _j, ctx) => { turns.push({ p, overDraft: ctx?.overDraft }); },
      notify: (l) => notes.push(l),
    }, { ui: 'fuzzycortex', file, ownerFile, now: () => st.now, env: over.env ?? {}, when: over.when ?? (async () => true), ...(over.draftGraceMs !== undefined ? { draftGraceMs: over.draftGraceMs } : {}) });
    return { s, turns, notes, st };
  }

  it('an empty box runs as before and is not marked as over a draft', async () => {
    saveJobs(file, [job()]);
    const h = mk({ draft: false, lastKey: T0 - 2 * MIN });
    expect(await h.s.tick()).toBe('[mail poll]');
    expect(h.turns[0]!.overDraft).toBe(false);
    expect(h.notes.filter((n) => n === DRAFT_BACK_LINE)).toEqual([]);
  });
  it('a draft, quiet 5 minutes: busy (default grace 10 min); nothing runs, nothing is stamped', async () => {
    saveJobs(file, [job()]);
    const h = mk({ lastKey: T0 - 5 * MIN });
    expect(await h.s.tick()).toBe('busy');
    expect(h.turns).toEqual([]); expect(loadJobs(file)[0]!.lastRunMs).toBeUndefined();
  });
  it('a draft, quiet 3 hours: the job runs over it, says so once after the turn, and stamps the job', async () => {
    saveJobs(file, [job()]);
    const h = mk({ lastKey: T0 - 180 * MIN });
    expect(await h.s.tick()).toBe('[mail poll]');
    expect(h.turns).toHaveLength(1); expect(h.turns[0]!.overDraft).toBe(true);
    expect(h.notes.filter((n) => n === DRAFT_BACK_LINE)).toHaveLength(1);
    expect(h.notes.indexOf(DRAFT_BACK_LINE)).toBeGreaterThan(h.notes.indexOf('schedule: running [mail poll]'));
    expect(loadJobs(file)[0]!.lastRunMs).toBe(T0);
  });
  it('the lever at 0: a draft blocks forever (today\'s behaviour); an empty box still runs', async () => {
    saveJobs(file, [job()]);
    const env = { [DRAFT_GRACE_ENV]: '0' };
    expect(await mk({ lastKey: T0 - 180 * MIN, env }).s.tick()).toBe('busy');
    expect(await mk({ lastKey: T0 - 180 * MIN, env, draft: false }).s.tick()).toBe('[mail poll]');
  });
  it('the lever in the environment: 2 minutes of quiet is enough with =2 and not with the default', async () => {
    saveJobs(file, [job()]);
    expect(await mk({ lastKey: T0 - 3 * MIN, env: { [DRAFT_GRACE_ENV]: '2' } }).s.tick()).toBe('[mail poll]');
    saveJobs(file, [job()]);
    expect(await mk({ lastKey: T0 - 3 * MIN }).s.tick()).toBe('busy');
  });
  it('the option overrides the environment', async () => {
    saveJobs(file, [job()]);
    expect(await mk({ lastKey: T0 - 3 * MIN, env: { [DRAFT_GRACE_ENV]: '0' }, draftGraceMs: 2 * MIN }).s.tick()).toBe('[mail poll]');
  });
  it('a window without a draft hook behaves as before (no draft concept)', async () => {
    saveJobs(file, [job()]);
    const h = mk({ noDraftHook: true, lastKey: T0 - 2 * MIN });
    expect(await h.s.tick()).toBe('[mail poll]'); expect(h.turns[0]!.overDraft).toBe(false);
  });
  it('a keystroke during the gate command cancels the run (the re-check), draft or not', async () => {
    saveJobs(file, [job({ when: 'echo mail' })]);
    let h!: ReturnType<typeof mk>;
    h = mk({ lastKey: T0 - 180 * MIN, when: async () => { h.st.lastKey = T0 - 100; return true; } });
    expect(await h.s.tick()).toBe('busy');
    expect(h.turns).toEqual([]); expect(loadJobs(file)[0]!.lastRunMs).toBeUndefined();
  });
  it('a draft that appears during the gate command of a job that was going to run on an empty box holds it back', async () => {
    saveJobs(file, [job({ when: 'echo mail' })]);
    let h!: ReturnType<typeof mk>;
    h = mk({ draft: false, lastKey: T0 - 2 * MIN, when: async () => { h.st.draft = true; return true; } });
    expect(await h.s.tick()).toBe('busy'); expect(h.turns).toEqual([]);
  });
  it('a draft that is sent or cleared during the gate command lets the job run as a plain job', async () => {
    saveJobs(file, [job({ when: 'echo mail' })]);
    let h!: ReturnType<typeof mk>;
    h = mk({ draft: true, lastKey: T0 - 180 * MIN, when: async () => { h.st.draft = false; return true; } });
    expect(await h.s.tick()).toBe('[mail poll]'); expect(h.turns[0]!.overDraft).toBe(false);
    expect(h.notes).not.toContain(DRAFT_BACK_LINE);
  });
});
