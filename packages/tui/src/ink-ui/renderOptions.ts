/**
 * Ink render options for the TUIs (R265 TUI-STREAM-FLICKER, 2026-10-19).
 *
 * Ink's default writer erases and rewrites the WHOLE dynamic region on every frame (up to
 * 30 fps) — on a streaming turn that is the flicker; incrementalRendering rewrites only the
 * lines that changed. Levers (core SettingsSchema): CORTEX_TUI_INCREMENTAL_RENDER (unset = on for a verified Ink version only, 'false' =
 * legacy, 'true' = force), CORTEX_TUI_MAX_FPS (default 20; 0 = unthrottled). Read from process.env after
 * bootstrapEnv so the .env chain applies.
 */
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Ink versions whose incremental renderer was checked against this app's frames (a dynamic region that ends with a newline, printed
 * under <Static> output). Ink 6.8.0's incremental renderer starts every changed-lines rewrite one row too low when the previous frame ended
 * with a newline (`cursorUp(previousVisible - 1)` from the row below the frame): the spinner row, the typed text and the composer frames
 * stack instead of being redrawn in place. A package install resolves `ink@^6.5.0` to the newest 6.x, so the renderer cannot be assumed.
 */
const INCREMENTAL_SAFE_INK = /^6\.5\./;

/** True when this Ink's changed-lines-only renderer is known to redraw the live region in place. Unknown or newer versions: false. */
export function incrementalRenderingSafe(inkVersion: string | undefined): boolean {
  return typeof inkVersion === 'string' && INCREMENTAL_SAFE_INK.test(inkVersion);
}

/** The version of the Ink package this process loads (undefined when it cannot be read). */
export function installedInkVersion(): string | undefined {
  try {
    let dir = dirname(createRequire(import.meta.url).resolve('ink'));
    for (let i = 0; i < 6; i++) {
      const file = join(dir, 'package.json');
      if (existsSync(file)) {
        const pkg = JSON.parse(readFileSync(file, 'utf8')) as { name?: string; version?: string };
        if (pkg.name === 'ink') return pkg.version;
      }
      dir = dirname(dir);
    }
  } catch { /* unreadable: treated as unknown */ }
  return undefined;
}

export interface TuiRenderOptions {
  incrementalRendering: boolean;
  maxFps: number;
  /** false: Ink does not exit on Ctrl+C by itself; the app decides (mid-turn the first press interrupts the turn, idle / a second press exits). */
  exitOnCtrlC: boolean;
}

export function tuiRenderOptions(env: NodeJS.ProcessEnv = process.env, inkVersion: string | undefined = installedInkVersion()): TuiRenderOptions {
  const inc = (env.CORTEX_TUI_INCREMENTAL_RENDER ?? '').trim().toLowerCase();
  // Unset: on only for an Ink version known to redraw in place. An explicit value ('true' / 'false') is the operator's choice.
  const incrementalDefault = incrementalRenderingSafe(inkVersion);
  const fpsRaw = Number((env.CORTEX_TUI_MAX_FPS ?? '').trim());
  return {
    exitOnCtrlC: false,
    incrementalRendering: inc === '' ? incrementalDefault : !(inc === 'false' || inc === '0' || inc === 'off'),
    maxFps: Number.isFinite(fpsRaw) && (env.CORTEX_TUI_MAX_FPS ?? '').trim() !== '' ? Math.max(0, Math.floor(fpsRaw)) : 20,
  };
}

/**
 * Lines the live streaming turn may occupy: rows − reserve − siblings (R265). 0 reserve = no cap (Infinity).
 * `siblingRows` = the height of everything else in Ink's dynamic region right now (approval dialog, sub-agent
 * panel): Ink clears the WHOLE terminal and rewrites the full history on every frame once the dynamic region
 * reaches `rows` (ink.js `lastOutputHeight >= stdout.rows` → clearTerminal), so the sum must stay below it.
 */
export function streamViewportBudget(rows: number | undefined, env: NodeJS.ProcessEnv = process.env, siblingRows = 0): number {
  const raw = (env.CORTEX_TUI_STREAM_VIEWPORT_RESERVE ?? '').trim();
  const reserve = raw === '' ? 12 : Math.max(0, Math.floor(Number(raw)) || 0);
  if (reserve === 0) return Number.POSITIVE_INFINITY;
  return Math.max(4, (rows && rows > 0 ? rows : 24) - reserve - Math.max(0, Math.floor(siblingRows)));
}
