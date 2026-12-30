/**
 * Discovery acceptance (field reports 2026-12-11, librarian + ontology): with a surface ON, a fresh OR RESUMED session is told — in the request the model actually receives,
 * without the user naming a tool — that the corpus_* / data_* tools exist, what each is for and when to use which. Read from the assembled request of the real
 * orchestrator, on BOTH the non-streaming (sendMessage) and the streaming (streamMessage) path. With both surfaces OFF nothing is added; other servers' groups are unchanged.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { APIClient, type APIResponse } from '../APIClient.js';
import { buildMcpAnnouncement, mcpServerOfTool, OPTIONAL_ANNOUNCED_SERVERS } from '../mcpAnnouncement.js';

// F224: every orchestrator built in this file is cleaned up in afterEach, before its folders are removed (also when a test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

class Capture extends APIClient {
  public requests: string[] = [];
  private data(): any { return { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'FINAL: done.' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }; }
  override async sendRequest(req: any): Promise<APIResponse> { this.requests.push(JSON.stringify(req.messages)); return { data: this.data(), status: 200, headers: {} }; }
  override streamRequest(req: any): any { this.requests.push(JSON.stringify(req.messages)); const d = this.data(); async function* none(): AsyncGenerator<any> { /* finalMessage carries the content */ } return { chunks: none(), finalMessage: Promise.resolve(d) }; }
}
const t = (server: string, raw: string) => ({ name: `${server}__${raw}`, description: `d ${raw}`, schema: { type: 'object', properties: {} }, metadata: { source: 'mcp', serverName: server, rawToolName: raw, mcpTool: true } });
const LIB = ['corpus_list', 'corpus_search', 'corpus_answer', 'corpus_add', 'corpus_remove', 'corpus_refresh', 'corpus_scope'].map((r) => t('nexus-librarian', r));
const DATA = ['data_describe', 'data_query', 'data_sql', 'data_detect', 'data_connect', 'data_approve', 'data_remove'].map((r) => t('nexus-ontology', r));
const BROWSER = [t('nexus-browser', 'browse'), t('nexus-browser', 'scan')];

describe('buildMcpAnnouncement (the one function both request paths call)', () => {
  it('fresh session, both surfaces on: purpose + when-to-use for every question tool + setup guidance, with the real tool names', () => {
    const a = buildMcpAnnouncement([...LIB, ...DATA], { firstTurn: true, optionalAnnounced: false }); const x = a.text!;
    expect(a.optional).toBe(true);
    expect(x).toContain('## nexus-librarian\n7 tools: nexus-librarian__corpus_list');
    expect(x).toMatch(/Cited answers from the user's own document libraries/);
    expect(x).toMatch(/- nexus-librarian__corpus_answer: a question about the user's documents/); expect(x).toMatch(/- nexus-librarian__corpus_search: find which files and passages/); expect(x).toMatch(/- nexus-librarian__corpus_list: which libraries exist and which are searched/);
    expect(x).toMatch(/set a library up when the user asks .*corpus_add with dry_run: true first/s);
    expect(x).toContain('## nexus-ontology\n7 tools:'); expect(x).toMatch(/Numbers and facts from the user's own databases/);
    expect(x).toMatch(/- nexus-ontology__data_query: a figure from the user's data/); expect(x).toMatch(/- nexus-ontology__data_describe: what can be asked/); expect(x).toMatch(/data_detect looks for one \(it only looks\); data_connect connects it read-only/);
    expect(x.startsWith('<harness-note source="automated-harness" from-user="false">\n# MCP Server Instructions')).toBe(true);
  });
  it('a read-only server (no setup tools in the request) gets no setup paragraph and no line for a tool that is not there', () => {
    const x = buildMcpAnnouncement(LIB.slice(0, 3), { firstTurn: true, optionalAnnounced: false }).text!;
    expect(x).toContain('3 tools:'); expect(x).not.toMatch(/corpus_add/); expect(x).toMatch(/corpus_answer: a question/);
  });
  it('other servers: the group is byte for byte the pre-existing format, and a session without the optional servers is unchanged', () => {
    const legacy = `<harness-note source="automated-harness" from-user="false">\n# MCP Server Instructions\n\nThe following MCP servers are connected and their tools are available:\n\n## nexus-browser\n2 tools: nexus-browser__browse, nexus-browser__scan\n</harness-note>`;
    const a = buildMcpAnnouncement(BROWSER, { firstTurn: true, optionalAnnounced: false }); expect(a.text).toBe(legacy); expect(a.optional).toBe(false);
    expect(buildMcpAnnouncement(BROWSER, { firstTurn: false, optionalAnnounced: false }).text).toBeNull();   // resumed session, no optional surface: still nothing (as before)
    expect(buildMcpAnnouncement([], { firstTurn: true, optionalAnnounced: false }).text).toBeNull();          // both surfaces OFF and nothing pinned: no announcement at all
  });
  it('a resumed session (not turn 0) announces ONLY the optional groups, once', () => {
    const mixed = [...BROWSER, ...LIB];
    const first = buildMcpAnnouncement(mixed, { firstTurn: false, optionalAnnounced: false }); expect(first.optional).toBe(true); expect(first.text).toContain('## nexus-librarian'); expect(first.text).not.toContain('nexus-browser');
    expect(buildMcpAnnouncement(mixed, { firstTurn: false, optionalAnnounced: true }).text).toBeNull();
  });
  it('mcpServerOfTool and the announced-server set', () => { expect(mcpServerOfTool({ name: 'nexus-librarian__corpus_list' })).toBe('nexus-librarian'); expect([...OPTIONAL_ANNOUNCED_SERVERS].sort()).toEqual(['nexus-librarian', 'nexus-ontology']); });
});

describe('the assembled request (real orchestrator, stream AND non-stream)', () => {
  let dir: string; const saved: Record<string, string | undefined> = {};
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osa-')); for (const k of ['ANTHROPIC_API_KEY', 'CORTEX_PROFILE']) saved[k] = process.env[k]; if (!process.env.ANTHROPIC_API_KEY) process.env.ANTHROPIC_API_KEY = 'test-placeholder-not-used'; process.env.CORTEX_PROFILE = 'standard'; });
  // cleanup() does not wait for the harness's background writes (event appends, registry files): the pause lets them land before a removal.
  afterEach(async () => { await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined))); await new Promise((r) => setTimeout(r, 150)); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  async function sessionRun(mode: 'sendMessage' | 'streamMessage', tools: unknown[], opts: { resumedAtTurn?: number; messages?: number } = {}) {
    const api = new Capture();
    const orch = await createOrchestrator({ defaultModelId: 'claude-haiku-4-5', projectPath: dir, storageDir: path.join(dir, '.cortex/sessions'), stateDir: path.join(dir, 'state'), loopControl: { maxConsecutiveErrors: 99, maxToolIterations: 5, maxLoopRepetitions: 99 }, __apiClientOverride: api } as any, { enablePermissions: false });
    built.push(orch);
    await orch.createSession(dir, 'claude-haiku-4-5'); orch.setApprovalMode({ autoApproveActions: true });
    vi.spyOn(orch as any, 'getInjectedMcpTools').mockReturnValue(tools);
    if (opts.resumedAtTurn !== undefined) (orch as any).turnNumber = opts.resumedAtTurn;   // what resumeSession does: turnNumber = the stored user-message count
    const send = async (q: string) => { if (mode === 'sendMessage') await orch.sendMessage(q); else for await (const _c of orch.streamMessage(q)) { /* drain */ } };
    await send('what do our documents say about lockout?'); await send('and the second question'); await orch.cleanup().catch(() => {});
    return api.requests;
  }
  for (const mode of ['sendMessage', 'streamMessage'] as const) {
    it(`${mode}: FRESH session, both surfaces on → request 1 carries purpose + when-to-use for both servers; request 2 does not repeat it`, async () => {
      const r = await sessionRun(mode, [...LIB, ...DATA]);
      expect(r[0]).toContain('MCP Server Instructions'); expect(r[0]).toContain('Cited answers from the user'); expect(r[0]).toContain('nexus-librarian__corpus_answer: a question about the user'); expect(r[0]).toContain('nexus-ontology__data_query: a figure from the user'); expect(r[0]).toContain('When to use:');
      expect(r[1]).not.toContain('Cited answers from the user');   // request 2 (the next message): the announcement is per-session context, not repeated
    }, 60_000);
    it(`${mode}: RESUMED session (turnNumber > 0) → still announced, once`, async () => {
      const r = await sessionRun(mode, [...LIB, ...DATA], { resumedAtTurn: 6 });
      expect(r[0]).toContain('Cited answers from the user'); expect(r[0]).toContain('Numbers and facts from the user');
      expect(r[1]).not.toContain('Cited answers from the user');
    }, 60_000);
    it(`${mode}: both surfaces OFF (no MCP tools) → no announcement, nothing mentioning the optional servers`, async () => {
      const r = await sessionRun(mode, []);
      for (const body of r) { expect(body).not.toContain('MCP Server Instructions'); expect(body).not.toMatch(/nexus-librarian|nexus-ontology|corpus_answer|data_query/); }
    }, 60_000);
    it(`${mode}: a resumed session with only a browser server → no announcement (unchanged behaviour)`, async () => {
      const r = await sessionRun(mode, BROWSER, { resumedAtTurn: 6 }); expect(r[0]).not.toContain('MCP Server Instructions');
    }, 60_000);
  }
});
