/**
 * The foreground Bash path's closer: the command's group is closed on a NEW LINE, so a command may end on a here-document terminator, a comment
 * or a `;`. Every command line here is DATA (fixtures/closer-endings.json and the permission tests' ordinaryLines.json). A line is only parsed
 * (`bash -n` on a file) unless its fixture row says `run: true`; those rows print fixed text or return a fixed code and go through the tool.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { ShellTool, wrapForegroundCommand } from '../../implementations/execution/ShellTool.js';
import { bashOomPriorityPrelude } from '../../utils/oomPriority.js';

interface Row {
  name: string;
  command: string;
  oldFails: boolean;
  run: boolean;
  expectStdout?: string;
  expectExit?: number;
  expectBackgroundPid?: boolean;
}

const load = <T>(relative: string): T => JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), 'utf8')) as T;
const rows = load<Row[]>('./fixtures/closer-endings.json');
const ordinary = load<{ line: string }[]>('../../../../core/src/middleware/permissions/__tests__/fixtures/ordinaryLines.json');

const linux = os.platform() === 'linux';
let scratch: string;
const savedPipefail = process.env.CORTEX_BASH_PIPEFAIL;

/** `bash -n` on a file: parses, never executes. An unterminated here-document only warns (exit 0), so the warning counts as a failure too. */
function parses(text: string): boolean {
  const file = path.join(scratch, 'parse.sh');
  fs.writeFileSync(file, text);
  const r = spawnSync('bash', ['-n', file], { encoding: 'utf8' });
  if (r.error) throw r.error;
  return r.status === 0 && !/here-document .* delimited by end-of-file/.test(r.stderr);
}

/** The wrapper as it was up to 4.142.3 (a `;` glued to the command), kept here to show which endings it broke. */
function oldWrapper(command: string, tempFilePath: string): string {
  let cmd = command.trim();
  if (!cmd.endsWith('&')) cmd += ';';
  return `${bashOomPriorityPrelude()}{ ${cmd} }; __code=$?; pgrep -g 0 >${tempFilePath} 2>&1; exit $__code;`;
}

const pgrepFile = () => path.join(scratch, 'pgrep.tmp');

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-closer-'));
  delete process.env.CORTEX_BASH_PIPEFAIL;
});

afterAll(() => {
  if (savedPipefail !== undefined) process.env.CORTEX_BASH_PIPEFAIL = savedPipefail;
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe.skipIf(!linux)('the foreground wrapper parses for every way a command can end', () => {
  it('parses every row of the table', () => {
    const failed = rows.filter((r) => !parses(wrapForegroundCommand(r.command, pgrepFile(), {}))).map((r) => r.name);
    expect(failed).toEqual([]);
  });

  it('the table covers the fault: the rows marked oldFails are the ones the `;` closer broke', () => {
    const failed = rows.filter((r) => !parses(oldWrapper(r.command, pgrepFile()))).map((r) => r.name);
    expect(failed).toEqual(rows.filter((r) => r.oldFails).map((r) => r.name));
  });

  it('with CORTEX_BASH_PIPEFAIL=true the group still starts with `set -o pipefail; ` and every row parses', () => {
    const env = { CORTEX_BASH_PIPEFAIL: 'true' };
    const failed: string[] = [];
    for (const r of rows) {
      const text = wrapForegroundCommand(r.command, pgrepFile(), env);
      expect(text.startsWith(`${bashOomPriorityPrelude(env)}{ set -o pipefail; `), r.name).toBe(true);
      if (!parses(text)) failed.push(r.name);
    }
    expect(failed).toEqual([]);
    expect(wrapForegroundCommand('true', pgrepFile(), {})).not.toContain('pipefail');
  });

  it('parses wrapped every ordinary line that parses bare (parse only)', () => {
    let bare = 0;
    let oldBroken = 0;
    const broken: string[] = [];
    for (const { line } of ordinary) {
      if (!parses(line)) continue;
      bare++;
      if (!parses(wrapForegroundCommand(line, pgrepFile(), {}))) broken.push(line);
      if (!parses(oldWrapper(line, pgrepFile()))) oldBroken++;
    }
    console.log(`ordinary lines: ${ordinary.length}, parse bare: ${bare}, broken by the old closer: ${oldBroken}, by the new: ${broken.length}`);
    expect(ordinary.length).toBe(836);
    expect(broken).toEqual([]);
  }, 180000);
});

describe.skipIf(!linux)('the harmless rows run through the tool', () => {
  for (const row of rows.filter((r) => r.run)) {
    it(row.name, async () => {
      const tool = new ShellTool({ workingDirectory: scratch, allowFileSystem: true });
      const result = await tool.execute({ command: row.command }, new AbortController().signal);

      expect(result.metadata?.exitCode).toBe(row.expectExit);
      if (row.expectStdout !== undefined) {
        if (row.expectExit === 0) expect(result.llmContent).toBe(row.expectStdout);
        else expect(result.llmContent).toBe(`${row.expectStdout}\nCommand failed with exit code ${row.expectExit}`);
      }
      if (row.expectBackgroundPid) expect((result.metadata?.backgroundPIDs as number[]).length).toBeGreaterThan(0);
    });
  }
});
