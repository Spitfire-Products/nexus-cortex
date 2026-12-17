/**
 * NEXUS_DESKTOP_UNATTENDED under the harness (2026-12-16, desktop package 0.13).
 *
 * The desktop tool is served IN-PROCESS by the harness, and a TUI process has a terminal, so the package's own rule ("no terminal on stdin / stdout /
 * stderr = unattended") never applied: a TUI-hosted server reported `unattended: false` and a scheduled turn could raise a macOS permission dialog. The
 * requirement: the tool never raises a dialog by itself in a harness-hosted session; dialogs come only from `cortex desktop setup-permissions`, typed at the
 * keyboard. So the embedded server runs UNATTENDED unless the person set NEXUS_DESKTOP_UNATTENDED themselves (real env, ~/.cortex/.env, vault, profile: all of
 * those are already in process.env when this is read): a user 0 or 1 always wins. The harness's own value is marked, so it is never mistaken for the user's.
 *
 * @module config/desktopUnattended
 */

export const UNATTENDED_ENV = 'NEXUS_DESKTOP_UNATTENDED';
/** Set to `harness` beside the harness's own value: the value is then the harness default, not the user's choice. */
export const UNATTENDED_MARK_ENV = 'NEXUS_DESKTOP_UNATTENDED_SET_BY';

const TRUE = /^(1|true|on|yes)$/i;

/** What the PERSON set (trimmed), or undefined: blank, or the harness's own earlier value, is not the person's. */
export function userUnattendedValue(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = String(env[UNATTENDED_ENV] ?? '').trim();
  if (v === '' || env[UNATTENDED_MARK_ENV] === 'harness') return undefined;
  return v;
}

/** The env the embedded nexus-desktop server is started with on top of the process env: the harness default, or undefined when the person chose. */
export function harnessUnattendedEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  return userUnattendedValue(env) === undefined ? { [UNATTENDED_ENV]: '1', [UNATTENDED_MARK_ENV]: 'harness' } : undefined;
}

/**
 * The env a `cortex desktop <verb>` child gets. doctor shows the mode the embedded server WILL run in (the harness default, unless the person set one).
 * setup-permissions is the one command that raises dialogs, so it stays interactive (0) unless the person forces 1 (then it says nobody can answer).
 */
export function desktopChildEnv(verb: 'doctor' | 'setup-permissions', env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  const user = userUnattendedValue(env);
  delete out[UNATTENDED_MARK_ENV];
  if (verb === 'setup-permissions') out[UNATTENDED_ENV] = user !== undefined && TRUE.test(user) ? user : '0';
  else out[UNATTENDED_ENV] = user ?? '1';
  return out;
}
