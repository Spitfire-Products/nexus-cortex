/**
 * /config routes — read and write .env settings via HTTP
 *
 * GET  /config        — summary (providers, model, debug, mentorship)
 * GET  /config/keys   — list all setting keys
 * GET  /config/:key   — get single value (masks secrets)
 * PUT  /config/:key   — set value, hot-apply when possible
 */
import { Router, Request, Response } from 'express';
import {
  SettingsLoader,
  setGlobalSetting,
  SETTINGS_METADATA,
  getRuntimeConfigEntry,
  isLiveToggleable,
  isValidEnvKey,
} from '@nexus-cortex/core';
import { getServerOrchestrator } from './messages.js';

export const configRouter = Router();

function getProjectPath(): string {
  return process.env.PROJECT_PATH || process.cwd();
}

/**
 * Only settings the harness knows (the schema, plus the live-toggleable runtime ones) are readable and writable here. Any other name
 * is a plain environment variable of the server process (GH_TOKEN, AWS_*, ...) and is none of this route's business.
 */
function knownSetting(key: string): { known: boolean; secret: boolean } {
  if (!isValidEnvKey(key)) return { known: false, secret: false };
  const meta = SETTINGS_METADATA.find(s => s.key === key);
  const known = !!meta || isLiveToggleable(key);
  // a name that looks like a credential is masked even when the schema does not mark it secret
  const secret = !!meta?.secret || meta?.type === 'secret' || /(_API_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSPHRASE|_CREDENTIALS?)$/i.test(key);
  return { known, secret };
}

function mask(value: string): string {
  return value.length > 8 ? value.substring(0, 4) + '...' + value.substring(value.length - 4) : value ? '****' : '';
}

function notFound(res: Response, key: string): void {
  res.status(404).json({ error: { type: 'not_found', message: `Unknown setting: ${key.slice(0, 80).replace(/[^\x20-\x7e]/g, '?')}` } });
}

configRouter.get('/config', (req: Request, res: Response) => {
  try {
    const loader = new SettingsLoader(getProjectPath());
    const summary = loader.getSummary();
    res.json(summary);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

configRouter.get('/config/keys', (_req: Request, res: Response) => {
  const keys = SETTINGS_METADATA.map(s => s.key);
  res.json({ keys });
});

configRouter.get('/config/:key', (req: Request, res: Response) => {
  try {
    const { key } = req.params;
    const { known, secret } = knownSetting(key);
    if (!known) { notFound(res, key); return; }
    const loader = new SettingsLoader(getProjectPath());
    const value = loader.get(key as any) || process.env[key] || '';

    res.json({ key, value: secret ? mask(value) : value, live: isLiveToggleable(key) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

configRouter.put('/config/:key', (req: Request, res: Response) => {
  try {
    const { key } = req.params;
    if (!knownSetting(key).known) { notFound(res, key); return; }
    const { value } = req.body ?? {};

    if (value === undefined) {
      res.status(400).json({ error: 'Missing "value" in request body' });
      return;
    }
    // the value becomes one line of ~/.cortex/.env: a line break would add a second setting
    if (/[\r\n\0]/.test(String(value))) {
      res.status(400).json({ error: { type: 'invalid_request_error', message: 'The value may not contain a line break' } });
      return;
    }

    // Harness config is GLOBAL: write a single sparse override to ~/.cortex/.env (not a
    // full-file regen at PROJECT_PATH, which would re-freeze every lever).
    const written = setGlobalSetting(key as any, String(value));
    if (!written.success) {
      res.status(400).json({ error: { type: 'invalid_request_error', message: written.error ?? 'The setting was not accepted' } });
      return;
    }
    process.env[key] = String(value);

    const entry = getRuntimeConfigEntry(key);
    if (entry?.tier === 'config' && entry.mapper) {
      const orchestrator = getServerOrchestrator();
      if (orchestrator) {
        orchestrator.updateRuntimeConfig(entry.mapper(String(value)));
      }
    }

    const live = isLiveToggleable(key);
    res.json({ key, value: String(value), live, applied: live });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});
