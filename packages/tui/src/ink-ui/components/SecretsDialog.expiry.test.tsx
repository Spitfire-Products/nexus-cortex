/**
 * /secrets: the 'Expires' and 'Set reminder' fields after the value, and the list label. Keys are written to a fake stdin as a terminal
 * sends them. The vault and its key live in a fresh temp CORTEX_HOME; invented names and values only.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { render } from 'ink-testing-library';
import { createVault, vaultPath, readVaultFile, Vault, endOfLocalDay } from '@nexus-cortex/core';
import { SecretsDialog } from './SecretsDialog.js';

const MASTER = 'zz-test-master';
const ENTER = '\r'; const ESC = '\x1b'; const DOWN = '\x1b[B'; const UP = '\x1b[A';
const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));
const text = (f: string | undefined) => (f ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');   // eslint-disable-line no-control-regex
const saved: Record<string, string | undefined> = {};
let dir: string; let unmount: (() => void) | undefined;

beforeEach(() => {
  for (const k of ['CORTEX_HOME', 'CORTEX_SECRETS_KEY', 'CORTEX_SECRETS_KEY_FILE']) saved[k] = process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-tui-expiry-'));
  process.env.CORTEX_HOME = dir; process.env.CORTEX_SECRETS_KEY = MASTER; delete process.env.CORTEX_SECRETS_KEY_FILE;
  if (!vaultPath().startsWith(dir)) throw new Error('the vault path is not in the temp folder');
  createVault(MASTER, vaultPath());
  vi.useFakeTimers({ now: new Date(2027, 0, 15, 12), toFake: ['Date'] });
});
afterEach(() => {
  unmount?.(); unmount = undefined; vi.useRealTimers();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const vault = () => Vault.open(MASTER, 'env', vaultPath());
const entry = (n: string) => readVaultFile(vaultPath())!.secrets[n]!;
const bytes = () => fs.readFileSync(vaultPath());

async function mount() {
  const notices: string[] = [];
  const r = render(<SecretsDialog onClose={() => {}} onNotice={(t) => notices.push(t)} />);
  unmount = r.unmount;
  await tick(150);
  const send = async (...chunks: string[]) => { for (const c of chunks) { r.stdin.write(c); await tick(); } };
  return { send, notices, frame: () => text(r.lastFrame()) };
}

describe('editing a secret', () => {
  beforeEach(() => { vault().set('ZZ_TEST_KEY', 'zz-test-value-tui-000001'); });

  it('Enter through every field changes nothing', async () => {
    const before = bytes();
    const m = await mount();
    expect(m.frame()).not.toContain('expires');
    await m.send('e', ENTER);
    expect(m.frame()).toContain('Expires (YYYY-MM-DD, empty = never)');
    await m.send(ENTER);
    expect(m.frame()).toContain('a add');
    expect(bytes().equals(before)).toBe(true);
    expect(m.notices).toEqual([]);
  });

  it('a date and a reminder, without giving the value again; then untouched = byte-equal', async () => {
    const enc = entry('ZZ_TEST_KEY').enc; const updatedAt = entry('ZZ_TEST_KEY').updatedAt;
    const m = await mount();
    await m.send('e', ENTER, '2027-01-29', ENTER);
    expect(m.frame()).toContain('Set reminder: off');
    await m.send(' ');
    expect(m.frame()).toContain('Set reminder: on, 14 days before');
    await m.send(ENTER);
    expect(entry('ZZ_TEST_KEY')).toEqual({ enc, updatedAt, expiresAt: endOfLocalDay(2027, 1, 29), remindDays: 14 });
    expect(m.frame()).toContain('expires in 14 days (reminder 14 d)');
    expect(m.notices).toEqual(['ZZ_TEST_KEY: expiry 2027-01-29', 'ZZ_TEST_KEY: reminder 14 days before']);
    const before = bytes();
    await m.send('e', ENTER);
    expect(m.frame()).toContain('2027-01-29');
    await m.send(ENTER);
    expect(m.frame()).toContain('Set reminder: on, 14 days before');
    await m.send(ENTER);
    expect(bytes().equals(before)).toBe(true);
    expect(m.notices).toHaveLength(2);
  });

  it('an unreadable date is refused with a sentence; a past date is taken with the warning; emptied = never', async () => {
    const before = bytes();
    const m = await mount();
    await m.send('e', ENTER, 'soon', ENTER);
    expect(m.frame()).toContain('That date cannot be read.');
    expect(bytes().equals(before)).toBe(true);
    await m.send(ESC);
    await m.send('e', ENTER, '2027-01-01', ENTER);
    expect(m.frame()).toContain('That date has passed.');
    expect(m.frame()).toContain('expired 14 days ago');
    await m.send(ENTER);   // the reminder stays off
    expect(entry('ZZ_TEST_KEY').remindDays).toBeUndefined();
    await m.send('e', ENTER, ...Array.from({ length: 10 }, () => '\x7f'), ENTER);
    expect(Object.keys(entry('ZZ_TEST_KEY')).sort()).toEqual(['enc', 'updatedAt']);
  });

  it('a new value keeps the date and the reminder; reminder days move with the arrows', async () => {
    vault().setExpiry('ZZ_TEST_KEY', endOfLocalDay(2027, 3, 1), 14);
    const m = await mount();
    await m.send('e', 'zz-test-value-tui-000002', ENTER, ENTER, DOWN, ENTER);
    expect(vault().get('ZZ_TEST_KEY')).toBe('zz-test-value-tui-000002');
    expect(vault().meta('ZZ_TEST_KEY')).toMatchObject({ expiresAt: endOfLocalDay(2027, 3, 1), remindDays: 7 });
    await m.send('e', ENTER, ENTER, UP, UP, UP, ENTER);
    expect(vault().meta('ZZ_TEST_KEY')!.remindDays).toBe(30);
    await m.send('e', ENTER, ENTER, ' ', ENTER);
    expect(vault().meta('ZZ_TEST_KEY')!.remindDays).toBeUndefined();
  });
});

describe('adding a secret', () => {
  it('asks Expires and Set reminder after the name', async () => {
    const m = await mount();
    await m.send('a', 'zz-test-value-tui-000003', ENTER);
    await m.send(UP, ENTER);          // provider picker: a catalog entry
    await m.send(ENTER);              // its first type
    await m.send(...Array.from({ length: 60 }, () => '\x7f'), 'ZZ_NEW_KEY', ENTER);
    expect(m.frame()).toContain('Expires (YYYY-MM-DD, empty = never)');
    await m.send('2027-02-14', ENTER, ' ', ENTER);
    expect(vault().meta('ZZ_NEW_KEY')).toMatchObject({ expiresAt: endOfLocalDay(2027, 2, 14), remindDays: 14 });
    expect(vault().get('ZZ_NEW_KEY')).toBe('zz-test-value-tui-000003');
    expect(m.notices).toEqual(['stored ZZ_NEW_KEY', 'ZZ_NEW_KEY: expiry 2027-02-14', 'ZZ_NEW_KEY: reminder 14 days before']);
    for (const n of m.notices) expect(n).not.toContain('zz-test-value');
  }, 30_000);   // sixty backspaces clear the suggested name
});
