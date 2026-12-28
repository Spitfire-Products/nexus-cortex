/**
 * /secrets and a changed value outside the edit field: import from .env says that the old date was removed, and re-tagging (the same
 * value) keeps it. The vault, its key and the .env live in a fresh temp CORTEX_HOME; invented names and values only.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { render } from 'ink-testing-library';
import { createVault, vaultPath, Vault, endOfLocalDay, getGlobalEnvPath } from '@nexus-cortex/core';
import { SecretsDialog } from './SecretsDialog.js';

const MASTER = 'zz-test-master';
const ENTER = '\r';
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

async function mount() {
  const notices: string[] = [];
  const r = render(<SecretsDialog onClose={() => {}} onNotice={(t) => notices.push(t)} />);
  unmount = r.unmount;
  await tick(150);
  const send = async (...chunks: string[]) => { for (const c of chunks) { r.stdin.write(c); await tick(); } };
  return { send, notices, frame: () => text(r.lastFrame()) };
}

describe('a secret with a date', () => {
  beforeEach(() => { vault().set('ZZ_TEST_TOKEN', 'zz-test-value-tui-000001', { provider: 'custom', type: 'token', note: 'zz note', expiresAt: endOfLocalDay(2027, 3, 1), remindDays: 14 }); });

  it('import from .env with a new value: the old date goes, the line says so, provider and note stay', async () => {
    if (!getGlobalEnvPath().startsWith(dir)) throw new Error('the .env path is not in the temp folder');
    fs.writeFileSync(getGlobalEnvPath(), 'ZZ_TEST_TOKEN=zz-test-value-tui-000002\n');
    const m = await mount();
    await m.send('i');
    expect(vault().meta('ZZ_TEST_TOKEN')!.expiresAt).toBeUndefined();
    expect(vault().meta('ZZ_TEST_TOKEN')).toMatchObject({ provider: 'custom', type: 'token', note: 'zz note', category: 'imported' });
    expect(m.notices).toHaveLength(1);
    expect(m.notices[0]).toContain('; stored ZZ_TEST_TOKEN: the old expiry date 2027-03-01 was removed with the new value');
    expect(m.notices[0]).not.toContain('zz-test-value');
  });

  it('re-tagging keeps the date: the value is the same', async () => {
    const m = await mount();
    await m.send('p', ENTER);                                        // provider picker; custom asks for a name
    await m.send('zzprovider', ENTER, ENTER);                        // then the first type
    expect(vault().meta('ZZ_TEST_TOKEN')).toMatchObject({ provider: 'zzprovider', note: 'zz note', expiresAt: endOfLocalDay(2027, 3, 1), remindDays: 14 });
    expect(m.notices.join(' ')).not.toContain('removed');
  });
});
