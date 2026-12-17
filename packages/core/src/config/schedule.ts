/**
 * Schedules for the cortex agent (2026-11-14) — the shared core of `cortex schedule` (CLI) and the IN-SESSION scheduler the TUIs run.
 *
 * Why: the harness had no agent-facing cron / loop / hook, and a team agent must stay responsive with nobody typing. Jobs live in a FILE
 * (~/.cortex/schedules.json) so they survive crashes, restarts and compactions. Two runners share it:
 *   - the OS ticker (launchd / cron → `cortex schedule run-due`): each due job runs headlessly in a fresh session;
 *   - an open TUI (operator 11-14: "First class team member would mean through the tui. not as a subagent"): while a fuzzycortex /
 *     neoncortex window is open it OWNS the schedule — it writes a heartbeat (~/.cortex/schedule-owner.json) and runs due jobs as turns
 *     in ITS OWN session whenever it is idle. The ticker sees a live owner and stands down, so a job never runs twice.
 * A job with a `when` command fires only when that command exits 0 and prints something (no turn, no spend otherwise). runAtStart jobs are also due once per runner start.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile, spawnSync } from 'child_process';
import { draftGraceMs, scheduleRunDecision, DRAFT_BACK_LINE, type ScheduleRunDecision } from './scheduleDraft.js';

/** Env lever: a shell command template that turns a LEGACY `mailOnly` job into a `when` gate (`{name}` = the job's `mailName`, shell-quoted). */
export const MAIL_PEEK_CMD_ENV = 'CORTEX_SCHEDULE_MAIL_PEEK_CMD';

export interface ScheduleJob {
  tag: string;            // e.g. "[mail poll]" — unique key
  everyMin: number;       // period in minutes (>= 1)
  prompt: string;         // sent verbatim as the turn's user message
  session?: string;       // ticker: --resume <id>; omitted = a FRESH session per run (--new). The TUI always uses its own session.
  model?: string;
  cwd?: string;           // project the ticker's turn runs in (default: home)
  mailName?: string;      // LEGACY (still read from existing files): the `{name}` of CORTEX_SCHEDULE_MAIL_PEEK_CMD for a `mailOnly` job
  mailOnly?: boolean;     // LEGACY: converted to a `when` gate at load time ONLY when CORTEX_SCHEDULE_MAIL_PEEK_CMD is set; otherwise the job never fires
  when?: string;          // generic gate: a shell command; the job fires only when it exits 0 AND prints something (2026-11-15)
  yolo?: boolean;         // ticker: auto-approve tools for this job. In a TUI the session's own approval mode applies.
  runAtStart?: boolean;   // also due ONCE each time a runner starts (TUI window opened; ticker = machine boot). everyMin 0 = start-only (2026-11-17)
  enabled?: boolean;
  lastRunMs?: number;
  lastRc?: number;
  lastRunner?: string;    // 'ticker' | 'tui:<pid>'
}

const cortexDir = (): string => path.join(process.env.CORTEX_HOME || os.homedir(), '.cortex');
export function schedulesFile(): string { return path.join(cortexDir(), 'schedules.json'); }
export function scheduleOwnerFile(): string { return path.join(cortexDir(), 'schedule-owner.json'); }

export function loadJobs(file = schedulesFile()): ScheduleJob[] {
  try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(d?.jobs) ? d.jobs : []; } catch { return []; }
}

export function saveJobs(file: string, jobs: ScheduleJob[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ jobs }, null, 1) + '\n'); fs.renameSync(tmp, file);   // atomic: a tick never reads half a file
}

export function upsertJob(jobs: ScheduleJob[], j: ScheduleJob): ScheduleJob[] {
  const i = jobs.findIndex((x) => x.tag === j.tag);
  if (i < 0) return [...jobs, j];
  const out = [...jobs]; out[i] = { ...jobs[i], ...j }; return out;
}

export function removeJob(jobs: ScheduleJob[], tag: string): ScheduleJob[] { return jobs.filter((j) => j.tag !== tag); }

/**
 * Due when never run or a full period passed (20 s slack so a 60 s ticker does not slip a period). A `runAtStart` job is ALSO due when it
 * has not run since `startedAtMs` — the runner's start (the TUI scheduler's start, or the machine's boot for the OS ticker, which itself
 * starts every minute). A runAtStart job with everyMin 0 runs only at start.
 */
export function dueJobs(jobs: ScheduleJob[], nowMs: number, opts: { startedAtMs?: number } = {}): ScheduleJob[] {
  return jobs.filter((j) => {
    if (j.enabled === false) return false;
    const atStart = !!j.runAtStart && opts.startedAtMs !== undefined && (!j.lastRunMs || j.lastRunMs < opts.startedAtMs);
    if (atStart) return true;
    if (j.runAtStart && !(j.everyMin >= 1)) return false;   // start-only job: never periodic
    return !j.lastRunMs || nowMs - j.lastRunMs >= Math.max(1, j.everyMin) * 60_000 - 20_000;
  });
}

/** When this machine booted (ms epoch) — the OS ticker's "start" for runAtStart jobs (it is itself launched every minute). */
export function systemBootMs(nowMs = Date.now()): number {
  return nowMs - Math.round(os.uptime() * 1000);
}

/** Merge fields into ONE job in the file (re-read first: another runner may have written since). */
export function stampJob(file: string, tag: string, patch: Partial<ScheduleJob>): void {
  saveJobs(file, loadJobs(file).map((x) => (x.tag === tag ? { ...x, ...patch } : x)));
}

/** argv + env for one headless turn. `cortexJs` = this install's bin/cortex.js (absolute: launchd has a minimal PATH). */
export function jobInvocation(j: ScheduleJob, cortexJs: string): { args: string[]; env: Record<string, string> } {
  const args = [cortexJs, '--quiet'];
  // a pinned session resumes it; otherwise EVERY run starts its own fresh session (m2 11-14): continuing "the server's current session"
  // mixed mail turns into whatever a human last ran (battery state), and sessions not started with --new missed the USER.md slot.
  if (j.session) args.push('--resume', j.session); else args.push('--new');
  if (j.model) args.push('-m', j.model);
  args.push(j.prompt);
  // warn, never block: an update-required refusal at every release darkened the m2's mail loop until someone ran cortex update (11-14)
  const env: Record<string, string> = { CORTEX_UPDATE_POLICY: process.env.CORTEX_UPDATE_POLICY || 'warn' };
  if (j.yolo) env.YOLO = 'true';
  // a scheduled turn is the case the announce-then-stop guard exists for: nobody is there to continue a turn that ends on a promise
  env.CORTEX_ANNOUNCE_STOP_GUARD = process.env.CORTEX_ANNOUNCE_STOP_GUARD || 'on';
  // ... and the idle poll that has nothing to do is the case the end-of-turn guards must not re-prompt (noOpFinish.ts)
  env.CORTEX_NOOP_FINISH = process.env.CORTEX_NOOP_FINISH || 'on';
  // a fresh scheduled session starts with SessionStart source=schedule (lifecycle hooks; cli/bin/cortex.js passes it to POST /sessions/new)
  if (!j.session) env.CORTEX_SESSION_SOURCE = 'schedule';
  return { args, env };
}

const shellQuote = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;

/**
 * The shell commands a job must pass before it fires. Its own `when`, plus — for a LEGACY `mailOnly` job — the command built from
 * CORTEX_SCHEDULE_MAIL_PEEK_CMD (`{name}` replaced by the job's shell-quoted `mailName`). `blocked` = a legacy mailOnly job with no such
 * template in the environment: it must not fire (and `cortex schedule list` says it needs --when).
 */
export function jobGates(j: ScheduleJob, env: NodeJS.ProcessEnv = process.env): { gates: Array<{ cmd: string; timeoutMs: number }>; blocked: boolean } {
  const gates: Array<{ cmd: string; timeoutMs: number }> = [];
  if (j.when) gates.push({ cmd: j.when, timeoutMs: 60_000 });
  if (!j.mailOnly) return { gates, blocked: false };
  const tpl = String(env[MAIL_PEEK_CMD_ENV] ?? '').trim();
  if (!tpl) return { gates, blocked: true };
  gates.push({ cmd: tpl.split('{name}').join(shellQuote(j.mailName || '')), timeoutMs: 90_000 });   // the old peek had a 90 s budget (a mail pull can be slow)
  return { gates, blocked: false };
}

/** A legacy mailOnly job with no CORTEX_SCHEDULE_MAIL_PEEK_CMD in the environment (shown by `cortex schedule list`). */
export const needsWhen = (j: ScheduleJob, env: NodeJS.ProcessEnv = process.env): boolean => jobGates(j, env).blocked;

/** True when every gate of the job passes (a job without gates always passes; a blocked legacy job never does). */
export function scheduleGate(j: ScheduleJob, when: (cmd: string, timeoutMs: number) => boolean = whenGateSync, env: NodeJS.ProcessEnv = process.env): boolean {
  const g = jobGates(j, env);
  return !g.blocked && g.gates.every((x) => when(x.cmd, x.timeoutMs));
}
/** Async form of scheduleGate (never blocks a TUI render loop). */
export async function scheduleGateAsync(j: ScheduleJob, when: (cmd: string, timeoutMs: number) => Promise<boolean> = whenGateAsync, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const g = jobGates(j, env);
  if (g.blocked) return false;
  for (const x of g.gates) if (!(await when(x.cmd, x.timeoutMs))) return false;
  return true;
}

/** The generic `when` gate (2026-11-15). Runs the job's shell command; passes only when it
 *  exits 0 AND prints something. A missing / failing / silent command never fires the job (no turn, no spend). */
export function whenGateSync(cmd: string, timeoutMs = 60_000): boolean {
  const r = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', timeout: timeoutMs });
  return r.status === 0 && !!String(r.stdout || '').trim();
}
export function whenGateAsync(cmd: string, timeoutMs = 60_000): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('sh', ['-c', cmd], { encoding: 'utf8', timeout: timeoutMs }, (err, stdout) => resolve(!err && !!String(stdout || '').trim()));
  });
}

/** One tick at a time (a turn can outlast the 60 s period). Returns a release fn, or null when another live tick holds it. */
export function acquireTickLock(lockFile: string, staleMs = 3 * 60 * 60_000): (() => void) | null {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const take = () => { const fd = fs.openSync(lockFile, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); return () => { try { fs.rmSync(lockFile); } catch { /* gone */ } }; };
  try { return take(); } catch {
    try {
      const st = fs.statSync(lockFile);
      if (Date.now() - st.mtimeMs > staleMs) { fs.rmSync(lockFile, { force: true }); return take(); }
    } catch { /* raced */ }
    return null;
  }
}

// ── schedule ownership: an open TUI runs the jobs, the OS ticker stands down ─────────────────────────────────────────────────────────
export interface ScheduleOwner { pid: number; host: string; ui: string; sessionId?: string; ts: number }
/** A heartbeat older than this means the TUI is gone (crash, sleep) and the ticker takes over again. */
export const OWNER_STALE_MS = 150_000;

const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

export function readScheduleOwner(file = scheduleOwnerFile()): ScheduleOwner | null {
  try { const o = JSON.parse(fs.readFileSync(file, 'utf8')); return o && typeof o.pid === 'number' ? o : null; } catch { return null; }
}

/** The owner when one is live: fresh heartbeat AND (same host → its pid is alive). Null otherwise. */
export function liveScheduleOwner(nowMs = Date.now(), file = scheduleOwnerFile()): ScheduleOwner | null {
  const o = readScheduleOwner(file);
  if (!o || nowMs - o.ts > OWNER_STALE_MS) return null;
  if (o.host === os.hostname() && !pidAlive(o.pid)) return null;
  return o;
}

/** Write (or refresh) this process's ownership. Refuses (false) when ANOTHER live process owns it — first TUI wins. */
export function claimScheduleOwner(info: { ui: string; sessionId?: string }, nowMs = Date.now(), file = scheduleOwnerFile()): boolean {
  const cur = liveScheduleOwner(nowMs, file);
  if (cur && !(cur.pid === process.pid && cur.host === os.hostname())) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, host: os.hostname(), ui: info.ui, ...(info.sessionId ? { sessionId: info.sessionId } : {}), ts: nowMs } satisfies ScheduleOwner) + '\n');
  fs.renameSync(tmp, file);
  return true;
}

export function releaseScheduleOwner(file = scheduleOwnerFile()): void {
  const o = readScheduleOwner(file);
  if (o && o.pid === process.pid && o.host === os.hostname()) { try { fs.rmSync(file); } catch { /* gone */ } }
}

// ── the in-session scheduler (a TUI runs it) ────────────────────────────────────────────────────────────────────────────────────────
export interface InSessionSchedulerHooks {
  /** true when no turn is running and no dialog is open (the input box may hold a draft: see draftPresent). */
  isIdle: () => boolean;
  /**
   * true when the input box holds text the person has not sent. Such a draft blocks a due job only until the person has been quiet for the
   * long grace (CORTEX_SCHEDULE_DRAFT_GRACE_MIN, default 10 minutes; 0 = never run over a draft): scheduleDraft.ts. Absent = no draft concept.
   */
  draftPresent?: () => boolean;
  /** ms epoch of the user's last keystroke (a job never starts while someone is typing). */
  lastUserActivityMs: () => number;
  /** Submit the prompt as a turn in the open session; resolve when the turn ends (reject = the turn failed). */
  runTurn: (prompt: string, job: ScheduleJob, ctx?: { overDraft: boolean }) => Promise<void>;
  sessionId?: () => string | undefined;
  /** One-line notices for the transcript / status bar (never the prompt text of a secret job). */
  notify?: (line: string) => void;
}
export interface InSessionSchedulerOptions {
  ui: string;                 // 'fuzzycortex' | 'neoncortex'
  tickMs?: number;            // default 30 s
  idleGraceMs?: number;       // the user must have been quiet this long (default 60 s)
  draftGraceMs?: number;      // quiet this long = a job runs although the box holds a draft (default: CORTEX_SCHEDULE_DRAFT_GRACE_MIN, 10 min; 0 = never)
  startupGraceMs?: number;    // no job starts this long after launch unless the session choice settled first (default 90 s; 0 = off)
  file?: string; ownerFile?: string;
  /** Runs one gate command; default whenGateAsync (exit 0 AND prints something). */
  when?: (cmd: string, timeoutMs: number) => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/** Facts about the session a scheduled turn runs in, stated in the prompt so nobody (agent or reader) can claim a resume that did not happen. */
export interface ScheduledSessionFacts {
  sessionId?: string;
  /** true: the window's session was chosen with /resume or /continue; false: it is the session this window created itself. */
  resumed: boolean;
  /** ms epoch the window (and so a fresh session) started. */
  startedAtMs?: number;
}

/** "this is session ab12cd34, started fresh at 14:03 (nothing was resumed in this window)" / "... resumed". Local time, 24 h. */
export function sessionFactLine(f: ScheduledSessionFacts): string {
  const id = f.sessionId ? f.sessionId.slice(0, 8) : 'unknown';
  if (f.resumed) return `this is session ${id}, a resumed session`;
  const t = f.startedAtMs ? new Date(f.startedAtMs) : null;
  const at = t ? `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}` : 'launch';
  return `this is session ${id}, started fresh at ${at} (nothing was resumed in this window)`;
}

/**
 * Marker every scheduled turn starts with, so the transcript (and the agent) can tell a scheduled turn from a typed one. With `facts` it
 * also states the session id the turn runs in.
 */
export const scheduledTurnPrompt = (j: ScheduleJob, facts?: ScheduledSessionFacts): string =>
  `[scheduled ${j.tag}]${facts ? ` (${sessionFactLine(facts)})` : ''} ${j.prompt}`;

/** Start-up grace: a window that has only just launched has not settled which session it works in (a /resume or /continue may be coming). */
export const STARTUP_GRACE_MS = 90_000;

/**
 * Pure decision: may the in-window runner start a job now? Not while the window is within `graceMs` of launch UNLESS the session choice is
 * already settled (the first prompt, a /resume or a /continue pick has completed). Without a recorded start there is nothing to wait for.
 */
export function startupGraceHolds(nowMs: number, startedAtMs: number | undefined, settled: boolean, graceMs: number = STARTUP_GRACE_MS): boolean {
  if (settled || startedAtMs === undefined || graceMs <= 0) return false;
  return nowMs - startedAtMs < graceMs;
}

export class InSessionScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private owning = false;
  private startedAtMs: number | undefined;   // runAtStart jobs are due once after this
  private settled = false;                   // the session choice is made: a prompt, /resume or /continue completed
  private resumed = false;
  private readonly o: Required<Omit<InSessionSchedulerOptions, 'file' | 'ownerFile' | 'draftGraceMs'>> & { file: string; ownerFile: string; draftGraceMs?: number };
  constructor(private readonly h: InSessionSchedulerHooks, opts: InSessionSchedulerOptions) {
    this.o = { tickMs: 30_000, idleGraceMs: 60_000, startupGraceMs: STARTUP_GRACE_MS, when: whenGateAsync, env: process.env, now: Date.now, file: schedulesFile(), ownerFile: scheduleOwnerFile(), ...opts } as any;
  }
  /** Starts ticking. Off with CORTEX_TUI_SCHEDULER=off (the OS ticker keeps running the jobs headlessly then). */
  start(): void {
    if (this.timer || (process.env.CORTEX_TUI_SCHEDULER || '').toLowerCase() === 'off') return;
    this.startedAtMs = this.o.now();
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.o.tickMs);
    (this.timer as any).unref?.();
  }
  /** The session this window works in is decided (a prompt was sent, or /resume or /continue completed): the start-up grace ends. */
  settleSession(how: 'resumed' | 'prompt'): void { this.settled = true; if (how === 'resumed') this.resumed = true; }
  get isSettled(): boolean { return this.settled; }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; if (this.owning) releaseScheduleOwner(this.o.ownerFile); this.owning = false; }
  get owns(): boolean { return this.owning; }

  /** May a job start now? (a turn / dialog / draft / quiet time; the start-up grace is checked separately.) */
  private decide(): ScheduleRunDecision {
    if (this.running || !this.h.isIdle()) return 'busy';
    return scheduleRunDecision({
      draftPresent: this.h.draftPresent?.() ?? false,
      quietMs: this.o.now() - this.h.lastUserActivityMs(),
      idleGraceMs: this.o.idleGraceMs,
      draftGraceMs: this.o.draftGraceMs ?? draftGraceMs(this.o.env),
    });
  }

  /** One tick: refresh the heartbeat, then run at most ONE due job when idle. Exposed for tests. */
  async tick(): Promise<'not-owner' | 'busy' | 'none' | string> {
    const now = this.o.now();
    const owned = claimScheduleOwner({ ui: this.o.ui, sessionId: this.h.sessionId?.() }, now, this.o.ownerFile);
    if (owned && !this.owning) this.h.notify?.(`schedule: this ${this.o.ui} window runs your scheduled jobs while it is open`);
    this.owning = owned;
    if (!owned) return 'not-owner';
    if (this.decide() === 'busy') return 'busy';
    if (startupGraceHolds(now, this.startedAtMs, this.settled, this.o.startupGraceMs)) return 'busy';
    const due = dueJobs(loadJobs(this.o.file), now, { startedAtMs: this.startedAtMs });
    for (const j of due) {
      if (!(await scheduleGateAsync(j, this.o.when, this.o.env))) continue;
      // re-check after the (slow) gate: the user may have started typing (a keystroke cancels the run) or a turn may have begun
      const again = this.decide();
      if (again === 'busy') return 'busy';
      const overDraft = again === 'run-over-draft';
      this.running = true;
      stampJob(this.o.file, j.tag, { lastRunMs: this.o.now(), lastRunner: `tui:${process.pid}` });   // stamp BEFORE: a crash never re-fires in a loop
      this.h.notify?.(`schedule: running ${j.tag}`);
      let rc = 0;
      try { await this.h.runTurn(scheduledTurnPrompt(j, { sessionId: this.h.sessionId?.(), resumed: this.resumed, startedAtMs: this.startedAtMs }), j, { overDraft }); } catch { rc = 1; }
      finally { this.running = false; }
      if (overDraft) this.h.notify?.(DRAFT_BACK_LINE);   // the turn has ended: the window has put the draft back
      stampJob(this.o.file, j.tag, { lastRc: rc });
      return j.tag;
    }
    return 'none';
  }
}
