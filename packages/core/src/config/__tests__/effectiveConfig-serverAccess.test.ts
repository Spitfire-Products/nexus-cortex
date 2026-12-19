// The headless server's access levers (host, auth mode, token, browser origins) are in the live effective-config catalog, so
// GET /health/config and the daily config diff can see them, and the token is shown only as set / unset.
import { describe, it, expect } from 'vitest';
import { collectEffectiveConfig } from '../effectiveConfig.js';
import { DEFAULT_SERVER_HOST, DEFAULT_SERVER_AUTH } from '../serverToken.js';

function find(env: NodeJS.ProcessEnv, key: string) {
  for (const g of collectEffectiveConfig(env)) {
    const l = g.levers.find((x) => x.key === key);
    if (l) return l;
  }
  return undefined;
}

// built from parts so no secret scanner matches a literal
const MADE_UP_TOKEN = ['not', 'a', 'real', 'token'].join('-') + '-' + 'q'.repeat(24);

describe('server access levers in the effective config', () => {
  it('all four are listed, with their code defaults read from the constants the server uses', () => {
    expect(find({}, 'CORTEX_SERVER_HOST')).toMatchObject({ codeDefault: DEFAULT_SERVER_HOST, effective: DEFAULT_SERVER_HOST, source: 'code-default' });
    expect(find({}, 'CORTEX_SERVER_AUTH')).toMatchObject({ codeDefault: DEFAULT_SERVER_AUTH, effective: DEFAULT_SERVER_AUTH, source: 'code-default' });
    expect(find({}, 'CORTEX_SERVER_CORS_ORIGINS')).toMatchObject({ source: 'code-default' });
    expect(find({}, 'CORTEX_SERVER_TOKEN')).toMatchObject({ effective: 'unset', source: 'code-default', redacted: true });
  });
  it('a value set in the environment is reported with source env', () => {
    const env = { CORTEX_SERVER_HOST: '127.0.0.1', CORTEX_SERVER_AUTH: 'token', CORTEX_SERVER_CORS_ORIGINS: 'https://a.example' };
    expect(find(env, 'CORTEX_SERVER_HOST')).toMatchObject({ effective: '127.0.0.1', source: 'env' });
    expect(find(env, 'CORTEX_SERVER_AUTH')).toMatchObject({ effective: 'token', source: 'env' });
    expect(find(env, 'CORTEX_SERVER_CORS_ORIGINS')).toMatchObject({ effective: 'https://a.example', source: 'env' });
  });
  it('the token is shown only as set, and its value appears nowhere in the dump', () => {
    const env = { CORTEX_SERVER_TOKEN: MADE_UP_TOKEN };
    expect(find(env, 'CORTEX_SERVER_TOKEN')).toMatchObject({ effective: 'SET (redacted)', source: 'env', active: true, redacted: true });
    expect(JSON.stringify(collectEffectiveConfig(env))).not.toContain(MADE_UP_TOKEN);
  });
});
