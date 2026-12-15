/**
 * In-session scheduler + schedule ownership (2026-11-14, operator: a first-class team member works through its TUI). While a TUI is open
 * it owns ~/.cortex/schedules.json, runs due jobs as turns in its own session when idle, and the OS ticker stands down.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  InSessionScheduler, saveJobs, loadJobs, claimScheduleOwner, liveScheduleOwner, releaseScheduleOwner, readScheduleOwner, OWNER_STALE_MS,
  scheduledTurnPrompt, sessionFactLine, startupGraceHolds, STARTUP_GRACE_MS, dueJobs, jobInvocation, systemBootMs, type ScheduleJob,
} from './schedule.js';

let dir: string; let file: string; let ownerFile: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'insess-')); file = path.join(dir, 'schedules.json'); ownerFile = path.join(dir, 'owner.json'); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const job = (o: Partial<ScheduleJob> = {}): ScheduleJob => ({ tag: '[mail poll]', everyMin: 5, prompt: 'read your mail', ...o });

function harness(over: { idle?: boolean; lastKey?: number; now?: number; env?: NodeJS.ProcessEnv; when?: (cmd: string, t: number) => Promise<boolean>; cmds?: string[] } = {}) {
  const turns: string[] = []; const notes: string[] = [];
  let now = over.now ?? 10_000_000;
  const state = { idle: over.idle ?? true, lastKey: over.lastKey ?? 0 };
  const s = new InSessionScheduler({
    isIdle: () => state.idle,
    lastUserActivityMs: () => state.lastKey,
    runTurn: async (p) => { turns.push(p); },
    notify: (l) => notes.push(l),
  }, { ui: 'neoncortex', file, ownerFile, now: () => now, env: over.env ?? {}, when: over.when ?? (async (c) => { over.cmds?.push(c); return true; }) });
  return { s, turns, notes, state, setNow: (n: number) => { now = n; } };
}

describe('ownership', () => {
  it('first claimant wins; the same process refreshes; a stale heartbeat or a dead pid frees it', () => {
    expect(claimScheduleOwner({ ui: 'neoncortex' }, 1000, ownerFile)).toBe(true);
    expect(liveScheduleOwner(1000 + 5000, ownerFile)?.pid).toBe(process.pid);
    expect(claimScheduleOwner({ ui: 'fuzzycortex' }, 2000, ownerFile)).toBe(true);           // same pid → refresh
    expect(liveScheduleOwner(2000 + OWNER_STALE_MS + 1, ownerFile)).toBeNull();               // stale
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), ui: 'x', ts: 3000 }));
    expect(liveScheduleOwner(3500, ownerFile)).toBeNull();                                    // dead pid on this host
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: 1, host: 'other-host', ui: 'x', ts: 3000 }));
    expect(liveScheduleOwner(3500, ownerFile)?.host).toBe('other-host');                      // another host: trust the heartbeat
    expect(claimScheduleOwner({ ui: 'neoncortex' }, 3600, ownerFile)).toBe(false);            // someone else owns it
  });
  it('release only removes our own claim', () => {
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: 1, host: 'other-host', ui: 'x', ts: 1 }));
    releaseScheduleOwner(ownerFile); expect(readScheduleOwner(ownerFile)).not.toBeNull();
    fs.rmSync(ownerFile); claimScheduleOwner({ ui: 'n' }, 1, ownerFile); releaseScheduleOwner(ownerFile);
    expect(fs.existsSync(ownerFile)).toBe(false);
  });
});

describe('InSessionScheduler.tick', () => {
  it('runs a due job as a marked turn in the session, stamps it, and does not re-run it inside its period', async () => {
    saveJobs(file, [job()]);
    const h = harness();
    expect(await h.s.tick()).toBe('[mail poll]');
    expect(h.turns).toEqual([scheduledTurnPrompt(job(), { resumed: false })]);
    expect(h.turns[0]).toMatch(/^\[scheduled \[mail poll\]\] \(this is session unknown, started fresh at launch \(nothing was resumed in this window\)\) read your mail$/);
    const j = loadJobs(file)[0]!;
    expect(j.lastRunner).toBe(`tui:${process.pid}`); expect(j.lastRc).toBe(0);
    expect(await h.s.tick()).toBe('none');
    h.setNow(10_000_000 + 5 * 60_000); expect(await h.s.tick()).toBe('[mail poll]');
  });
  it('never starts while busy or while the user typed in the last minute', async () => {
    saveJobs(file, [job()]);
    const h = harness({ idle: false });
    expect(await h.s.tick()).toBe('busy');
    h.state.idle = true; h.state.lastKey = 10_000_000 - 30_000;
    expect(await h.s.tick()).toBe('busy');
    h.state.lastKey = 10_000_000 - 61_000;
    expect(await h.s.tick()).toBe('[mail poll]');
  });
  it('a legacy mailOnly job is converted to a `when` gate only when CORTEX_SCHEDULE_MAIL_PEEK_CMD is set; otherwise it never fires', async () => {
    saveJobs(file, [job({ mailOnly: true, mailName: "o'brien" })]);
    expect(await harness({ env: {} }).s.tick()).toBe('none');                                   // no template: blocked
    const cmds: string[] = [];
    const env = { CORTEX_SCHEDULE_MAIL_PEEK_CMD: 'peek --as {name} | grep .' };
    expect(await harness({ env, cmds, when: async (c) => { cmds.push(c); return false; } }).s.tick()).toBe('none');   // gate silent
    expect(cmds).toEqual([`peek --as 'o'\\''brien' | grep .`]);                                 // {name} shell-quoted
    expect(await harness({ env, when: async () => true }).s.tick()).toBe('[mail poll]');
  });
  it('a second window does not run jobs while the first owns the schedule', async () => {
    saveJobs(file, [job()]);
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: 1, host: 'other-host', ui: 'fuzzycortex', ts: 10_000_000 }));
    const h = harness();
    expect(await h.s.tick()).toBe('not-owner'); expect(h.turns).toEqual([]);
  });
  it('a failed turn is recorded as rc 1 and does not wedge the scheduler', async () => {
    saveJobs(file, [job()]);
    const s = new InSessionScheduler({ isIdle: () => true, lastUserActivityMs: () => 0, runTurn: async () => { throw new Error('boom'); } },
      { ui: 'n', file, ownerFile, now: () => 10_000_000 });
    expect(await s.tick()).toBe('[mail poll]'); expect(loadJobs(file)[0]!.lastRc).toBe(1);
  });
  it('disabled jobs never run; CORTEX_TUI_SCHEDULER=off keeps start() from ticking', async () => {
    saveJobs(file, [job({ enabled: false })]);
    expect(await harness().s.tick()).toBe('none');
    process.env.CORTEX_TUI_SCHEDULER = 'off';
    const h = harness(); h.s.start(); expect(h.s.owns).toBe(false); h.s.stop();
    delete process.env.CORTEX_TUI_SCHEDULER;
  });
});

describe('runAtStart (2026-11-17): due once each time a runner starts', () => {
  const now = 50_000_000;
  it('dueJobs: due when not run since the start; a start-only job (everyMin 0) is never periodic; no start given = periodic rules only', () => {
    const recent = job({ runAtStart: true, lastRunMs: now - 60_000 });               // ran 1 min ago, every 5 min → not periodic-due
    expect(dueJobs([recent], now)).toHaveLength(0);
    expect(dueJobs([recent], now, { startedAtMs: now - 30_000 })).toHaveLength(1);    // ...but the runner started after that run
    expect(dueJobs([recent], now, { startedAtMs: now - 120_000 })).toHaveLength(0);   // already ran since this start
    const startOnly = job({ runAtStart: true, everyMin: 0, lastRunMs: now - 10 * 24 * 3600_000 });
    expect(dueJobs([startOnly], now)).toHaveLength(0);
    expect(dueJobs([startOnly], now, { startedAtMs: now - 1000 })).toHaveLength(1);
    expect(dueJobs([job({ runAtStart: true, enabled: false })], now, { startedAtMs: now })).toHaveLength(0);
    expect(dueJobs([job({ lastRunMs: now - 60_000 })], now, { startedAtMs: now - 1000 })).toHaveLength(0);   // plain jobs ignore the start
  });
  it('systemBootMs is in the past (the OS ticker\'s start)', () => {
    expect(systemBootMs(now)).toBeLessThanOrEqual(now);
  });
  it('the TUI scheduler runs a runAtStart job once after start(), then not again until the next start', async () => {
    saveJobs(file, [job({ tag: '[resume]', runAtStart: true, everyMin: 0, lastRunMs: 1 })]);
    let t = 10_000_000; const turns: string[] = [];
    const mk = () => new InSessionScheduler({ isIdle: () => true, lastUserActivityMs: () => 0, runTurn: async (p) => { turns.push(p); } },
      { ui: 'neoncortex', file, ownerFile, now: () => t, tickMs: 3_600_000, startupGraceMs: 0 });
    const s = mk();
    expect(await s.tick()).toBe('none');           // not started yet → no start-run
    s.start(); await new Promise((r) => setTimeout(r, 50));
    expect(turns).toHaveLength(1); expect(turns[0]).toMatch(/^\[scheduled \[resume\]\] \(this is session unknown, started fresh at \d\d:\d\d .*\) read your mail$/);
    t += 1000; expect(await s.tick()).toBe('none'); // once per start
    s.stop();
    t += 1000; const s2 = mk(); s2.start(); await new Promise((r) => setTimeout(r, 50)); s2.stop();
    expect(turns).toHaveLength(2);                 // the next window start runs it again
  });
  it('a fresh scheduled session is marked for the lifecycle hooks (SessionStart source=schedule); a pinned session is not', () => {
    expect(jobInvocation(job(), '/x/cortex.js').env.CORTEX_SESSION_SOURCE).toBe('schedule');
    expect(jobInvocation(job({ session: 'abc' }), '/x/cortex.js').env.CORTEX_SESSION_SOURCE).toBeUndefined();
  });
  it('a headless scheduled run turns the announce-then-stop guard on unless the caller set it', () => {
    const prev = process.env.CORTEX_ANNOUNCE_STOP_GUARD;
    try {
      delete process.env.CORTEX_ANNOUNCE_STOP_GUARD;
      expect(jobInvocation(job(), '/x/cortex.js').env.CORTEX_ANNOUNCE_STOP_GUARD).toBe('on');
      process.env.CORTEX_ANNOUNCE_STOP_GUARD = 'off';
      expect(jobInvocation(job(), '/x/cortex.js').env.CORTEX_ANNOUNCE_STOP_GUARD).toBe('off');
    } finally { if (prev === undefined) delete process.env.CORTEX_ANNOUNCE_STOP_GUARD; else process.env.CORTEX_ANNOUNCE_STOP_GUARD = prev; }
  });
});

describe('start-up grace and the session fact', () => {
  it('startupGraceHolds: held for 90 s after launch unless the session choice settled', () => {
    expect(startupGraceHolds(1000 + 6000, 1000, false)).toBe(true);
    expect(startupGraceHolds(1000 + STARTUP_GRACE_MS - 1, 1000, false)).toBe(true);
    expect(startupGraceHolds(1000 + STARTUP_GRACE_MS, 1000, false)).toBe(false);
    expect(startupGraceHolds(1000 + 6000, 1000, true)).toBe(false);          // settled early: no wait
    expect(startupGraceHolds(1000 + 6000, undefined, false)).toBe(false);    // never started: nothing to wait for
    expect(startupGraceHolds(1000 + 6000, 1000, false, 0)).toBe(false);      // grace off
  });
  it('a freshly started window runs no job in the first 90 s; settling (resume) releases it, and the prompt says the session', async () => {
    saveJobs(file, [job()]);
    let now = 10_000_000; const turns: string[] = [];
    const s = new InSessionScheduler({ isIdle: () => true, lastUserActivityMs: () => 0, sessionId: () => '67dd864d-1111-2222-3333-444444444444', runTurn: async (p) => { turns.push(p); } },
      { ui: 'fuzzycortex', file, ownerFile, now: () => now, env: {}, when: async () => true });
    s.start(); // starts a tick of its own (async); the grace holds it
    await s.tick();
    expect(turns).toEqual([]);
    now += 6_000; expect(await s.tick()).toBe('busy');
    s.settleSession('resumed');
    now += 1_000; expect(await s.tick()).toBe('[mail poll]');
    expect(turns[0]).toContain('this is session 67dd864d, a resumed session');
    s.stop();
  });
  it('a fresh session is named as such with its start time', async () => {
    saveJobs(file, [job()]);
    const t0 = new Date(2026, 11, 15, 14, 3).getTime();
    let now = t0;
    const turns: string[] = [];
    const s = new InSessionScheduler({ isIdle: () => true, lastUserActivityMs: () => 0, sessionId: () => '1e827af5-aaaa', runTurn: async (p) => { turns.push(p); } },
      { ui: 'fuzzycortex', file, ownerFile, now: () => now, env: {}, when: async () => true });
    s.start(); now += STARTUP_GRACE_MS + 1;
    expect(await s.tick()).toBe('[mail poll]');
    expect(turns[0]).toContain('this is session 1e827af5, started fresh at 14:03 (nothing was resumed in this window)');
    expect(sessionFactLine({ resumed: true, sessionId: 'abcdef123456' })).toBe('this is session abcdef12, a resumed session');
    s.stop();
  });
});
