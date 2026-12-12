/**
 * Models Providers Command
 * List all providers
 */

import { OrchestratorClient } from '../../orchestrator/OrchestratorClient.js';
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
  const theme = ThemeManager.getTheme();

  // Same client, mode rule and serverUrl resolution as `cortex models list`:
  // direct mode runs in-process and needs no running server.
  const mode = process.env.CORTEX_MODE === 'server' ? 'server' : 'direct';
  const serverUrl = options.serverUrl || ConfigManager.get('serverUrl');
  const client = new OrchestratorClient({
    mode,
    serverUrl,
    debug: process.env.DEBUG === 'true'
  });

  try {
    await client.initialize();
    const models = await client.listModels();
    // Providers are derived from the model list (there is no providers route)
    const providers = groupModelsByProvider({
      data: models.map((m: any) => ({ id: m?.id, owned_by: m?.owned_by }))
    });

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
    const target = mode === 'server' ? `mode server, ${serverUrl || 'default server URL'}` : 'mode direct';
    console.error(theme.colors.error(`Error: could not list models (${target}): ${error?.message ?? error}`));
    process.exitCode = 1;
  } finally {
    // Release MCP sockets / watchers so the process exits instead of hanging
    await client.disconnect();
  }
}
