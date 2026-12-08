/** Generic `when` gate (2026-11-15) and the legacy mail-only conversion (2026-12-08): `when` works for every npm user. */
import { describe, it, expect } from 'vitest';
import { scheduleGate, scheduleGateAsync, jobGates, needsWhen, whenGateSync, whenGateAsync, type ScheduleJob } from './schedule.js';

const job = (o: Partial<ScheduleJob> = {}): ScheduleJob => ({ tag: '[t]', everyMin: 5, prompt: 'p', ...o });
const PEEK = { CORTEX_SCHEDULE_MAIL_PEEK_CMD: 'printf %s {name}' } as NodeJS.ProcessEnv;

describe('when gate', () => {
  it('fires only when the command exits 0 AND prints something', async () => {
    expect(whenGateSync('echo work')).toBe(true);
    expect(whenGateSync('true')).toBe(false);          // exit 0, silent
    expect(whenGateSync('echo x; exit 3')).toBe(false); // prints, but fails
    expect(whenGateSync('no-such-command-xyz 2>/dev/null')).toBe(false);
    expect(await whenGateAsync('echo work')).toBe(true);
    expect(await whenGateAsync('true')).toBe(false);
  });
  it('scheduleGate: a job with `when` is gated by it; plain jobs always pass', () => {
    expect(scheduleGate(job(), whenGateSync, {})).toBe(true);
    expect(scheduleGate(job({ when: 'echo yes' }), whenGateSync, {})).toBe(true);
    expect(scheduleGate(job({ when: 'true' }), whenGateSync, {})).toBe(false);
  });
  it('a legacy mailOnly job: blocked without CORTEX_SCHEDULE_MAIL_PEEK_CMD, gated by the converted command with it', async () => {
    const j = job({ mailOnly: true, mailName: 'a b' });
    expect(needsWhen(j, {})).toBe(true); expect(needsWhen(job(), {})).toBe(false); expect(needsWhen(j, { CORTEX_SCHEDULE_MAIL_PEEK_CMD: '  ' })).toBe(true);
    expect(scheduleGate(j, () => true, {})).toBe(false);                      // never fires without the template, even if a gate would pass
    expect(await scheduleGateAsync(j, async () => true, {})).toBe(false);
    expect(jobGates(j, PEEK).gates).toEqual([{ cmd: "printf %s 'a b'", timeoutMs: 90_000 }]);
    expect(scheduleGate(j, whenGateSync, PEEK)).toBe(true);                   // prints the quoted name => exit 0 + output
    expect(scheduleGate(job({ mailOnly: true }), whenGateSync, { CORTEX_SCHEDULE_MAIL_PEEK_CMD: 'printf %s {name}' })).toBe(false);   // empty name => silent
    expect(scheduleGate({ ...j, when: 'true' }, whenGateSync, PEEK)).toBe(false);   // its own `when` must pass too
  });
  it('a peek-style template (silent on "no new mail", prints otherwise) behaves like the old unread-mail test, end to end through sh', () => {
    const env = { CORTEX_SCHEDULE_MAIL_PEEK_CMD: 'out=$(echo {name}); case "$out" in ""|"no new mail"*) ;; *) echo "$out";; esac' } as NodeJS.ProcessEnv;
    expect(scheduleGate(job({ mailOnly: true, mailName: 'no new mail for x' }), whenGateSync, env)).toBe(false);
    expect(scheduleGate(job({ mailOnly: true, mailName: '[12:00Z from y] hi' }), whenGateSync, env)).toBe(true);
  });
});
