/**
 * runSurfaceSetup — the ONE pass-through behind `cortex librarian add|…` and `cortex ontology detect|connect|…` (2026-12-10): verbs per surface, an argv
 * ARRAY (never a shell string), the librarian entry points unchanged.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SURFACE_SETUP_VERBS, buildSurfaceSetupArgs, isSurfaceSetupVerb, runSurfaceSetup, librarianMissingText, SURFACE_SETUP_LIMITS } from '../surfaceSetup.js';
import { LIBRARIAN_SETUP_LIMITS, LIBRARIAN_SETUP_VERBS, buildLibrarianSetupArgs, isLibrarianSetupVerb, runLibrarianSetup } from '../librarianSetup.js';
import { ONTOLOGY_NOT_INSTALLED } from '../askData.js';
import { LIBRARIAN_NOT_INSTALLED, LIBRARIAN_NO_COMMAND } from '../askLibrary.js';

const posix = process.platform !== 'win32';
let dir = '';
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = ''; });
const fakeBin = (name: string, body: string): { bin: string; out: string } => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-setup-')); const out = path.join(dir, 'args.txt'); const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a" >> "${out}"; done\n${body}\n`); fs.chmodSync(bin, 0o755); return { bin, out };
};
const argv = (out: string): string[] => fs.readFileSync(out, 'utf8').split('\0').slice(0, -1);

describe('verbs', () => {
  it('the librarian verbs are the old four plus documents; the ontology verbs are detect | connect | approve | remove | sources; a verb of the other surface is not accepted', () => {
    expect([...SURFACE_SETUP_VERBS.librarian]).toEqual(['add', 'remove', 'refresh', 'scope', 'documents']); expect([...SURFACE_SETUP_VERBS.ontology]).toEqual(['detect', 'connect', 'approve', 'remove', 'sources', 'certify', 'uncertify', 'proposals', 'review', 'learn', 'replay']);
    for (const v of ['detect', 'connect', 'approve', 'sources']) { expect(isSurfaceSetupVerb('ontology', v)).toBe(true); expect(isSurfaceSetupVerb('librarian', v)).toBe(false); }
    for (const v of ['add', 'refresh', 'scope', 'documents']) { expect(isSurfaceSetupVerb('librarian', v)).toBe(true); expect(isSurfaceSetupVerb('ontology', v)).toBe(false); }
    expect(isSurfaceSetupVerb('ontology', 'remove')).toBe(true); expect(isSurfaceSetupVerb('librarian', 'remove')).toBe(true);
    for (const v of ['status', 'enable', 'disable', 'install', '', undefined, 3]) { expect(isSurfaceSetupVerb('ontology', v)).toBe(false); expect(isSurfaceSetupVerb('librarian', v)).toBe(false); }
  });
  it('the librarian-named entry points are the shared implementation, unchanged in shape', () => {
    expect([...LIBRARIAN_SETUP_VERBS]).toEqual(['add', 'remove', 'refresh', 'scope', 'documents']); expect(isLibrarianSetupVerb('scope')).toBe(true); expect(isLibrarianSetupVerb('documents')).toBe(true); expect(isLibrarianSetupVerb('connect')).toBe(false);
    expect(buildLibrarianSetupArgs('add', ['/docs', '--dry-run'])).toEqual(['add', '/docs', '--dry-run']); expect(buildSurfaceSetupArgs('connect', ['--sqlite', 'x.db'])).toEqual(['connect', '--sqlite', 'x.db']);
    expect(LIBRARIAN_SETUP_LIMITS).toBe(SURFACE_SETUP_LIMITS); expect(SURFACE_SETUP_LIMITS).toEqual({ timeoutMs: 600_000, maxBytes: 2 * 1024 * 1024 });
  });
});

describe('runSurfaceSetup', () => {
  it.runIf(posix)('ontology: the verb and the user\'s arguments reach nexus-ontology as an argv ARRAY, exactly as typed (no shell)', async () => {
    const { bin, out } = fakeBin('nexus-ontology', 'echo done; exit 0'); const evil = 'x.db; touch /tmp/pwned-ont $(id) `id`';
    const r = await runSurfaceSetup('ontology', 'connect', ['--sqlite', evil, '--name', 'shop', '--dry-run', '--json'], { resolveBinary: () => bin });
    expect(r.ok).toBe(true); expect(r.exitCode).toBe(0); expect(argv(out)).toEqual(['connect', '--sqlite', evil, '--name', 'shop', '--dry-run', '--json']); expect(fs.existsSync('/tmp/pwned-ont')).toBe(false);
  });
  it.runIf(posix)('librarian: runLibrarianSetup and runSurfaceSetup("librarian", …) run the same binary with the same argv', async () => {
    const a = fakeBin('nexus-librarian', 'exit 3'); const r1 = await runLibrarianSetup('add', ['/docs', '--id', 'sop'], { resolveBinary: () => a.bin }); expect(r1.exitCode).toBe(3); expect(argv(a.out)).toEqual(['add', '/docs', '--id', 'sop']);
    fs.rmSync(a.out); const r2 = await runSurfaceSetup('librarian', 'add', ['/docs', '--id', 'sop'], { resolveBinary: () => a.bin }); expect(r2.exitCode).toBe(3); expect(argv(a.out)).toEqual(['add', '/docs', '--id', 'sop']);
  });
  it.runIf(posix)('librarian documents: the library and the options (--meta, --sort with a leading minus, --csv) reach nexus-librarian as an argv ARRAY, exactly as typed', async () => {
    const a = fakeBin('nexus-librarian', 'echo "id,title"; exit 0');
    const r = await runSurfaceSetup('librarian', 'documents', ['sops', '--meta', 'status=effective', '--sort', '-revised_date', '--csv'], { resolveBinary: () => a.bin });
    expect(r.ok).toBe(true); expect(r.exitCode).toBe(0); expect(argv(a.out)).toEqual(['documents', 'sops', '--meta', 'status=effective', '--sort', '-revised_date', '--csv']);
    fs.rmSync(a.out); await runSurfaceSetup('librarian', 'documents', [], { resolveBinary: () => a.bin }); expect(argv(a.out)).toEqual(['documents']);
  });
  it.runIf(posix)('librarian documents: the binary exit codes come back (3 = no such library)', async () => {
    const a = fakeBin('nexus-librarian', 'echo "No library nosuch." >&2; exit 3');
    const r = await runSurfaceSetup('librarian', 'documents', ['nosuch'], { resolveBinary: () => a.bin }); expect(r.ok).toBe(false); expect(r.exitCode).toBe(3);
  });
  it('not installed: each surface says how to install its own package (exit 2)', async () => {
    const o = await runSurfaceSetup('ontology', 'detect', [], { resolveBinary: () => null }); expect(o).toMatchObject({ ok: false, exitCode: 2 }); expect(o.text).toBe(ONTOLOGY_NOT_INSTALLED);
    const l = await runSurfaceSetup('librarian', 'scope', [], { resolveBinary: () => null, packageDir: () => null }); expect(l).toMatchObject({ ok: false, exitCode: 2 }); expect(l.text).toBe(LIBRARIAN_NOT_INSTALLED);
    const d = await runSurfaceSetup('librarian', 'documents', [], { resolveBinary: () => null, packageDir: () => null }); expect(d).toMatchObject({ ok: false, exitCode: 2 }); expect(d.text).toBe(LIBRARIAN_NOT_INSTALLED);
  });
  it('librarian: the package resolves but its command is not on PATH -> an accurate text (installed, not on PATH, how to fix it), still exit 2 and notInstalled', async () => {
    const d = await runSurfaceSetup('librarian', 'documents', ['sops'], { resolveBinary: () => null, packageDir: () => '/somewhere/@nexus-cortex/librarian' });
    expect(d).toMatchObject({ ok: false, exitCode: 2, notInstalled: true }); expect(d.text).toBe(LIBRARIAN_NO_COMMAND);
    expect(d.text).toMatch(/package is installed, but its command \(nexus-librarian\) is not on your PATH/); expect(d.text).toMatch(/npm prefix -g/); expect(d.text).toMatch(/cortex librarian install/);
    expect(d.text).not.toMatch(/is not installed/); expect(d.text).not.toMatch(/\/somewhere/);
    expect(librarianMissingText(() => '/x')).toBe(LIBRARIAN_NO_COMMAND); expect(librarianMissingText(() => null)).toBe(LIBRARIAN_NOT_INSTALLED);
  });
  it('the ontology text does not change with the librarian package (an ontology run never reads the librarian package)', async () => {
    const o = await runSurfaceSetup('ontology', 'detect', [], { resolveBinary: () => null, packageDir: () => '/x' }); expect(o.text).toBe(ONTOLOGY_NOT_INSTALLED);
  });
});
