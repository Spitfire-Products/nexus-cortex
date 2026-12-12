/**
 * The librarian / ontology agent surfaces (2026-12-10): resolve rules. No real package is needed — a temp dir stands in for the installed package
 * (injected through the `packageDir` seam), exactly the state `cortex librarian install` produces.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveLibrarian } from '../localLibrarian.js';
import { resolveOntology } from '../localOntology.js';
import { activeOptionalSurfaceServers } from '../optionalSurfaces.js';
import { collectEffectiveConfig } from '../effectiveConfig.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const built = (name: string) => { const d = path.join(tmp, name); fs.mkdirSync(path.join(d, 'dist'), { recursive: true }); fs.writeFileSync(path.join(d, 'dist', 'index.js'), 'export {}'); return d; };
const unbuilt = (name: string) => { const d = path.join(tmp, name); fs.mkdirSync(d, { recursive: true }); return d; };

describe('resolveLibrarian', () => {
  it('unset, empty and garbage values are OFF and never look for the package', () => {
    const boom = () => { throw new Error('must not look for the package while off'); };
    for (const v of [undefined, '', 'off', 'true', '1', 'yes', 'virtual', 'onn']) {
      const r = resolveLibrarian({ NEXUS_LIBRARIAN: v }, { packageDir: boom });
      expect(r.on).toBe(false); expect(r.using).toBe(false); expect(r.indexJs).toBeUndefined();
      expect(r.reason).toMatch(/NEXUS_LIBRARIAN is not set to on/);
    }
  });
  it('on + package missing: not using, the reason says how to install', () => {
    const r = resolveLibrarian({ NEXUS_LIBRARIAN: 'on' }, { packageDir: () => null });
    expect(r.on).toBe(true); expect(r.using).toBe(false);
    expect(r.reason).toMatch(/@nexus-cortex\/librarian package is not installed \(cortex librarian install\)/);
  });
  it('on + package present but not built: not using, names the missing file', () => {
    const d = unbuilt('lib-unbuilt');
    const r = resolveLibrarian({ NEXUS_LIBRARIAN: 'on' }, { packageDir: () => d });
    expect(r.using).toBe(false); expect(r.reason).toMatch(/index\.js is missing/); expect(r.packageDir).toBe(d);
  });
  it('on + installed: using, with the built entry', () => {
    const d = built('lib-ok');
    const r = resolveLibrarian({ NEXUS_LIBRARIAN: ' ON ' }, { packageDir: () => d });
    expect(r).toMatchObject({ on: true, using: true, indexJs: path.join(d, 'dist', 'index.js'), packageDir: d });
    expect(r.reason).toMatch(/served in-process as nexus-librarian/);
  });
});

describe('resolveLibrarian: the mode (off | on | auto)', () => {
  it('`auto` (any case, spaces ignored) is on PLUS the automatic project library; `on` stays exactly `on`; both are using when installed', () => {
    const d = built('lib-mode');
    expect(resolveLibrarian({ NEXUS_LIBRARIAN: 'auto' }, { packageDir: () => d })).toMatchObject({ on: true, using: true, mode: 'auto', indexJs: path.join(d, 'dist', 'index.js') });
    expect(resolveLibrarian({ NEXUS_LIBRARIAN: ' Auto ' }, { packageDir: () => d }).mode).toBe('auto');
    expect(resolveLibrarian({ NEXUS_LIBRARIAN: 'on' }, { packageDir: () => d })).toMatchObject({ on: true, using: true, mode: 'on' });
    expect(activeOptionalSurfaceServers({ NEXUS_LIBRARIAN: 'auto' })).toEqual(['nexus-librarian'].filter(() => resolveLibrarian({ NEXUS_LIBRARIAN: 'auto' }).using));   // same server list as `on`
  });
  it('off / unset / garbage report mode off and never look for the package; auto with the package missing is not using but keeps its mode', () => {
    const boom = () => { throw new Error('must not look while off'); };
    for (const v of [undefined, '', 'off', 'automatic', 'true']) expect(resolveLibrarian({ NEXUS_LIBRARIAN: v }, { packageDir: boom })).toMatchObject({ on: false, using: false, mode: 'off' });
    expect(resolveLibrarian({ NEXUS_LIBRARIAN: 'auto' }, { packageDir: () => null })).toMatchObject({ on: true, using: false, mode: 'auto' });
  });
});

describe('resolveOntology', () => {
  it('unset and garbage values are OFF', () => {
    const boom = () => { throw new Error('must not look while off'); };
    for (const v of [undefined, '', 'false', 'real', 'enabled']) {
      const r = resolveOntology({ NEXUS_ONTOLOGY: v }, { packageDir: boom, configured: boom as never });
      expect(r.on).toBe(false); expect(r.using).toBe(false);
    }
  });
  it('on + package missing: reason says how to install (config is not even asked)', () => {
    const r = resolveOntology({ NEXUS_ONTOLOGY: 'on' }, { packageDir: () => null, configured: () => { throw new Error('no'); } });
    expect(r.using).toBe(false); expect(r.reason).toMatch(/cortex ontology install/);
  });
  it('on + installed + NO config: USING (changed 2026-12-10 so a fresh install can be set up from a conversation) — the reason says no source is connected and the demo is never used', () => {
    const d = built('onto-noconf');
    const r = resolveOntology({ NEXUS_ONTOLOGY: 'on' }, { packageDir: () => d, configured: () => false });
    expect(r).toMatchObject({ on: true, using: true, indexJs: path.join(d, 'dist', 'index.js'), packageDir: d });
    expect(r.reason).toMatch(/no data source is connected yet/); expect(r.reason).toMatch(/never answers from the built-in demo/);
  });
  it('on + installed + config: using', () => {
    const d = built('onto-ok');
    const r = resolveOntology({ NEXUS_ONTOLOGY: 'on' }, { packageDir: () => d, configured: () => true });
    expect(r).toMatchObject({ on: true, using: true, indexJs: path.join(d, 'dist', 'index.js'), packageDir: d });
  });
  it('the default config check is still the one `/ask` routing uses (it only words the reason now): a real ONTOLOGY_CONFIG file reads "ontology on", none reads "no data source is connected yet"; both are USING', () => {
    const d = built('onto-real');
    const cfg = path.join(tmp, 'ontology.json'); fs.writeFileSync(cfg, '{"sources":{}}');
    const home = fs.mkdtempSync(path.join(tmp, 'home-')); const cwd = process.cwd();
    const withFile = resolveOntology({ NEXUS_ONTOLOGY: 'on', ONTOLOGY_CONFIG: cfg, HOME: home }, { packageDir: () => d });
    expect(withFile.using).toBe(true); expect(withFile.reason).not.toMatch(/no data source/);
    const missing = resolveOntology({ NEXUS_ONTOLOGY: 'on', ONTOLOGY_CONFIG: path.join(tmp, 'nope.json'), HOME: home }, { packageDir: () => d });
    expect(missing.using).toBe(true);
    // a real ~/.cortex/ontology.json or <cwd>/.cortex/ontology.json on the machine running the test would also count; only assert the wording when there is none
    if (!fs.existsSync(path.join(cwd, '.cortex', 'ontology.json')) && !fs.existsSync(path.join(os.homedir(), '.cortex', 'ontology.json'))) expect(missing.reason).toMatch(/no data source is connected yet/);
  });
  it('DARK: switch off = off, whatever else exists (a config file, an installed package); the package and the config are not even looked up', () => {
    const d = built('onto-dark'); const cfg = path.join(tmp, 'dark.json'); fs.writeFileSync(cfg, '{"sources":{}}');
    const boom = () => { throw new Error('must not look while off'); };
    for (const v of [undefined, '', 'off', '0', 'true', '1']) expect(resolveOntology({ NEXUS_ONTOLOGY: v, ONTOLOGY_CONFIG: cfg }, { packageDir: boom, configured: boom as never })).toMatchObject({ on: false, using: false });
    expect(resolveOntology({ ONTOLOGY_CONFIG: cfg }, { packageDir: () => d }).indexJs).toBeUndefined();
  });
});

describe('activeOptionalSurfaceServers (dark = empty)', () => {
  it('both off: no server names', () => {
    expect(activeOptionalSurfaceServers({})).toEqual([]);
    expect(activeOptionalSurfaceServers({ NEXUS_LIBRARIAN: 'garbage', NEXUS_ONTOLOGY: '0' })).toEqual([]);
  });
});

describe('lever registration', () => {
  it('both keys are in the effective-config table, off by default, reading the env', () => {
    const find = (env: NodeJS.ProcessEnv, key: string) => collectEffectiveConfig(env).flatMap((g) => g.levers).find((l) => l.key === key);
    for (const key of ['NEXUS_LIBRARIAN', 'NEXUS_ONTOLOGY']) {
      expect(find({}, key)!.codeDefault).toBe('(off)'); expect(find({}, key)!.source).toBe('code-default');
      expect(find({ [key]: 'on' }, key)!.source).toBe('env'); expect(find({ [key]: 'on' }, key)!.effective).toBe('on');
    }
  });
});
