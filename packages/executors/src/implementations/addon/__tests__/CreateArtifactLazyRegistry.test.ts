/**
 * F225: building the artifact tool writes nothing and creates no folder; each registry loads on first use, once, and the sandbox registry loads
 * before it changes anything, so an existing file's entries are kept.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { resetCortexStateDirCache } from '@nexus-cortex/core';
import { CreateArtifactToolExecutor as CreateArtifactTool } from '../CreateArtifactTool.js';
import { SandboxViewServer } from '../SandboxViewServer.js';
import { createExecutorRegistry } from '../../../ExecutorRegistry.js';
import { ArtifactRegistry } from '../../../utils/ArtifactRegistry.js';
import { SandboxRegistry, type SandboxRegistryEntry } from '../../../utils/SandboxRegistry.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const list = (root: string): string[] => (fs.readdirSync(root, { recursive: true }) as string[]).sort();
const resetSingletons = () => { (ArtifactRegistry as any).instance = undefined; (SandboxRegistry as any).instance = undefined; };

const entry = (id: string): SandboxRegistryEntry => ({
  id, name: id, port: 3999, url: 'http://localhost:3999', mode: 'persistent',
  startTime: '2026-12-29T00:00:00.000Z', lastActivity: '2026-12-29T00:00:00.000Z', path: '/nowhere',
});
const sandboxFile = (root: string) => path.join(root, '.addon-tools', 'registry.json');
const seedSandbox = (root: string, ...ids: string[]) => {
  fs.mkdirSync(path.join(root, '.addon-tools'), { recursive: true });
  fs.writeFileSync(sandboxFile(root), JSON.stringify({ version: '1.0.0', sandboxes: Object.fromEntries(ids.map((i) => [i, entry(i)])) }));
};
const stored = (root: string): string[] => Object.keys(JSON.parse(fs.readFileSync(sandboxFile(root), 'utf8')).sandboxes).sort();

describe('the artifact registries load on first use', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-registry-'));
    for (const k of ['CORTEX_WORKSPACE_CLEAN', 'CORTEX_STATE_DIR', 'CORTEX_HOME', 'PROJECT_ROOT']) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.CORTEX_HOME = path.join(dir, 'cortex-home');   // never the real home, whatever falls back to it
    resetSingletons();
    resetCortexStateDirCache();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    resetSingletons();
    resetCortexStateDirCache();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('building the whole executor registry (what the orchestrator factory builds) writes no file and no registry folder', async () => {
    createExecutorRegistry({ workingDirectory: dir, additionalDirectories: [], enableSandbox: true, allowedCommands: [] } as any);
    await sleep(300);
    expect(list(dir).filter((e) => fs.statSync(path.join(dir, e)).isFile())).toEqual([]);
    expect(list(dir).filter((e) => e === '.addon-tools' || e === path.join('.cortex', 'artifacts'))).toEqual([]);
  });

  it('building the tool writes nothing and creates no folder', async () => {
    new CreateArtifactTool({ workingDirectory: dir });
    await sleep(300);
    expect(list(dir)).toEqual([]);
  });

  it('building the tool in a clean workspace creates no state folder either', async () => {
    const home = path.join(dir, 'home');
    const project = path.join(dir, 'project');
    fs.mkdirSync(home);
    fs.mkdirSync(project);
    process.env.CORTEX_WORKSPACE_CLEAN = '1';
    process.env.CORTEX_HOME = home;
    new CreateArtifactTool({ workingDirectory: project });
    await sleep(300);
    expect(list(dir)).toEqual(['home', 'project']);
  });

  it('building the tool keeps an existing sandbox entry, and so does the first register', async () => {
    seedSandbox(dir, 'kept');
    const before = fs.statSync(sandboxFile(dir)).mtimeMs;
    new CreateArtifactTool({ workingDirectory: dir });
    await sleep(300);
    expect(fs.statSync(sandboxFile(dir)).mtimeMs).toBe(before);
    await SandboxRegistry.getInstance(dir).register(entry('added'));
    expect(stored(dir)).toEqual(['added', 'kept']);
  });

  it('a registry nobody initialized loads the file before register', async () => {
    seedSandbox(dir, 'kept');
    await SandboxRegistry.getInstance(dir).register(entry('added'));
    expect(stored(dir)).toEqual(['added', 'kept']);
  });

  it('a registry nobody initialized loads the file before unregister', async () => {
    seedSandbox(dir, 'kept', 'gone');
    await SandboxRegistry.getInstance(dir).unregister('gone');
    expect(stored(dir)).toEqual(['kept']);
  });

  it('a registry nobody initialized loads the file before update', async () => {
    seedSandbox(dir, 'kept');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const registry = SandboxRegistry.getInstance(dir);
      await registry.update('kept', { name: 'renamed' });
      expect(registry.get('kept')?.name).toBe('renamed');
      vi.clearAllTimers();   // the debounced save is not what this test is about
    } finally { vi.useRealTimers(); }
  });

  it('concurrent first uses load once and keep every entry', async () => {
    seedSandbox(dir, 'kept');
    const sandboxes = SandboxRegistry.getInstance(dir);
    const load = vi.spyOn(sandboxes as any, 'load');
    await Promise.all([sandboxes.initialize(), sandboxes.initialize(), sandboxes.register(entry('added'))]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(stored(dir)).toEqual(['added', 'kept']);

    const artifacts = ArtifactRegistry.getInstance(dir);
    const art = (id: string): any => ({ id, name: id, type: 'script', runtime: 'process', created: '', lastUsed: '', workspaceDir: dir, mode: 'oneshot' });
    await Promise.all([artifacts.register(art('one')), artifacts.register(art('two'))]);
    expect(artifacts.initialize()).toBe(artifacts.initialize());
    const file = path.join(dir, '.cortex', 'artifacts', 'registry.json');
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).artifacts).sort()).toEqual(['one', 'two']);
  });

  it('a sandbox folder that cannot be made does not fail the change', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fs.writeFileSync(path.join(dir, '.addon-tools'), 'a file where the folder must be');
    const registry = SandboxRegistry.getInstance(dir);
    await registry.register(entry('added'));
    expect(registry.has('added')).toBe(true);
  });

  it('a missing file reads as an empty registry and the first use creates it', async () => {
    const registry = ArtifactRegistry.getInstance(dir);
    expect(fs.existsSync(path.join(dir, '.cortex'))).toBe(false);
    expect(await registry.list()).toEqual([]);
    expect(fs.existsSync(path.join(dir, '.cortex', 'artifacts', 'registry.json'))).toBe(true);
    await SandboxRegistry.getInstance(dir).register(entry('first'));
    expect(stored(dir)).toEqual(['first']);
  });

  it('a first use that fails is tried again by the next one', async () => {
    const registry = ArtifactRegistry.getInstance(dir);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const file = path.join(dir, '.cortex', 'artifacts', 'registry.json');
    fs.mkdirSync(file, { recursive: true });   // a folder where the file must be: the read fails
    await expect(registry.list()).rejects.toThrow();
    fs.rmdirSync(file);
    expect(await registry.list()).toEqual([]);
  });

  /** GET one path of the dashboard's app on a loopback listener of our own. */
  const dashboard = (route: string) => new Promise<any>((resolve, reject) => {
    const srv = http.createServer(SandboxViewServer.getInstance().getApp()).listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      http.get({ host: '127.0.0.1', port, path: route, agent: false }, (res) => {
        let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => { srv.close(); resolve(JSON.parse(body)); });
      }).on('error', (e) => { srv.close(); reject(e); });
    });
  });

  it("the dashboard's list reads the file although nobody has used the registry yet", async () => {
    const root = path.join(dir, '.cortex', 'artifacts');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ version: '2.0.0', artifacts: { a1: { id: 'a1', name: 'from-disk' } } }));
    process.env.PROJECT_ROOT = dir;
    new CreateArtifactTool({ workingDirectory: dir });
    expect((await dashboard('/api/sandboxes')).sandboxes.map((s: any) => s.name)).toEqual(['from-disk']);
  });

  it("the dashboard's list is empty when there is no file", async () => {
    process.env.PROJECT_ROOT = dir;
    expect((await dashboard('/api/sandboxes')).sandboxes).toEqual([]);
  });
});
