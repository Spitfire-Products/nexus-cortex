/**
 * tuiPresence — "which version and session is the TUI that is running?" (pure half + one small class both TUIs share).
 *
 * Two outputs, both written by the TUI process itself (library first: the TUIs only call `update(sessionId)` when their session changes and
 * `stop()` on exit):
 *
 *   1. a STABLE TERMINAL TITLE, `neoncortex 1a2b3c4d` / `fuzzycortex 1a2b3c4d` (xterm OSC 0), so automation and a person with many windows can
 *      find the right one; the previous title is pushed (CSI 22;0 t) before and popped (CSI 23;0 t) on exit. Interactive terminals only.
 *      Lever CORTEX_TUI_TITLE (default on for interactive TUIs; `off` / `false` / `0` / `no` switches it off).
 *   2. a small STATE FILE `<cortex home>/.cortex/tui/<pid>.json` { pid, bin, version, sessionId, cwd, startedAt, updatedAt }, written at start and
 *      on every session change, removed on a clean exit. `cortex sessions tui` lists the live ones (a record whose pid is gone is ignored and
 *      swept). It always runs: a shell has no other way to ask a running TUI what it is.
 *
 * @module session/tuiPresence
 */
import * as fs from 'fs';
import * as path from 'path';
import { cortexUserConfigDir } from '../utils/cortexHome.js';

export const PUSH_TITLE = '\x1b[22;0t';
export const POP_TITLE = '\x1b[23;0t';
/**
 * An empty title (OSC 0 and OSC 2). Terminal.app does not honour the xterm title stack (CSI 22 / 23 t), so after the pop it kept our
 * "neoncortex 50f7ab51" title; an empty title makes it fall back to its own (the shell / job name). Written BEFORE the pop: a terminal that
 * restores the stack then shows the restored title, one that does not shows its default.
 */
export const CLEAR_TITLE = '\x1b]0;\x07\x1b]2;\x07';

/** CORTEX_TUI_TITLE: on unless explicitly off, and only for a real terminal. */
export function resolveTuiTitle(env: NodeJS.ProcessEnv = process.env, isTTY: boolean = !!process.stdout.isTTY): boolean {
  if (!isTTY) return false;
  return !/^(off|false|0|no)$/i.test(String(env.CORTEX_TUI_TITLE ?? '').trim());
}

/** `neoncortex 1a2b3c4d` (the bin name, then the first 8 characters of the session id; the name alone before there is a session). */
export function titleText(bin: string, sessionId?: string | null): string {
  const id = typeof sessionId === 'string' && sessionId ? sessionId.slice(0, 8) : '';
  return id ? `${bin} ${id}` : bin;
}

/** The OSC 0 sequence that sets the title; control characters are removed so a name can never inject a sequence. */
export function setTitleSequence(text: string): string {
  // eslint-disable-next-line no-control-regex
  return `\x1b]0;${String(text).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120)}\x07`;
}

export interface TuiPresenceRecord {
  pid: number;
  bin: string;
  version: string;
  sessionId: string | null;
  cwd: string;
  startedAt: string;
  updatedAt: string;
}

export const presenceDir = (env: NodeJS.ProcessEnv = process.env): string => path.join(cortexUserConfigDir(env), 'tui');

/** Is this pid alive (signal 0)? EPERM means alive but not ours. */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

/** The live TUIs, newest first. A record whose process is gone is dropped (and its file removed, best effort). Never throws. */
export function listPresence(env: NodeJS.ProcessEnv = process.env, alive: (pid: number) => boolean = pidAlive): TuiPresenceRecord[] {
  const dir = presenceDir(env);
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out: TuiPresenceRecord[] = [];
  for (const n of names) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as TuiPresenceRecord;
      if (typeof rec?.pid !== 'number') continue;
      if (!alive(rec.pid)) { try { fs.rmSync(path.join(dir, n)); } catch { /* ignore */ } continue; }
      out.push(rec);
    } catch { /* unreadable: ignore */ }
  }
  return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

/** The lines `cortex sessions tui` prints: one per live TUI, plain words. */
export function presenceLines(recs: TuiPresenceRecord[], now: number = Date.now()): string[] {
  if (recs.length === 0) return ['No TUI is running (no fuzzycortex / neoncortex process has registered).'];
  return recs.map((r) => {
    const mins = Math.max(0, Math.floor((now - Date.parse(r.startedAt)) / 60000));
    const up = mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}m`;
    return `${r.bin} ${r.version}  pid ${r.pid}  session ${r.sessionId ?? '(none yet)'}  up ${up}  ${r.cwd}`;
  });
}

export interface TuiPresenceOptions {
  bin: string;
  version: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  write?: (s: string) => void;
  pid?: number;
  now?: () => number;
  /** The process whose exit signals restore the title (tests pass a fake). */
  proc?: Pick<NodeJS.Process, 'once' | 'removeListener' | 'listenerCount' | 'kill' | 'pid'>;
}

/** One per TUI process. `update` is cheap and idempotent: it only writes when the session id changed. */
export class TuiPresence {
  private readonly o: Required<Omit<TuiPresenceOptions, 'env'>> & { env: NodeJS.ProcessEnv };
  private session: string | null | undefined = undefined;
  private started = false;
  private stopped = false;
  private readonly startedAt: string;
  private titled = false;

  constructor(opts: TuiPresenceOptions) {
    this.o = {
      cwd: process.cwd(), env: process.env, isTTY: !!process.stdout.isTTY, write: (s: string) => { try { process.stdout.write(s); } catch { /* ignore */ } },
      pid: process.pid, now: Date.now, proc: process, ...opts,
    } as any;
    this.startedAt = new Date(this.o.now()).toISOString();
  }

  private file(): string { return path.join(presenceDir(this.o.env), `${this.o.pid}.json`); }

  private writeState(): void {
    try {
      fs.mkdirSync(presenceDir(this.o.env), { recursive: true });
      const rec: TuiPresenceRecord = { pid: this.o.pid, bin: this.o.bin, version: this.o.version, sessionId: this.session ?? null, cwd: this.o.cwd, startedAt: this.startedAt, updatedAt: new Date(this.o.now()).toISOString() };
      const tmp = `${this.file()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(rec));
      fs.renameSync(tmp, this.file());
    } catch { /* best effort: a read-only home must never stop a TUI */ }
  }

  /** Call at start (no id yet) and whenever the session may have changed. */
  update(sessionId?: string | null): void {
    if (this.stopped) return;
    const id = sessionId ?? null;
    if (this.started && id === this.session) return;
    this.session = id;
    if (!this.started) {
      this.started = true;
      if (resolveTuiTitle(this.o.env, this.o.isTTY)) { this.o.write(PUSH_TITLE); this.titled = true; this.restoreOnSignals(); }
    }
    if (this.titled) this.o.write(setTitleSequence(titleText(this.o.bin, id)));
    this.writeState();
  }

  /** Clean exit: restore the title, remove the state file. Safe to call twice. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.titled) this.o.write(CLEAR_TITLE + POP_TITLE);
    for (const [sig, fn] of this.sigHandlers) { try { this.o.proc.removeListener(sig, fn); } catch { /* ignore */ } }
    this.sigHandlers = [];
    try { fs.rmSync(this.file(), { force: true }); } catch { /* ignore */ }
  }

  private sigHandlers: Array<[NodeJS.Signals, () => void]> = [];

  /**
   * Ctrl+C / SIGTERM / SIGHUP end the process without a normal exit path: put the title back first, then let the signal do what it would have
   * done (when nothing else listens for it, send it again with the default action).
   */
  private restoreOnSignals(): void {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as NodeJS.Signals[]) {
      const fn = (): void => {
        this.stop();
        if (this.o.proc.listenerCount(sig) === 0) { try { this.o.proc.kill(this.o.proc.pid, sig); } catch { /* ignore */ } }
      };
      this.sigHandlers.push([sig, fn]);
      try { this.o.proc.once(sig, fn); } catch { /* ignore */ }
    }
  }
}
