import { describe, it, expect } from 'vitest';
import { harnessUnattendedEnv, userUnattendedValue, desktopChildEnv, UNATTENDED_ENV, UNATTENDED_MARK_ENV } from '../desktopUnattended.js';
import { collectEffectiveConfig } from '../effectiveConfig.js';

const H = { [UNATTENDED_ENV]: '1', [UNATTENDED_MARK_ENV]: 'harness' };
describe('NEXUS_DESKTOP_UNATTENDED under the harness', () => {
  it('unset or blank: the harness default (1, marked); a user 0 or 1 wins and nothing is added', () => {
    expect(harnessUnattendedEnv({})).toEqual(H); expect(harnessUnattendedEnv({ [UNATTENDED_ENV]: ' ' })).toEqual(H);
    expect(harnessUnattendedEnv({ [UNATTENDED_ENV]: '0' })).toBeUndefined(); expect(harnessUnattendedEnv({ [UNATTENDED_ENV]: '1' })).toBeUndefined(); expect(harnessUnattendedEnv({ [UNATTENDED_ENV]: 'off' })).toBeUndefined();
  });
  it('the harness\'s own earlier value is not the user\'s (a reconnect, a child process); a user value over a marked one is not possible to tell, the mark wins', () => {
    expect(userUnattendedValue({ [UNATTENDED_ENV]: '1', [UNATTENDED_MARK_ENV]: 'harness' })).toBeUndefined();
    expect(userUnattendedValue({ [UNATTENDED_ENV]: '0' })).toBe('0'); expect(harnessUnattendedEnv({ ...H })).toEqual(H);
  });
  it('doctor shows the mode the embedded server will run in: unattended by default, the user\'s value otherwise', () => {
    expect(desktopChildEnv('doctor', {})[UNATTENDED_ENV]).toBe('1'); expect(desktopChildEnv('doctor', { [UNATTENDED_ENV]: '0' })[UNATTENDED_ENV]).toBe('0');
    expect(desktopChildEnv('doctor', H)[UNATTENDED_ENV]).toBe('1'); expect(UNATTENDED_MARK_ENV in desktopChildEnv('doctor', H)).toBe(false);
  });
  it('setup-permissions stays interactive (0) whatever the harness set, unless the user forces 1', () => {
    expect(desktopChildEnv('setup-permissions', {})[UNATTENDED_ENV]).toBe('0'); expect(desktopChildEnv('setup-permissions', H)[UNATTENDED_ENV]).toBe('0');
    expect(desktopChildEnv('setup-permissions', { [UNATTENDED_ENV]: '0' })[UNATTENDED_ENV]).toBe('0');
    expect(desktopChildEnv('setup-permissions', { [UNATTENDED_ENV]: '1' })[UNATTENDED_ENV]).toBe('1'); expect(desktopChildEnv('setup-permissions', { [UNATTENDED_ENV]: 'true' })[UNATTENDED_ENV]).toBe('true');
    expect(desktopChildEnv('setup-permissions', { PATH: '/x' }).PATH).toBe('/x');
  });
  it('the effective config shows the effective value and says harness default vs user', () => {
    const find = (env: NodeJS.ProcessEnv) => collectEffectiveConfig(env).flatMap((g) => g.levers).find((l) => l.key === UNATTENDED_ENV)!;
    expect(find({})).toMatchObject({ effective: '1', source: 'code-default' });
    expect(find(H)).toMatchObject({ effective: '1', source: 'code-default' });
    expect(find({ [UNATTENDED_ENV]: '0' })).toMatchObject({ effective: '0', source: 'env' });
    expect(find({ [UNATTENDED_ENV]: '1' })).toMatchObject({ effective: '1', source: 'env' });
  });
});
