import { describe, it, expect } from 'vitest';
import { resolveSessionSelector } from '../resolveSessionSelector.js';

const ids = ['67dd864d-aaaa-bbbb-cccc-000000000001', '67dd0000-aaaa-bbbb-cccc-000000000002', '1e827af5-aaaa-bbbb-cccc-000000000003'];

describe('resolveSessionSelector', () => {
  it('a full id resolves to itself', () => { expect(resolveSessionSelector(ids[0]!, ids)).toEqual({ kind: 'ok', id: ids[0] }); });
  it('a unique prefix resolves, case-insensitively', () => {
    expect(resolveSessionSelector('1E82', ids)).toEqual({ kind: 'ok', id: ids[2] });
    expect(resolveSessionSelector('67dd8', ids)).toEqual({ kind: 'ok', id: ids[0] });
  });
  it('an ambiguous prefix lists the candidates', () => {
    expect(resolveSessionSelector('67dd', ids)).toEqual({ kind: 'ambiguous', candidates: [ids[0], ids[1]] });
  });
  it('an unknown or empty selector is none', () => {
    expect(resolveSessionSelector('zzzz', ids)).toEqual({ kind: 'none' });
    expect(resolveSessionSelector('  ', ids)).toEqual({ kind: 'none' });
  });
  it('a full id that is also a prefix of another still resolves exactly', () => {
    expect(resolveSessionSelector('a', ['a', 'ab'])).toEqual({ kind: 'ok', id: 'a' });
  });
});
