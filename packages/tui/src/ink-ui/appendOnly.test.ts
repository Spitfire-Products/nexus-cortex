import { describe, it, expect } from 'vitest';
import { mergeAppendOnly } from './appendOnly.js';

const it_ = (id: string, v = '') => ({ id, v });

describe('mergeAppendOnly', () => {
  it('a late item that sorts earlier goes to the END, so a Static index never re-prints a printed item', () => {
    const printed = [it_('a'), it_('b'), it_('interrupted')]; // Static has printed 3
    const sorted = [it_('a'), it_('b'), it_('user-msg'), it_('interrupted')]; // timestamp order puts the new one in the middle
    const merged = mergeAppendOnly(printed, sorted);
    expect(merged.map((i) => i.id)).toEqual(['a', 'b', 'interrupted', 'user-msg']);
    expect(merged.slice(printed.length).map((i) => i.id)).toEqual(['user-msg']); // exactly what Static would print next
  });
  it('keeps the first order and takes the updated content', () => {
    const merged = mergeAppendOnly([it_('a', '1'), it_('b', '1')], [it_('b', '2'), it_('a', '2')]);
    expect(merged).toEqual([it_('a', '2'), it_('b', '2')]);
  });
  it('drops items that are gone and appends new ones in the given order', () => {
    expect(mergeAppendOnly([it_('a'), it_('b')], [it_('c'), it_('b'), it_('d')]).map((i) => i.id)).toEqual(['b', 'c', 'd']);
  });
  it('an empty previous list is the next list', () => {
    expect(mergeAppendOnly([], [it_('x'), it_('y')]).map((i) => i.id)).toEqual(['x', 'y']);
  });
});
