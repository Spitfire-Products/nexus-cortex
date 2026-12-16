import { describe, it, expect, vi, beforeEach } from 'vitest';

let disk: string | null = '4.141.40';
vi.mock('@nexus-cortex/cli/dist/lifecycle/version.js', () => ({ getCurrentVersion: () => disk }));

// The whole core barrel is slow to load; this module only needs the version reporter, which is core's own source file.
vi.mock('@nexus-cortex/core', async () => await import('../../../core/src/commands/runningVersion.js'));

const G = Symbol.for('nexus-cortex.runningVersion');

describe('tui running version', () => {
  beforeEach(() => { vi.resetModules(); delete (globalThis as Record<symbol, unknown>)[G]; disk = '4.141.40'; });

  it('captures the version at first import and keeps it after the files change', async () => {
    const m = await import('./runningVersion.js');
    expect(m.runningVersionLabel()).toBe('nexus-cortex 4.141.40');
    disk = '4.141.41';
    expect(m.runningVersionLabel(true)).toBe('nexus-cortex 4.141.40 (installed 4.141.41 — restart to update)');
    expect(m.runningVersion.running).toBe('4.141.40');
    expect((globalThis as Record<symbol, unknown>)[G]).toBe('4.141.40');
  });

  it('prefers the version a launcher captured before this module loaded', async () => {
    (globalThis as Record<symbol, unknown>)[G] = '4.141.39';
    const m = await import('./runningVersion.js');
    expect(m.runningVersionLabel()).toBe('nexus-cortex 4.141.39 (installed 4.141.40 — restart to update)');
  });
});
