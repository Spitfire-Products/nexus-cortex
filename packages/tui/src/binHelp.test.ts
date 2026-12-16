/**
 * `fuzzycortex --help` / `neoncortex --help` name the binary that was typed, and a help screen never claims a session ended.
 * Runs the real bin scripts through symlinks named like the installed commands (no server, no model, scratch HOME).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const binDir = path.resolve(here, '..', 'bin');
let tmp: string;

function run(name: string, target: string, args: string[]) {
  const link = path.join(tmp, name);
  if (!fs.existsSync(link)) fs.symlinkSync(path.join(binDir, target), link);
  return spawnSync(process.execPath, [link, ...args], {
    encoding: 'utf8', timeout: 60000,
    env: { PATH: process.env.PATH ?? '', HOME: path.join(tmp, 'home'), CORTEX_HOME: path.join(tmp, 'home'), CORTEX_UPDATE_POLICY: 'off', TERM: 'xterm-256color' },
  });
}

describe('help names the binary that was typed', () => {
  beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'binhelp-')); fs.mkdirSync(path.join(tmp, 'home')); });
  afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('neoncortex --help', () => {
    const r = run('neoncortex', 'ink-ui.js', ['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Usage: neoncortex [options]');
    expect(r.stdout).not.toContain('Usage: cortex');
    expect(r.stdout).not.toContain('Session ended');
    expect(r.stdout).toContain('/help inside neoncortex');
  });

  it('fuzzycortex --help: usage names fuzzycortex, no "[OK] Session ended", no screen clear', () => {
    const r = run('fuzzycortex', 'launcher.js', ['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Usage: fuzzycortex /);
    expect(r.stdout).not.toMatch(/Usage: cortex /);
    expect(r.stdout).not.toContain('Session ended');
    expect(r.stdout).not.toContain('\x1b[2J');
  });

  it('fuzzycortex chat --help behaves the same', () => {
    const r = run('fuzzycortex', 'launcher.js', ['chat', '--help']);
    expect(r.stdout).toMatch(/Usage: fuzzycortex /);
    expect(r.stdout).not.toContain('Session ended');
  });

  it('a renamed link is named as typed', () => {
    const r = run('my-fuzzy', 'launcher.js', ['--help']);
    expect(r.stdout).toMatch(/Usage: my-fuzzy /);
  });
});
