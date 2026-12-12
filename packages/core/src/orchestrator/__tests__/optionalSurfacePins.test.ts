/**
 * The librarian / ontology surfaces in the MCP registry and in what the orchestrator connects + pins (2026-12-10).
 * DARK IDENTITY: with both switches off the registry's server list, its lookups, the boot auto-connect list and the tools handed to the
 * request builder are exactly what they were before these surfaces existed. ON: the definition carries the in-process module + factory, and the
 * server is connected at boot and pinned by name — the path nexus-desktop takes (CortexOrchestrator: getAutoConnectRegistryConfigs, getInjectedMcpTools).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  lib: { on: false, using: false, reason: 'off' } as { on: boolean; using: boolean; reason: string; indexJs?: string },
  onto: { on: false, using: false, reason: 'off' } as { on: boolean; using: boolean; reason: string; indexJs?: string },
}));
vi.mock('../../config/localLibrarian.js', async (orig) => ({ ...(await orig<object>()), resolveLibrarian: () => state.lib }));
vi.mock('../../config/localOntology.js', async (orig) => ({ ...(await orig<object>()), resolveOntology: () => state.onto }));

import { McpServerRegistry } from '../../mcp/McpServerRegistry.js';
import { CortexOrchestrator } from '../CortexOrchestrator.js';
import { activeOptionalSurfaceServers } from '../../config/optionalSurfaces.js';

const BASELINE = ['filesystem', 'nexus-browser', 'postgres', 'sqlite', 'github', 'slack', 'git', 'memory', 'brave-search', 'gdrive'];
const proto = CortexOrchestrator.prototype as any;

function fakeOrchestrator(registry: McpServerRegistry, pinned: string[], tools: Array<{ serverName: string; name: string }>, autoInject = false) {
  const self: any = {
    config: { debug: false }, mcpAutoInject: autoInject, directPinnedServers: new Set(pinned),
    mcpManager: { getAllTools: () => tools.map((t) => ({ ...t, description: 'd', inputSchema: { type: 'object', properties: {} } })) },
    getMcpServerRegistry: () => registry,
  };
  self.registryDefinitionToConfig = proto.registryDefinitionToConfig;
  self.getMcpToolsAsCanonical = () => proto.getMcpToolsAsCanonical.call(self);
  return self;
}

beforeEach(() => { state.lib = { on: false, using: false, reason: 'off' }; state.onto = { on: false, using: false, reason: 'off' }; delete process.env.CORTEX_MCP_AUTOCONNECT; });

describe('dark identity (both surfaces off)', () => {
  it('registry: same server list, no lookup for the new names', () => {
    const r = new McpServerRegistry();
    expect(r.getAllServers().map((s) => s.name)).toEqual(BASELINE);
    expect(r.getServer('nexus-librarian')).toBeUndefined(); expect(r.getServer('nexus-ontology')).toBeUndefined();
    expect(r.getServerCount()).toBe(10);
  });
  it('orchestrator: nothing auto-connected, nothing pinned, no tools handed to the request', () => {
    expect(activeOptionalSurfaceServers()).toEqual([]);
    const self = fakeOrchestrator(new McpServerRegistry(), [], [{ serverName: 'nexus-librarian', name: 'corpus_list' }, { serverName: 'nexus-ontology', name: 'data_connect' }, { serverName: 'nexus-ontology', name: 'data_query' }]);
    expect(proto.getAutoConnectRegistryConfigs.call(self, new Set())).toEqual([]);
    expect(proto.getInjectedMcpTools.call(self)).toEqual([]);
  });
  it('a surface that is on but NOT usable (package missing / not built) stays absent', () => {
    state.lib = { on: true, using: false, reason: 'the @nexus-cortex/librarian package is not installed (cortex librarian install)' };
    state.onto = { on: true, using: false, reason: 'the @nexus-cortex/ontology package is not installed (cortex ontology install)' };
    const r = new McpServerRegistry();
    expect(r.getAllServers().map((s) => s.name)).toEqual(BASELINE);
    expect(r.getServer('nexus-librarian')).toBeUndefined(); expect(r.getServer('nexus-ontology')).toBeUndefined();
    expect(activeOptionalSurfaceServers()).toEqual([]);
  });
});

describe('surfaces active', () => {
  beforeEach(() => {
    state.lib = { on: true, using: true, reason: 'ok', indexJs: '/pkg/librarian/dist/index.js' };
    state.onto = { on: true, using: true, reason: 'ok', indexJs: '/pkg/ontology/dist/index.js' };
  });
  it('registry: in-process definitions with the right module + factory, listed after the community servers', () => {
    const r = new McpServerRegistry();
    expect(r.getAllServers().map((s) => s.name)).toEqual([...BASELINE, 'nexus-librarian', 'nexus-ontology']);
    expect(r.getServer('nexus-librarian')).toMatchObject({ transport: 'inprocess', inProcessModule: '/pkg/librarian/dist/index.js', inProcessFactory: 'createLibrarianMCP', command: '' });
    expect(r.getServer('nexus-ontology')).toMatchObject({ transport: 'inprocess', inProcessModule: '/pkg/ontology/dist/index.js', inProcessFactory: 'createOntologyMCP', command: '' });
    expect(r.getServerCount()).toBe(10);   // community count unchanged: like nexus-desktop, the surfaces are not registered servers
  });
  it('only the active one is listed', () => {
    state.onto = { on: true, using: false, reason: 'the @nexus-cortex/ontology package is not installed' };
    const r = new McpServerRegistry();
    expect(r.getAllServers().map((s) => s.name)).toEqual([...BASELINE, 'nexus-librarian']);
    expect(r.getServer('nexus-ontology')).toBeUndefined();
  });
  it('boot: both are auto-connected with an inprocess config (module + factory carried over)', () => {
    const self = fakeOrchestrator(new McpServerRegistry(), [], []);
    const out = proto.getAutoConnectRegistryConfigs.call(self, new Set());
    expect(out.map((o: any) => o.name)).toEqual(['nexus-librarian', 'nexus-ontology']);
    expect(out[0].config).toMatchObject({ name: 'nexus-librarian', transport: 'inprocess', inProcessModule: '/pkg/librarian/dist/index.js', inProcessFactory: 'createLibrarianMCP' });
    expect(out[1].config).toMatchObject({ name: 'nexus-ontology', transport: 'inprocess', inProcessFactory: 'createOntologyMCP' });
  });
  it('boot: an MCP_CONFIG.md entry of the same name wins (excludeNames), and CORTEX_MCP_AUTOCONNECT does not duplicate', () => {
    process.env.CORTEX_MCP_AUTOCONNECT = 'nexus-librarian';
    const self = fakeOrchestrator(new McpServerRegistry(), [], []);
    const out = proto.getAutoConnectRegistryConfigs.call(self, new Set(['nexus-ontology']));
    expect(out.map((o: any) => o.name)).toEqual(['nexus-librarian']);
  });
  it('request: pinned by name, their tools are handed to the request even with MCP_AUTO_INJECT off; other servers are not', () => {
    expect(activeOptionalSurfaceServers()).toEqual(['nexus-librarian', 'nexus-ontology']);
    const tools = [{ serverName: 'nexus-librarian', name: 'corpus_list' }, { serverName: 'nexus-librarian', name: 'corpus_search' }, { serverName: 'nexus-librarian', name: 'corpus_answer' },
      { serverName: 'nexus-ontology', name: 'data_query' }, { serverName: 'other', name: 'x' }];
    const self = fakeOrchestrator(new McpServerRegistry(), activeOptionalSurfaceServers(), tools);
    const sent = proto.getInjectedMcpTools.call(self);
    expect(sent.map((t: any) => t.name)).toEqual(['nexus-librarian__corpus_list', 'nexus-librarian__corpus_search', 'nexus-librarian__corpus_answer', 'nexus-ontology__data_query']);
    expect(sent.every((t: any) => t.discoveryTier === 'essential')).toBe(true);   // same tier a pinned desktop tool gets (no curated set => all essential)
  });
});

describe('sub-agents get the library READ-ONLY (2026-12-10)', () => {
  const was = process.env.CORTEX_SUBAGENT;
  const restore = () => { if (was === undefined) delete process.env.CORTEX_SUBAGENT; else process.env.CORTEX_SUBAGENT = was; };
  const cfgOf = (def: any) => proto.registryDefinitionToConfig.call({}, def);
  it('main process: the librarian definition carries no env; sub-agent (CORTEX_SUBAGENT=1): LIBRARIAN_READONLY=1 travels to the in-process factory call', () => {
    state.lib = { on: true, using: true, reason: 'ok', indexJs: '/pkg/librarian/dist/index.js' };
    try {
      delete process.env.CORTEX_SUBAGENT;
      const main = new McpServerRegistry().getServer('nexus-librarian')!; expect(main.inProcessEnv).toBeUndefined(); expect(cfgOf(main).inProcessEnv).toBeUndefined();
      process.env.CORTEX_SUBAGENT = '1';
      const sub = new McpServerRegistry().getServer('nexus-librarian')!; expect(sub.inProcessEnv).toEqual({ LIBRARIAN_READONLY: '1' }); expect(cfgOf(sub)).toMatchObject({ transport: 'inprocess', inProcessFactory: 'createLibrarianMCP', inProcessEnv: { LIBRARIAN_READONLY: '1' } });
      expect(new McpServerRegistry().getAllServers().find((x) => x.name === 'nexus-ontology')).toBeUndefined();   // (ontology off in this test) and the switch is librarian-only
    } finally { restore(); }
  });
  it('DARK: with NEXUS_LIBRARIAN off a sub-agent registry is the baseline — no librarian definition, no env, nothing pinned', () => {
    state.lib = { on: false, using: false, reason: 'off' };
    try {
      process.env.CORTEX_SUBAGENT = '1';
      const r = new McpServerRegistry(); expect(r.getAllServers().map((x) => x.name)).toEqual(BASELINE); expect(r.getServer('nexus-librarian')).toBeUndefined(); expect(activeOptionalSurfaceServers()).toEqual([]);
      expect(r.getAllServers().some((x) => x.inProcessEnv)).toBe(false);
    } finally { restore(); }
  });
});

describe('the ontology definition carries its package-level switches (2026-12-10)', () => {
  const was = process.env.CORTEX_SUBAGENT;
  const restore = () => { if (was === undefined) delete process.env.CORTEX_SUBAGENT; else process.env.CORTEX_SUBAGENT = was; };
  const cfgOf = (def: any) => proto.registryDefinitionToConfig.call({}, def);
  it('main session: ONTOLOGY_NO_DEMO=1 only (the demo is never offered); sub-agent (CORTEX_SUBAGENT=1): NO_DEMO plus ONTOLOGY_READONLY=1 — and both travel to the in-process factory call', () => {
    state.onto = { on: true, using: true, reason: 'ok', indexJs: '/pkg/ontology/dist/index.js' };
    try {
      delete process.env.CORTEX_SUBAGENT;
      const main = new McpServerRegistry().getServer('nexus-ontology')!; expect(main.inProcessEnv).toEqual({ ONTOLOGY_NO_DEMO: '1' }); expect(cfgOf(main)).toMatchObject({ transport: 'inprocess', inProcessFactory: 'createOntologyMCP', inProcessEnv: { ONTOLOGY_NO_DEMO: '1' } });
      process.env.CORTEX_SUBAGENT = '1';
      const sub = new McpServerRegistry().getServer('nexus-ontology')!; expect(sub.inProcessEnv).toEqual({ ONTOLOGY_NO_DEMO: '1', ONTOLOGY_READONLY: '1' }); expect(cfgOf(sub).inProcessEnv).toEqual({ ONTOLOGY_NO_DEMO: '1', ONTOLOGY_READONLY: '1' });
      process.env.CORTEX_SUBAGENT = '0';
      expect(new McpServerRegistry().getServer('nexus-ontology')!.inProcessEnv).toEqual({ ONTOLOGY_NO_DEMO: '1' });   // only the literal 1 marks a sub-agent
    } finally { restore(); }
  });
  it('the librarian definition is unaffected by the ontology switches (and the other way round)', () => {
    state.lib = { on: true, using: true, reason: 'ok', indexJs: '/pkg/librarian/dist/index.js' }; state.onto = { on: true, using: true, reason: 'ok', indexJs: '/pkg/ontology/dist/index.js' };
    try {
      process.env.CORTEX_SUBAGENT = '1'; const r = new McpServerRegistry();
      expect(r.getServer('nexus-librarian')!.inProcessEnv).toEqual({ LIBRARIAN_READONLY: '1' }); expect(r.getServer('nexus-ontology')!.inProcessEnv).toEqual({ ONTOLOGY_NO_DEMO: '1', ONTOLOGY_READONLY: '1' });
    } finally { restore(); }
  });
  it('DARK: with NEXUS_ONTOLOGY off, no ontology definition, no env, nothing pinned — in the main session and in a sub-agent', () => {
    state.onto = { on: false, using: false, reason: 'off' };
    try {
      for (const sub of [undefined, '1']) {
        if (sub) process.env.CORTEX_SUBAGENT = sub; else delete process.env.CORTEX_SUBAGENT;
        const r = new McpServerRegistry(); expect(r.getAllServers().map((x) => x.name)).toEqual(BASELINE); expect(r.getServer('nexus-ontology')).toBeUndefined(); expect(r.getAllServers().some((x) => x.inProcessEnv)).toBe(false);
        expect(activeOptionalSurfaceServers()).toEqual([]);
        expect(proto.getInjectedMcpTools.call(fakeOrchestrator(r, [], [{ serverName: 'nexus-ontology', name: 'data_connect' }]))).toEqual([]);   // nothing reaches the request
      }
    } finally { restore(); }
  });
  it('active: every tool of the ontology server (question tools AND setup tools) is pinned and handed to the request', () => {
    state.onto = { on: true, using: true, reason: 'ok', indexJs: '/pkg/ontology/dist/index.js' };
    const names = ['data_describe', 'data_query', 'data_sql', 'data_detect', 'data_connect', 'data_approve', 'data_remove'];
    const self = fakeOrchestrator(new McpServerRegistry(), activeOptionalSurfaceServers(), names.map((name) => ({ serverName: 'nexus-ontology', name })));
    expect(proto.getInjectedMcpTools.call(self).map((t: any) => t.name)).toEqual(names.map((n) => `nexus-ontology__${n}`));
  });
});
