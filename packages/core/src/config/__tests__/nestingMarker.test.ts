// Sub-agent nesting guard (2026-11-12): every tool child carries CORTEX_TOOL_PARENT_DEPTH; bin/cortex.js refuses to start another agent
// from a marked process (tests here: the marker; the bin refusal is exercised through the real bin below).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import { toolChildEnv } from '../secretsVault.js';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../cli/bin/cortex.js');
const run = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, PORT: '4999', ...env }, encoding: 'utf8', timeout: 30_000 });

describe('sub-agent nesting marker', () => {
  it('tool children carry the depth of the agent that started them', () => {
    expect(toolChildEnv({}, 'Bash').CORTEX_TOOL_PARENT_DEPTH).toBe('0');
    expect(toolChildEnv({ CORTEX_AGENT_DEPTH: '1' }, 'Bash').CORTEX_TOOL_PARENT_DEPTH).toBe('1');
    expect(toolChildEnv({ CORTEX_AGENT_MODE: 'true' }, 'Bash').CORTEX_TOOL_PARENT_DEPTH).toBe('1');
    expect(toolChildEnv({ CORTEX_AGENT_DEPTH: '2' }).CORTEX_AGENT_DEPTH).toBe('2');   // the real depth var is never rewritten
  });
  it('the cortex bin refuses to start an agent from a marked process, info commands still run', () => {
    for (const args of [['hello-prompt'], ['agent', 'x'], ['run', 'x'], ['autoresearch', 'status']]) {
      const r = run(args, { CORTEX_TOOL_PARENT_DEPTH: '1' });
      expect(r.status, args.join(' ')).toBe(3);
      expect(r.stderr).toMatch(/Use the Task tool/);
    }
    expect(run(['--version'], { CORTEX_TOOL_PARENT_DEPTH: '1' }).status).toBe(0);
    expect(run(['--help'], { CORTEX_TOOL_PARENT_DEPTH: '1' }).status).toBe(0);
  }, 60_000);   // six starts of the bin: over the 5 s default on a slow CI runner
  it('an empty marker is unmarked (test configs blank it) and the override lets --version through either way', () => {
    expect(run(['--version'], { CORTEX_TOOL_PARENT_DEPTH: '' }).status).toBe(0);
    expect(run(['--version'], { CORTEX_TOOL_PARENT_DEPTH: '1', CORTEX_ALLOW_NESTED_AGENT: 'true' }).status).toBe(0);
  });
});

// The full table of invocations from an agent's shell (CORTEX_TOOL_PARENT_DEPTH set). Refused = exit 3 before anything else happens;
// a pass is anything else. The passing forms run against a scratch home and a scratch working folder, and must not start a server.
describe('nested-agent guard: which invocations pass and which are refused', () => {
  let scratch = '';
  const PORT = '4397';
  beforeAll(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-nest-test-')); });
  afterAll(() => {
    // only the folder this file created, and only when it is under the temp directory
    const root = path.resolve(scratch);
    if (scratch && root.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(root).startsWith('cortex-nest-test-')) fs.rmSync(root, { recursive: true, force: true });
  });
  const runScratch = (args: string[]) => spawnSync(process.execPath, [BIN, ...args], {
    cwd: scratch, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, PORT, CORTEX_URL: `http://127.0.0.1:${PORT}`, CORTEX_HOME: scratch, HOME: scratch, PROJECT_PATH: scratch, PROJECT_ROOT: scratch,
      CORTEX_TOOL_PARENT_DEPTH: '0', CORTEX_ALLOW_NESTED_AGENT: '' },
  });
  const portOpen = () => new Promise<boolean>((resolve) => {
    const c = net.connect({ port: Number(PORT), host: '127.0.0.1' });
    c.setTimeout(1000, () => { c.destroy(); resolve(false); });
    c.once('connect', () => { c.destroy(); resolve(true); });
    c.once('error', () => resolve(false));
  });

  it.each([
    [['hello-prompt']], [['agent', 'x']], [['run', 'x']], [['autoresearch', 'status']], [['message', 'x']], [['tmux', 'x']],
    [['--tmux']], [['--pr', 'list', 'o/r']], [['--new', 'x']], [['--resume', 'abc', 'x']], [['-m', 'some-model', 'x']],
    // the bin has no --models / --list-models flag: they would be sent to a model as the prompt, so they are refused like any prompt
    [['--models']], [['--list-models']],
  ])('refused (exit 3): cortex %j', (args) => {
    const r = runScratch(args as string[]);
    expect(r.status, (args as string[]).join(' ')).toBe(3);
    expect(r.stderr).toMatch(/started by an agent's tool/);
  });

  it.each([
    [['--version']], [['-v']], [['--help']], [['-h']], [['--shutdown']], [['--stats']], [['--sessions']],
    [['--stats', '--json']], [['--sessions', '--json']], [['models', '--help']],
  ])('passes (exit 0): cortex %j', async (args) => {
    const r = runScratch(args as string[]);
    expect(r.status, `${(args as string[]).join(' ')}: ${r.stderr}`).toBe(0);
    expect(r.stderr).not.toMatch(/started by an agent's tool/);
    expect(r.stderr).not.toMatch(/starting one/);
    expect(await portOpen()).toBe(false);   // nothing was started
  });

  it('--shutdown with no server says so and exits 0', () => {
    const r = runScratch(['--shutdown']);
    expect(r.stderr).toMatch(/No server running/);
  });
});
