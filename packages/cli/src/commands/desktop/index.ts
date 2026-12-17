/**
 * `cortex desktop status | doctor | setup-permissions | install | enable [--virtual|--real] | disable` — the DESKTOP surface (operator 2026-11-12: separate from the browser).
 * Policy: OFF by default. `enable --virtual` = a private X display (Linux/containers; never the user's screen). `enable --real` = the user's
 * OWN screen — only interactively, with a typed confirmation; never from --yes or a script. The tool itself lives in the optional, separately
 * licensed @nexus-cortex/desktop package (AGPL-3.0-only OR commercial); core never imports it, this command only checks and switches it.
 */
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import inquirer from 'inquirer';
import { SettingsLoader, getGlobalConfigDir, resolveDesktop, localDesktopPackageDir, desktopChildEnv } from '@nexus-cortex/core';
import { OPTIONAL_PACKAGES, cmpVersions, npmInstallGlobal, runCortex, setupArgs } from '../../lifecycle/optionalPackages.js';

const tty = () => !!process.stdin.isTTY && !!process.stdout.isTTY;
const onPath = (bin: string) => { try { execFileSync(process.platform === 'win32' ? 'where' : 'which', [bin], { stdio: 'ignore' }); return true; } catch { return false; } };
const NOT_INSTALLED = 'The desktop package is not installed. Install it with: cortex desktop install';
/** The first desktop package version that has `doctor` and `setup-permissions` (macOS permission check, silent). */
export const DOCTOR_MIN_VERSION = '0.13.0';

export interface DesktopPackageInfo { dir: string; version: string; entry: string }
/** The installed desktop package (where core resolves it from), its version and its own command entry, or null. `dir` is injectable for tests. */
export function desktopPackageInfo(dir: string | null = localDesktopPackageDir()): DesktopPackageInfo | null {
  if (!dir) return null;
  try {
    const version = String((JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: unknown }).version ?? '0.0.0');
    return { dir, version, entry: path.join(dir, 'dist', 'server.js') };
  } catch { return null; }
}

export interface DesktopPackageRun { info?: DesktopPackageInfo | null; exec?: (entry: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<number>; err?: (t: string) => void }

const runEntry = (entry: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> => new Promise((resolve) => {
  const child = spawn(process.execPath, [entry, ...args], { stdio: 'inherit', env, windowsHide: true });
  child.on('error', (e) => { process.stderr.write(`cortex desktop: could not run the desktop package: ${e.message}\n`); resolve(127); });
  child.on('close', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
});

/**
 * `cortex desktop doctor | setup-permissions [flags]`: runs the installed desktop package's OWN entry (`dist/server.js doctor …`) and returns its exit code.
 * doctor reads the macOS permissions without raising a dialog; setup-permissions needs a person at the keyboard and says so itself when it is not one.
 * The package decides everything; this only finds it, checks it is new enough to have the verbs, and passes the flags and the exit code through.
 */
export async function runDesktopPackageCommand(verb: 'doctor' | 'setup-permissions', flags: string[], o: DesktopPackageRun = {}): Promise<number> {
  const err = o.err ?? ((t: string) => { process.stderr.write(t + '\n'); });
  const info = o.info === undefined ? desktopPackageInfo() : o.info;
  if (!info) { err(NOT_INSTALLED); return 1; }
  if (cmpVersions(info.version, DOCTOR_MIN_VERSION) < 0) { err(`The installed desktop package is ${info.version}; \`${verb}\` needs ${DOCTOR_MIN_VERSION} or newer. Update it with: cortex update --desktop`); return 1; }
  if (!fs.existsSync(info.entry)) { err(`${info.entry} is missing (the desktop package is not built).`); return 1; }
  // doctor prints the mode the embedded server will run in (UNATTENDED under the harness unless the person set NEXUS_DESKTOP_UNATTENDED); setup-permissions is the
  // one command that raises dialogs, so it runs interactive (0) unless the person forces 1.
  return (o.exec ?? runEntry)(info.entry, [verb, ...flags], desktopChildEnv(verb));
}

function setDesktop(mode: 'virtual' | 'real' | ''): void {
  new SettingsLoader(getGlobalConfigDir()).setMultiple({ NEXUS_DESKTOP: mode } as never);
  process.env.NEXUS_DESKTOP = mode;
}

/** 2026-11-14 (m2 report): this row used to be hard-coded ok. Read the real state through osascript/JXA (the same calls the desktop tool
 *  makes): Accessibility = AXIsProcessTrusted; Screen Recording = CGPreflightScreenCaptureAccess (needs ObjC.bindFunction — without it the
 *  function is never defined and the old check always said granted). Unknown → an optional row with the fix. Permissions belong to the
 *  terminal app this runs in. */
function macPermissionRows(): Array<{ item: string; ok: boolean; fix?: string; optional?: boolean }> {
  const fix = 'System Settings → Privacy & Security → grant it to your terminal app (Terminal / iTerm2), then restart that app';
  let ax = -1, sr = -1;
  try {
    const js = "ObjC.import('ApplicationServices'); var a = $.AXIsProcessTrusted() ? 1 : 0; var s = 2; try { ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]); s = $.CGPreflightScreenCaptureAccess() ? 1 : 0; } catch (e) { s = 2; } a + ' ' + s;";
    const out = execFileSync('osascript', ['-l', 'JavaScript', '-e', js], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/).map(Number);
    ax = out[0] ?? -1; sr = out[1] ?? -1;
  } catch { /* osascript unavailable or refused: report unknown */ }
  const row = (item: string, v: number) => v === 1 ? { item, ok: true } : v === 0 ? { item, ok: false, fix } : { item: `${item} (could not check)`, ok: false, optional: true, fix };
  return [row('Accessibility for this terminal app', ax), row('Screen Recording for this terminal app', sr)];
}

/** `enable` without --real asks for a private X display, which only Linux has. Exported for tests. */
export function virtualUnavailable(mode: 'virtual' | 'real', platform: string = process.platform): boolean { return mode === 'virtual' && platform === 'darwin'; }

/** The OS tools each backend needs (from the package's backends: macOS screencapture/sips/osascript + cliclick; X11 xdotool + ImageMagick import). */
function checks(mode: 'virtual' | 'real'): Array<{ item: string; ok: boolean; fix?: string; optional?: boolean }> {
  if (process.platform === 'darwin') {
    if (mode === 'virtual') return [{ item: 'virtual display', ok: false, fix: 'macOS has no virtual X display — use --real (your screen) or run on Linux' }];
    return [
      { item: 'screencapture + sips (built in)', ok: onPath('screencapture') && onPath('sips') },
      { item: 'cliclick (mouse; REQUIRED on macOS 11)', ok: onPath('cliclick'), fix: 'brew install cliclick' },
      ...macPermissionRows(),
    ];
  }
  const rows = [
    { item: 'xdotool (input)', ok: onPath('xdotool'), fix: 'sudo apt-get install -y xdotool' },
    { item: 'ImageMagick import (screenshots)', ok: onPath('import'), fix: 'sudo apt-get install -y imagemagick' },
  ];
  if (mode === 'virtual') rows.push({ item: 'Xvfb (the private display)', ok: onPath('Xvfb'), fix: 'sudo apt-get install -y xvfb' });
  else rows.push({ item: '$DISPLAY (your X session)', ok: !!process.env.DISPLAY, fix: 'run from inside your desktop session' });
  return rows;
}

export async function runDesktop(action: string | undefined, opts: { virtual?: boolean; real?: boolean; yes?: boolean; json?: boolean; dialogs?: boolean; targets?: string; requiredOnly?: boolean }): Promise<number> {
  switch (action ?? 'status') {
    case 'doctor': return runDesktopPackageCommand('doctor', [...(opts.json ? ['--json'] : []), ...(opts.dialogs ? ['--dialogs'] : []), ...(opts.targets ? ['--targets', opts.targets] : [])]);
    case 'setup-permissions': return runDesktopPackageCommand('setup-permissions', [...(opts.yes ? ['--yes'] : []), ...(opts.requiredOnly ? ['--required-only'] : []), ...(opts.targets ? ['--targets', opts.targets] : [])]);
    case 'status': {
      const d = resolveDesktop();
      if (opts.json) { console.log(JSON.stringify(d)); return 0; }
      console.log(`desktop: ${d.mode}${d.using ? ' — ACTIVE (served as nexus-desktop)' : ` — ${d.reason}`}`);
      if (d.mode !== 'off') for (const r of checks(d.mode)) console.log(`${r.ok ? '  ok ' : r.optional ? '  -- ' : '  NO '} ${r.item}${r.ok ? '' : r.fix ? `  → ${r.fix}` : ''}`);
      const pkg = desktopPackageInfo();
      if (pkg && cmpVersions(pkg.version, DOCTOR_MIN_VERSION) < 0) console.log(`  desktop package ${pkg.version} is older than ${DOCTOR_MIN_VERSION}: no \`doctor\` / \`setup-permissions\` (cortex update --desktop)`);
      else if (pkg) console.log(`  permissions${process.platform === 'darwin' ? '' : ' (macOS only)'}: \`cortex desktop doctor\` shows which macOS permissions are granted (it never raises a dialog); \`cortex desktop setup-permissions\` asks for the missing ones once, at the keyboard`);
      return 0;
    }
    case 'enable': {
      const mode: 'virtual' | 'real' = opts.real ? 'real' : 'virtual';
      if (opts.real && opts.virtual) { console.error('choose one: --virtual or --real'); return 2; }
      // macOS has no virtual X display: saving NEXUS_DESKTOP=virtual there turned a working real-mode install into a dead one at the next start (field report 2026-12-12). Refuse and save nothing.
      if (virtualUnavailable(mode)) { console.error('Refused: macOS has no virtual display, so `cortex desktop enable` without --real cannot work here. Nothing was changed. Use `cortex desktop enable --real` in a terminal (your own screen, typed confirmation), or `cortex desktop status` to see the current mode.'); return 2; }
      if (mode === 'real') {
        if (opts.yes || !tty()) { console.error('Refused: desktop --real lets an agent move YOUR mouse and type on YOUR screen. It is only enabled interactively — run `cortex desktop enable --real` in a terminal and confirm.'); return 1; }
        const { confirm } = await inquirer.prompt([{ type: 'input', name: 'confirm',
          message: 'An agent will be able to see your screen and use your mouse and keyboard. Failsafe: park the cursor at the middle of the top edge (macOS) / top-left (Linux) to stop it; delete the stop file to resume. Type "enable real desktop" to continue:' }]);
        if (String(confirm).trim().toLowerCase() !== 'enable real desktop') { console.log('Not enabled.'); return 1; }
      }
      const rows = checks(mode); const missing = rows.filter(r => !r.ok && !r.optional);
      for (const r of rows) console.log(`${r.ok ? '  ok ' : r.optional ? '  -- ' : '  NO '} ${r.item}${r.ok ? '' : r.fix ? `  → ${r.fix}` : ''}`);
      setDesktop(mode);
      const d = resolveDesktop();
      if (!d.using) { console.log(`NEXUS_DESKTOP=${mode} saved, but ${d.reason}. ${d.reason.includes('not installed') ? NOT_INSTALLED : ''}`); return 1; }
      console.log(`NEXUS_DESKTOP=${mode} — new sessions get the \`desktop\` tool (nexus-desktop).${missing.length ? ` Install the missing tools above first: ${missing.length} missing.` : ''}`);
      return missing.length ? 1 : 0;
    }
    case 'install': {
      // 2026-11-13: fetch @nexus-cortex/desktop from npm (beside nexus-cortex), then offer to turn it on. Enabling stays a separate,
      // confirmed step: on macOS it means YOUR screen (typed confirmation), so it only runs at a terminal.
      if (!npmInstallGlobal([`${OPTIONAL_PACKAGES.desktop}@latest`])) { console.error(`npm could not install ${OPTIONAL_PACKAGES.desktop} (see above). If it is a permissions error: sudo npm install -g ${OPTIONAL_PACKAGES.desktop}`); return 1; }
      const args = setupArgs('desktop', tty());
      if (!args) { console.log('Installed. Turn it on in a terminal: cortex desktop enable --real'); return 0; }
      return runCortex(args);
    }
    case 'disable': { setDesktop(''); console.log('NEXUS_DESKTOP cleared — the desktop tool is off for new sessions.'); return 0; }
    default:
      console.error('usage: cortex desktop status | doctor [--json] [--dialogs] | setup-permissions | install | enable [--virtual|--real] | disable');
      return 2;
  }
}
