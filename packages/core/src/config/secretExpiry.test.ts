/**
 * secretExpiry — the date rules copied from the SPA (nexus-terminal/services/secrets/expiry.ts), the field rules shared by
 * `cortex secrets` and /secrets, and the reminder steps. Pure functions only. The clock is always passed in.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  parseExpiryDate, endOfLocalDay, expiryDateString, daysUntil, isExpired, expiryLabel, expiryNoticeText, expiryListText,
  planExpiryChange, reminderSteps, reminderStepNow, hasExpiry, REMINDER_DAY_CHOICES, DEFAULT_REMINDER_DAYS,
  UNREADABLE_DATE_MESSAGE, PAST_DATE_WARNING, REMINDER_NEEDS_EXPIRY_MESSAGE, REMINDER_CHOICE_MESSAGE,
} from './secretExpiry.js';

// A zone WITH daylight saving, so "both sides of a change" is real (tests run in forked processes, where assigning TZ takes effect).
let savedTz: string | undefined;
beforeAll(() => { savedTz = process.env.TZ; process.env.TZ = 'America/Los_Angeles'; });
afterAll(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz; });

const at = (y: number, m: number, d: number, h = 12, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime();
const end = (y: number, m: number, d: number) => endOfLocalDay(y, m, d);

describe('parseExpiryDate', () => {
  it('a date is the END of that local day', () => {
    expect(parseExpiryDate('2027-12-27')).toBe(at(2027, 12, 27, 23, 59, 59) + 999);
    expect(expiryDateString(parseExpiryDate(' 2027-12-27 ') as number)).toBe('2027-12-27');
  });
  it('empty is never', () => { expect(parseExpiryDate('')).toBeNull(); expect(parseExpiryDate('   ')).toBeNull(); });
  it.each(['tomorrow', '2027-13-01', '2027-02-29', '2027-04-31', '27-04-01', '2027/04/01', '1969-12-31', '2027-4-1', '2027-04-01T00:00'])('%s is unreadable', (text) => {
    expect(parseExpiryDate(text)).toBe('unreadable');
  });
  it('a leap day is readable in a leap year', () => { expect(expiryDateString(parseExpiryDate('2028-02-29') as number)).toBe('2028-02-29'); });
});

describe('days are the user\'s calendar days (30 generated dates: month end, leap day, both daylight-saving changes)', () => {
  // ten days around each of: the leap day + month end, the spring change (2028-03-12), the autumn change (2028-11-05)
  const starts: Array<[number, number, number]> = [[2028, 2, 24], [2028, 3, 8], [2028, 11, 1]];
  const dates = starts.flatMap(([y, m, d]) => Array.from({ length: 10 }, (_, i) => new Date(y, m - 1, d + i, 12)));

  it('the zone really changes its offset inside these dates', () => {
    expect(new Date(2028, 2, 11).getTimezoneOffset()).not.toBe(new Date(2028, 2, 13).getTimezoneOffset());
    expect(new Date(2028, 10, 4).getTimezoneOffset()).not.toBe(new Date(2028, 10, 6).getTimezoneOffset());
    expect(dates).toHaveLength(30);
    expect(dates.some((x) => x.getMonth() === 1 && x.getDate() === 29)).toBe(true);
  });

  it.each(dates.map((d) => [d.getFullYear(), d.getMonth() + 1, d.getDate()] as const))('%i-%i-%i: n counted from local midnight', (y, m, d) => {
    const expiresAt = end(y, m, d);
    const text = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    expect(parseExpiryDate(text)).toBe(expiresAt);
    expect(expiryDateString(expiresAt)).toBe(text);
    for (const n of [0, 1, 7, 14, 30]) {
      for (const now of [new Date(y, m - 1, d - n, 0, 0, 1).getTime(), new Date(y, m - 1, d - n, 23, 59, 58).getTime()]) {
        expect(daysUntil(expiresAt, now)).toBe(n);
        expect(isExpired(expiresAt, now)).toBe(false);
      }
    }
    expect(isExpired(expiresAt, new Date(y, m - 1, d + 1, 0, 0, 1).getTime())).toBe(true);
    expect(daysUntil(expiresAt, new Date(y, m - 1, d + 3, 0, 0, 1).getTime())).toBe(-3);
  });
});

describe('labels and notices', () => {
  const exp = () => end(2027, 3, 10);
  it('the SPA sentences', () => {
    expect(expiryLabel(exp(), at(2027, 2, 24))).toBe('expires in 14 days');
    expect(expiryLabel(exp(), at(2027, 3, 9))).toBe('expires in 1 day');
    expect(expiryLabel(exp(), at(2027, 3, 10))).toBe('expires today');
    expect(expiryLabel(exp(), at(2027, 3, 11))).toBe('expired 1 day ago');
    expect(expiryLabel(exp(), at(2027, 3, 15))).toBe('expired 5 days ago');
    expect(expiryNoticeText('ZZ_TEST_KEY', exp(), at(2027, 2, 24))).toBe('ZZ_TEST_KEY expires in 14 days (2027-03-10).');
    expect(expiryListText(exp(), 14, at(2027, 2, 24))).toBe('2027-03-10, expires in 14 days (reminder 14 d)');
    expect(expiryListText(exp(), undefined, at(2027, 2, 24))).toBe('2027-03-10, expires in 14 days');
    expect(expiryListText(undefined, 14, at(2027, 2, 24))).toBe('');
  });
  it('a number that is not a date is never', () => {
    for (const bad of [0, -1, NaN, Infinity, 1e20, '2027-01-01', null, undefined]) expect(hasExpiry(bad)).toBe(false);
  });
});

describe('planExpiryChange (the field rules)', () => {
  const now = at(2027, 1, 15);
  const exp = () => end(2027, 3, 10);
  it('choices and default', () => { expect([...REMINDER_DAY_CHOICES]).toEqual([30, 14, 7, 3, 1]); expect(DEFAULT_REMINDER_DAYS).toBe(14); });
  it('a new date, with and without a reminder; off by default', () => {
    expect(planExpiryChange({}, { expires: '2027-03-10' }, now)).toEqual({ ok: true, expiresAt: exp(), remindDays: null });
    expect(planExpiryChange({}, { expires: '2027-03-10', remind: '14' }, now)).toEqual({ ok: true, expiresAt: exp(), remindDays: 14 });
    expect(planExpiryChange({}, { expires: '2027-03-10', remind: 7 }, now)).toEqual({ ok: true, expiresAt: exp(), remindDays: 7 });
  });
  it('left out = kept; never removes both', () => {
    const cur = { expiresAt: exp(), remindDays: 30 };
    expect(planExpiryChange(cur, {}, now)).toEqual({ ok: true, expiresAt: exp(), remindDays: 30 });
    expect(planExpiryChange(cur, { remind: 'off' }, now)).toEqual({ ok: true, expiresAt: exp(), remindDays: null });
    expect(planExpiryChange(cur, { expires: '2027-04-01' }, now)).toEqual({ ok: true, expiresAt: end(2027, 4, 1), remindDays: 30 });
    for (const expires of ['never', 'NEVER', '']) expect(planExpiryChange(cur, { expires }, now)).toEqual({ ok: true, expiresAt: null, remindDays: null });
  });
  it('the same date keeps the stored number (written in another time zone)', () => {
    const tokyo = Date.parse('2027-03-10T23:59:59.999+09:00');
    expect(expiryDateString(tokyo)).toBe('2027-03-10');
    expect(planExpiryChange({ expiresAt: tokyo }, { expires: '2027-03-10' }, now)).toEqual({ ok: true, expiresAt: tokyo, remindDays: null });
  });
  it('refusals', () => {
    expect(planExpiryChange({}, { expires: 'soon' }, now)).toEqual({ ok: false, error: UNREADABLE_DATE_MESSAGE });
    expect(planExpiryChange({}, { remind: '14' }, now)).toEqual({ ok: false, error: REMINDER_NEEDS_EXPIRY_MESSAGE });
    expect(planExpiryChange({ expiresAt: exp() }, { expires: 'never', remind: '14' }, now)).toEqual({ ok: false, error: REMINDER_NEEDS_EXPIRY_MESSAGE });
    for (const remind of ['10', '0', '-7', '14d', '', '1e1']) expect(planExpiryChange({ expiresAt: exp() }, { remind }, now)).toEqual({ ok: false, error: REMINDER_CHOICE_MESSAGE });
    expect(REMINDER_CHOICE_MESSAGE).toContain('30, 14, 7, 3, 1');
  });
  it('a past date is accepted with the warning', () => {
    expect(planExpiryChange({}, { expires: '2027-01-14' }, now)).toEqual({ ok: true, expiresAt: end(2027, 1, 14), remindDays: null, warning: PAST_DATE_WARNING });
    expect(planExpiryChange({}, { expires: '2027-01-15' }, now)).not.toHaveProperty('warning');   // today is not past
  });
});

describe('reminder steps', () => {
  it('N, then 7, 3, 1 below N, then expired', () => {
    expect(reminderSteps(30)).toEqual([30, 7, 3, 1, 'expired']);
    expect(reminderSteps(14)).toEqual([14, 7, 3, 1, 'expired']);
    expect(reminderSteps(7)).toEqual([7, 3, 1, 'expired']);
    expect(reminderSteps(3)).toEqual([3, 1, 'expired']);
    expect(reminderSteps(1)).toEqual([1, 'expired']);
  });
  it('which step applies, and what it covers', () => {
    const exp = end(2027, 3, 20);
    const step = (day: number) => reminderStepNow(exp, 14, at(2027, 3, day));
    expect(step(5)).toBeNull();
    expect(step(6)).toEqual({ step: 14, covers: [14] });
    expect(step(13)).toEqual({ step: 7, covers: [14, 7] });
    expect(step(19)).toEqual({ step: 1, covers: [14, 7, 3, 1] });
    expect(step(20)).toEqual({ step: 1, covers: [14, 7, 3, 1] });
    expect(step(21)).toEqual({ step: 'expired', covers: [14, 7, 3, 1, 'expired'] });
  });
});
