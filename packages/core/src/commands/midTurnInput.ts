/**
 * Mid-turn input policy (shared by every TUI).
 *
 * A line typed while a turn is running is either ordinary steering text (chat) or a slash command. A slash command is NEVER chat: it is
 * run now, queued until the turn ends, or refused with one visible line. The TUIs stay thin; this module is the one place that decides.
 *
 * - `classifySubmittedLine`   chat | command(name, args, known) — pure, uses the slash-command registry.
 * - `decideMidTurn`           the policy for a line typed mid-turn (run-now | queue | refuse) plus the one-line notice to show.
 * - `drainQueuedInput`        runs a list of queued lines in order once the turn has ended: commands go to `runCommand`, chat to `sendChat`.
 *
 * @module commands/midTurnInput
 */

import { SlashCommandParser } from './SlashCommandParser.js';
import { slashCommandRegistry, type SlashCommandRegistry } from './SlashCommandRegistry.js';

/** What to do with a known/unknown slash command typed while a turn is running. */
export type MidTurnPolicy = 'run-now' | 'queue' | 'refuse';

export type SubmittedLine =
  | { kind: 'chat'; text: string }
  | {
      kind: 'command';
      /** Lower-cased first word after the slash as typed ('' for a bare "/"). */
      name: string;
      /** Registry name the typed word resolves to (alias-resolved), or the typed word when unknown. */
      canonical: string;
      /** Everything after the command word, split like the idle parser does. */
      args: string[];
      /** True when the registry (or a TUI-handled alias) knows the command. */
      known: boolean;
      /** The trimmed line as typed. */
      raw: string;
    };

/** Words the TUIs handle that the registry does not list, mapped to the name they behave as. */
const TUI_HANDLED_ALIASES: Record<string, string> = {
  '?': 'help',
  q: 'exit',
  sysmsg: 'system-message',
  thinking: 'thinking',
};

/**
 * Per-command mid-turn policy, keyed by canonical name. Anything not listed is `queue`: it runs through the normal idle path as soon as
 * the turn ends. Only pure display commands that touch neither the running turn nor stdin are `run-now`; a bare "/" (command palette) needs
 * the terminal and cannot be queued meaningfully, so it is refused.
 */
export const MID_TURN_POLICY: Readonly<Record<string, MidTurnPolicy>> = {
  help: 'run-now',
  about: 'run-now',
  // Only flips whether thinking text is shown (Tab does the same mid-turn); it never touches the request.
  thinking: 'run-now',
  '': 'refuse',
};

/**
 * Classify a submitted line. A line whose first non-space character is "/" is always a command (known or not) — the idle paths of every
 * TUI treat it that way (an unknown one prints an error and is not sent to the model).
 */
export function classifySubmittedLine(line: string, registry: SlashCommandRegistry = slashCommandRegistry): SubmittedLine {
  const raw = line.trim();
  if (!raw.startsWith('/')) return { kind: 'chat', text: line };
  const parsed = SlashCommandParser.parse(raw);
  const name = parsed.command;
  const fromRegistry = name ? registry.getCommand(name) : undefined;
  const alias = name ? TUI_HANDLED_ALIASES[name] : undefined;
  const known = Boolean(fromRegistry) || alias !== undefined;
  const canonical = fromRegistry?.name ?? alias ?? name;
  const args = [...(parsed.subcommand ? [parsed.subcommand] : []), ...parsed.args];
  return { kind: 'command', name, canonical, args, known, raw };
}

/**
 * The one-line hint a TUI shows under the mid-turn composer. Built from MID_TURN_POLICY, so it names exactly the commands that run at
 * once and cannot drift from what the policy does.
 */
export function midTurnHint(policy: Readonly<Record<string, MidTurnPolicy>> = MID_TURN_POLICY): string {
  const now = Object.entries(policy).filter(([name, p]) => p === 'run-now' && name).map(([name]) => `/${name}`);
  const nowText = now.length ? `${now.join(' ')} run now, other /commands wait` : '/commands wait';
  return `Type next message (queues) \u00b7 ${nowText}`;
}

/** Window in which a second Ctrl+C exits (both TUIs). */
export const CTRL_C_EXIT_WINDOW_MS = 1000;

/**
 * What Ctrl+C does at an IDLE prompt (no turn running). One rule for every TUI:
 * - the line holds text, first press -> `clear` (the text goes, the TUI stays);
 * - the line is empty -> `exit`;
 * - a second press within CTRL_C_EXIT_WINDOW_MS of a press that cleared text -> `exit`.
 * Mid-turn Ctrl+C is a different path (it interrupts only the turn).
 */
export function decideIdleCtrlC(hasText: boolean, lastCtrlCMs: number, nowMs: number): 'clear' | 'exit' {
  if (!hasText) return 'exit';
  if (lastCtrlCMs > 0 && nowMs - lastCtrlCMs < CTRL_C_EXIT_WINDOW_MS) return 'exit';
  return 'clear';
}

export interface MidTurnOptions {
  /** True when the TUI can run a display command while a turn streams. When false, `run-now` degrades to `queue`. */
  supportsRunNow?: boolean;
  registry?: SlashCommandRegistry;
}

export type MidTurnDecision =
  | { action: 'chat' }
  | { action: MidTurnPolicy; command: Extract<SubmittedLine, { kind: 'command' }>; notice: string };

/** Printable, bounded form of a typed command for a notice line. */
function displayLine(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean;
}

/**
 * Decide what a line typed while a turn is running does. `chat` means "unchanged: the TUI's ordinary steering/queue path". Anything else is
 * a command and carries the single notice line to show (none is needed for an executed `run-now`, but one is still provided).
 */
export function decideMidTurn(line: string, options: MidTurnOptions = {}): MidTurnDecision {
  const classified = classifySubmittedLine(line, options.registry);
  if (classified.kind === 'chat') return { action: 'chat' };
  const shown = displayLine(classified.raw);
  let policy: MidTurnPolicy = MID_TURN_POLICY[classified.canonical] ?? 'queue';
  if (policy === 'run-now' && options.supportsRunNow !== true) policy = 'queue';
  if (policy === 'refuse') {
    return { action: 'refuse', command: classified, notice: `not run: ${shown} — it needs the terminal; type it again when this turn ends` };
  }
  if (policy === 'run-now') {
    return { action: 'run-now', command: classified, notice: `running now: ${shown}` };
  }
  const switchesSession = classified.canonical === 'resume' || classified.canonical === 'continue';
  const notice = classified.known
    ? `queued: ${shown} — runs when this turn ends${switchesSession ? '; this window stays in the CURRENT session until then' : ''} (Ctrl+C interrupts now)`
    : `queued: ${shown} — not a known command, reported when this turn ends (Ctrl+C interrupts now)`;
  return { action: 'queue', command: classified, notice };
}

export interface DrainHandlers {
  /** Send ordinary text to the model (the existing chat path). */
  sendChat: (text: string) => Promise<void> | void;
  /** Run a slash command through the TUI's idle command path. */
  runCommand: (line: string, command: Extract<SubmittedLine, { kind: 'command' }>) => Promise<void> | void;
  registry?: SlashCommandRegistry;
}

/**
 * Run queued lines in the order they were typed, after the turn that was running has ended. A command line never reaches `sendChat`.
 */
export async function drainQueuedInput(queued: readonly string[], handlers: DrainHandlers): Promise<void> {
  for (const line of queued) {
    const classified = classifySubmittedLine(line, handlers.registry);
    if (classified.kind === 'command') await handlers.runCommand(classified.raw, classified);
    else await handlers.sendChat(line);
  }
}
