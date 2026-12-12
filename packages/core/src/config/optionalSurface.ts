/**
 * Shared pieces of the OPTIONAL-PACKAGE surfaces (localDesktop.ts is the original; localLibrarian.ts and localOntology.ts follow it).
 * Core NEVER imports an optional, separately licensed package: it finds the package with `createRequire(import.meta.url).resolve(<pkg>/package.json)`
 * — which also sees a package installed globally beside nexus-cortex (the same `npm install -g` prefix) — checks its built entry and hands the
 * absolute path of `dist/index.js` to the MCP client, which loads it IN-PROCESS and calls the factory export.
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

/** What a surface resolves to. `on` = the user switched it on; `using` = it is on AND everything it needs is present (the server exists). */
export interface OptionalSurface { on: boolean; using: boolean; reason: string; indexJs?: string; packageDir?: string }

/** Test seam: where the package lives (default: createRequire from core). */
export interface SurfaceResolveOptions { packageDir?: () => string | null }

/** Directory of an installed package, or null when it cannot be resolved from here. */
export function resolvePackageDir(spec: string): string | null {
  try { return path.dirname(createRequire(import.meta.url).resolve(`${spec}/package.json`)); } catch { return null; }
}

/** The switch: only the value `on` (any case, surrounding space ignored) turns a surface on. Unset, empty or anything else = off. */
export function switchIsOn(value: unknown): boolean {
  return String(value ?? '').trim().toLowerCase() === 'on';
}

/** Package present and built? Returns the entry, or a failed surface with the reason (and how to fix it). */
export function resolvePackageEntry(spec: string, installCmd: string, dirOf: () => string | null): { dir: string; indexJs: string } | { fail: OptionalSurface } {
  const dir = dirOf();
  if (!dir) return { fail: { on: true, using: false, reason: `the ${spec} package is not installed (${installCmd})` } };
  const indexJs = path.join(dir, 'dist', 'index.js');
  if (!fs.existsSync(indexJs)) return { fail: { on: true, using: false, reason: `${indexJs} is missing (package not built)`, packageDir: dir } };
  return { dir, indexJs };
}
