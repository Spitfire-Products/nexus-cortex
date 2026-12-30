/**
 * SendMessageOptions.noTools through the real non-streaming turn: the provider request carries NO tool, and the text announcing deferred / MCP tools is not in
 * the message either. Without the flag (the default) the same turn carries the tools and the announcement, so the flag is the only difference.
 * A scripted API client stands in for the provider: no model, no network.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { APIClient, type APIResponse } from '../APIClient.js';

// F224: every orchestrator built in this file is cleaned up in afterEach, before its folders are removed (also when a test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

class Scripted extends APIClient {
  public requests: Array<{ tools: number; wire: string }> = [];
  override async sendRequest(req: any): Promise<APIResponse> {
    this.requests.push({ tools: Array.isArray(req.tools) ? req.tools.length : 0, wire: JSON.stringify(req.messages ?? req) });
    return { data: { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: '{"steps":[]}' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }, status: 200, headers: {} };
  }
}

describe('SendMessageOptions.noTools', () => {
  let dir: string;
  const PINNED: Record<string, string> = { ENABLE_DEFERRED_TOOL_LOADING: 'true', CORTEX_ENDTURN_GATE: 'false', CORTEX_ENDTURN_RESOLVER: 'false', CORTEX_LIFT_PLAN: 'false', CORTEX_INVENTORY: '0', CORTEX_HOOKS: 'off' };
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notools-'));
    for (const [k, v] of Object.entries(PINNED)) { saved[k] = process.env[k]; process.env[k] = v; }
    saved.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY; if (!process.env.ANTHROPIC_API_KEY) process.env.ANTHROPIC_API_KEY = 'test-placeholder-not-used';
  });
  afterEach(async () => {
    await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined)));
    // cleanup() does not wait for the harness's background writes (event appends, registry files): the pause lets them land before a removal.
    await new Promise((r) => setTimeout(r, 150));
    for (const k of [...Object.keys(PINNED), 'ANTHROPIC_API_KEY']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function turn(opts: Record<string, unknown>) {
    const api = new Scripted();
    const orch = await createOrchestrator({ defaultModelId: 'claude-haiku-4-5', projectPath: dir, storageDir: path.join(dir, '.cortex/sessions'), stateDir: path.join(dir, 'state'), __apiClientOverride: api } as any, { enablePermissions: false });
    built.push(orch);
    await orch.createSession(dir, 'claude-haiku-4-5');
    const res = await orch.sendMessage('Say it as JSON.', opts as any);
    await orch.cleanup().catch(() => {});
    return { api, res };
  }

  it('default: the request carries tools and the announcement of the deferred ones', async () => {
    const { api } = await turn({});
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]!.tools).toBeGreaterThan(0);
    expect(api.requests[0]!.wire).toContain('list_sessions');
    expect(api.requests[0]!.wire).toContain('Available Slash Commands');
  });

  it('noTools: no tool in the request, no announcement of tools, and the answer comes back as text', async () => {
    const { api, res } = await turn({ noTools: true });
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]!.tools).toBe(0);
    expect(api.requests[0]!.wire).not.toContain('list_sessions'); expect(api.requests[0]!.wire).not.toContain('search_tools'); expect(api.requests[0]!.wire).not.toContain('Available Slash Commands'); expect(api.requests[0]!.wire).not.toContain('Repository State');
    expect(JSON.stringify(res.content)).toContain('{\\"steps\\":[]}');
  });

  it('noTools: false is the same as the default', async () => {
    const a = await turn({}); const b = await turn({ noTools: false });
    expect(b.api.requests[0]!.tools).toBe(a.api.requests[0]!.tools);
  });
});
