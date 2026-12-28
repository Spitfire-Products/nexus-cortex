/**
 * secretReminders — which expiry notices are due for the vault's secrets, and which were already shown.
 *
 * Reads the two clear-text fields of each entry (`expiresAt`, `remindDays`); no value is ever decrypted here (a due notice only checks
 * that the vault unlocks, through its own check entry: a locked vault gives no notice). What was shown is kept beside the vault in
 * `secrets-reminders.json` (owner-only): `{ NAME: { expiresAt, shown: [steps], logged?: [steps] } }` — names, dates and steps only.
 *   shown  = steps a PERSON was told (CLI / TUI line, or the server's log line in a terminal)
 *   logged = steps a background server wrote to its log: not repeated there, and still told to the person later
 *
 * Nothing here throws, and nothing is ever handed to a model: callers print the line to a terminal or a log. A process started by an
 * agent's tool (CORTEX_TOOL_PARENT_DEPTH) gets no lines at all, because its output is a tool result.
 */
import fs from 'fs';
import path from 'path';
import { openVaultNonInteractive, readVaultFile, vaultPath, type VaultFile } from './secretsVault.js';
import { expiryNoticeText, hasExpiry, reminderStepNow, type ReminderStep } from './secretExpiry.js';

export const REMINDER_STATE_FILE = 'secrets-reminders.json';
export type ReminderAudience = 'person' | 'log';
export interface SecretReminder { name: string; expiresAt: number; step: ReminderStep; covers: ReminderStep[]; text: string }
export interface ReminderRecord { expiresAt: number; shown: ReminderStep[]; logged?: ReminderStep[] }
export interface ReminderOptions { now?: number; vaultFile?: string; stateFile?: string; env?: NodeJS.ProcessEnv; audience?: ReminderAudience }

/** Beside the vault (~/.cortex by default). */
export const reminderStatePath = (vaultFile: string = vaultPath()): string => path.join(path.dirname(vaultFile), REMINDER_STATE_FILE);

const stateFileOf = (o: ReminderOptions): string => o.stateFile ?? reminderStatePath(o.vaultFile ?? vaultPath());

function readState(file: string): Record<string, ReminderRecord> {
  const out: Record<string, ReminderRecord> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, ReminderRecord>;
    for (const [name, r] of Object.entries(raw ?? {})) {
      if (r && typeof r.expiresAt === 'number' && Array.isArray(r.shown)) out[name] = { expiresAt: r.expiresAt, shown: r.shown, ...(Array.isArray(r.logged) ? { logged: r.logged } : {}) };
    }
  } catch { /* none yet, or unreadable: start over */ }
  return out;
}

function writeState(file: string, state: Record<string, ReminderRecord>): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* read-only home: the notice may show again */ }
}

/** Forget deleted secrets and secrets whose date changed (their steps start again). */
function pruneState(state: Record<string, ReminderRecord>, data: VaultFile): boolean {
  let changed = false;
  for (const name of Object.keys(state)) {
    if (data.secrets[name]?.expiresAt !== state[name]!.expiresAt) { delete state[name]; changed = true; }
  }
  return changed;
}

/** The notices that are due and not yet shown to this audience. Never throws; a missing or locked vault gives none. */
export function dueSecretReminders(opts: ReminderOptions = {}): SecretReminder[] {
  try {
    const file = opts.vaultFile ?? vaultPath();
    const data = readVaultFile(file);
    if (!data?.secrets) return [];
    const stateFile = stateFileOf(opts);
    const state = readState(stateFile);
    if (pruneState(state, data)) writeState(stateFile, state);
    const now = opts.now ?? Date.now();
    const due: SecretReminder[] = [];
    for (const name of Object.keys(data.secrets).sort()) {
      const { expiresAt, remindDays } = data.secrets[name]!;
      if (!hasExpiry(expiresAt) || typeof remindDays !== 'number' || !(remindDays > 0)) continue;
      const at = reminderStepNow(expiresAt, remindDays, now);
      if (!at) continue;
      const record = state[name];
      if (record?.shown.includes(at.step) || (opts.audience === 'log' && record?.logged?.includes(at.step))) continue;
      due.push({ name, expiresAt, ...at, text: expiryNoticeText(name, expiresAt, now) });
    }
    // Asked last: unlocking costs a key derivation (and maybe a keychain call), so only when there is something to say.
    if (!due.length || !openVaultNonInteractive(opts.env ?? process.env, file).vault) return [];
    return due;
  } catch { return []; }
}

/** Remember that these were shown (audience 'person') or written to a background log ('log'). Never throws. */
export function markSecretRemindersShown(reminders: SecretReminder[], opts: ReminderOptions = {}): void {
  try {
    if (!reminders.length) return;
    const stateFile = stateFileOf(opts);
    const state = readState(stateFile);
    const key = opts.audience === 'log' ? 'logged' : 'shown';
    for (const r of reminders) {
      const record: ReminderRecord = state[r.name]?.expiresAt === r.expiresAt ? state[r.name]! : { expiresAt: r.expiresAt, shown: [] };
      record[key] = [...new Set([...(record[key] ?? []), ...r.covers])];
      state[r.name] = record;
    }
    writeState(stateFile, state);
  } catch { /* never in the way of a start */ }
}

/** Forget what was shown for one secret (its date went with its old value: Vault.set). Writes only when there is a record; never throws. */
export function forgetSecretReminder(name: string, opts: ReminderOptions = {}): void {
  try {
    const stateFile = stateFileOf(opts);
    const state = readState(stateFile);
    if (!Object.prototype.hasOwnProperty.call(state, name)) return;
    delete state[name];
    writeState(stateFile, state);
  } catch { /* never in the way of a save */ }
}

/** Due notice lines, marked as shown. What a TUI calls once at start. [] in a process an agent's tool started. */
export function takeSecretReminderLines(opts: ReminderOptions = {}): string[] {
  try {
    if ((opts.env ?? process.env).CORTEX_TOOL_PARENT_DEPTH) return [];
    const due = dueSecretReminders(opts);
    markSecretRemindersShown(due, opts);
    return due.map((r) => r.text);
  } catch { return []; }
}

// ── the CLI ─────────────────────────────────────────────────────────────────
type ErrStream = { isTTY?: boolean; write(chunk: string): unknown };
export interface CliReminderOptions extends Omit<ReminderOptions, 'audience'> { argv: string[]; stream?: ErrStream }

/** Machine-readable, quiet and informational invocations get nothing (arguments after `--` belong to the program being run). */
const QUIET_FLAGS = ['--json', '--quiet', '-q', '--help', '-h', '--version', '-v'];

/** One line per due secret on stderr, only when stderr is a terminal. */
export function printCliSecretReminders(opts: CliReminderOptions): void {
  try {
    const stream = opts.stream ?? process.stderr;
    if (!stream.isTTY) return;
    const end = opts.argv.indexOf('--');
    if ((end < 0 ? opts.argv : opts.argv.slice(0, end)).some((a) => QUIET_FLAGS.includes(a))) return;
    for (const line of takeSecretReminderLines(opts)) stream.write(`[secrets] ${line}\n`);
  } catch { /* never in the way of a command */ }
}

/** The `cortex` bin: print after the command's own output, when the process ends. */
export function installCliSecretReminder(opts: CliReminderOptions): void {
  process.once('exit', () => printCliSecretReminders(opts));
}

// ── the server ──────────────────────────────────────────────────────────────
/**
 * The server's own log at start: one line per due secret. In a terminal a person reads it, so the step counts as shown; a background
 * server (its log in a file) only remembers that it logged it, so the person is still told by the CLI or a TUI.
 */
export function logSecretReminders(log: (line: string) => void, opts: Omit<ReminderOptions, 'audience'> & { terminal?: boolean } = {}): void {
  try {
    if ((opts.env ?? process.env).CORTEX_TOOL_PARENT_DEPTH) return;
    const audience: ReminderAudience = (opts.terminal ?? !!process.stdout.isTTY) ? 'person' : 'log';
    const due = dueSecretReminders({ ...opts, audience });
    for (const r of due) log(`[SECRETS] ${r.text}`);
    markSecretRemindersShown(due, { ...opts, audience });
  } catch { /* never in the way of a start */ }
}
