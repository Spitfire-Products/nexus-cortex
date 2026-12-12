/**
 * The first-turn anchor and the optional library/data surfaces (2026-12-10).
 * Defect: with NEXUS_LIBRARIAN=on in the shipped interactive profile the debug line showed the librarian tools in the request, but the FIRST request
 * is narrowed by the bash-edit anchor (CORTEX_TOOL_ANCHOR, or the DeepSeek card's anchorProfile) to Bash/Edit/ReadImage/EndTurn/AskUserQuestion — the
 * anchor dropped every MCP tool while the R42 announcement told the model they were available, and SearchTools is not offered on that request.
 * Now the tools of an ACTIVE optional-surface server (nexus-librarian / nexus-ontology) pass the anchor; with both surfaces off the result is exactly
 * what the anchor produced before.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
  lib: { on: false, using: false, reason: 'off' } as { on: boolean; using: boolean; reason: string; indexJs?: string },
  onto: { on: false, using: false, reason: 'off' } as { on: boolean; using: boolean; reason: string; indexJs?: string },
}));
vi.mock('../../config/localLibrarian.js', async (orig) => ({ ...(await orig<object>()), resolveLibrarian: () => state.lib }));
vi.mock('../../config/localOntology.js', async (orig) => ({ ...(await orig<object>()), resolveOntology: () => state.onto }));

import { CortexOrchestrator } from '../CortexOrchestrator.js';
import { isOptionalSurfaceToolName } from '../../config/optionalSurfaces.js';

const proto = CortexOrchestrator.prototype as any;
type T = { name: string; discoveryTier?: string };
const ess = (name: string): T => ({ name, discoveryTier: 'essential' });
const LIB_READ = ['corpus_list', 'corpus_search', 'corpus_answer'];
const LIB_SETUP = ['corpus_add', 'corpus_remove', 'corpus_refresh'];
const ONTO = ['data_describe', 'data_query', 'data_sql', 'data_detect', 'data_connect', 'data_approve', 'data_remove'];
const lib = (names: string[]) => names.map((n) => ess(`nexus-librarian__${n}`));
const onto = (names: string[]) => names.map((n) => ess(`nexus-ontology__${n}`));
const BUILTIN = ['Read', 'Write', 'ReadImage', 'Edit', 'Bash', 'Grep', 'WebFetch', 'AskUserQuestion', 'EndTurn', 'SearchTools'].map(ess);
const BROWSER = ['browse', 'scan', 'click'].map((n) => ess(`nexus-browser__${n}`));
const ANCHORED = ['ReadImage', 'Edit', 'Bash', 'AskUserQuestion', 'EndTurn'];   // the bash-edit door (ToolProfile.ts BASH_EDIT + ALWAYS_KEEP), in catalogue order

function anchor(tools: T[], over: { lifted?: boolean; card?: string | null } = {}): string[] {
  const self: any = { anchorLifted: over.lifted ?? false, cardAnchorProfile: over.card ?? null };
  return (proto.applyAnchorIfArmed.call(self, tools) as T[]).map((t) => t.name);
}

const saved = { ...process.env };
beforeEach(() => {
  state.lib = { on: false, using: false, reason: 'off' }; state.onto = { on: false, using: false, reason: 'off' };
  process.env.CORTEX_TOOL_ANCHOR = 'bash-edit'; process.env.ENABLE_WEBTOOLS = 'true'; delete process.env.CORTEX_AGENT_MODE;
});
afterEach(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

describe('applyAnchorIfArmed — both surfaces OFF (dark identity)', () => {
  it('the anchored first request is exactly the bash-edit door: no MCP tool, whatever the server', () => {
    expect(anchor([...BUILTIN, ...BROWSER, ...lib(LIB_READ), ...onto(ONTO)])).toEqual(ANCHORED);
  });
  it('returns the very array applyToolProfile produced (nothing re-built, no reordering)', () => {
    const tools = [...BUILTIN, ...BROWSER];
    const self: any = { anchorLifted: false, cardAnchorProfile: null };
    const out = proto.applyAnchorIfArmed.call(self, tools) as T[];
    expect(out.map((t) => t.name)).toEqual(ANCHORED);
    expect(out.every((t, i) => t === tools.find((x) => x.name === ANCHORED[i]))).toBe(true);
  });
  it('a surface that is on but NOT usable (package missing) stays off', () => {
    state.lib = { on: true, using: false, reason: 'the @nexus-cortex/librarian package is not installed' };
    expect(anchor([...BUILTIN, ...lib(LIB_READ)])).toEqual(ANCHORED);
  });
});

describe('applyAnchorIfArmed — surfaces ON: the door stays narrow', () => {
  beforeEach(() => {
    state.lib = { on: true, using: true, reason: 'ok', indexJs: '/pkg/librarian/dist/index.js' };
    state.onto = { on: true, using: true, reason: 'ok', indexJs: '/pkg/ontology/dist/index.js' };
  });
  it('the anchored first request is the same bash-edit door as with the surfaces off: no surface tool passes', () => {
    expect(anchor([...BUILTIN, ...BROWSER, ...lib([...LIB_READ, ...LIB_SETUP]), ...onto(ONTO)])).toEqual(ANCHORED);
  });
  it('anchor lifted, or no anchor armed: the list is returned untouched (the surface tools arrive with the lift)', () => {
    const tools = [...BUILTIN, ...lib(LIB_READ)];
    expect(anchor(tools, { lifted: true })).toEqual(tools.map((t) => t.name));
    process.env.CORTEX_TOOL_ANCHOR = 'none';
    expect(anchor(tools)).toEqual(tools.map((t) => t.name));
  });
});

describe('isOptionalSurfaceToolName', () => {
  it('matches only `<active server>__…`; nothing when no surface is active', () => {
    expect(isOptionalSurfaceToolName('nexus-librarian__corpus_add', [])).toBe(false);
    expect(isOptionalSurfaceToolName('nexus-librarian__corpus_add', ['nexus-librarian'])).toBe(true);
    expect(isOptionalSurfaceToolName('nexus-ontology__data_query', ['nexus-librarian'])).toBe(false);
    expect(isOptionalSurfaceToolName('nexus-librarian', ['nexus-librarian'])).toBe(false);          // the bare server name is not a tool
    expect(isOptionalSurfaceToolName('nexus-librarian-x__a', ['nexus-librarian'])).toBe(false);     // prefix must be the whole server name + separator
    expect(isOptionalSurfaceToolName('Bash', ['nexus-librarian', 'nexus-ontology'])).toBe(false);
  });
});
