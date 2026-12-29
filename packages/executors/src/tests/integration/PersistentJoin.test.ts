/**
 * The text sent to a persistent session: the command and its completion marker. A `;` join is a syntax error after a command that ends on `;`
 * or `&`, and after a comment the marker is part of the comment, so those lines (and multi-line ones) get the marker on its own line.
 * Every command line here is DATA (fixtures/persistent-join.json). Nothing is executed: tmux and herdr are stand-ins that record the text,
 * and a text is only parsed (`bash -n` on a file).
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { ShellTool } from '../../implementations/execution/ShellTool.js';
import { type ExecutorConfig } from '../../base/ToolRegistry.js';
import { TmuxManager } from '../../utils/index.js';
import {
  HerdrTerminalBackend,
  TmuxTerminalBackend,
  joinCommandAndMarker,
  resetTerminalBackendCache,
  type BackendExecFn,
} from '../../utils/TerminalBackend.js';

interface Row {
  name: string;
  command: string;
  join: 'newline' | 'semicolon';
  comment?: boolean;
}

const rows = JSON.parse(fs.readFileSync(new URL('./fixtures/persistent-join.json', import.meta.url), 'utf8')) as Row[];
const MARKER = "printf 'X_%d\\n' $?";

let scratch: string;
const savedEnv = { backend: process.env.CORTEX_TERMINAL_BACKEND, state: process.env.CORTEX_STATE_DIR };

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'persistent-join-'));
  process.env.CORTEX_TERMINAL_BACKEND = 'tmux';
  process.env.CORTEX_STATE_DIR = path.join(scratch, 'state');
});

afterAll(() => {
  vi.restoreAllMocks();
  resetTerminalBackendCache();
  if (savedEnv.backend === undefined) delete process.env.CORTEX_TERMINAL_BACKEND;
  else process.env.CORTEX_TERMINAL_BACKEND = savedEnv.backend;
  if (savedEnv.state === undefined) delete process.env.CORTEX_STATE_DIR;
  else process.env.CORTEX_STATE_DIR = savedEnv.state;
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** `bash -n` on a file: parses, never executes. */
function parses(text: string): boolean {
  const file = path.join(scratch, 'parse.sh');
  fs.writeFileSync(file, text);
  const r = spawnSync('bash', ['-n', file], { encoding: 'utf8' });
  if (r.error) throw r.error;
  return r.status === 0 && !/here-document .* delimited by end-of-file/.test(r.stderr);
}

/** How a sent text joins the command to the marker (the marker is the last `printf '` of the text). */
function joinKind(command: string, text: string): string {
  const head = text.slice(0, text.lastIndexOf("printf '"));
  return head === `${command}\n` ? 'newline' : head === `${command}; ` ? 'semicolon' : 'other';
}

/** Rows whose sent text joins the wrong way or does not parse. */
const wrongRows = (sent: Array<{ row: Row; text: string }>) =>
  sent.filter(({ row, text }) => joinKind(row.command, text) !== row.join || !parses(text)).map(({ row }) => row.name);

describe('joinCommandAndMarker', () => {
  const joined = () => rows.map((row) => ({ row, text: joinCommandAndMarker(row.command, MARKER) }));

  it('joins every row as the table says, and every joined text parses', () => {
    expect(wrongRows(joined())).toEqual([]);
  });

  it('puts the marker on its own line after a real comment', () => {
    for (const { row, text } of joined().filter((j) => j.row.comment)) {
      expect(text.split('\n').at(-1), row.name).toBe(MARKER);
    }
  });

  it('leaves every other one-line command byte-identical to `<command>; <marker>`', () => {
    const plain = joined().filter((j) => j.row.join === 'semicolon');
    expect(plain.length).toBe(17); // 16 ordinary rows + the escaped final `\\;` of `find … -exec`, which keeps today's join
    for (const { row, text } of plain) expect(text, row.name).toBe(`${row.command}; ${MARKER}`);
  });
});

describe('the three places that send a command to a persistent session', () => {
  it('the tmux persistentSession path of the Bash tool', async () => {
    const tmux = TmuxManager.getInstance();
    let text = '';
    vi.spyOn(tmux, 'isAvailable').mockResolvedValue(true);
    vi.spyOn(tmux, 'ensureTmux').mockResolvedValue({ available: true, tried: [] });
    vi.spyOn(tmux, 'sessionExists').mockResolvedValue(true);
    vi.spyOn(tmux, 'sendKeys').mockImplementation(async (_id, sent) => { text = sent; });
    vi.spyOn(tmux, 'waitForChannel').mockResolvedValue({ signaled: true });
    vi.spyOn(tmux, 'capturePane').mockImplementation(async () => `${text.match(/__CORTEX_DONE_[0-9a-f]+/)![0]}_0`);
    resetTerminalBackendCache();
    const tool = new ShellTool({ workingDirectory: scratch } as ExecutorConfig);

    const sent: Array<{ row: Row; text: string }> = [];
    for (const row of rows) {
      text = '';
      const result = await tool.execute({ command: row.command, persistentSession: true, sessionId: 'j' }, new AbortController().signal);
      expect(result.success, `${row.name}: ${result.llmContent}`).toBe(true);
      sent.push({ row, text });
    }
    expect(wrongRows(sent)).toEqual([]);
    vi.restoreAllMocks();
  });

  it('the tmux terminal backend', async () => {
    let text = '';
    const fake = {
      getBinaryPath: () => 'tmux',
      sendKeys: async (_id: string, sent: string) => { text = sent; },
    } as unknown as TmuxManager;
    const backend = new TmuxTerminalBackend(fake);

    const sent: Array<{ row: Row; text: string }> = [];
    for (const row of rows) {
      await backend.run('s1', row.command, { block: false });
      sent.push({ row, text });
    }
    expect(wrongRows(sent)).toEqual([]);
  });

  it('the herdr terminal backend: a newline join is pasted, an ordinary line is still `pane run`', async () => {
    let calls: string[][] = [];
    const exec: BackendExecFn = async (_bin, args) => { calls.push(args); return { stdout: '', stderr: '', code: 0 }; };
    const backend = new HerdrTerminalBackend({ bin: 'herdr', parentPaneId: 'w1:p1', exec, env: {} });

    const sent: Array<{ row: Row; text: string }> = [];
    const delivery: string[] = [];
    for (const row of rows) {
      calls = [];
      await backend.run('w1:p2', row.command, { block: false });
      sent.push({ row, text: calls[0][3] });
      const verbs = calls.map((c) => c[1]).join('+');
      if (verbs !== (row.join === 'newline' ? 'send-text+send-keys' : 'run')) delivery.push(`${row.name}: ${verbs}`);
    }
    expect(wrongRows(sent)).toEqual([]);
    expect(delivery).toEqual([]);
  });
});
