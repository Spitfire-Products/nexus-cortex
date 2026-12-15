import { describe, it, expect } from 'vitest';
import { aboutLines } from './aboutLines.js';

describe('aboutLines', () => {
  it('four plain lines: version, model, session id8, folder', () => {
    expect(aboutLines({ version: 'nexus-cortex 4.1.0', model: 'm1', sessionId: '67dd864d-aaaa', cwd: '/w' })).toEqual([
      'nexus-cortex 4.1.0', '  model:   m1', '  session: 67dd864d', '  folder:  /w',
    ]);
  });
  it('says so when there is no session yet, and has no escape sequences', () => {
    const l = aboutLines({ version: 'nexus-cortex v', model: 'm', cwd: '/w' });
    expect(l[2]).toBe('  session: (none yet)');
    // eslint-disable-next-line no-control-regex
    expect(l.join('\n')).not.toMatch(/\x1b/);
  });
});
