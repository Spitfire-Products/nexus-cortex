/**
 * `cortex schedule` — durable loops / crons for the cortex agent (2026-11-14). Core + rationale: ../lifecycle/schedule.ts.
 *   cortex schedule add "<tag>" (--every <min> | --run-at-start) (--prompt <text> | --prompt-file <f>) [--run-at-start] [--when <cmd>] [--yolo] [--cwd <dir>] [--session <id>] [--model <id>]
 *   cortex schedule list | remove "<tag>" | enable|disable "<tag>" | run-due [--dry-run] | install | uninstall
 * `install` registers ONE OS ticker (launchd every 60 s on macOS, a crontab line on Linux) that runs `cortex schedule run-due`.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { acquireTickLock, dueJobs, jobInvocation, liveScheduleOwner, loadJobs, needsWhen, removeJob, saveJobs, scheduleGate, schedulesFile, systemBootMs, upsertJob, type ScheduleJob } from '../lifecycle/schedule.js';

const CORTEX_JS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'cortex.js');
// The scheduler's own files live in the cortex home like core/config/schedule.ts (CORTEX_HOME relocates them; the OS plist / crontab stay where the OS reads them).
const CORTEX_HOME_DIR = (): string => (String(process.env.CORTEX_HOME ?? '').trim() || os.homedir());
const LOG = path.join(CORTEX_HOME_DIR(), '.cortex', 'schedule.log');
const LOCK = path.join(CORTEX_HOME_DIR(), '.cortex', 'schedule-tick.lock');
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.nexus-cortex.schedule.plist');
const CRON_MARK = '# nexus-cortex schedule ticker';

function log(line: string) { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`); }

/** PATH for the OS ticker. launchd/cron give a minimal PATH, so tools the agent relies on vanished in scheduled turns (macbook 11-14: cliclick in
 *  ~/.local/bin, screencapture in /usr/sbin; /opt/homebrew is the Apple-silicon prefix only). Use the INSTALLING shell's PATH (the user's own),
 *  plus node's dir, ~/.cortex/bin, ~/.local/bin and the standard system dirs — deduplicated, order kept. */
export function tickerPath(envPath = process.env.PATH || ''): string {
  const home = os.homedir();
  const parts = [path.dirname(process.execPath), path.join(home, '.cortex', 'bin'), path.join(home, '.local', 'bin'), ...envPath.split(':'),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/local/sbin', '/usr/sbin', '/sbin'];
  return [...new Set(parts.filter(Boolean))].join(':');
}

/** The command the OS ticker runs. NOT this file's own bin path: npm moves @nexus-cortex/cli between nested and hoisted on an update, and the
 *  launchd ticker then failed every minute with MODULE_NOT_FOUND while a TUI was the runner (macbook 11-15: ~306 lines in schedule.log, nobody
 *  noticed). The global `cortex` shim beside node (npm's bin dir) — or the first `cortex` on PATH — is kept current by npm across updates. */
export function tickerCommand(execPath = process.execPath, envPath = process.env.PATH || ''): string[] {
  const isExe = (p: string) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile() || fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
  const candidates = [path.join(path.dirname(execPath), 'cortex'), ...envPath.split(':').filter(Boolean).map((d) => path.join(d, 'cortex'))];
  const shim = candidates.find(isExe);
  return shim ? [shim, 'schedule', 'run-due'] : [execPath, CORTEX_JS, 'schedule', 'run-due'];
}

export async function scheduleCli(op: string, tag: string | undefined, o: Record<string, any>): Promise<void> {
  const file = schedulesFile(); let jobs = loadJobs(file);
  switch (op) {
    case 'add': {
      if (!tag) throw new Error('add needs a tag, e.g. "[mail poll]"');
      const prompt = o.promptFile ? fs.readFileSync(o.promptFile, 'utf8').trim() : String(o.prompt || '').trim();
      const runAtStart = !!o.runAtStart;
      const every = o.every === undefined && runAtStart ? 0 : Number(o.every);   // --run-at-start alone = a start-only job
      if (!prompt || !(every >= 1 || (runAtStart && every === 0))) throw new Error('add needs --every <minutes ≥ 1> (or --run-at-start) and --prompt or --prompt-file');
      const j: ScheduleJob = { tag, everyMin: every, prompt, ...(runAtStart ? { runAtStart: true } : {}), ...(o.session ? { session: o.session } : {}), ...(o.model ? { model: o.model } : {}),
        ...(o.cwd ? { cwd: path.resolve(o.cwd) } : {}), ...(o.mailName ? { mailName: o.mailName } : {}), ...(o.when ? { when: String(o.when) } : {}), mailOnly: !!o.mailOnly, yolo: !!o.yolo, enabled: true };
      saveJobs(file, upsertJob(jobs, j)); console.log(`[schedule] ${tag}: ${every >= 1 ? `every ${every} min` : 'only'}${runAtStart ? `${every >= 1 ? ',' : ''} at each start (window open / machine boot)` : ''}${j.mailOnly ? ', legacy mail-only job (gate comes from CORTEX_SCHEDULE_MAIL_PEEK_CMD; prefer --when)' : ''}${j.when ? `, only when \`${j.when}\` prints something` : ''}${j.yolo ? ', auto-approve ON' : ''}`); return;
    }
    case 'remove': saveJobs(file, removeJob(jobs, tag || '')); console.log(`[schedule] removed ${tag}`); return;
    case 'enable': case 'disable': saveJobs(file, jobs.map((j) => j.tag === tag ? { ...j, enabled: op === 'enable' } : j)); console.log(`[schedule] ${op}d ${tag}`); return;
    case 'list': {
      if (!jobs.length) { console.log('[schedule] no jobs (cortex schedule add …)'); return; }
      for (const j of jobs) console.log(`${j.enabled === false ? 'off' : 'on '} ${j.tag}  ${j.everyMin >= 1 ? `every ${j.everyMin} min` : 'start-only'}${j.runAtStart ? ' · at start' : ''}${j.mailOnly ? (needsWhen(j) ? ' · needs --when (this job was made for mail only; it never fires without one)' : ' · fires only when mail is waiting') : ''}${j.when ? ` · when: ${j.when}` : ''}${j.yolo ? ' · yolo' : ''} · last ${j.lastRunMs ? new Date(j.lastRunMs).toISOString() : 'never'}${j.lastRc !== undefined ? ` rc ${j.lastRc}` : ''}`);
      { const ow = liveScheduleOwner(); if (ow) console.log(`runner: ${ow.ui} window (pid ${ow.pid}) runs due jobs in its session while open; the ticker stands down`); }
      console.log(`ticker: ${process.platform === 'darwin' ? (fs.existsSync(PLIST) ? 'launchd installed' : 'NOT installed (cortex schedule install)') : 'crontab (cortex schedule install)'} · log ${LOG}`);
      return;
    }
    case 'run-due': {
      // an open TUI owns the schedule and runs due jobs inside its own session while idle — stand down so nothing runs twice
      const owner = liveScheduleOwner();
      if (owner) { if (o.dryRun) console.log(`[schedule] owned by ${owner.ui} pid ${owner.pid} on ${owner.host} — the ticker stands down`); return; }
      const release = acquireTickLock(LOCK); if (!release) return;   // a previous tick's turn is still running
      try {
        for (const j of dueJobs(jobs, Date.now(), { startedAtMs: systemBootMs() })) {   // runAtStart: once per machine boot
          if (!scheduleGate(j)) continue;                              // its `when` gate (or a legacy mail-only job's converted gate) is silent: no turn, no spend
          if (o.dryRun) { console.log(`[schedule] would run ${j.tag}`); continue; }
          jobs = loadJobs(file).map((x) => x.tag === j.tag ? { ...x, lastRunMs: Date.now(), lastRunner: 'ticker' } : x); saveJobs(file, jobs);   // stamp BEFORE: a crash never re-fires in a loop
          const inv = jobInvocation(j, CORTEX_JS); const t0 = Date.now();
          const r = spawnSync(process.execPath, inv.args, { cwd: j.cwd || os.homedir(), encoding: 'utf8', timeout: 45 * 60_000, env: { ...process.env, ...inv.env } });
          const rc = r.status ?? -1;
          log(`${j.tag} rc=${rc} ${Math.round((Date.now() - t0) / 1000)}s ${String(r.stdout || r.stderr || '').replace(/\s+/g, ' ').slice(0, 300)}`);
          jobs = loadJobs(file).map((x) => x.tag === j.tag ? { ...x, lastRc: rc } : x); saveJobs(file, jobs);
        }
      } finally { release(); }
      return;
    }
    case 'install': {
      if (process.platform === 'darwin') {
        const pathEnv = tickerPath();
        fs.mkdirSync(path.dirname(PLIST), { recursive: true });
        fs.writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>com.nexus-cortex.schedule</string>\n<key>ProgramArguments</key><array>${tickerCommand().map((a) => `<string>${a}</string>`).join('')}</array>\n<key>EnvironmentVariables</key><dict><key>PATH</key><string>${pathEnv}</string><key>HOME</key><string>${os.homedir()}</string></dict>\n<key>StartInterval</key><integer>60</integer>\n<key>StandardOutPath</key><string>${LOG}</string><key>StandardErrorPath</key><string>${LOG}</string>\n</dict></plist>\n`);
        spawnSync('launchctl', ['unload', PLIST]); const r = spawnSync('launchctl', ['load', '-w', PLIST], { encoding: 'utf8' });
        console.log(r.status === 0 ? `[schedule] ticker installed (launchd, every 60 s): ${PLIST}` : `[schedule] launchctl load failed: ${r.stderr}`); return;
      }
      const cur = spawnSync('crontab', ['-l'], { encoding: 'utf8' }).stdout || '';
      // re-install replaces the old line (it may point at a path an update removed) instead of keeping it
      const kept = cur.split('\n').filter((l) => !l.includes(CRON_MARK)).join('\n');
      const line = `* * * * * HOME=${os.homedir()} PATH=${tickerPath()} ${tickerCommand().join(' ')} >> ${LOG} 2>&1 ${CRON_MARK}`;
      const r = spawnSync('crontab', ['-'], { input: kept.replace(/\n?$/, '\n') + line + '\n', encoding: 'utf8' });
      console.log(r.status === 0 ? '[schedule] ticker installed (crontab, every minute)' : `[schedule] crontab failed: ${r.stderr}`); return;
    }
    case 'uninstall': {
      if (process.platform === 'darwin') { spawnSync('launchctl', ['unload', PLIST]); fs.rmSync(PLIST, { force: true }); console.log('[schedule] launchd ticker removed'); return; }
      const cur = spawnSync('crontab', ['-l'], { encoding: 'utf8' }).stdout || '';
      spawnSync('crontab', ['-'], { input: cur.split('\n').filter((l) => !l.includes(CRON_MARK)).join('\n'), encoding: 'utf8' }); console.log('[schedule] crontab ticker removed'); return;
    }
    default: throw new Error(`unknown op ${op} (add | list | remove | enable | disable | run-due | install | uninstall)`);
  }
}
