import { describe, it, expect } from 'vitest';
import { describeRunningVersion, createRunningVersionReporter } from '../runningVersion.js';

describe('describeRunningVersion', () => {
  it('shows only the running version when the installed one is the same, missing or unknown', () => {
    expect(describeRunningVersion('4.141.40', '4.141.40')).toBe('nexus-cortex 4.141.40');
    expect(describeRunningVersion('4.141.40', null)).toBe('nexus-cortex 4.141.40');
  });
  it('names the installed version and the restart when they differ', () => {
    expect(describeRunningVersion('4.141.40', '4.141.41')).toBe('nexus-cortex 4.141.40 (installed 4.141.41 — restart to update)');
  });
  it('is empty when the running version is unknown', () => {
    expect(describeRunningVersion(null, '4.141.41')).toBe('');
  });
});

describe('createRunningVersionReporter', () => {
  it('captures the running version at creation: a later disk change never replaces it', () => {
    let disk: string | null = '4.141.40';
    let now = 0;
    const r = createRunningVersionReporter(() => disk, { nowMs: () => now });
    expect(r.running).toBe('4.141.40');
    expect(r.label()).toBe('nexus-cortex 4.141.40');
    expect(r.installedIfDifferent()).toBeNull();
    disk = '4.141.41'; // npm i -g replaced the files
    expect(r.label()).toBe('nexus-cortex 4.141.40'); // cached read still fresh
    now = 11_000;
    expect(r.label()).toBe('nexus-cortex 4.141.40 (installed 4.141.41 — restart to update)');
    expect(r.installedIfDifferent()).toBe('4.141.41');
    expect(r.running).toBe('4.141.40');
  });
  it('a fresh label re-reads the disk at once (an explicit /about right after an update)', () => {
    let disk: string | null = '4.141.40';
    const r = createRunningVersionReporter(() => disk, { nowMs: () => 0 });
    disk = '4.141.41';
    expect(r.label()).toBe('nexus-cortex 4.141.40');                 // cached
    expect(r.label(true)).toBe('nexus-cortex 4.141.40 (installed 4.141.41 — restart to update)');
    expect(r.installedIfDifferent()).toBe('4.141.41');                 // the fresh read refreshed the cache
  });
  it('keeps the last good read when the disk read fails later', () => {
    let fail = false; let now = 0;
    const r = createRunningVersionReporter(() => { if (fail) throw new Error('gone'); return '1.0.0'; }, { nowMs: () => now });
    fail = true; now = 20_000;
    expect(r.label()).toBe('nexus-cortex 1.0.0');
  });
  it('uses a version captured earlier in the process instead of reading the disk again', () => {
    const r = createRunningVersionReporter(() => '4.141.41', { running: '4.141.40' });
    expect(r.running).toBe('4.141.40');
    expect(r.label()).toBe('nexus-cortex 4.141.40 (installed 4.141.41 — restart to update)');
  });
  it('a reader that cannot read at start gives an empty label', () => {
    const r = createRunningVersionReporter(() => { throw new Error('no file'); });
    expect(r.running).toBeNull();
    expect(r.label()).toBe('');
  });
});
