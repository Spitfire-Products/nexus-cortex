/**
 * The desktop server is served IN-PROCESS (McpServerRegistry desktopDefinition -> McpClient inprocess), so it reads the harness's own process env. A TUI process has a
 * terminal, so the package's own rule (no terminal = unattended) never applied there (field 2026-12-16: `unattended: false` under fuzzycortex). The harness therefore
 * starts the embedded server UNATTENDED on every surface unless the person set NEXUS_DESKTOP_UNATTENDED: unset -> 1 (marked as the harness's), user 0 -> 0, user 1 -> 1,
 * and nothing else is forced. This pins the definition's inProcessEnv and the package's own check reading the value.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import { existsSync } from 'fs';
import { pathToFileURL } from 'url';
import { McpServerRegistry } from '../McpServerRegistry.js';

const KEYS = ['NEXUS_DESKTOP', 'NEXUS_DESKTOP_UNATTENDED', 'NEXUS_DESKTOP_UNATTENDED_SET_BY', 'NEXUS_DESKTOP_ALLOW_SHORTCUT_RUN', 'NEXUS_DESKTOP_SAVE_DIRS', 'NEXUS_DESKTOP_DIALOG_WATCHDOG'];
const saved: Record<string, string | undefined> = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

// only with a desktop package new enough to carry the permission module (0.13.0+); absent in the public source export's CI
const desktopInstalled = (() => { try { createRequire(import.meta.url).resolve('@nexus-cortex/desktop/dist/permissions.js'); return true; } catch { try { const p = createRequire(import.meta.url).resolve('@nexus-cortex/desktop/package.json').replace(/package\.json$/, 'dist/permissions.js'); return existsSync(p); } catch { return false; } } })();

describe.skipIf(!desktopInstalled)('nexus-desktop in-process definition: unattended unless the person chose', () => {
  it('unset or blank: the embedded server is started with NEXUS_DESKTOP_UNATTENDED=1 (marked harness); a user 0 or 1 wins and the registry adds nothing', () => {
    for (const unattended of [undefined, '', '  ', '0', '1']) {
      process.env.NEXUS_DESKTOP = 'virtual'; delete process.env.NEXUS_DESKTOP_UNATTENDED_SET_BY;
      if (unattended === undefined) delete process.env.NEXUS_DESKTOP_UNATTENDED; else process.env.NEXUS_DESKTOP_UNATTENDED = unattended;
      process.env.NEXUS_DESKTOP_ALLOW_SHORTCUT_RUN = '1'; process.env.NEXUS_DESKTOP_SAVE_DIRS = '/tmp/shots'; process.env.NEXUS_DESKTOP_DIALOG_WATCHDOG = '0';
      const def = new McpServerRegistry().getServer('nexus-desktop')!;
      expect(def.transport).toBe('inprocess'); expect(def.inProcessFactory).toBe('createDesktopMCP');
      if (unattended === '0' || unattended === '1') expect(def.inProcessEnv).toBeUndefined();
      else expect(def.inProcessEnv).toEqual({ NEXUS_DESKTOP_UNATTENDED: '1', NEXUS_DESKTOP_UNATTENDED_SET_BY: 'harness' });
      expect(process.env.NEXUS_DESKTOP_UNATTENDED).toBe(unattended);   // the registry itself did not set, change or clear it
      expect(process.env.NEXUS_DESKTOP_ALLOW_SHORTCUT_RUN).toBe('1'); expect(process.env.NEXUS_DESKTOP_SAVE_DIRS).toBe('/tmp/shots'); expect(process.env.NEXUS_DESKTOP_DIALOG_WATCHDOG).toBe('0');
    }
  });

  it('what the embedded server then sees: unset -> the package says unattended even with a terminal; user 0 -> interactive; user 1 -> unattended', async () => {
    const pkg = createRequire(import.meta.url).resolve('@nexus-cortex/desktop/package.json').replace(/package\.json$/, 'dist/permissions.js');
    const { isUnattended } = await import(/* @vite-ignore */ pathToFileURL(pkg).href) as { isUnattended: (env: Record<string, string | undefined>, tty: { stdin: boolean; stdout: boolean; stderr: boolean }) => boolean };
    const tty = { stdin: true, stdout: true, stderr: true };
    const seen = (user: string | undefined): boolean => {
      process.env.NEXUS_DESKTOP = 'virtual'; delete process.env.NEXUS_DESKTOP_UNATTENDED_SET_BY;
      if (user === undefined) delete process.env.NEXUS_DESKTOP_UNATTENDED; else process.env.NEXUS_DESKTOP_UNATTENDED = user;
      const env = new McpServerRegistry().getServer('nexus-desktop')!.inProcessEnv ?? {};
      for (const [k, v] of Object.entries(env)) process.env[k] = v;   // what McpClient does before the factory runs
      return isUnattended(process.env, tty);
    };
    expect(seen(undefined)).toBe(true); expect(seen('0')).toBe(false); expect(seen('1')).toBe(true);
    expect(seen(undefined)).toBe(true);   // a reconnect after the harness set it: still the harness default, not mistaken for the user's
  });

  it('the package\'s own check reads what the user set, from the shared process env (and decides by the terminal when it is unset)', async () => {
    const pkg = createRequire(import.meta.url).resolve('@nexus-cortex/desktop/package.json').replace(/package\.json$/, 'dist/permissions.js');
    const { isUnattended } = await import(/* @vite-ignore */ pathToFileURL(pkg).href) as { isUnattended: (env: Record<string, string | undefined>, tty: { stdin: boolean; stdout: boolean; stderr: boolean }) => boolean };
    const noTty = { stdin: false, stdout: false, stderr: false }; const tty = { stdin: true, stdout: true, stderr: true };
    process.env.NEXUS_DESKTOP = 'virtual';
    process.env.NEXUS_DESKTOP_UNATTENDED = '1'; expect(isUnattended(process.env, tty)).toBe(true);     // user said unattended, terminal present
    process.env.NEXUS_DESKTOP_UNATTENDED = '0'; expect(isUnattended(process.env, noTty)).toBe(false);  // user said a person is watching, no terminal
    delete process.env.NEXUS_DESKTOP_UNATTENDED;
    expect(isUnattended(process.env, noTty)).toBe(true); expect(isUnattended(process.env, tty)).toBe(false);   // unset: the package's own default
  });
});
