/**
 * CORTEX_HOME relocates every file the cortex home holds (round 6, item 5). A scratch TUI started with CORTEX_HOME=<dir> wrote its sessions into the
 * real ~/.cortex/sessions: the global session store of a folder without a project used os.homedir() directly.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cortexHomeDir, cortexUserConfigDir } from '../cortexHome.js';
import { ContextResolver } from '../ContextResolver.js';
import { resolvePermissionProfilePath } from '../../middleware/permissions/profilePath.js';
import { AgentStore } from '../../agents/AgentStore.js';

describe('cortexHome', () => {
  let scratch: string; let work: string;
  const saved = { CORTEX_HOME: process.env.CORTEX_HOME, HOME: process.env.HOME };
  beforeEach(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'chome-')); work = fs.mkdtempSync(path.join(os.tmpdir(), 'chome-work-')); });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; }
    fs.rmSync(scratch, { recursive: true, force: true }); fs.rmSync(work, { recursive: true, force: true });
  });

  it('the pure resolver: CORTEX_HOME wins, a blank value is unset, no home falls back to ""', () => {
    expect(cortexHomeDir({ CORTEX_HOME: '/x/y' } as any, () => '/real')).toBe('/x/y');
    expect(cortexHomeDir({ CORTEX_HOME: '  ' } as any, () => '/real')).toBe('/real');
    expect(cortexHomeDir({} as any, () => '/real')).toBe('/real');
    expect(cortexHomeDir({} as any, () => '')).toBe('');
    expect(cortexUserConfigDir({ CORTEX_HOME: '/x/y' } as any, () => '/real')).toBe('/x/y/.cortex');
  });

  it('SESSIONS: a folder without a project stores sessions in <CORTEX_HOME>/.cortex/sessions, not in the real home', () => {
    process.env.CORTEX_HOME = scratch;
    const cfg = new ContextResolver({ cwd: work }).resolve();
    expect(cfg.contextLevel).toBe('global');
    expect(cfg.sessionsDir).toBe(path.join(scratch, '.cortex', 'sessions'));
    expect(cfg.systemMessagesDir).toBe(path.join(scratch, '.cortex', 'system-messages'));
    expect(cfg.sessionsDir.startsWith(os.homedir() + path.sep + '.cortex')).toBe(false);
  });

  it('CONTROL: without CORTEX_HOME the global store is the person\'s home, as before', () => {
    delete process.env.CORTEX_HOME;
    const cfg = new ContextResolver({ cwd: work }).resolve();
    expect(cfg.sessionsDir).toBe(path.join(os.homedir(), '.cortex', 'sessions'));
  });

  it('a folder WITH a project keeps its sessions in the project (per-project state does not move with the user home)', () => {
    process.env.CORTEX_HOME = scratch;
    fs.writeFileSync(path.join(work, 'package.json'), '{}');
    const cfg = new ContextResolver({ cwd: work }).resolve();
    expect(cfg.sessionsDir.startsWith(fs.realpathSync(work)) || cfg.sessionsDir.startsWith(work)).toBe(true);
  });

  it('PERMISSION PROFILES: a global profile is read from <CORTEX_HOME>/.cortex', () => {
    process.env.CORTEX_HOME = scratch;
    fs.mkdirSync(path.join(scratch, '.cortex'), { recursive: true });
    fs.writeFileSync(path.join(scratch, '.cortex', 'permissions.dev.json'), '{}');
    expect(resolvePermissionProfilePath('dev', work)).toBe(path.join(scratch, '.cortex', 'permissions.dev.json'));
  });

  it('PERSONAL AGENTS: the store looks in <CORTEX_HOME>/.cortex/agents', () => {
    process.env.CORTEX_HOME = scratch;
    const store: any = new AgentStore({ projectDir: path.join(work, 'agents') } as any);
    expect(store.personalDir).toBe(path.join(scratch, '.cortex', 'agents'));
  });
});
