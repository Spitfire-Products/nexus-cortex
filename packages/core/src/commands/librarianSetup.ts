/**
 * runLibrarianSetup — `cortex librarian add|remove|refresh|scope|documents …` as a thin pass-through to the optional `nexus-librarian` binary (operator 2026-12-10).
 * Kept as the librarian-named entry point; the implementation is the ONE shared runner in surfaceSetup.ts (which also serves `cortex ontology …`).
 */
import type { AskRunOptions, BinaryRun } from './runOptionalBinary.js';
import { SURFACE_SETUP_LIMITS, SURFACE_SETUP_VERBS, buildSurfaceSetupArgs, isSurfaceSetupVerb, runSurfaceSetup } from './surfaceSetup.js';

/** The verbs the pass-through accepts (the others — status / install / enable / disable — are handled by the CLI itself). */
export const LIBRARIAN_SETUP_VERBS = SURFACE_SETUP_VERBS.librarian;
export type LibrarianSetupVerb = (typeof LIBRARIAN_SETUP_VERBS)[number];
export const isLibrarianSetupVerb = (v: unknown): v is LibrarianSetupVerb => isSurfaceSetupVerb('librarian', v);

/** Indexing a big folder takes a while and a person is waiting in a terminal: a longer leash and a bigger cap than the TUI /ask limits. */
export const LIBRARIAN_SETUP_LIMITS: AskRunOptions = SURFACE_SETUP_LIMITS;

/** The argv handed to `nexus-librarian`: the verb, then the user's arguments exactly as typed. */
export function buildLibrarianSetupArgs(verb: LibrarianSetupVerb, rest: string[]): string[] { return buildSurfaceSetupArgs(verb, rest); }

/** Run `nexus-librarian <verb> …rest`; never throws. */
export function runLibrarianSetup(verb: LibrarianSetupVerb, rest: string[] = [], opts: AskRunOptions = {}): Promise<BinaryRun> { return runSurfaceSetup('librarian', verb, rest, opts); }
