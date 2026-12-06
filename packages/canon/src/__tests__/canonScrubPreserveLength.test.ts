/**
 * Stored session bytes are scrubbed LENGTH-PRESERVING (2026-12-05): every secret becomes the same number of `*`, so a stored line is
 * byte-for-byte as long as its source line. `scrubSecrets` (labels/logs) keeps typed tags.
 */
import { describe, it, expect } from 'vitest';
import { scrubSecrets, scrubStoredBytes } from '../canonSync.js';

const secrets: Record<string, string> = {
  sk: 'sk-' + 'A1b2C3d4'.repeat(3), ghp: 'ghp_' + 'A1b2C3d4'.repeat(5), gho: 'gho_' + 'A1b2C3d4'.repeat(5),
  hf: 'hf_' + 'A1b2C3d4'.repeat(4), aiza: 'AIza' + 'A1b2C3d4'.repeat(4), akia: 'AKIA' + 'A1B2C3D4E5F6G7H8',
  xai: 'xai-' + 'A1b2C3d4'.repeat(4), nrl: 'nrl_' + 'A1b2C3d4'.repeat(3), slack: 'xoxb-1234567890-abc',
  jwt: 'eyJ' + 'abcdefghij'.repeat(3) + '.eyJ' + 'abcdefghij'.repeat(3) + '.' + 'sig_abcdefgh',
  ssn: '123-45-6789', cc: '4111111111111111',
};

describe('length-preserving scrub of stored session bytes', () => {
  it('scrubSecrets (labels/logs) still returns typed tags', () => {
    expect(scrubSecrets(`key ${secrets.sk}`)).toContain('[redacted:sk]');
  });
  for (const [k, v] of Object.entries(secrets)) {
    it(`${k}: same byte length, secret gone, JSON still parses`, () => {
      const line = JSON.stringify({ type: 'user', message: { content: `before ${v} after — é ✓` } });
      const out = scrubStoredBytes(line);
      expect(out).not.toContain(v);
      expect(out).not.toBe(line);
      expect(Buffer.byteLength(out)).toBe(Buffer.byteLength(line));
      expect(() => JSON.parse(out)).not.toThrow();
      expect(out).toContain('*'.repeat(v.length));
    });
  }
  it('a line with no secret is returned unchanged', () => {
    const line = JSON.stringify({ a: 'plain text 0.4106091035703747' });
    expect(scrubStoredBytes(line)).toBe(line);
  });
  it('CANON_SCRUB_MODE=tag restores the typed-tag output', () => {
    process.env.CANON_SCRUB_MODE = 'tag';
    try { expect(scrubStoredBytes(`k ${secrets.sk}`)).toContain('[redacted:sk]'); } finally { delete process.env.CANON_SCRUB_MODE; }
  });
});
