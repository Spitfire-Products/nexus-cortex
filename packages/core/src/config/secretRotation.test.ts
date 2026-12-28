/**
 * Vault.set and a changed value: the old value's expiry date and reminder do not carry over; what a caller did not name (provider, type,
 * category, note) does. Every vault and reminder-state file is in a fresh temp folder passed as a path; invented names and values only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createVault, Vault, readVaultFile, writeVaultFile, storeSecretForAgent, type VaultSetMeta } from './secretsVault.js';
import { endOfLocalDay, expiryRemovedText } from './secretExpiry.js';
import { dueSecretReminders, markSecretRemindersShown, reminderStatePath, forgetSecretReminder } from './secretReminders.js';

const MASTER = 'zz-test-master';
const NOW = new Date(2027, 0, 15, 12).getTime();
const SOON = endOfLocalDay(2027, 1, 25);
const PAST = endOfLocalDay(2027, 1, 2);
const LATER = endOfLocalDay(2027, 6, 30);
const OLD = 'zz-test-value-rotate-old-000';
const NEW = 'zz-test-value-rotate-new-111';
const env = { CORTEX_SECRETS_KEY: MASTER } as NodeJS.ProcessEnv;
let dir: string; let vf: string; let state: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ['CORTEX_HOME', 'CORTEX_SECRETS_KEY', 'CORTEX_SECRETS_KEY_FILE']) saved[k] = process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-rotation-'));
  process.env.CORTEX_HOME = dir; process.env.CORTEX_SECRETS_KEY = MASTER; delete process.env.CORTEX_SECRETS_KEY_FILE;
  vf = path.join(dir, '.cortex', 'secrets.enc'); state = reminderStatePath(vf);
  createVault(MASTER, vf);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const open = () => Vault.open(MASTER, 'env', vf);
const meta = (n = 'ZZ_TEST_KEY') => open().meta(n)!;
const entry = (n = 'ZZ_TEST_KEY') => readVaultFile(vf)!.secrets[n]!;
const readStateFile = () => JSON.parse(fs.readFileSync(state, 'utf8')) as Record<string, unknown>;
const tell = (audience: 'person' | 'log' = 'person') => {
  const due = dueSecretReminders({ vaultFile: vf, now: NOW, env, audience });
  markSecretRemindersShown(due, { vaultFile: vf, audience });
  return due.map((r) => r.name);
};
const stored = (meta: VaultSetMeta = { expiresAt: SOON, remindDays: 14 }) => { open().set('ZZ_TEST_KEY', OLD, meta); };
const noValue = (text: string) => { for (const v of [OLD, NEW]) for (let i = 0; i + 8 <= v.length; i += 4) expect(text.includes(v.slice(i, i + 8))).toBe(false); };

describe('a new value with no date named', () => {
  const cases: Array<[string, VaultSetMeta, VaultSetMeta, number]> = [
    ['a date and a reminder', { expiresAt: SOON, remindDays: 14 }, {}, SOON],
    ['a date without a reminder', { expiresAt: SOON }, {}, SOON],
    ['a date that has passed', { expiresAt: PAST, remindDays: 7 }, {}, PAST],
    ['only a provider given', { expiresAt: SOON, remindDays: 14 }, { provider: 'custom' }, SOON],
    ['date options passed as undefined', { expiresAt: SOON, remindDays: 14 }, { expiresAt: undefined, remindDays: undefined }, SOON],
    ['a reminder without a date', { expiresAt: SOON, remindDays: 14 }, { remindDays: 7 }, SOON],
    ['the reminder removed by name', { expiresAt: SOON, remindDays: 14 }, { remindDays: null }, SOON],
  ];
  it.each(cases)('%s: date and reminder removed, the old date reported', (_label, before, given, old) => {
    stored(before);
    const result = open().set('ZZ_TEST_KEY', NEW, given);
    expect(result).toEqual({ expiryRemoved: old, ...(typeof given.remindDays === 'number' ? { reminderNotStored: given.remindDays } : {}) });
    expect(entry().expiresAt).toBeUndefined();
    expect(entry().remindDays).toBeUndefined();
    expect(open().get('ZZ_TEST_KEY')).toBe(NEW);
    noValue(JSON.stringify(result) + expiryRemovedText('ZZ_TEST_KEY', old));
  });

  it('the reminder state of that name is cleared, the others stay', () => {
    stored(); open().set('ZZ_OTHER', OLD, { expiresAt: SOON, remindDays: 14 });
    expect(tell()).toEqual(['ZZ_OTHER', 'ZZ_TEST_KEY']);
    open().set('ZZ_TEST_KEY', NEW);
    expect(Object.keys(readStateFile())).toEqual(['ZZ_OTHER']);
    expect(meta('ZZ_OTHER')).toMatchObject({ expiresAt: SOON, remindDays: 14 });
    noValue(fs.readFileSync(state, 'utf8'));
  });

  it('a logged step is cleared too, and the same date given again reminds again', () => {
    stored();
    expect(tell('log')).toEqual(['ZZ_TEST_KEY']);
    open().set('ZZ_TEST_KEY', NEW);
    expect(readStateFile()).toEqual({});
    expect(tell()).toEqual([]);
    open().setExpiry('ZZ_TEST_KEY', SOON, 14);
    expect(tell('log')).toEqual(['ZZ_TEST_KEY']);
  });

  it('nothing to remove: an empty answer, and no state file is made', () => {
    open().set('ZZ_TEST_KEY', OLD);
    expect(open().set('ZZ_TEST_KEY', NEW)).toEqual({});
    expect(open().set('ZZ_NEW', NEW)).toEqual({});
    forgetSecretReminder('constructor', { vaultFile: vf });
    expect(fs.existsSync(state)).toBe(false);
  });

  it('a stored value that cannot be read counts as different', () => {
    stored();
    const data = readVaultFile(vf)!;
    data.secrets.ZZ_TEST_KEY!.enc.tag = Buffer.alloc(16).toString('base64');
    writeVaultFile(data, vf);
    expect(open().set('ZZ_TEST_KEY', OLD)).toEqual({ expiryRemoved: SOON });
  });

  it('the agent write path reports it', () => {
    const file = path.join(dir, '.cortex', 'secrets.enc');
    Vault.open(MASTER, 'env', file).set('ZZ_TEST_KEY', OLD, { expiresAt: SOON, remindDays: 14 });
    const result = storeSecretForAgent({ name: 'ZZ_TEST_KEY', value: NEW, overwrite: true, bind: false }, { keychain: false, env });
    expect(result.expiryRemoved).toBe(SOON);
    expect(entry().expiresAt).toBeUndefined();
    noValue(JSON.stringify(result));
  });

  it('the sentence', () => {
    expect(expiryRemovedText('ZZ_TEST_KEY', SOON)).toBe('stored ZZ_TEST_KEY: the old expiry date 2027-01-25 was removed with the new value (set one: cortex secrets expire ZZ_TEST_KEY <YYYY-MM-DD>)');
    expect(expiryRemovedText('ZZ_TEST_KEY', SOON, 7)).toBe('stored ZZ_TEST_KEY: the old expiry date 2027-01-25 was removed with the new value, and the reminder was not stored because it needs a date (cortex secrets expire ZZ_TEST_KEY <YYYY-MM-DD> --remind 7)');
  });
});

describe('the same value, or a named date: as before', () => {
  const cases: Array<[string, string, VaultSetMeta, { expiresAt?: number; remindDays?: number }]> = [
    ['same value', OLD, {}, { expiresAt: SOON, remindDays: 14 }],
    ['same value, a provider given', OLD, { provider: 'custom' }, { expiresAt: SOON, remindDays: 14 }],
    ['same value, options passed as undefined', OLD, { expiresAt: undefined, provider: undefined }, { expiresAt: SOON, remindDays: 14 }],
    ['same value, date removed by name', OLD, { expiresAt: null }, {}],
    ['same value, reminder removed by name', OLD, { remindDays: null }, { expiresAt: SOON }],
    ['same value, another date', OLD, { expiresAt: LATER }, { expiresAt: LATER, remindDays: 14 }],
    ['new value, another date', NEW, { expiresAt: LATER }, { expiresAt: LATER, remindDays: 14 }],
    ['new value, the same date named', NEW, { expiresAt: SOON }, { expiresAt: SOON, remindDays: 14 }],
    ['new value, date and reminder', NEW, { expiresAt: LATER, remindDays: 3 }, { expiresAt: LATER, remindDays: 3 }],
    ['new value, date removed by name', NEW, { expiresAt: null }, {}],
  ];
  it.each(cases)('%s', (_label, value, given, after) => {
    stored();
    expect(tell()).toEqual(['ZZ_TEST_KEY']);
    const stateBefore = fs.readFileSync(state, 'utf8');
    expect(open().set('ZZ_TEST_KEY', value, given)).toEqual({});
    expect({ expiresAt: entry().expiresAt, remindDays: entry().remindDays }).toEqual({ expiresAt: after.expiresAt, remindDays: after.remindDays });
    expect(fs.readFileSync(state, 'utf8')).toBe(stateBefore);   // set() itself leaves the state alone
  });
});

describe('provider, type, category and note', () => {
  const all = { provider: 'custom', type: 'token', category: 'work', note: 'zz note' };
  const fields = Object.keys(all) as Array<keyof typeof all>;
  const none = { provider: undefined, type: undefined, category: undefined, note: undefined };

  it.each(fields)('%s is kept by a new value that does not name it', (field) => {
    stored(all);
    open().set('ZZ_TEST_KEY', NEW, none);
    expect(entry()[field]).toBe(all[field]);
  });
  it.each(fields)('%s is replaced when given, the other three stay', (field) => {
    stored(all);
    open().set('ZZ_TEST_KEY', NEW, { ...none, [field]: 'zz-changed' });
    expect(meta()).toMatchObject({ ...all, [field]: 'zz-changed' });
  });
});
