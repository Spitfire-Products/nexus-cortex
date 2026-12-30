/**
 * CORTEX_LIFT_TOOL_SURFACE (dark) through the real tool loop, both loops: with the lever on and a pinned MCP server contributing direct
 * tools, the planner call receives the tool surface (names as data), the lift note on the wire carries the tool-arrival sentence, and the
 * lift_plan / lift_tool_note events carry the evidence fields. Lever off, or no pinned tools: the planner call has no toolSurface key, the
 * note is exactly today's, and the events keep their old shape.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { APIClient, type APIResponse } from '../APIClient.js';

// F224: every orchestrator built in this file is cleaned up in afterEach, before its folders are removed (also when a test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

const PLAN = 'STUB-PLAN: 1. Call nexus-librarian__corpus_list. 2. Report.';

class ScriptedRounds extends APIClient {
  public requests: any[] = [];
  private n = 0;
  private data(): any {
    this.n++;
    const usage = { input_tokens: 1000 * this.n, output_tokens: 5 };
    if (this.n === 1) return { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo hi', description: 'look' } }], stop_reason: 'tool_use', usage };
    return { id: `m${this.n}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'FINAL: done.' }], stop_reason: 'end_turn', usage };
  }
  override async sendRequest(req: any): Promise<APIResponse> { this.requests.push(JSON.parse(JSON.stringify(req.messages))); return { data: this.data(), status: 200, headers: {} }; }
  override streamRequest(req: any): any {
    this.requests.push(JSON.parse(JSON.stringify(req.messages)));
    const d = this.data();
    async function* none(): AsyncGenerator<any> { /* finalMessage carries the content */ }
    return { chunks: none(), finalMessage: Promise.resolve(d) };
  }
}

const mcpTool = (raw: string, essential: boolean) => ({
  name: `nexus-librarian__${raw}`,
  description: `Tool ${raw} of the library server. More text that must not appear.`,
  schema: { type: 'object', properties: {} },
  ...(essential ? { discoveryTier: 'essential' as const } : {}),
  metadata: { source: 'mcp', serverName: 'nexus-librarian', rawToolName: raw, mcpTool: true },
});

describe('CORTEX_LIFT_TOOL_SURFACE (loop integration)', () => {
  let dir: string;
  const PINNED: Record<string, string> = { CORTEX_LIFT_PLAN: 'true', CORTEX_ENDTURN_RESOLVER: 'false', CORTEX_ENDTURN_GATE: 'false', CORTEX_LIFT_NUDGE: 'true', CORTEX_INVENTORY: '0', CORTEX_LIFT_PLAN_TOOL_ROUNDS: '1', ENABLE_DEFERRED_TOOL_LOADING: 'true', CORTEX_TOOL_ANCHOR: 'bash-edit' };
  const LEVERS = ['CORTEX_LIFT_TOOL_SURFACE', 'CORTEX_LIFT_PLAN_INTERACTIVE', 'CORTEX_INTERACTIVE_PROFILE'];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lts-int-'));
    for (const k of [...Object.keys(PINNED), ...LEVERS]) saved[k] = process.env[k];
    for (const [k, v] of Object.entries(PINNED)) process.env[k] = v;
    for (const k of LEVERS) delete process.env[k];
    if (!process.env.ANTHROPIC_API_KEY) { saved.ANTHROPIC_API_KEY = undefined; process.env.ANTHROPIC_API_KEY = 'test-placeholder-not-used'; }
  });
  afterEach(async () => {
    await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined)));
    // cleanup() does not wait for the harness's background writes (event appends, registry files): the pause lets them land before a removal.
    await new Promise((r) => setTimeout(r, 150));
    for (const k of [...Object.keys(PINNED), ...LEVERS]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    if ('ANTHROPIC_API_KEY' in saved && saved.ANTHROPIC_API_KEY === undefined) delete process.env.ANTHROPIC_API_KEY;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function run(mode: 'sendMessage' | 'streamMessage', withMcp: boolean) {
    const api = new ScriptedRounds();
    const orch = await createOrchestrator({
      defaultModelId: 'claude-haiku-4-5', projectPath: dir, storageDir: path.join(dir, '.cortex/sessions'), stateDir: path.join(dir, 'state'), debug: !!process.env.TS_DEBUG,
      loopControl: { maxConsecutiveErrors: 999, maxToolIterations: 20, maxLoopRepetitions: 999 },
      __apiClientOverride: api,
    } as any, { enablePermissions: false });
    built.push(orch);
    await orch.createSession(dir, 'claude-haiku-4-5');
    orch.setApprovalMode({ autoApproveActions: true });
    if (withMcp) vi.spyOn(orch as any, 'getInjectedMcpTools').mockReturnValue([mcpTool('corpus_search', true), mcpTool('corpus_list', true), mcpTool('corpus_add', false)]);
    const planSpy = vi.spyOn((orch as any).helperMiddleware, 'generateTaskPlan').mockResolvedValue(PLAN);
    const events: any[] = [];
    const store = (orch as any).getDecisionStore();
    if (store) { const real = store.recordEvent.bind(store); vi.spyOn(store, 'recordEvent').mockImplementation(async (e: any) => { events.push(e); return real(e); }); }
    if (mode === 'sendMessage') await orch.sendMessage('do the task');
    else for await (const _c of orch.streamMessage('do the task')) { /* drain */ }
    await orch.cleanup().catch(() => {});
    const wire = api.requests.map((r) => JSON.stringify(r));
    return { planArgs: planSpy.mock.calls.map((c) => c[0] as any), wire, events };
  }

  for (const mode of ['sendMessage', 'streamMessage'] as const) {
    it(`${mode}: lever on + pinned server → planner gets the surface, note carries the sentence, events carry the evidence`, async () => {
      process.env.CORTEX_LIFT_TOOL_SURFACE = 'on';
      const r = await run(mode, true);
      expect(r.planArgs.length).toBe(1);
      expect(r.planArgs[0].toolSurface.tools.map((t: any) => t.name)).toEqual(['nexus-librarian__corpus_search', 'nexus-librarian__corpus_list']);
      expect(r.planArgs[0].toolSurface.deferredByServer).toEqual({ 'nexus-librarian': 1 });
      const sentence = 'Now directly callable: nexus-librarian__corpus_search, nexus-librarian__corpus_list (+1 more from these servers via SearchTools). If the request named one of them, call it now.';
      expect(r.wire.some((w) => w.includes(sentence))).toBe(true);
      const plan = r.events.find((e) => e.kind === 'lift_plan');
      expect(plan.detail.toolSurface).toEqual({ servers: ['nexus-librarian'], tools: 2, chars: expect.any(Number) });
      expect(plan.detail.toolSurface.chars).toBeGreaterThan(100);
      expect(plan.detail.planNamesTool).toBe(true);
      const note = r.events.find((e) => e.kind === 'lift_tool_note');
      expect(note.detail).toMatchObject({ servers: ['nexus-librarian'], tools: 2 });
    }, 60_000);

    it(`${mode}: lever on, no pinned tool → inert (no key, no sentence, old event shape plus empty evidence)`, async () => {
      process.env.CORTEX_LIFT_TOOL_SURFACE = 'on';
      const r = await run(mode, false);
      expect('toolSurface' in r.planArgs[0]).toBe(false);
      expect(r.wire.some((w) => w.includes('Now directly callable'))).toBe(false);
      expect(r.events.find((e) => e.kind === 'lift_tool_note')).toBeUndefined();
      const plan = r.events.find((e) => e.kind === 'lift_plan');
      expect(plan.detail.toolSurface).toEqual({ servers: [], tools: 0, chars: 0 });
      expect(plan.detail.planNamesTool).toBe(false);
    }, 60_000);

    it(`${mode}: lever off (unset) + pinned server → exactly today's: no toolSurface key, no sentence, no new event fields`, async () => {
      const r = await run(mode, true);
      expect('toolSurface' in r.planArgs[0]).toBe(false);
      expect(r.wire.some((w) => w.includes('Now directly callable'))).toBe(false);
      expect(r.events.find((e) => e.kind === 'lift_tool_note')).toBeUndefined();
      const plan = r.events.find((e) => e.kind === 'lift_plan');
      expect('toolSurface' in plan.detail).toBe(false);
      expect('planNamesTool' in plan.detail).toBe(false);
      expect(r.wire.some((w) => w.includes('Your tool set has expanded'))).toBe(true); // the existing note still rides
    }, 60_000);
  }
});
