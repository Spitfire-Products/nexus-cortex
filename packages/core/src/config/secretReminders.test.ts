/**
 * The vault's two date fields and the expiry reminders. Every vault, key and state file lives in a fresh temp folder passed as an
 * explicit path (CORTEX_HOME points there too, so no default path can reach a real ~/.cortex). Invented names and values only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { createVault, Vault, readVaultFile, writeVaultFile, deriveKey, encryptValue, loadVaultIntoEnv, _resetVaultSessionForTests } from './secretsVault.js';
import { endOfLocalDay, expiryListText } from './secretExpiry.js';
import {
  dueSecretReminders, markSecretRemindersShown, takeSecretReminderLines, printCliSecretReminders, logSecretReminders,
  reminderStatePath, REMINDER_STATE_FILE,
} from './secretReminders.js';

const MASTER = 'zz-test-master';
const env: NodeJS.ProcessEnv = { CORTEX_SECRETS_KEY: MASTER };
let dir: string; let file: string; let state: string; let savedHome: string | undefined;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-remind-'));
  savedHome = process.env.CORTEX_HOME; process.env.CORTEX_HOME = dir;
  file = path.join(dir, 'secrets.enc'); state = path.join(dir, REMINDER_STATE_FILE);
  createVault(MASTER, file);
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.CORTEX_HOME; else process.env.CORTEX_HOME = savedHome;
  fs.rmSync(dir, { recursive: true, force: true });
});

const open = () => Vault.open(MASTER, 'env', file);
const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).getTime();
const EXP = endOfLocalDay(2027, 6, 30);
const daysBefore = (n: number) => at(2027, 6, 30 - n);
const run = (now: number, extra: Record<string, unknown> = {}) => takeSecretReminderLines({ now, vaultFile: file, env, ...extra });
const keys = (name: string) => Object.keys(readVaultFile(file)!.secrets[name]!).sort();

describe('the vault entry', () => {
  it('without the new options an entry has exactly the old keys', () => {
    open().set('ZZ_PLAIN', 'zz-test-value-plain-000');
    open().set('ZZ_TAGGED', 'zz-test-value-tagged-00', { provider: 'custom', type: 'token', category: undefined, note: undefined });
    expect(keys('ZZ_PLAIN')).toEqual(['enc', 'updatedAt']);
    expect(keys('ZZ_TAGGED')).toEqual(['enc', 'provider', 'type', 'updatedAt']);
    expect(readVaultFile(file)!.version).toBe(1);
  });

  it('a new value drops the date and the reminder; null removes them', () => {
    open().set('ZZ_TEST_KEY', 'zz-test-value-first-000', { expiresAt: EXP, remindDays: 14 });
    open().set('ZZ_TEST_KEY', 'zz-test-value-second-00', { provider: undefined, type: undefined });
    expect(keys('ZZ_TEST_KEY')).toEqual(['enc', 'updatedAt']);
    expect(open().get('ZZ_TEST_KEY')).toBe('zz-test-value-second-00');
    open().setExpiry('ZZ_TEST_KEY', EXP, 14);
    open().set('ZZ_TEST_KEY', 'zz-test-value-second-00', { remindDays: null });
    expect(open().meta('ZZ_TEST_KEY')).toMatchObject({ expiresAt: EXP });
    expect(keys('ZZ_TEST_KEY')).not.toContain('remindDays');
    open().set('ZZ_TEST_KEY', 'zz-test-value-fourth-00', { expiresAt: null });
    expect(keys('ZZ_TEST_KEY')).toEqual(['enc', 'updatedAt']);
  });

  it('X1: an expiry-only change leaves the encrypted entry and updatedAt exactly as they were', () => {
    open().set('ZZ_TEST_KEY', 'zz-test-value-keepme-00', { provider: 'custom' });
    open().bind({ secret: 'ZZ_TEST_KEY', envVar: 'ZZ_BOUND', scope: 'global' });
    const before = readVaultFile(file)!;
    expect(open().setExpiry('ZZ_TEST_KEY', EXP, 7)).toBe(true);
    const after = readVaultFile(file)!;
    expect(after.secrets.ZZ_TEST_KEY!.enc).toEqual(before.secrets.ZZ_TEST_KEY!.enc);
    expect(after.secrets.ZZ_TEST_KEY!.updatedAt).toBe(before.secrets.ZZ_TEST_KEY!.updatedAt);
    expect(after.secrets.ZZ_TEST_KEY).toEqual({ ...before.secrets.ZZ_TEST_KEY, expiresAt: EXP, remindDays: 7 });
    expect(after.bindings).toEqual(before.bindings);
    expect(after.check).toEqual(before.check);
    expect(open().setExpiry('ZZ_TEST_KEY', null)).toBe(true);
    expect(readVaultFile(file)!.secrets.ZZ_TEST_KEY).toEqual(before.secrets.ZZ_TEST_KEY);
  });

  it('X2: a change that changes nothing writes nothing (byte-equal file)', () => {
    open().set('ZZ_TEST_KEY', 'zz-test-value-same-0000', { expiresAt: EXP, remindDays: 14 });
    open().set('ZZ_PLAIN', 'zz-test-value-same-0001');
    const bytes = fs.readFileSync(file);
    const stat = fs.statSync(file);
    expect(open().setExpiry('ZZ_TEST_KEY', EXP, 14)).toBe(false);
    expect(open().setExpiry('ZZ_TEST_KEY')).toBe(false);
    expect(open().setExpiry('ZZ_PLAIN', null, null)).toBe(false);
    expect(open().setExpiry('ZZ_PLAIN', undefined, 14)).toBe(false);   // a reminder without a date is not stored
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    expect(fs.statSync(file).ino).toBe(stat.ino);
    expect(() => open().setExpiry('ZZ_NONE', EXP)).toThrow(/no secret ZZ_NONE/);
  });

  it('X4: a vault with entries of the old shape opens, resolves, and gives no notice', () => {
    const data = readVaultFile(file)!;
    data.secrets.ZZ_OLD_KEY = { enc: encryptValue(deriveKey(MASTER, data.id), 'zz-test-value-old-shape'), updatedAt: 1_700_000_000_000 };
    writeVaultFile(data, file);
    expect(open().get('ZZ_OLD_KEY')).toBe('zz-test-value-old-shape');
    expect(open().meta('ZZ_OLD_KEY')).toEqual({ updatedAt: 1_700_000_000_000 });
    fs.mkdirSync(path.join(dir, '.cortex'));
    fs.copyFileSync(file, path.join(dir, '.cortex', 'secrets.enc'));
    const target: NodeJS.ProcessEnv = { CORTEX_SECRETS_KEY: MASTER };
    expect(loadVaultIntoEnv(target).unlocked).toBe(true);
    expect(target.ZZ_OLD_KEY).toBe('zz-test-value-old-shape');
    expect(run(at(2030, 1, 1))).toEqual([]);
    expect(fs.existsSync(state)).toBe(false);
    _resetVaultSessionForTests();
  });

  it('an expired secret is still loaded into the environment', () => {
    fs.mkdirSync(path.join(dir, '.cortex'));
    const vf = path.join(dir, '.cortex', 'secrets.enc');
    createVault(MASTER, vf);
    Vault.open(MASTER, 'env', vf).set('ZZ_GONE', 'zz-test-value-expired-0', { expiresAt: endOfLocalDay(2000, 1, 1), remindDays: 14 });
    const target: NodeJS.ProcessEnv = { CORTEX_SECRETS_KEY: MASTER };
    loadVaultIntoEnv(target);
    expect(target.ZZ_GONE).toBe('zz-test-value-expired-0');
  });
});

describe('X3: each step once', () => {
  beforeEach(() => { open().set('ZZ_TEST_KEY', 'zz-test-value-remind-00', { expiresAt: EXP, remindDays: 14 }); });

  it('notices at 14, 7, 3, 1 and expired, each once across repeated starts', () => {
    const said: Array<[number, string]> = [];
    for (let n = 25; n >= -5; n--) {
      for (let again = 0; again < 3; again++) for (const line of run(daysBefore(n))) said.push([n, line]);
    }
    expect(said).toEqual([
      [14, 'ZZ_TEST_KEY expires in 14 days (2027-06-30).'],
      [7, 'ZZ_TEST_KEY expires in 7 days (2027-06-30).'],
      [3, 'ZZ_TEST_KEY expires in 3 days (2027-06-30).'],
      [1, 'ZZ_TEST_KEY expires in 1 day (2027-06-30).'],
      [-1, 'ZZ_TEST_KEY expired 1 day ago (2027-06-30).'],
    ]);
  });

  it('a first start late gives one notice, and the earlier steps never follow', () => {
    expect(run(daysBefore(2))).toEqual(['ZZ_TEST_KEY expires in 2 days (2027-06-30).']);
    expect(run(daysBefore(10))).toEqual([]);   // the clock set back: 14 is covered
    expect(run(daysBefore(1))).toEqual(['ZZ_TEST_KEY expires in 1 day (2027-06-30).']);
  });

  it('due does not mark; marking does', () => {
    const now = daysBefore(14);
    const due = dueSecretReminders({ now, vaultFile: file, env });
    expect(due).toEqual([{ name: 'ZZ_TEST_KEY', expiresAt: EXP, step: 14, covers: [14], text: 'ZZ_TEST_KEY expires in 14 days (2027-06-30).' }]);
    expect(dueSecretReminders({ now, vaultFile: file, env })).toHaveLength(1);
    markSecretRemindersShown(due, { vaultFile: file });
    expect(dueSecretReminders({ now, vaultFile: file, env })).toEqual([]);
    expect(JSON.parse(fs.readFileSync(state, 'utf8'))).toEqual({ ZZ_TEST_KEY: { expiresAt: EXP, shown: [14] } });
    expect(fs.statSync(state).mode & 0o777).toBe(0o600);
    expect(reminderStatePath(file)).toBe(state);
  });

  it('a changed date starts again, and so does changing it back after a start', () => {
    expect(run(daysBefore(10))).toHaveLength(1);
    open().setExpiry('ZZ_TEST_KEY', endOfLocalDay(2027, 7, 2));
    expect(run(daysBefore(10))).toEqual(['ZZ_TEST_KEY expires in 12 days (2027-07-02).']);
    open().setExpiry('ZZ_TEST_KEY', EXP);
    expect(run(daysBefore(10))).toEqual(['ZZ_TEST_KEY expires in 10 days (2027-06-30).']);
  });

  it('turning the reminder off and on does not repeat a step', () => {
    expect(run(daysBefore(10))).toHaveLength(1);
    open().setExpiry('ZZ_TEST_KEY', undefined, null);
    expect(run(daysBefore(2))).toEqual([]);
    open().setExpiry('ZZ_TEST_KEY', undefined, 14);
    expect(run(daysBefore(10))).toEqual([]);
  });

  it('a deleted secret\'s record is dropped', () => {
    open().set('ZZ_OTHER', 'zz-test-value-other-000', { expiresAt: EXP, remindDays: 14 });
    expect(run(daysBefore(10))).toHaveLength(2);
    open().delete('ZZ_OTHER');
    expect(run(daysBefore(9))).toEqual([]);
    expect(Object.keys(JSON.parse(fs.readFileSync(state, 'utf8')))).toEqual(['ZZ_TEST_KEY']);
  });

  it('no reminder set = never a notice', () => {
    open().setExpiry('ZZ_TEST_KEY', undefined, null);
    for (const n of [30, 14, 7, 1, 0, -1, -400]) expect(run(daysBefore(n))).toEqual([]);
    expect(fs.existsSync(state)).toBe(false);
  });

  it('a locked vault, no vault, a broken vault or a broken state file: no throw', () => {
    const now = daysBefore(10);
    expect(run(now, { env: { CORTEX_SECRETS_KEY: 'zz-wrong-key' } })).toEqual([]);
    expect(fs.existsSync(state)).toBe(false);
    expect(run(now, { vaultFile: path.join(dir, 'absent.enc') })).toEqual([]);
    fs.writeFileSync(path.join(dir, 'broken.enc'), '{not json');
    expect(run(now, { vaultFile: path.join(dir, 'broken.enc') })).toEqual([]);
    fs.writeFileSync(state, 'not json');
    expect(run(now)).toHaveLength(1);
    const blocked = path.join(dir, 'a-folder'); fs.mkdirSync(blocked);
    expect(run(now, { stateFile: blocked })).toHaveLength(1);   // cannot be written: the line still comes
  });

  it('a process an agent\'s tool started is told nothing and marks nothing', () => {
    const agent = { ...env, CORTEX_TOOL_PARENT_DEPTH: '1' };
    expect(run(daysBefore(10), { env: agent })).toEqual([]);
    const lines: string[] = [];
    logSecretReminders((l) => lines.push(l), { now: daysBefore(10), vaultFile: file, env: agent, terminal: true });
    expect(lines).toEqual([]);
    expect(fs.existsSync(state)).toBe(false);
  });
});

describe('where the line goes', () => {
  beforeEach(() => { open().set('ZZ_TEST_KEY', 'zz-test-value-where-000', { expiresAt: EXP, remindDays: 14 }); });
  const stream = (isTTY: boolean) => { const chunks: string[] = []; return { chunks, isTTY, write: (c: string) => { chunks.push(c); return true; } }; };
  const cli = (argv: string[], isTTY = true) => { const s = stream(isTTY); printCliSecretReminders({ argv, stream: s, now: daysBefore(10), vaultFile: file, env }); return s.chunks; };

  it('CLI: only a terminal, never with --json / --quiet / help / version, and nothing is marked then', () => {
    expect(cli(['hello'], false)).toEqual([]);
    for (const argv of [['--json', 'hello'], ['--quiet', 'hi'], ['-q', 'hi'], ['secrets', 'list', '--json'], ['--help'], ['--version'], ['-v']]) expect(cli(argv)).toEqual([]);
    expect(fs.existsSync(state)).toBe(false);
    expect(cli(['secrets', 'exec', '--', 'tool', '--json'])).toEqual(['[secrets] ZZ_TEST_KEY expires in 10 days (2027-06-30).\n']);
    expect(cli(['hello'])).toEqual([]);
  });

  it('server in the background logs a step once and the person is still told', () => {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    const opts = { now: daysBefore(10), vaultFile: file, env };
    logSecretReminders(log, { ...opts, terminal: false });
    logSecretReminders(log, { ...opts, terminal: false });
    expect(lines).toEqual(['[SECRETS] ZZ_TEST_KEY expires in 10 days (2027-06-30).']);
    expect(run(daysBefore(10))).toEqual(['ZZ_TEST_KEY expires in 10 days (2027-06-30).']);
    logSecretReminders(log, { ...opts, terminal: false });
    expect(lines).toHaveLength(1);
  });

  it('server in a terminal: the line counts as shown', () => {
    const lines: string[] = [];
    logSecretReminders((l) => lines.push(l), { now: daysBefore(10), vaultFile: file, env, terminal: true });
    expect(lines).toHaveLength(1);
    expect(run(daysBefore(10))).toEqual([]);
  });
});

describe('X1: nothing about a value (50 generated secrets)', () => {
  it('state file, notices and the expiry text of a list row hold names and dates only', () => {
    const values = new Map<string, string>();
    const letters = 'QXZJKVWBFHMP';
    const data = readVaultFile(file)!;
    const key = deriveKey(MASTER, data.id);
    for (let i = 0; i < 50; i++) {
      const tail = Array.from(crypto.randomBytes(120), (b) => letters[b % letters.length]).join('');
      values.set(`ZZ_TEST_KEY_${i}`, `zz-test-value-${tail}`.slice(0, 101 + i));
    }
    for (const [name, value] of values) data.secrets[name] = { enc: encryptValue(key, value), updatedAt: 1, expiresAt: endOfLocalDay(2027, 6, 1 + (Number(name.split('_')[3]) % 28)), remindDays: 30 };
    writeVaultFile(data, file);
    const now = at(2027, 5, 31);
    const notices = run(now);
    expect(notices).toHaveLength(50);
    const listed = [...values.keys()].map((n) => `${n} ${expiryListText(open().meta(n)!.expiresAt, open().meta(n)!.remindDays, now)}`);
    const everything = [fs.readFileSync(state, 'utf8'), ...notices, ...listed].join('\n');
    const numbers = new Set((everything.match(/\d+/g) ?? []).map(Number));
    for (const value of values.values()) {
      expect(numbers.has(value.length)).toBe(false);
      for (let i = 0; i + 6 <= value.length; i++) expect(everything.includes(value.slice(i, i + 6))).toBe(false);
      expect(everything.includes(crypto.createHash('sha256').update(value).digest('hex').slice(0, 16))).toBe(false);
    }
    for (const record of Object.values(JSON.parse(fs.readFileSync(state, 'utf8')) as Record<string, object>)) expect(Object.keys(record).sort()).toEqual(['expiresAt', 'shown']);
  });
});
