/**
 * The orchestrator's MCP branch asks the permission system before it forwards a WRITE-class MCP tool (the librarian's corpus_add / corpus_remove /
 * corpus_refresh) and never for the read tools. Drives the real handleToolCalls on a minimal stand-in `this` (like optionalSurfacePins.test.ts).
 */
import { describe, it, expect, vi } from 'vitest';
import { CortexOrchestrator } from '../CortexOrchestrator.js';

const proto = CortexOrchestrator.prototype as any;

function fake(check: (name: string, input: unknown) => Promise<{ allowed: boolean; reason?: string }> | { allowed: boolean; reason?: string } | null, tools: Array<{ serverName: string; name: string }>) {
  const callTool = vi.fn(async (_s: string, raw: string) => ({ content: [{ type: 'text', text: `ran ${raw}` }], isError: false }));
  const checkPermission = vi.fn(async (name: string, input: unknown) => (check as any)(name, input));
  const self: any = {
    config: { debug: false }, currentSessionId: 'sess', currentModelId: 'm', currentConversationId: 'c', turnNumber: 1, approvalMode: { autoApproveActions: false },
    mcpManager: { getAllTools: () => tools.map((t) => ({ ...t, description: 'd', inputSchema: { type: 'object', properties: {} } })), getServerNames: () => [...new Set(tools.map((t) => t.serverName))], callTool },
    permissionsMiddleware: check === null ? undefined : { checkPermission },
    executorRegistry: { hasExecutor: () => false, getExecutorNames: () => [] },
    pendingPlanFieldRejects: [], getDecisionStore: () => undefined,
    maybeBlockLoopingTool: async () => undefined, maybeBlockSliceRead: () => undefined, processToolTraining: async (_u: unknown, r: unknown) => r,
    processToolResult: (_n: string, c: string) => ({ content: c, isError: false }),
    runFrameAction: async () => undefined,
  };
  for (const k of ['getMcpServerForTool', 'getRawMcpToolName', 'isRetryableError']) self[k] = proto[k];
  return { self, callTool, checkPermission };
}
const TOOLS = ['corpus_list', 'corpus_search', 'corpus_answer', 'corpus_add', 'corpus_remove', 'corpus_refresh', 'corpus_scope'].map((name) => ({ serverName: 'nexus-librarian', name }));
const run = async (self: any, name: string, input: object = { path: '/docs' }) => (await proto.handleToolCalls.call(self, [{ id: 'u1', name, input }], new AbortController().signal))[0];

describe('write-class MCP tools are gated in the MCP branch', () => {
  it('asks under the canonical name; a refusal stops the call (the server never runs it) and tells the model to stop and ask', async () => {
    const { self, callTool, checkPermission } = fake(() => ({ allowed: false, reason: 'nexus-librarian__corpus_add requires approval' }), TOOLS);
    const r = await run(self, 'nexus-librarian__corpus_add');
    expect(checkPermission).toHaveBeenCalledTimes(1); expect(checkPermission.mock.calls[0]![0]).toBe('nexus-librarian__corpus_add'); expect(checkPermission.mock.calls[0]![1]).toEqual({ path: '/docs' });
    expect(callTool).not.toHaveBeenCalled(); expect(r.is_error).toBe(true); expect(r.content).toMatch(/USER REJECTED THIS OPERATION/); expect(r.content).toMatch(/STOP/);
  });
  it('an approval lets the call through, once', async () => {
    const { self, callTool, checkPermission } = fake(() => ({ allowed: true }), TOOLS);
    const r = await run(self, 'nexus-librarian__corpus_remove', { id: 'x' });
    expect(checkPermission).toHaveBeenCalledTimes(1); expect(callTool).toHaveBeenCalledTimes(1); expect(callTool.mock.calls[0]!.slice(0, 3)).toEqual(['nexus-librarian', 'corpus_remove', { id: 'x' }]); expect(r.is_error).toBeFalsy(); expect(r.content).toContain('ran corpus_remove');
  });
  it('all four write tools ask; corpus_list / corpus_search / corpus_answer are never asked and always run', async () => {
    const { self, callTool, checkPermission } = fake(() => ({ allowed: true }), TOOLS);
    for (const t of ['corpus_add', 'corpus_remove', 'corpus_refresh', 'corpus_scope']) await run(self, `nexus-librarian__${t}`);
    expect(checkPermission.mock.calls.map((c) => c[0])).toEqual(['nexus-librarian__corpus_add', 'nexus-librarian__corpus_remove', 'nexus-librarian__corpus_refresh', 'nexus-librarian__corpus_scope']);
    checkPermission.mockClear(); callTool.mockClear();
    for (const t of ['corpus_list', 'corpus_search', 'corpus_answer']) await run(self, `nexus-librarian__${t}`, { query: 'x y' });
    expect(checkPermission).not.toHaveBeenCalled(); expect(callTool).toHaveBeenCalledTimes(3);
  });
  it('the un-prefixed back-compat name is gated too (it resolves to the same server + raw tool)', async () => {
    const { self, callTool, checkPermission } = fake(() => ({ allowed: false, reason: 'no' }), TOOLS);
    const r = await run(self, 'corpus_add'); expect(checkPermission.mock.calls[0]![0]).toBe('nexus-librarian__corpus_add'); expect(callTool).not.toHaveBeenCalled(); expect(r.is_error).toBe(true);
  });
  it('a tool of another server with the same raw name is not a write tool; nothing is asked', async () => {
    const { self, callTool, checkPermission } = fake(() => ({ allowed: false, reason: 'no' }), [{ serverName: 'other', name: 'corpus_add' }]);
    await run(self, 'other__corpus_add'); expect(checkPermission).not.toHaveBeenCalled(); expect(callTool).toHaveBeenCalledTimes(1);
  });
  it('with no permissions middleware nothing is asked (same as every other tool)', async () => {
    const { self, callTool } = fake(null, TOOLS); await run(self, 'nexus-librarian__corpus_add'); expect(callTool).toHaveBeenCalledTimes(1);
  });
});

const ONTO = ['data_describe', 'data_query', 'data_sql', 'data_detect', 'data_connect', 'data_approve', 'data_remove'].map((name) => ({ serverName: 'nexus-ontology', name }));
describe('the ontology setup tools (data_connect / data_approve / data_remove) are gated the same way', () => {
  it('each asks under its canonical name; a refusal stops the call before the server runs it', async () => {
    for (const t of ['data_connect', 'data_approve', 'data_remove']) {
      const { self, callTool, checkPermission } = fake(() => ({ allowed: false, reason: `nexus-ontology__${t} requires approval` }), ONTO);
      const r = await run(self, `nexus-ontology__${t}`, { kind: 'sqlite', path: '/data/shop.db', name: 'x' });
      expect(checkPermission).toHaveBeenCalledTimes(1); expect(checkPermission.mock.calls[0]![0]).toBe(`nexus-ontology__${t}`); expect(callTool).not.toHaveBeenCalled(); expect(r.is_error).toBe(true); expect(r.content).toMatch(/USER REJECTED THIS OPERATION/);
    }
  });
  it('an approval lets data_connect through with its arguments untouched (the dry-run flag included)', async () => {
    const { self, callTool, checkPermission } = fake(() => ({ allowed: true }), ONTO); const args = { kind: 'sqlite', path: '/data/shop.db', dry_run: true };
    const r = await run(self, 'nexus-ontology__data_connect', args);
    expect(checkPermission.mock.calls[0]![1]).toEqual(args); expect(callTool.mock.calls[0]!.slice(0, 3)).toEqual(['nexus-ontology', 'data_connect', args]); expect(r.is_error).toBeFalsy();
  });
  it('data_describe / data_query / data_sql / data_detect (it only looks) are never asked and always run', async () => {
    const { self, callTool, checkPermission } = fake(() => ({ allowed: false, reason: 'no' }), ONTO);
    for (const t of ['data_describe', 'data_query', 'data_sql', 'data_detect']) await run(self, `nexus-ontology__${t}`, { question: 'total qty' });
    expect(checkPermission).not.toHaveBeenCalled(); expect(callTool).toHaveBeenCalledTimes(4);
  });
  it('a same-named tool of another server is not gated (and with the ontology server absent nothing here is consulted at all)', async () => {
    const { self, callTool, checkPermission } = fake(() => ({ allowed: false, reason: 'no' }), [{ serverName: 'other', name: 'data_connect' }]);
    await run(self, 'other__data_connect'); expect(checkPermission).not.toHaveBeenCalled(); expect(callTool).toHaveBeenCalledTimes(1);
  });
});
