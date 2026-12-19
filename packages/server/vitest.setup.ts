/**
 * Every test file runs with its OWN home: HOME / USERPROFILE point at a throwaway directory and CORTEX_HOME is unset, so nothing a test writes
 * (config.json, secrets, schedule, tui state, MCP tokens, ...) can land in the real `~/.cortex` and nothing in the real one can change a result.
 * A test that needs a specific home sets CORTEX_HOME itself (it wins over this default). Runs once per test file.
 * (Added 2026-12-19: the server package had no isolation at all, so its tests resolved the real ~/.cortex.)
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, homedir as osHomedir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'cortex-test-home-'));
process.env.HOME = home;
if (process.platform === 'win32') process.env.USERPROFILE = home;   // not on posix: code that reads `HOME || USERPROFILE || os.homedir()` must still reach a mocked homedir when a test unsets HOME
delete process.env.CORTEX_HOME;   // unset: every `CORTEX_HOME || homedir()` then lands in this HOME (a test that sets its own HOME keeps working)

// FAIL CLOSED: the home must really have moved. vitest's default worker THREADS keep their own copy of process.env, so assigning HOME
// there does NOT change what os.homedir() returns (it reads the real process's environment): a test that then wrote or deleted
// `~/.cortex` hit the REAL folder. The configs run test files in forked processes (pool: 'forks'); this check stops everything if that
// ever stops being true (a config change, a vitest upgrade) instead of letting a test delete a user's folder.
if (osHomedir() !== home || process.env.CORTEX_HOME) {
  throw new Error('test home is not isolated: os.homedir() = ' + osHomedir() + ' (expected ' + home + '); CORTEX_HOME = ' + String(process.env.CORTEX_HOME));
}

afterAll(() => {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
});
