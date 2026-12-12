/**
 * The LIBRARIAN surface (2026-12-10): "Ask the library" for the AGENT — cited answers over the user's document corpora through the optional
 * @nexus-cortex/librarian package (AGPL-3.0-only OR commercial). Same shape as localDesktop.ts: core never imports the package; when
 * NEXUS_LIBRARIAN=on|auto (`cortex librarian enable [--auto]`) and the package is installed it registers the "nexus-librarian" MCP server, served IN-PROCESS
 * (createLibrarianMCP over InMemoryTransport) with the tools corpus_list / corpus_search / corpus_answer. Off (unset or any other value) = nothing exists.
 */
import { resolvePackageDir, resolvePackageEntry, type OptionalSurface, type SurfaceResolveOptions } from './optionalSurface.js';

export const LIBRARIAN_PACKAGE = '@nexus-cortex/librarian';
/** The switch's value: off = unset / anything else; on = the tools only (what shipped first); auto = on PLUS the automatic project library (config/projectLibrary.ts). */
export type LibrarianMode = 'off' | 'on' | 'auto';
export type LibrarianSurface = OptionalSurface & { mode: LibrarianMode };

/** `on` and `auto` (any case, surrounding space ignored) are the only values that mean anything; unset, empty or any other value = off. */
export function librarianMode(value: unknown): LibrarianMode {
  const v = String(value ?? '').trim().toLowerCase();
  return v === 'on' ? 'on' : v === 'auto' ? 'auto' : 'off';
}

export function localLibrarianPackageDir(): string | null { return resolvePackageDir(LIBRARIAN_PACKAGE); }

export function resolveLibrarian(env: NodeJS.ProcessEnv = process.env, opts: SurfaceResolveOptions = {}): LibrarianSurface {
  const mode = librarianMode(env.NEXUS_LIBRARIAN);
  if (mode === 'off') return { on: false, using: false, mode, reason: 'NEXUS_LIBRARIAN is not set to on or auto (off by default) — `cortex librarian enable` turns it on' };
  const p = resolvePackageEntry(LIBRARIAN_PACKAGE, 'cortex librarian install', opts.packageDir ?? localLibrarianPackageDir);
  if ('fail' in p) return { ...p.fail, mode };
  return { on: true, using: true, mode, reason: mode === 'auto' ? 'librarian auto — served in-process as nexus-librarian, plus the automatic project library' : 'librarian on — served in-process as nexus-librarian', indexJs: p.indexJs, packageDir: p.dir };
}
