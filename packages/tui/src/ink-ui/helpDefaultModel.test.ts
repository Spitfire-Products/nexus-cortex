/** neoncortex --help prints the default model from the shared resolver, not a name typed into the help text. */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const tuiRoot = path.resolve(__dirname, '..', '..');
const built = fs.existsSync(path.join(tuiRoot, '..', 'cli', 'dist', 'themes', 'colors.js')) && fs.existsSync(path.join(tuiRoot, '..', 'core', 'dist', 'index.js'));

describe.skipIf(!built)('neoncortex --help', () => {
  const help = (env: Record<string, string>) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nhelp-'));
    const r = spawnSync(process.execPath, [path.join(tuiRoot, 'bin', 'ink-ui.js'), '--help'], { env: { PATH: process.env.PATH ?? '', HOME: home, ...env }, encoding: 'utf8', timeout: 60000, cwd: home });
    fs.rmSync(home, { recursive: true, force: true });
    return r.stdout;
  };
  it('says the real default (DEFAULT_MODEL_ID)', () => {
    const out = help({ DEFAULT_MODEL_ID: 'zz-neon-model' });
    expect(out).toContain('(default: zz-neon-model)');
    expect(out).not.toContain('grok-code-fast-1');
  });
  it('with nothing set, still prints a resolved id', () => {
    const out = help({});
    expect(out).toMatch(/--model <id>\s+Model ID to use \(default: [\w.\-]+\)/);
    expect(out).not.toContain('grok-code-fast-1');
  });
});
