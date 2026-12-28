/**
 * `cortex secrets set` with a changed value: the old date goes and the command says so; what was not named stays. The vault, its key, the
 * reminder state and the .env live in a fresh temp CORTEX_HOME; the clock is fixed. Invented names and values only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createVault, vaultPath, Vault, endOfLocalDay, reminderStatePath, printCliSecretReminders, getGlobalEnvPath } from '@nexus-cortex/core';
import { runSecrets } from './index.js';

const MASTER = 'zz-test-master';
const OLD = 'zz-test-value-rotate-old-000';
const NEW = 'zz-test-value-rotate-new-111';
const SENTENCE = 'stored ZZ_TEST_KEY: the old expiry date 2027-01-25 was removed with the new value (set one: cortex secrets expire ZZ_TEST_KEY <YYYY-MM-DD>)';
const saved: Record<string, string | undefined> = {};
const touch = ['CORTEX_HOME', 'CORTEX_SECRETS_KEY', 'CORTEX_SECRETS_KEY_FILE', 'ZZ_SRC', 'CORTEX_TOOL_PARENT_DEPTH'];
let dir: string; let outLines: string[]; let errLines: string[];

const run = async (action: string, args: string[] = [], opts: Record<string, unknown> = {}) => { outLines = []; errLines = []; return runSecrets(action, args, opts); };
const set = (value: string, opts: Record<string, unknown> = {}) => { process.env.ZZ_SRC = value; return run('set', ['ZZ_TEST_KEY'], { fromEnv: 'ZZ_SRC', ...opts }); };
const meta = () => Vault.open(MASTER, 'env', vaultPath()).meta('ZZ_TEST_KEY')!;
const notices = () => { const lines: string[] = []; printCliSecretReminders({ argv: ['secrets', 'list'], stream: { isTTY: true, write: (c: string) => lines.push(c) } }); return lines; };
const noValue = (text: string) => { for (const v of [OLD, NEW]) expect(text.includes(v.slice(10))).toBe(false); };

beforeEach(async () => {
  for (const k of touch) saved[k] = process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-cli-rotation-'));
  process.env.CORTEX_HOME = dir; process.env.CORTEX_SECRETS_KEY = MASTER; delete process.env.CORTEX_SECRETS_KEY_FILE; delete process.env.CORTEX_TOOL_PARENT_DEPTH;
  if (!vaultPath().startsWith(dir) || !getGlobalEnvPath().startsWith(dir)) throw new Error('not in the temp folder');
  createVault(MASTER, vaultPath());
  vi.useFakeTimers({ now: new Date(2027, 0, 15, 12), toFake: ['Date'] });
  outLines = []; errLines = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { outLines.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errLines.push(a.join(' ')); });
  await set(OLD, { expires: '2027-01-25', remind: '14', provider: 'custom', type: 'token' });
});
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  for (const k of touch) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a new value without --expires', () => {
  it('says that the old date was removed, in one line', async () => {
    expect(await set(NEW)).toBe(0);
    expect(outLines).toEqual([SENTENCE]);
    expect(errLines).toEqual([]);
    expect(meta().expiresAt).toBeUndefined();
    expect(meta().remindDays).toBeUndefined();
  });
  it('--remind alone does not carry the date over: no reminder is stored and one sentence says both', async () => {
    expect(await set(NEW, { remind: '7' })).toBe(0);
    expect(outLines).toEqual(['stored ZZ_TEST_KEY: the old expiry date 2027-01-25 was removed with the new value, and the reminder was not stored because it needs a date (cortex secrets expire ZZ_TEST_KEY <YYYY-MM-DD> --remind 7)']);
    expect(meta().expiresAt).toBeUndefined();
    expect(meta().remindDays).toBeUndefined();
    expect(notices()).toEqual([]);
    await set(OLD, { expires: '2027-01-25' });
    await set(NEW, { remind: '14', json: true });
    expect(JSON.parse(outLines[0]!)).toEqual({ set: 'ZZ_TEST_KEY', expiryRemoved: endOfLocalDay(2027, 1, 25), reminderNotStored: 14 });
  });
  it('--json carries the old date as a field', async () => {
    expect(await set(NEW, { json: true })).toBe(0);
    expect(JSON.parse(outLines[0]!)).toEqual({ set: 'ZZ_TEST_KEY', expiryRemoved: endOfLocalDay(2027, 1, 25) });
    noValue(outLines.join('\n'));
  });
  it('the reminder state of the name is cleared', async () => {
    expect(notices()).toHaveLength(1);
    const state = reminderStatePath(vaultPath());
    expect(Object.keys(JSON.parse(fs.readFileSync(state, 'utf8')))).toEqual(['ZZ_TEST_KEY']);
    await set(NEW);
    expect(JSON.parse(fs.readFileSync(state, 'utf8'))).toEqual({});
    noValue(fs.readFileSync(state, 'utf8'));
  });
  it('the next list shows no date, and the next run gives no notice', async () => {
    await set(NEW);
    await run('list');
    expect(outLines).toHaveLength(1);
    expect(outLines[0]).not.toContain('expire');
    expect(notices()).toEqual([]);
  });
  it('keeps the stored provider and type; a given one replaces only itself', async () => {
    await set(NEW);
    expect(meta()).toMatchObject({ provider: 'custom', type: 'token' });
    await set(OLD, { note: 'zz note' });
    await set(NEW, { type: 'api-key' });
    expect(meta()).toMatchObject({ provider: 'custom', type: 'api-key', note: 'zz note' });
  });
  it('import-env says it too', async () => {
    const line = 'stored ZZ_TEST_TOKEN: the old expiry date 2027-01-25 was removed with the new value (set one: cortex secrets expire ZZ_TEST_TOKEN <YYYY-MM-DD>)';
    process.env.ZZ_SRC = OLD;
    await run('set', ['ZZ_TEST_TOKEN'], { fromEnv: 'ZZ_SRC', expires: '2027-01-25' });
    fs.writeFileSync(getGlobalEnvPath(), `ZZ_TEST_TOKEN=${NEW}\n`);
    expect(await run('import-env', [], {})).toBe(0);
    expect(outLines).toEqual(['moved 1 key(s) into the vault: ZZ_TEST_TOKEN — add --strip to blank them in the .env', line]);
    await run('expire', ['ZZ_TEST_TOKEN', '2027-01-25']);
    fs.writeFileSync(getGlobalEnvPath(), `ZZ_TEST_TOKEN=${OLD}\n`);
    await run('import-env', [], { json: true });
    expect(outLines).toHaveLength(1);
    expect(JSON.parse(outLines[0]!)).toEqual({ moved: ['ZZ_TEST_TOKEN'], stripped: false, expiryRemoved: { ZZ_TEST_TOKEN: endOfLocalDay(2027, 1, 25) } });
  });
});

describe('the same value, or an option that names the date: as before', () => {
  it('the same value keeps date and reminder', async () => {
    expect(await set(OLD)).toBe(0);
    expect(outLines).toEqual(['stored ZZ_TEST_KEY']);
    expect(meta()).toMatchObject({ expiresAt: endOfLocalDay(2027, 1, 25), remindDays: 14 });
  });
  it('--expires with a new value sets that date', async () => {
    await set(NEW, { expires: '2027-02-14', json: true });
    expect(JSON.parse(outLines[0]!)).toEqual({ set: 'ZZ_TEST_KEY', expiresAt: endOfLocalDay(2027, 2, 14), remindDays: 14 });
  });
  it('--remind with the same value sets the reminder on the stored date', async () => {
    await set(OLD, { remind: '7' });
    expect(outLines).toEqual(['stored ZZ_TEST_KEY: expiry 2027-01-25 (expires in 10 days), reminder 7 days before']);
    expect(meta()).toMatchObject({ expiresAt: endOfLocalDay(2027, 1, 25), remindDays: 7 });
  });
});
