/**
 * `cortex secrets` expiry: set --expires / --remind, expire, list, get. The vault and its key live in a fresh temp CORTEX_HOME; the
 * clock is fixed. Invented names and values only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { createVault, vaultPath, readVaultFile, Vault, endOfLocalDay } from '@nexus-cortex/core';
import { runSecrets, maskPreview } from './index.js';

const MASTER = 'zz-test-master';
const saved: Record<string, string | undefined> = {};
const touch = ['CORTEX_HOME', 'CORTEX_SECRETS_KEY', 'CORTEX_SECRETS_KEY_FILE', 'ZZ_SRC'];
let dir: string; let outLines: string[]; let errLines: string[];

beforeEach(() => {
  for (const k of touch) saved[k] = process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-cli-expiry-'));
  process.env.CORTEX_HOME = dir; process.env.CORTEX_SECRETS_KEY = MASTER; delete process.env.CORTEX_SECRETS_KEY_FILE;
  process.env.ZZ_SRC = 'zz-test-value-cli-000001';
  if (!vaultPath().startsWith(dir)) throw new Error('the vault path is not in the temp folder');
  createVault(MASTER, vaultPath());
  vi.useFakeTimers({ now: new Date(2027, 0, 15, 12), toFake: ['Date'] });
  outLines = []; errLines = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { outLines.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errLines.push(a.join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  for (const k of touch) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = async (action: string, args: string[] = [], opts: Record<string, unknown> = {}) => { outLines = []; errLines = []; return runSecrets(action, args, opts); };
const set = (name: string, opts: Record<string, unknown> = {}) => run('set', [name], { fromEnv: 'ZZ_SRC', ...opts });
const entry = (name: string) => readVaultFile(vaultPath())!.secrets[name];
const bytes = () => fs.readFileSync(vaultPath());
const meta = (name: string) => Vault.open(MASTER, 'env', vaultPath()).meta(name)!;

describe('set', () => {
  it('without the new options: the same output and the same keys as before', async () => {
    expect(await set('ZZ_TEST_KEY')).toBe(0);
    expect(outLines).toEqual(['stored ZZ_TEST_KEY']);
    expect(Object.keys(entry('ZZ_TEST_KEY')!).sort()).toEqual(['enc', 'updatedAt']);
    await set('ZZ_TEST_KEY', { json: true });
    expect(outLines).toEqual(['{"set":"ZZ_TEST_KEY"}']);
  });
  it('with a date and a reminder; a later plain set keeps them', async () => {
    expect(await set('ZZ_TEST_KEY', { expires: '2027-01-29', remind: '14' })).toBe(0);
    expect(outLines).toEqual(['stored ZZ_TEST_KEY: expiry 2027-01-29 (expires in 14 days), reminder 14 days before']);
    expect(errLines).toEqual([]);
    await set('ZZ_TEST_KEY');
    expect(meta('ZZ_TEST_KEY')).toMatchObject({ expiresAt: endOfLocalDay(2027, 1, 29), remindDays: 14 });
  });
  it('a past date is stored, with the warning on stderr', async () => {
    expect(await set('ZZ_TEST_KEY', { expires: '2027-01-01' })).toBe(0);
    expect(errLines).toEqual(['That date has passed. The secret counts as expired; the harness still loads it.']);
    expect(meta('ZZ_TEST_KEY').expiresAt).toBe(endOfLocalDay(2027, 1, 1));
  });
  it.each([
    [{ expires: 'soon' }, /cannot be read. Give it as YYYY-MM-DD, or never/],
    [{ expires: '' }, /cannot be read/],
    [{ expires: '2027-02-30' }, /cannot be read/],
    [{ remind: '14' }, /needs an expiry date/],
    [{ expires: '2027-03-01', remind: '10' }, /one of 30, 14, 7, 3, 1/],
  ])('%j is refused: exit 1, nothing written', async (opts, sentence) => {
    const before = bytes();
    expect(await set('ZZ_TEST_KEY', opts)).toBe(1);
    expect(outLines.join('\n')).toMatch(sentence);
    expect(bytes().equals(before)).toBe(true);
  });
});

describe('expire (the value is not asked for or touched)', () => {
  beforeEach(async () => { await set('ZZ_TEST_KEY'); });

  it('sets, changes and removes the date and the reminder; the encrypted entry stays', async () => {
    const enc = entry('ZZ_TEST_KEY')!.enc; const updatedAt = entry('ZZ_TEST_KEY')!.updatedAt;
    delete process.env.ZZ_SRC;
    expect(await run('expire', ['ZZ_TEST_KEY', '2027-12-27'], { remind: '30' })).toBe(0);
    expect(outLines).toEqual(['ZZ_TEST_KEY: expiry 2027-12-27 (expires in 346 days), reminder 30 days before']);
    expect(await run('expire', ['ZZ_TEST_KEY'], { remind: 'off' })).toBe(0);
    expect(meta('ZZ_TEST_KEY').expiresAt).toBe(endOfLocalDay(2027, 12, 27));
    expect(meta('ZZ_TEST_KEY').remindDays).toBeUndefined();
    expect(await run('expire', ['ZZ_TEST_KEY'], { expires: '2028-02-29', remind: '1' })).toBe(0);
    expect(outLines[0]).toContain('reminder 1 day before');
    expect(await run('expire', ['ZZ_TEST_KEY', 'never'], { json: true })).toBe(0);
    expect(JSON.parse(outLines[0]!)).toEqual({ name: 'ZZ_TEST_KEY', expiresAt: null, remindDays: null });
    expect(entry('ZZ_TEST_KEY')!.enc).toEqual(enc);
    expect(entry('ZZ_TEST_KEY')!.updatedAt).toBe(updatedAt);
    expect(Object.keys(entry('ZZ_TEST_KEY')!).sort()).toEqual(['enc', 'updatedAt']);
  });

  it('the same date and reminder again: a byte-equal file', async () => {
    await run('expire', ['ZZ_TEST_KEY', '2027-03-01'], { remind: '7' });
    const before = bytes();
    expect(await run('expire', ['ZZ_TEST_KEY', '2027-03-01'], {})).toBe(0);
    expect(await run('expire', ['ZZ_TEST_KEY'], { remind: '7' })).toBe(0);
    expect(bytes().equals(before)).toBe(true);
  });

  it('refusals write nothing', async () => {
    const before = bytes();
    for (const [args, opts] of [
      [['ZZ_TEST_KEY'], {}], [[], {}], [['ZZ_NONE', '2027-03-01'], {}], [['ZZ_TEST_KEY', '2027-03-01'], { expires: '2027-04-01' }],
      [['ZZ_TEST_KEY', '2027-03-01', 'x'], {}], [['ZZ_TEST_KEY', 'soon'], {}], [['ZZ_TEST_KEY'], { remind: '14' }],
    ] as Array<[string[], Record<string, unknown>]>) expect(await run('expire', args, opts)).toBe(1);
    expect(bytes().equals(before)).toBe(true);
  });
});

describe('list and get', () => {
  it('a row without a date is as before; a row with one adds date, label and reminder; json carries the fields', async () => {
    await set('ZZ_PLAIN_KEY'); await set('ZZ_TEST_KEY', { expires: '2027-01-29', remind: '14' }); await set('ZZ_OLD_KEY', { expires: '2027-01-12' });
    await run('list');
    const plain = `${'ZZ_PLAIN_KEY'.padEnd(32)} ${''.padEnd(12)} ${maskPreview('zz-test-value-cli-000001')}`;
    expect(outLines).toEqual([
      `${'ZZ_OLD_KEY'.padEnd(32)} ${''.padEnd(12)} ${maskPreview('zz-test-value-cli-000001')}  2027-01-12, expired 3 days ago`,
      plain,
      `${'ZZ_TEST_KEY'.padEnd(32)} ${''.padEnd(12)} ${maskPreview('zz-test-value-cli-000001')}  2027-01-29, expires in 14 days (reminder 14 d)`,
    ]);
    await run('list', [], { json: true });
    const rows = JSON.parse(outLines[0]!).secrets as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.name === 'ZZ_TEST_KEY')).toMatchObject({ expiresAt: endOfLocalDay(2027, 1, 29), remindDays: 14 });
    expect(Object.keys(rows.find((r) => r.name === 'ZZ_PLAIN_KEY')!).sort()).toEqual(['name', 'preview', 'updatedAt']);
    await run('get', ['ZZ_TEST_KEY']);
    expect(outLines[0]).toContain('\nexpiry: 2027-01-29, expires in 14 days (reminder 14 d)');
    await run('get', ['ZZ_TEST_KEY'], { reveal: true });
    expect(outLines).toEqual(['zz-test-value-cli-000001']);   // a script reads this: nothing added
    await run('get', ['ZZ_PLAIN_KEY']);
    expect(outLines[0]).not.toContain('expiry');
  });

  it('X1: what expiry adds to a row holds no value, no piece of one and no value length (50 secrets)', async () => {
    const letters = 'QXZJKVWBFHMP';
    const values = Array.from({ length: 50 }, (_, i) => `zz-test-value-${Array.from(crypto.randomBytes(160), (b) => letters[b % letters.length]).join('')}`.slice(0, 101 + i));
    for (const [i, value] of values.entries()) { process.env.ZZ_SRC = value; await set(`ZZ_TEST_KEY_${i}`, { expires: '2027-02-10', remind: '30' }); }
    await run('list');
    // the part of each row this feature adds (the row's own preview, first 4 / last 2 characters and the length, is older)
    const added = outLines.map((l) => l.slice(l.indexOf('  2027-02-10')));
    expect(added).toHaveLength(50);
    for (const line of added) expect(line).toBe('  2027-02-10, expires in 26 days (reminder 30 d)');
    for (const value of values) for (let i = 0; i + 6 <= value.length; i++) expect(added[0]!.includes(value.slice(i, i + 6))).toBe(false);
  });
});
