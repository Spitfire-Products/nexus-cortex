/**
 * runOptionalBinary — the ONE safe way core runs the binary of an OPTIONAL, separately licensed package (`nexus-librarian`, `nexus-ontology`).
 *
 * Core never imports those packages: it finds the binary on PATH, runs it ASYNCHRONOUSLY with an argv ARRAY (the question is untrusted text —
 * never a shell string) in its own process group, CAPTURES the output (a child must never write straight into an Ink screen) under a timeout
 * and an output cap, strips terminal control sequences, and returns a result. It never throws.
 *
 * `askLibrary` (commands/askLibrary.ts) and `askData` (commands/askData.ts) are thin callers of this helper.
 * Nothing here reaches a model provider.
 */
import { spawn, type SpawnOptions } from 'child_process';
import fs from 'fs';
import path from 'path';

/** Hard limits of one run (a TUI must not hang on a stuck child or buffer an unbounded answer). */
export const ASK_TIMEOUT_MS = 60_000;
export const ASK_MAX_OUTPUT_BYTES = 200 * 1024;
/** Exit codes reported when the child did not give one: bad usage / not installed = 2 (same as `cortex ask`), timeout = 124, spawn failure = 127. */
export const ASK_EXIT_USAGE = 2;
export const ASK_EXIT_TIMEOUT = 124;
export const ASK_EXIT_SPAWN_FAILED = 127;

export interface AskResult {
  ok: boolean;
  /** The captured output on success; the error text (stderr, else stdout, else a one-line reason) otherwise. Control sequences are stripped. */
  text: string;
  exitCode: number;
}

export interface AskRunOptions {
  /** Default 60 000 ms. */
  timeoutMs?: number;
  /** Default 200 KB; output beyond it is dropped (the child is stopped) and a note is appended. */
  maxBytes?: number;
  /** Cancel the run (the child is killed). */
  signal?: AbortSignal;
  /** Usage text for an empty question (the CLI passes its own wording). */
  usage?: string;
  /** Injectable for tests: where the binary lives (absolute path) or null for "not installed". Default: search PATH. */
  resolveBinary?: () => string | null;
  /** Injectable for tests. Default: child_process.spawn. */
  spawnFn?: typeof spawn;
  /** Environment of the child (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Injectable for tests (librarian callers only): where the librarian package resolves from, or null for "not resolvable". Default: beside nexus-cortex. */
  packageDir?: () => string | null;
}

/** What one run produced, with the raw captured streams (the caller may need stdout alone, e.g. to parse JSON). */
export interface BinaryRun extends AskResult {
  stdout: string;
  stderr: string;
  /** Output hit the cap and the child was stopped. */
  truncated: boolean;
  /** The run was stopped by the timeout. */
  timedOut: boolean;
  /** The binary was not found / vanished. */
  notInstalled: boolean;
}

export interface BinarySpec {
  /** Binary name, also used to search PATH and in messages. */
  bin: string;
  args: string[];
  /** Text returned when the binary cannot be found. */
  notInstalledText: string;
}

const isWin = process.platform === 'win32';

/** Find an executable on PATH without spawning anything (`which`/`where` are not needed). Returns the absolute path or null. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const pathVar = env.PATH ?? env.Path ?? '';
  const exts = isWin ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch { /* not here */ }
    }
  }
  return null;
}

/** Drop terminal control sequences and C0/C1 control characters (keep \n and \t): corpus text must never move an Ink cursor or retitle the window. */
export function sanitizeForTerminal(s: string): string {
  return s
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')   // OSC … BEL/ST
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')                       // CSI
    .replace(/\u001b[@-Z\\-_]/g, '')                                  // other 2-char escapes
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
}

/** cmd.exe cannot take an argv array: a `.cmd`/`.bat` shim needs a shell, so on Windows only arguments free of shell metacharacters are allowed there. */
export function isSafeForWindowsShell(arg: string): boolean {
  return !/["%^&|<>!`\r\n]/.test(arg);
}

const failRun = (text: string, exitCode: number, extra: Partial<BinaryRun> = {}): BinaryRun =>
  ({ ok: false, text, exitCode, stdout: '', stderr: '', truncated: false, timedOut: false, notInstalled: false, ...extra });

/** Run `spec.bin spec.args…`; never throws. */
export function runOptionalBinary(spec: BinarySpec, opts: AskRunOptions = {}): Promise<BinaryRun> {
  const { bin: binName, args, notInstalledText } = spec;
  const bin = (opts.resolveBinary ?? (() => findOnPath(binName, opts.env ?? process.env)))();
  if (!bin) return Promise.resolve(failRun(notInstalledText, ASK_EXIT_USAGE, { notInstalled: true }));

  const needsShell = isWin && /\.(cmd|bat)$/i.test(bin);
  if (needsShell && !args.every(isSafeForWindowsShell)) {
    return Promise.resolve(failRun('That question contains characters (" % ^ & | < > !) that cannot be passed safely on Windows. Rephrase it without them.', ASK_EXIT_USAGE));
  }

  const timeoutMs = opts.timeoutMs ?? ASK_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? ASK_MAX_OUTPUT_BYTES;
  const spawnFn = opts.spawnFn ?? spawn;

  return new Promise<BinaryRun>((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let total = 0;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    // POSIX: own process group, so a kill reaches grandchildren too (a shell wrapper's `sleep` would otherwise hold the pipes open).
    const spawnOpts: SpawnOptions = { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: opts.env ?? process.env, shell: needsShell, detached: !isWin };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn(needsShell ? `"${bin}"` : bin, needsShell ? args.map((a) => `"${a}"`) : args, spawnOpts);
    } catch (e) {
      resolve(failRun(`Could not start ${binName}: ${(e as Error).message}`, ASK_EXIT_SPAWN_FAILED));
      return;
    }

    const kill = (): void => {
      try { if (!isWin && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    };
    const finish = (r: BinaryRun): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const captured = (): { stdout: string; stderr: string; note: string } => ({
      stdout: sanitizeForTerminal(Buffer.concat(out).toString('utf8')).trim(),
      stderr: sanitizeForTerminal(Buffer.concat(err).toString('utf8')).trim(),
      note: truncated ? `\n[output truncated at ${Math.round(maxBytes / 1024)} KB]` : '',
    });
    // Killed paths settle NOW with what was captured — never wait for the pipes to close (an orphan could hold them open).
    const settleKilled = (): void => {
      const { stdout, stderr, note } = captured();
      const raw = { stdout, stderr, truncated, timedOut };
      if (aborted) return finish(failRun('Cancelled.', ASK_EXIT_SPAWN_FAILED, raw));
      if (timedOut) return finish(failRun(`${binName} timed out after ${Math.round(timeoutMs / 1000)} s.${stdout ? `\n${stdout}${note}` : ''}`, ASK_EXIT_TIMEOUT, raw));
      // Stopped by the output cap: a truncated SUCCESS, not a failure.
      finish({ ok: true, text: `${stdout || stderr}${note}`, exitCode: 0, ...raw, notInstalled: false });
    };
    const timer = setTimeout(() => { timedOut = true; kill(); settleKilled(); }, timeoutMs);
    const onAbort = (): void => { aborted = true; kill(); settleKilled(); };
    if (opts.signal) { if (opts.signal.aborted) onAbort(); else opts.signal.addEventListener('abort', onAbort, { once: true }); }

    const collect = (sink: Buffer[]) => (chunk: Buffer | string): void => {
      if (truncated || settled) return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const room = maxBytes - total;
      if (b.length > room) { if (room > 0) sink.push(b.subarray(0, room)); total = maxBytes; truncated = true; kill(); settleKilled(); return; }
      sink.push(b); total += b.length;
    };
    child.stdout?.on('data', collect(out));
    child.stderr?.on('data', collect(err));

    child.on('error', (e: NodeJS.ErrnoException) => {
      const gone = e.code === 'ENOENT';
      finish(failRun(gone ? notInstalledText : `Could not run ${binName}: ${e.message}`, gone ? ASK_EXIT_USAGE : ASK_EXIT_SPAWN_FAILED, { notInstalled: gone }));
    });
    child.on('close', (code) => {
      const { stdout, stderr } = captured();
      const raw = { stdout, stderr, truncated: false, timedOut: false, notInstalled: false };
      if (code === 0) return finish({ ok: true, text: stdout || stderr, exitCode: 0, ...raw });
      const exitCode = code ?? ASK_EXIT_SPAWN_FAILED;
      finish({ ok: false, text: stderr || stdout || `${binName} exited with code ${exitCode}.`, exitCode, ...raw });
    });
  });
}
