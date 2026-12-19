/**
 * Guard: the test home must really be a throwaway folder. If a config or setup change (the test pool, vitest.setup.ts) ever stops moving
 * os.homedir(), this fails first and loudly, before another test can write or delete a user's real ~/.cortex.
 * (vitest worker THREADS keep a private COPY of process.env, so setting HOME there never moved os.homedir(); the config uses forked processes.)
 */
import { describe, it, expect } from 'vitest';
import os from 'os';
import path from 'path';
import { getGlobalConfigDir } from '../config/SettingsLoader.js';

const under = (child: string, parent: string) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

describe('test home isolation', () => {
  it('os.homedir() is a throwaway folder under the temp directory, not the real home', () => {
    expect(under(os.homedir(), os.tmpdir())).toBe(true);
    expect(os.homedir()).toBe(process.env.HOME);
  });
  it('the harness global directory (~/.cortex) resolves inside it', () => {
    expect(process.env.CORTEX_HOME).toBeUndefined();
    expect(under(getGlobalConfigDir(), os.tmpdir())).toBe(true);
    expect(getGlobalConfigDir()).toBe(path.join(os.homedir(), '.cortex'));
  });
});
