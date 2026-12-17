/**
 * `cortex genie <args…>` — a pass-through to an OPTIONAL, separately licensed package that is not on the public registry.
 *
 * The package turns a source document into a checked, step-by-step procedure with revisions. Core never imports it (nothing is loaded at module
 * time): at call time it looks for the package the way the librarian / ontology surfaces do (`createRequire(...).resolve(<pkg>/package.json)`, which
 * also sees a package installed globally beside nexus-cortex or on NODE_PATH), reads the `bin` entry its package.json declares, and runs that
 * file with this Node, the user's arguments EXACTLY as typed (an argv array, never a shell string), and the terminal handed straight over
 * (stdin / stdout / stderr inherited, so colour, prompts and pipes work) and the child's exit code returned as ours.
 * Nothing here reaches a model provider and nothing here is added to any request.
 *
 * Not installed: ONE plain paragraph (GENIE_NOT_INSTALLED) and a non-zero exit; `--help` / `-h` alone shows it with a note and exits 0.
 * The package is never a dependency of nexus-cortex and is never fetched from the public registry by this code.
 *
 * @module commands/genieSurface
 */
import { spawn, type SpawnOptions } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolvePackageDir } from '../config/optionalSurface.js';

export const GENIE_PACKAGE = '@nexus-cortex/genie';

/** The one paragraph printed when the package is not installed (no vendor, host, repository or customer is named). */
export const GENIE_NOT_INSTALLED =
  'cortex genie turns a source document into a checked, step-by-step procedure with revisions. It is a separately licensed private package that is not on the public ' +
  'package registry, so this command does nothing until it is installed; if you are entitled to it, install the package from the source your vendor gave you ' +
  '(for example `npm i -g <tarball or git URL>`, into the same prefix as nexus-cortex) and run the command again.';

/** Printed under the paragraph by `cortex genie --help` when the package is absent. */
export const GENIE_PASSTHROUGH_NOTE = 'Usage: cortex genie [arguments…]\n\nOnce installed, everything you type after `cortex genie` is passed to the package unchanged, and its output and exit code are returned as they are.';

/** Exit code when the package is not installed (the same value the other optional surfaces use for "not installed"). */
export const GENIE_EXIT_NOT_INSTALLED = 2;

export interface GenieTarget {
  /** the program to run (this Node) */
  command: string;
  /** argv before the user's arguments: the package's own entry file */
  args: string[];
  /** the installed package's directory */
  packageDir: string;
}

export interface GenieResolveOptions {
  /** Test seam: where the package lives (default: resolved from core, like the other optional packages). */
  packageDir?: () => string | null;
}

/** The entry file a package.json `bin` field names: the string form, or the first object entry whose file exists. */
function binEntry(dir: string, bin: unknown): string | null {
  const candidates: string[] = typeof bin === 'string' ? [bin] : bin && typeof bin === 'object' ? Object.values(bin as Record<string, unknown>).filter((v): v is string => typeof v === 'string') : [];
  for (const c of candidates) {
    const abs = path.resolve(dir, c);
    // the entry must stay inside the package directory
    if (abs.startsWith(dir + path.sep) && fs.existsSync(abs)) return abs;
  }
  return null;
}

/** Is the package installed, with a runnable entry? Reads two small files; starts nothing. */
export function resolveGenie(opts: GenieResolveOptions = {}): GenieTarget | null {
  const dir = (opts.packageDir ?? (() => resolvePackageDir(GENIE_PACKAGE)))();
  if (!dir) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { bin?: unknown };
    const entry = binEntry(dir, pkg.bin);
    return entry ? { command: process.execPath, args: [entry], packageDir: dir } : null;
  } catch { return null; }
}

export function genieAvailable(opts: GenieResolveOptions = {}): boolean { return resolveGenie(opts) !== null; }

export interface RunGenieOptions extends GenieResolveOptions {
  env?: NodeJS.ProcessEnv;
  /** Where the not-installed text goes (default: process.stdout / process.stderr). */
  out?: (text: string) => void;
  err?: (text: string) => void;
  /** Injectable for tests. Default: child_process.spawn. */
  spawnFn?: typeof spawn;
}

/** `--help` / `-h` as the ONLY argument: the one thing answered here (with the package absent) instead of passed on. */
const isHelpOnly = (args: readonly string[]): boolean => args.length === 1 && (args[0] === '--help' || args[0] === '-h');

/**
 * Run `cortex genie <args…>`; resolves with the exit code the caller should use. Never throws.
 * Installed: every argument goes to the package, `--help` included. Absent: `--help` prints the paragraph and the note (exit 0); anything else prints the paragraph on stderr (exit 2).
 */
export function runGenie(args: readonly string[], opts: RunGenieOptions = {}): Promise<number> {
  const out = opts.out ?? ((t: string) => { process.stdout.write(t); });
  const err = opts.err ?? ((t: string) => { process.stderr.write(t); });
  const target = resolveGenie(opts);
  if (!target) {
    if (isHelpOnly(args)) { out(`${GENIE_NOT_INSTALLED}\n\n${GENIE_PASSTHROUGH_NOTE}\n`); return Promise.resolve(0); }
    err(`${GENIE_NOT_INSTALLED}\n`);
    return Promise.resolve(GENIE_EXIT_NOT_INSTALLED);
  }
  const spawnFn = opts.spawnFn ?? spawn;
  return new Promise<number>((resolve) => {
    const spawnOpts: SpawnOptions = { stdio: 'inherit', env: opts.env ?? process.env, windowsHide: false };
    let child: ReturnType<typeof spawn>;
    try { child = spawnFn(target.command, [...target.args, ...args], spawnOpts); }
    catch (e) { err(`Could not start the package: ${(e as Error).message}\n`); resolve(127); return; }
    // Ctrl+C reaches the child straight from the terminal (same foreground group): this process must not die first and leave it running.
    const ignoreInt = (): void => { /* the child handles it */ };
    const forward = (sig: NodeJS.Signals) => (): void => { try { child.kill(sig); } catch { /* gone */ } };
    const onTerm = forward('SIGTERM'); const onHup = forward('SIGHUP');
    process.on('SIGINT', ignoreInt); process.on('SIGTERM', onTerm); process.on('SIGHUP', onHup);
    const done = (code: number): void => { process.removeListener('SIGINT', ignoreInt); process.removeListener('SIGTERM', onTerm); process.removeListener('SIGHUP', onHup); resolve(code); };
    child.on('error', (e: NodeJS.ErrnoException) => { err(`Could not run the package: ${e.message}\n`); done(127); });
    child.on('close', (code, signal) => done(code ?? (signal ? 128 + (signalNumber(signal) ?? 0) : 1)));
  });
}

function signalNumber(sig: NodeJS.Signals): number | undefined { return os.constants.signals[sig]; }
