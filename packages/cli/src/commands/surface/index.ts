/**
 * `cortex librarian|ontology status | enable | disable | install` — the optional library/data surfaces (operator 2026-12-10), on the desktop pattern.
 * `cortex librarian add|remove|refresh|scope|documents …` passes through to the `nexus-librarian` binary (set up a library from a directory; the logic lives in the optional package).
 * Thin wrapper: the switch (NEXUS_LIBRARIAN / NEXUS_ONTOLOGY = on) is persisted to the user's env file exactly like `cortex desktop enable`; what the
 * status says comes from core (surfaceStatusLines). The tools live in the optional, separately licensed @nexus-cortex/librarian / @nexus-cortex/ontology
 * packages (AGPL-3.0-only OR commercial); core never imports them, `install` fetches them from npm beside nexus-cortex (the prefix core resolves from).
 */
import path from 'path';
import { SettingsLoader, getGlobalConfigDir, SURFACE_SPECS, resolveSurface, surfaceStatusLines, runSurfaceSetup, isSurfaceSetupVerb, forgetLibraryDir, libraryStatePath, type SurfaceKind } from '@nexus-cortex/core';
import { npmInstallGlobal } from '../../lifecycle/optionalPackages.js';

function setSwitch(kind: SurfaceKind, value: 'on' | 'auto' | ''): void {
  const key = SURFACE_SPECS[kind].envKey;
  new SettingsLoader(getGlobalConfigDir()).setMultiple({ [key]: value } as never);
  process.env[key] = value;
}

/** `cortex librarian add|remove|refresh|scope|documents …` / `cortex ontology detect|connect|approve|remove|sources …`: a pass-through to the optional package's binary (the setup logic lives there). Prints what it printed; returns its exit code. */
export async function runSurfaceSetupVerb(kind: SurfaceKind, verb: string, args: string[], opts: { json?: boolean } = {}): Promise<number> {
  const r = await runSurfaceSetup(kind, verb, [...args, ...(opts.json && !args.includes('--json') ? ['--json'] : [])]);
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  if (!r.stdout && !r.stderr && r.text) (r.ok ? console.log : console.error)(r.text);
  return r.exitCode;
}
/** Kept for callers of the librarian-named entry point. */
export const runLibrarianSetupVerb = (verb: string, args: string[], opts: { json?: boolean } = {}): Promise<number> => runSurfaceSetupVerb('librarian', verb, args, opts);

export async function runSurface(kind: SurfaceKind, action: string | undefined, opts: { json?: boolean; auto?: boolean } = {}, rest: string[] = []): Promise<number> {
  if (action && isSurfaceSetupVerb(kind, action)) return runSurfaceSetupVerb(kind, action, rest, opts);
  const spec = SURFACE_SPECS[kind];
  switch (action ?? 'status') {
    case 'list': {   // the obvious verb: the librarian's libraries / the ontology's sources
      if (kind === 'ontology') return runSurfaceSetupVerb(kind, 'sources', rest, opts);
      if (opts.json) { console.log(JSON.stringify(resolveSurface(kind))); return 0; }
      for (const l of await surfaceStatusLines(kind)) console.log(l);
      return 0;
    }
    case 'status': {
      if (opts.json) { console.log(JSON.stringify(resolveSurface(kind))); return 0; }
      for (const l of await surfaceStatusLines(kind)) console.log(l);
      return 0;
    }
    case 'enable': {
      if ((opts.auto || rest.includes('--auto')) && kind !== 'librarian') { console.error(`--auto applies to the librarian only: cortex librarian enable --auto`); return 2; }
      const value = opts.auto ? 'auto' : 'on';
      setSwitch(kind, value);
      const r = resolveSurface(kind);
      if (!r.using) { console.log(`${spec.envKey}=${value} saved, but ${r.reason}.`); return 1; }
      console.log(`${spec.envKey}=${value} — new sessions get ${spec.tools.join(', ')} (${spec.server}), connected in-process. A session that is already running does NOT have them: restart cortex or start a new session.`);
      console.log(`Use: ${spec.use} To set it up: ${kind === 'librarian' ? 'cortex librarian add <folder>' : 'cortex ontology connect --sqlite <file> | --stdb <database>'}, or ask the agent (${spec.setupTools.join(', ')}: each asks you first; your own terminal commands do not ask).`);
      if (value === 'auto') console.log('Automatic project library: in a terminal session, a folder with enough documents gets a searchable library built in the background (docs only, nothing written in the folder; one line tells you). Sub-agents and headless runs never build or change one. Undo for a folder: cortex librarian remove <id>; let it try again: cortex librarian forget <dir>.');
      return 0;
    }
    case 'forget': {
      if (kind !== 'librarian') { console.error('usage: cortex ontology status | install | enable | disable | detect | connect | approve | remove | sources | certify | uncertify | proposals | review | learn | replay'); return 2; }
      const dir = path.resolve(rest[0] ?? process.cwd());
      const cleared = forgetLibraryDir(dir);
      console.log(cleared ? `Forgot what automatic mode remembered for ${dir} (${libraryStatePath()}); a later session may try again.` : `Nothing was remembered for ${dir}.`);
      return 0;
    }
    case 'disable': { setSwitch(kind, ''); console.log(`${spec.envKey} cleared — the ${kind} tools are off for new sessions.`); return 0; }
    case 'install': {
      if (!npmInstallGlobal([`${spec.packageName}@latest`])) { console.error(`npm could not install ${spec.packageName} (see above). If it is a permissions error: sudo npm install -g ${spec.packageName}`); return 1; }
      console.log(`Installed ${spec.packageName}. Turn it on for the agent with: cortex ${kind} enable${kind === 'ontology' ? '  (it also needs a data source: cortex ontology connect --sqlite <file> | --stdb <database>, or ask the agent to)' : '  (point it at a folder with `cortex librarian add <dir>`, or ask the agent to — see the package README)'}`);
      return 0;
    }
    default:
      console.error(`usage: cortex ${kind} status | list | install | enable${kind === 'librarian' ? ' [--auto]' : ''} | disable${kind === 'librarian' ? ' | forget [dir] | add <dir> | remove <id> | refresh [id] | scope | documents [id]' : ' | detect [dir] | connect --sqlite <file>|--stdb <database> | approve <name> | remove <name> | sources | certify <source> <kind>.<id> | uncertify <source> <kind>.<id> | proposals <source> | review <source> <id> --accept|--reject | learn <source> | replay <source> <line|id|last>'}`);
      return 2;
  }
}
