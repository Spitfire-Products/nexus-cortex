/**
 * The desktop server is served IN-PROCESS (McpServerRegistry desktopDefinition -> McpClient inprocess), so it reads the harness's own process env. The harness must NOT force a
 * mode: NEXUS_DESKTOP_UNATTENDED stays unset unless the USER set it (the package's own rule then applies: no terminal = unattended), and a user-set value is exactly what the
 * server sees. This pins both halves: the definition carries no inProcessEnv, and the package's own check reads the value the user gave.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import { existsSync } from 'fs';
import { pathToFileURL } from 'url';
import { McpServerRegistry } from '../McpServerRegistry.js';

const KEYS = ['NEXUS_DESKTOP', 'NEXUS_DESKTOP_UNATTENDED', 'NEXUS_DESKTOP_ALLOW_SHORTCUT_RUN', 'NEXUS_DESKTOP_SAVE_DIRS', 'NEXUS_DESKTOP_DIALOG_WATCHDOG'];
const saved: Record<string, string | undefined> = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

// only with a desktop package new enough to carry the permission module (0.13.0+); absent in the public source export's CI
const desktopInstalled = (() => { try { createRequire(import.meta.url).resolve('@nexus-cortex/desktop/dist/permissions.js'); return true; } catch { try { const p = createRequire(import.meta.url).resolve('@nexus-cortex/desktop/package.json').replace(/package\.json$/, 'dist/permissions.js'); return existsSync(p); } catch { return false; } } })();

describe.skipIf(!desktopInstalled)('nexus-desktop in-process definition: no mode is forced', () => {
  it('carries no inProcessEnv, with the user\'s NEXUS_DESKTOP_* values set or not, and does not touch them', () => {
    for (const unattended of [undefined, '0', '1']) {
      process.env.NEXUS_DESKTOP = 'virtual';
      if (unattended === undefined) delete process.env.NEXUS_DESKTOP_UNATTENDED; else process.env.NEXUS_DESKTOP_UNATTENDED = unattended;
      process.env.NEXUS_DESKTOP_ALLOW_SHORTCUT_RUN = '1'; process.env.NEXUS_DESKTOP_SAVE_DIRS = '/tmp/shots'; process.env.NEXUS_DESKTOP_DIALOG_WATCHDOG = '0';
      const def = new McpServerRegistry().getServer('nexus-desktop')!;
      expect(def.transport).toBe('inprocess'); expect(def.inProcessFactory).toBe('createDesktopMCP');
      expect(def.inProcessEnv).toBeUndefined();
      expect(process.env.NEXUS_DESKTOP_UNATTENDED).toBe(unattended);   // the registry did not set, change or clear it
      expect(process.env.NEXUS_DESKTOP_ALLOW_SHORTCUT_RUN).toBe('1'); expect(process.env.NEXUS_DESKTOP_SAVE_DIRS).toBe('/tmp/shots'); expect(process.env.NEXUS_DESKTOP_DIALOG_WATCHDOG).toBe('0');
    }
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
