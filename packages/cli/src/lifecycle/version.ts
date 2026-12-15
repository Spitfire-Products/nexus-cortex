/**
 * The installed nexus-cortex version — ONE lookup for `cortex --version`'s twin in TypeScript (bin/cortex.js reads the same file), the update
 * check and both TUIs (boot banner + /about). Reads this package's own package.json relative to the compiled file, so it works in an installed
 * copy and in the dev repo alike; never throws.
 */
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

/** Version of the package this file ships in (lockstep with the nexus-cortex meta package), or null when it cannot be read. */
export function getCurrentVersion(from: string = dirname(fileURLToPath(import.meta.url))): string | null {
  try {
    const v = JSON.parse(readFileSync(join(from, '..', '..', 'package.json'), 'utf8')).version;
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

/** "nexus-cortex 4.141.37", or '' when the version is unknown (a banner then shows nothing rather than a placeholder). */
export function versionLabel(version: string | null = getCurrentVersion()): string {
  return version ? `nexus-cortex ${version}` : '';
}
