/**
 * Models Providers Command
 * List all providers
 */

import { CortexClient } from '../../client/CortexClient.js';
import { ConfigManager } from '../../config/ConfigManager.js';
import { ThemeManager } from '../../themes/ThemeManager.js';

export interface ModelsProvidersOptions {
  serverUrl?: string;
  json?: boolean;
}

export interface ProviderSummary {
  name: string;
  modelCount: number;
}

/**
 * Group the GET /models response (`{ data: [{ id, owned_by, ... }] }`) by provider.
 * The server has no providers endpoint; this works against every released server.
 * Counts are unique model ids (the registry also lists back-compat aliases under repeated ids).
 * Providers are sorted by name.
 */
export function groupModelsByProvider(response: any): ProviderSummary[] {
  const data: any[] = Array.isArray(response?.data) ? response.data : [];
  const byProvider = new Map<string, Set<string>>();
  for (const m of data) {
    if (!m || typeof m.id !== 'string') continue;
    const name = typeof m.owned_by === 'string' && m.owned_by ? m.owned_by : 'unknown';
    if (!byProvider.has(name)) byProvider.set(name, new Set());
    byProvider.get(name)!.add(m.id);
  }
  return [...byProvider.entries()]
    .map(([name, ids]) => ({ name, modelCount: ids.size }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * List all providers
 */
export async function modelsProviders(
  options: ModelsProvidersOptions = {}
): Promise<void> {
  const config = await ConfigManager.load();
  const serverUrl = options.serverUrl || config.serverUrl || 'http://localhost:4000';
  const theme = ThemeManager.getTheme();
  const client = new CortexClient(serverUrl);

  try {
    // Providers are derived from GET /models (there is no /models/providers route)
    const providers = groupModelsByProvider(await client.get('/models'));

    // JSON output
    if (options.json) {
      console.log(JSON.stringify({ providers, total: providers.length }, null, 2));
      return;
    }

    // Formatted output
    console.log(theme.colors.primary('\n Model Providers\n'));

    for (const provider of providers) {
      console.log(theme.colors.secondary(`${provider.name}:`));
      console.log(` Models: ${theme.colors.highlight(provider.modelCount.toString())}`);
      console.log();
    }

    console.log(theme.colors.muted('List models by provider: cortex models list --provider <name>'));
    console.log();

  } catch (error: any) {
    console.error(theme.colors.error(`Error: ${error.message}`));
    process.exit(1);
  }
}
