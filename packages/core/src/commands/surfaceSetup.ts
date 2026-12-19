/**
 * runSurfaceSetup — the ONE pass-through behind `cortex librarian add|remove|refresh|scope|documents …` and `cortex ontology detect|connect|approve|remove|sources …`
 * (operator 2026-12-10). The setup logic (path validation, what is skipped or refused, the config write, the read-only connection, the drafted ontology)
 * lives in the optional, separately licensed @nexus-cortex/librarian / @nexus-cortex/ontology packages; core never imports them. This only checks the verb
 * against that surface's list, hands the user's arguments over as an argv ARRAY (never a shell string) through runOptionalBinary, and returns what the
 * binary printed and its exit code. Nothing here reaches a model provider.
 */
import { runOptionalBinary, type AskRunOptions, type BinaryRun } from './runOptionalBinary.js';
import { LIBRARIAN_BIN, LIBRARIAN_NOT_INSTALLED, LIBRARIAN_NO_COMMAND } from './askLibrary.js';
import { localLibrarianPackageDir } from '../config/localLibrarian.js';
import { ONTOLOGY_BIN, ONTOLOGY_NOT_INSTALLED } from './askData.js';

export type SetupSurface = 'librarian' | 'ontology';
/** The verbs each surface's pass-through accepts (the others — status / install / enable / disable — are handled by the CLI itself). */
export const SURFACE_SETUP_VERBS = {
  // documents (librarian 0.5+): the register of a library's documents (id, title, revision, dates), read-only, from the stored index
  librarian: ['add', 'remove', 'refresh', 'scope', 'documents'],
  // 0.2.0 (ontology package): certify / uncertify one definition, list and review the changes the agent or usage proposed, learn from usage, replay a logged question — a person's acts, passed through
  ontology: ['detect', 'connect', 'approve', 'remove', 'sources', 'certify', 'uncertify', 'proposals', 'review', 'learn', 'replay'],
} as const satisfies Record<SetupSurface, readonly string[]>;
export const isSurfaceSetupVerb = (kind: SetupSurface, v: unknown): boolean => typeof v === 'string' && (SURFACE_SETUP_VERBS[kind] as readonly string[]).includes(v);

const TARGET: Record<SetupSurface, { bin: string; notInstalledText: string }> = {
  librarian: { bin: LIBRARIAN_BIN, notInstalledText: LIBRARIAN_NOT_INSTALLED },
  ontology: { bin: ONTOLOGY_BIN, notInstalledText: ONTOLOGY_NOT_INSTALLED },
};

/** Indexing a big folder / reading a remote schema takes a while and a person is waiting in a terminal: a longer leash and a bigger cap than the TUI /ask limits. */
export const SURFACE_SETUP_LIMITS: AskRunOptions = { timeoutMs: 10 * 60_000, maxBytes: 2 * 1024 * 1024 };

/** The argv handed to the binary: the verb, then the user's arguments exactly as typed. */
export function buildSurfaceSetupArgs(verb: string, rest: string[]): string[] { return [verb, ...rest]; }

export interface SurfaceSetupOptions extends AskRunOptions {
  /** Injectable for tests: where the librarian package resolves from (default: beside nexus-cortex), or null for "not resolvable". */
  packageDir?: () => string | null;
}

/** What to say when the librarian binary cannot be run: "not installed" only when the package is not there either; a package that resolves with no command on PATH gets its own, accurate text. */
export function librarianMissingText(packageDir: () => string | null = localLibrarianPackageDir): string {
  return packageDir() ? LIBRARIAN_NO_COMMAND : LIBRARIAN_NOT_INSTALLED;
}

/** Run `<bin> <verb> …rest` for the surface; never throws. */
export function runSurfaceSetup(kind: SetupSurface, verb: string, rest: string[] = [], options: SurfaceSetupOptions = {}): Promise<BinaryRun> {
  const { packageDir, ...opts } = options;
  const t = kind === 'librarian' ? { ...TARGET.librarian, notInstalledText: librarianMissingText(packageDir) } : TARGET[kind];
  // Through the harness the ontology never shows or uses its built-in synthetic demo (same rule as /data and the agent tools).
  const env = kind === 'ontology' ? { ...(opts.env ?? process.env), ONTOLOGY_NO_DEMO: '1' } : opts.env;
  return runOptionalBinary({ bin: t.bin, args: buildSurfaceSetupArgs(verb, rest), notInstalledText: t.notInstalledText }, { ...SURFACE_SETUP_LIMITS, ...opts, ...(env ? { env } : {}) });
}
