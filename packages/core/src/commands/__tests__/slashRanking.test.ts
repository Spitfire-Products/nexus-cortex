import { describe, it, expect } from 'vitest';
import { rankSlashEntries, scoreSlashEntry, noSlashMatchLine, ellipsize, type SlashEntry } from '../slashRanking.js';

const e = (name: string, description = '', sub?: string, altName?: string): SlashEntry => ({ fullPath: sub ? `/${name} ${sub}` : `/${name}`, name, sub, altName, description });
const REG = [
  e('help', 'Show help'), e('model', 'Switch model', undefined, 'm'), e('theme', 'Pick a theme'), e('mentorship', 'Mentorship settings'),
  e('session', 'Sessions'), e('session', 'List sessions', 'list'), e('session', 'Checkpoint', 'checkpoint'), e('cache', 'Cache'),
  e('cache', 'Cache metrics', 'metrics'), e('doctor', 'Check the install; shows help'),
];
const names = (q: string) => rankSlashEntries(q, REG).map(x => x.fullPath);

describe('rankSlashEntries', () => {
  it('prefix first, then contains (the "he" case)', () => {
    const r = names('he');
    expect(r[0]).toBe('/help');
    expect(r.indexOf('/theme')).toBeGreaterThan(0);
    expect(r.indexOf('/theme')).toBeLessThan(r.indexOf('/doctor'));
  });
  it('exact name beats everything', () => expect(names('model')[0]).toBe('/model'));
  it('alias prefix', () => expect(names('m')[0]).toBe('/model'));
  it('the same score: top-level before sub-commands, registry order kept', () => {
    expect(names('session')).toEqual(['/session', '/session list', '/session checkpoint']);
  });
  it('a sub-command word', () => expect(names('list')).toContain('/session list'));
  it('"session l" matches the path', () => expect(names('session l')).toEqual(['/session list']));
  it('leading slash is optional', () => expect(names('/he')).toEqual(names('he')));
  it('description words only from 2 letters', () => {
    expect(names('check')).toContain('/doctor'); expect(names('x')).toEqual([]);
  });
  it('no match gives an empty list', () => expect(names('zzzq')).toEqual([]));
  it('empty query: every entry, top-level commands first, registry order kept', () => expect(names('')).toEqual([...REG.filter(x => !x.sub), ...REG.filter(x => x.sub)].map(x => x.fullPath)));
  it('scoreSlashEntry: 0 for a miss', () => expect(scoreSlashEntry('qqq', REG[0]!)).toBe(0));
});

describe('no-match line and ellipsis', () => {
  it('names what was typed', () => { expect(noSlashMatchLine('/zzzq')).toBe('No commands match "/zzzq"'); expect(noSlashMatchLine('zzzq')).toBe('No commands match "/zzzq"'); });
  it('ellipsize cuts with …, never a hard cut', () => {
    expect(ellipsize('values never reach the model', 14)).toBe('values never…');
    expect(ellipsize('short', 14)).toBe('short');
    expect(ellipsize('abc', 0)).toBe('');
  });
});
