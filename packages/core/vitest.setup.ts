/**
 * Every test file runs with its OWN home: HOME / USERPROFILE point at a throwaway directory and CORTEX_HOME is unset, so nothing a test writes
 * (config.json, secrets, schedule, tui state, MCP tokens, ...) can land in the real `~/.cortex` and nothing in the real one can change a result.
 * A test that needs a specific home sets CORTEX_HOME itself (it wins over this default). Runs once per test file.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'cortex-test-home-'));
process.env.HOME = home;
if (process.platform === 'win32') process.env.USERPROFILE = home;   // not on posix: code that reads `HOME || USERPROFILE || os.homedir()` must still reach a mocked homedir when a test unsets HOME
delete process.env.CORTEX_HOME;   // unset: every `CORTEX_HOME || homedir()` then lands in this HOME (a test that sets its own HOME keeps working)

afterAll(() => {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
});
