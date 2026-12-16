/**
 * Run a shell command with a HARD time limit that also kills what the command started.
 *
 * `execSync(cmd, { timeout })` kills only the shell. A pipeline (`find . | grep | head`) or a recursive `find` the shell started keeps
 * running, is re-parented to init and stays: on macOS a `find` blocked on an unanswered "access data from other apps" dialog sat at 0 % CPU for
 * 13+ minutes and three of them leaked. Here the command runs in its OWN process group, inside a small watchdog process; when the time is up
 * (or when the command ends) the whole group gets SIGKILL, and a backstop timeout on the watchdog itself kills the group if the watchdog
 * stops answering. Synchronous, for the callers that were `execSync`. Never throws; returns what was printed up to that point.
 */
import { spawnSync } from 'node:child_process';

export interface BoundedResult { stdout: string; timedOut: boolean }

/** The watchdog: argv = [command, cwd, timeoutMs, maxBytes]. Prints the child's stdout, kills the group at the limit and at the end. */
export const WATCHDOG_SOURCE = `
const { spawn } = require('child_process');
const [cmd, cwd, ms, max] = process.argv.slice(1);
const c = spawn('/bin/sh', ['-c', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
let out = []; let size = 0; let timedOut = false;
c.stdout.on('data', (d) => { if (size < Number(max)) { out.push(d); size += d.length; } });
const killGroup = () => { try { process.kill(-c.pid, 'SIGKILL'); } catch (e) {} };
const t = setTimeout(() => { timedOut = true; killGroup(); finish(); }, Number(ms));
let done = false;
function finish() { if (done) return; done = true; clearTimeout(t); killGroup(); process.stdout.write(Buffer.concat(out)); process.exit(timedOut ? 3 : 0); }
c.on('close', finish);
c.on('error', finish);
process.on('SIGTERM', () => { killGroup(); process.exit(1); });
process.on('exit', killGroup);
`;

export function runBoundedSync(cmd: string, opts: { cwd: string; timeoutMs: number; maxBuffer?: number }): BoundedResult {
  const max = opts.maxBuffer ?? 512 * 1024;
  try {
    const r = spawnSync(process.execPath, ['-e', WATCHDOG_SOURCE, cmd, opts.cwd, String(opts.timeoutMs), String(max)], {
      encoding: 'utf8', timeout: opts.timeoutMs + 3000, killSignal: 'SIGKILL', maxBuffer: max + 64 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { stdout: String(r.stdout ?? ''), timedOut: r.status === 3 || (r.error as any)?.code === 'ETIMEDOUT' };
  } catch {
    return { stdout: '', timedOut: false };
  }
}
