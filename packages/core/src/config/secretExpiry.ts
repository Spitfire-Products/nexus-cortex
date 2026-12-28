/**
 * Secret expiry: the date math and the words (pure: no file, no vault, no environment).
 *
 * Copied from the Nexus Terminal SPA (nexus-terminal/services/secrets/expiry.ts) so both SECRETS surfaces count days and
 * say them the same way; the two trees do not import each other. One sentence differs on purpose: PAST_DATE_WARNING, because the
 * harness still loads an expired secret (the SPA stops handing it to tools).
 *
 * An expiry is a CALENDAR DATE in the user's time zone, stored as `expiresAt` (Unix milliseconds) at the END of that day
 * (23:59:59.999) where the person entered it. A local end-of-day always falls on a quarter-hour boundary, so the date that was
 * entered can be read back from the number even on a machine in another time zone (writers between UTC-10 and UTC+13:45).
 */

export const REMINDER_DAY_CHOICES = [30, 14, 7, 3, 1] as const;
export const DEFAULT_REMINDER_DAYS = 14;

export const UNREADABLE_DATE_MESSAGE =
  'That date cannot be read. Enter it as a calendar date, or leave it empty for never.';
/** The same refusal for a command line, where an empty field is not a way to say never. */
export const UNREADABLE_DATE_OPTION_MESSAGE = 'That date cannot be read. Give it as YYYY-MM-DD, or never.';
export const PAST_DATE_WARNING =
  'That date has passed. The secret counts as expired; the harness still loads it.';
export const REMINDER_NEEDS_EXPIRY_MESSAGE = 'A reminder needs an expiry date. Give --expires <YYYY-MM-DD> as well.';
export const REMINDER_CHOICE_MESSAGE = `Reminder days must be one of ${REMINDER_DAY_CHOICES.join(', ')} (or off).`;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const QUARTER_HOUR_MS = 900_000;

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

const localDateString = (ms: number): string => {
  const d = new Date(ms);
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** Days since 1970-01-01 of a YYYY-MM-DD date (no time zone, so no daylight-saving drift). */
const dayNumber = (date: string): number => {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y!, m! - 1, d!) / DAY_MS;
};

/** The last millisecond of a calendar day in the current time zone. `month` is 1-12. */
export function endOfLocalDay(year: number, month: number, day: number): number {
  const t = new Date(2000, 0, 1, 23, 59, 59, 999);
  t.setFullYear(year, month - 1, day);
  return t.getTime();
}

/**
 * Read the text of the date field.
 * Returns the number to store, `null` for an empty field (never), or `'unreadable'`.
 */
export function parseExpiryDate(text: string): number | null | 'unreadable' {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return 'unreadable';
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(year, month - 1, day));
  if (year < 1970 || check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return 'unreadable';
  }
  return endOfLocalDay(year, month, day);
}

const isEndOfSomeDay = (expiresAt: number) => (expiresAt + 1) % QUARTER_HOUR_MS === 0;

/** The calendar date (YYYY-MM-DD) an `expiresAt` number stands for. */
export function expiryDateString(expiresAt: number): string {
  const local = localDateString(expiresAt);
  const [y, m, d] = local.split('-').map(Number);
  if (endOfLocalDay(y!, m!, d!) === expiresAt || !isEndOfSomeDay(expiresAt)) return local;
  // Written in another time zone: recover that zone's offset from the UTC time of day.
  let offset = (DAY_MS - ((expiresAt + 1) % DAY_MS)) % DAY_MS;
  if (offset >= 14 * HOUR_MS) offset -= DAY_MS;
  return new Date(expiresAt + offset).toISOString().slice(0, 10);
}

/** Whole calendar days from today (local midnight) to the expiry date. Negative once the date is behind us. */
export function daysUntil(expiresAt: number, now: number): number {
  return dayNumber(expiryDateString(expiresAt)) - dayNumber(localDateString(now));
}

/** True when this `expiresAt` is behind us. 0 / undefined never expires. */
export function isExpired(expiresAt: number | undefined, now: number): boolean {
  if (!expiresAt) return false;
  return isEndOfSomeDay(expiresAt) ? daysUntil(expiresAt, now) < 0 : expiresAt < now;
}

/** "expires in n days" / "expires today" / "expired n days ago". */
export function expiryLabel(expiresAt: number, now: number): string {
  const days = daysUntil(expiresAt, now);
  if (days < 0) return `expired ${-days} ${days === -1 ? 'day' : 'days'} ago`;
  if (isExpired(expiresAt, now)) return 'expired today';
  if (days === 0) return 'expires today';
  return `expires in ${days} ${days === 1 ? 'day' : 'days'}`;
}

/** The notice sentence. Takes a name and a date, and nothing else about the secret. */
export function expiryNoticeText(name: string, expiresAt: number, now: number): string {
  return `${name} ${expiryLabel(expiresAt, now)} (${expiryDateString(expiresAt)}).`;
}

// ── harness additions (list text, the field rules shared by `cortex secrets` and /secrets, the reminder steps) ─────────────────

/** A stored number that can be read as a date (a hand-edited file may hold anything; 0 / absent = never). */
export const hasExpiry = (expiresAt: unknown): expiresAt is number =>
  typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt < 8.64e15;

/** What a list row adds for a secret with an expiry: "2027-01-10, expires in 14 days (reminder 14 d)". '' without one. */
export function expiryListText(expiresAt: unknown, remindDays: unknown, now: number): string {
  if (!hasExpiry(expiresAt)) return '';
  return `${expiryDateString(expiresAt)}, ${expiryLabel(expiresAt, now)}${typeof remindDays === 'number' ? ` (reminder ${remindDays} d)` : ''}`;
}

export interface ExpiryFields { expiresAt?: number; remindDays?: number }
export type ExpiryPlan =
  | { ok: true; expiresAt: number | null; remindDays: number | null; warning?: string }
  | { ok: false; error: string };

/**
 * What the two fields become. `expires` = a date, '' or 'never'; `remind` = days or 'off'. A field left out keeps what is stored, and a
 * date equal to the stored one keeps the stored NUMBER (it may have been written in another time zone). No expiry = no reminder.
 */
export function planExpiryChange(current: ExpiryFields, input: { expires?: string; remind?: string | number }, now: number = Date.now()): ExpiryPlan {
  const stored = hasExpiry(current.expiresAt) ? current.expiresAt : null;
  let expiresAt = stored;
  if (input.expires !== undefined) {
    const text = input.expires.trim();
    const parsed = text.toLowerCase() === 'never' ? null : parseExpiryDate(text);
    if (parsed === 'unreadable') return { ok: false, error: UNREADABLE_DATE_MESSAGE };
    expiresAt = parsed !== null && stored !== null && expiryDateString(stored) === text ? stored : parsed;
  }
  let remindDays = expiresAt !== null && typeof current.remindDays === 'number' ? current.remindDays : null;
  if (input.remind !== undefined) {
    const text = String(input.remind).trim().toLowerCase();
    if (text === 'off') remindDays = null;
    else {
      const days = REMINDER_DAY_CHOICES.find((d) => String(d) === text);
      if (days === undefined) return { ok: false, error: REMINDER_CHOICE_MESSAGE };
      if (expiresAt === null) return { ok: false, error: REMINDER_NEEDS_EXPIRY_MESSAGE };
      remindDays = days;
    }
  }
  const past = input.expires !== undefined && expiresAt !== null && isExpired(expiresAt, now);
  return { ok: true, expiresAt, remindDays, ...(past ? { warning: PAST_DATE_WARNING } : {}) };
}

/** One reminder step: "within n days", or 'expired'. */
export type ReminderStep = number | 'expired';

/** Every step of a reminder set N days ahead: N, then 7, 3, 1 (those below N), then 'expired'. */
export function reminderSteps(remindDays: number): ReminderStep[] {
  return [remindDays, ...[7, 3, 1].filter((s) => s < remindDays), 'expired'];
}

/**
 * The step that applies now (null = not within the reminder yet) and the steps it covers: itself and every earlier one, so a machine
 * first started two days before the date gives ONE notice and the 14 and 7 day ones never follow it.
 */
export function reminderStepNow(expiresAt: number, remindDays: number, now: number): { step: ReminderStep; covers: ReminderStep[] } | null {
  const steps = reminderSteps(remindDays);
  if (isExpired(expiresAt, now)) return { step: 'expired', covers: steps };
  const days = daysUntil(expiresAt, now);
  let index = -1;
  for (let i = 0; i < steps.length - 1; i++) if (days <= (steps[i] as number)) index = i;
  return index < 0 ? null : { step: steps[index]!, covers: steps.slice(0, index + 1) };
}

/** The answer of a save that removed the date of the old value: the name, the old date and the reminder days asked for, nothing about either value. */
export function expiryRemovedText(name: string, expiresAt: number, reminderNotStored?: number): string {
  const removed = `stored ${name}: the old expiry date ${expiryDateString(expiresAt)} was removed with the new value`;
  const command = `cortex secrets expire ${name} <YYYY-MM-DD>`;
  return reminderNotStored === undefined ? `${removed} (set one: ${command})`
    : `${removed}, and the reminder was not stored because it needs a date (${command} --remind ${reminderNotStored})`;
}
