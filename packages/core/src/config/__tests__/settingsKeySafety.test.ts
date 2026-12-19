/**
 * A setting NAME reaches a file line and a regular expression when ~/.cortex/.env is rewritten. Only an environment-variable name may
 * get that far, and the name is escaped where the pattern is built.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { writeEnvSetting, removeEnvSetting, isValidEnvKey, parseEnvFile } from '../SettingsLoader.js';

describe('setting names', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(tmpdir(), 'cortex-key-safety-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const envText = () => (fs.existsSync(path.join(dir, '.env')) ? fs.readFileSync(path.join(dir, '.env'), 'utf8') : '');

  it('isValidEnvKey accepts environment-variable names only', () => {
    for (const k of ['DEBUG', 'CORTEX_TOOL_PROFILE', '_X', 'a1']) expect(isValidEnvKey(k), k).toBe(true);
    for (const k of ['', 'A B', 'A\nB', 'A=B', '.*', 'A.*', '(A)', '[A]', 'A|B', '1A', 'A-B', 'A/B', '../x', 'A\\B', 'x'.repeat(200), undefined, 7]) expect(isValidEnvKey(k as any), String(k)).toBe(false);
  });

  it('writeEnvSetting refuses a bad name and writes nothing', () => {
    for (const key of ['A\nINJECT', '.*', 'A.*', 'DEBUG=1\nX']) {
      const r = writeEnvSetting(dir, key as any, 'v');
      expect(r.success, key).toBe(false);
    }
    expect(envText()).toBe('');
  });

  it('removeEnvSetting refuses a bad name and removes nothing', () => {
    fs.writeFileSync(path.join(dir, '.env'), 'ALPHA=1\nBETA=2\n');
    for (const key of ['.*', 'A.*', '^', 'ALPHA|BETA']) expect(removeEnvSetting(dir, key as any).success, key).toBe(false);
    expect(envText()).toBe('ALPHA=1\nBETA=2\n');
  });

  it('a valid write replaces exactly the one line (the name is escaped in the pattern)', () => {
    fs.writeFileSync(path.join(dir, '.env'), 'CORTEX_A=1\nCORTEXXA=2\nOTHER=3\n');
    expect(writeEnvSetting(dir, 'CORTEX_A' as any, 'new').success).toBe(true);
    expect(parseEnvFile(envText())).toMatchObject({ CORTEX_A: 'new', CORTEXXA: '2', OTHER: '3' });
    expect(removeEnvSetting(dir, 'CORTEX_A' as any).success).toBe(true);
    expect(parseEnvFile(envText())).toEqual({ CORTEXXA: '2', OTHER: '3' });
  });
});
