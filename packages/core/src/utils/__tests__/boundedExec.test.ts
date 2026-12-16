import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { runBoundedSync } from '../boundedExec.js';

const alive = (marker: string): boolean => spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' }).stdout.trim().length > 0;

describe('runBoundedSync (a spawned scan has a hard limit and never outlives it)', () => {
  it('a quick command: its output, not timed out', () => {
    const r = runBoundedSync('echo one; echo two', { cwd: '/tmp', timeoutMs: 5000 });
    expect(r.stdout).toBe('one\ntwo\n'); expect(r.timedOut).toBe(false);
  });
  it('runs in the given folder', () => { expect(runBoundedSync('pwd', { cwd: '/usr', timeoutMs: 5000 }).stdout.trim()).toMatch(/\/usr$/); });
  it('a command that outlives its limit is killed, with what it printed so far, and nothing it started is left running (sleep as the child)', () => {
    const marker = 'sleep 31337';
    const t0 = Date.now();
    const r = runBoundedSync(`echo started; ${marker} | cat; echo never`, { cwd: '/tmp', timeoutMs: 700 });
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(r.timedOut).toBe(true); expect(r.stdout).toBe('started\n');
    expect(alive(marker)).toBe(false);
  });
  it('a background child of the command is killed too (a leaked `find` was a background-free pipeline stage; this covers `&`)', () => {
    const marker = 'sleep 31338';
    runBoundedSync(`${marker} & echo bg; wait`, { cwd: '/tmp', timeoutMs: 600 });
    expect(alive(marker)).toBe(false);
  });
  it('after a normal finish nothing is left either', () => {
    const marker = 'sleep 31339';
    runBoundedSync(`(${marker} &) ; echo done`, { cwd: '/tmp', timeoutMs: 3000 });
    expect(alive(marker)).toBe(false);
  });
  it('the output is capped', () => {
    const r = runBoundedSync('yes | head -c 2000000', { cwd: '/tmp', timeoutMs: 5000, maxBuffer: 1000 });
    expect(r.stdout.length).toBeLessThan(70000);
  });
});
