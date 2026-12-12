/**
 * CORTEX_LIFT_TOOL_SURFACE (dark) — the pure pieces: lever resolver, tool collection, planner section + clause, lift-note sentence,
 * and the "empty / off is exactly today's text" guarantees for the planner prompt and persona.
 */
import { describe, it, expect } from 'vitest';
import {
  resolveLiftToolSurface,
  firstSentence,
  collectLiftToolSurface,
  buildPlannerToolSection,
  buildLiftToolNote,
  planNamesAnyTool,
  LIFT_TOOL_SURFACE_CLAUSE,
  SURFACE_MAX_TOOLS,
  SURFACE_MAX_CHARS,
  SURFACE_DESC_CHARS,
  NOTE_MAX_NAMES,
  type SurfaceSourceTool,
} from '../liftToolSurface.js';
import { plannerSystem, buildPlannerUserPrompt, PLANNER_SYSTEM_V1 } from '../liftPlanner.js';

const mcp = (server: string, raw: string, description: string, essential: boolean): SurfaceSourceTool => ({
  name: `${server}__${raw}`,
  description,
  ...(essential ? { discoveryTier: 'essential' } : {}),
  metadata: { source: 'mcp', serverName: server, rawToolName: raw, mcpTool: true },
});
const native = (name: string): SurfaceSourceTool => ({ name, description: `${name} tool`, discoveryTier: 'essential' });

const LIB = [
  mcp('nexus-librarian', 'corpus_search', 'Search the indexed libraries for passages that match a query. Returns cited passages.', true),
  mcp('nexus-librarian', 'corpus_answer', 'Answer a question from the libraries with citations.', true),
  mcp('nexus-librarian', 'corpus_list', 'List the libraries that are indexed.', true),
  mcp('nexus-librarian', 'corpus_add', 'Add a folder as a library.', false),
  mcp('nexus-librarian', 'corpus_remove', 'Remove a library.', false),
];
const OPTS = { pinned: new Set(['nexus-librarian']), deferredLoading: true };

describe('resolveLiftToolSurface', () => {
  it('dark unless on / true / 1', () => {
    expect(resolveLiftToolSurface({} as NodeJS.ProcessEnv)).toBe(false);
    expect(resolveLiftToolSurface({ CORTEX_LIFT_TOOL_SURFACE: '' } as NodeJS.ProcessEnv)).toBe(false);
    expect(resolveLiftToolSurface({ CORTEX_LIFT_TOOL_SURFACE: 'off' } as NodeJS.ProcessEnv)).toBe(false);
    expect(resolveLiftToolSurface({ CORTEX_LIFT_TOOL_SURFACE: 'false' } as NodeJS.ProcessEnv)).toBe(false);
    expect(resolveLiftToolSurface({ CORTEX_LIFT_TOOL_SURFACE: 'on' } as NodeJS.ProcessEnv)).toBe(true);
    expect(resolveLiftToolSurface({ CORTEX_LIFT_TOOL_SURFACE: ' ON ' } as NodeJS.ProcessEnv)).toBe(true);
    expect(resolveLiftToolSurface({ CORTEX_LIFT_TOOL_SURFACE: 'true' } as NodeJS.ProcessEnv)).toBe(true);
    expect(resolveLiftToolSurface({ CORTEX_LIFT_TOOL_SURFACE: '1' } as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe('firstSentence', () => {
  it('keeps the first sentence, collapses whitespace, drops the trailing period', () => {
    expect(firstSentence('List the libraries.\n  More detail follows here.')).toBe('List the libraries');
    expect(firstSentence('  one   two\nthree  ')).toBe('one two three');
    expect(firstSentence(undefined)).toBe('');
  });
  it('trims to the cap with an ellipsis', () => {
    const out = firstSentence('x'.repeat(300));
    expect(out.length).toBe(SURFACE_DESC_CHARS);
    expect(out.endsWith('...')).toBe(true);
  });
});

describe('collectLiftToolSurface', () => {
  it('lists the essential tools of a pinned server and counts the deferred ones', () => {
    const s = collectLiftToolSurface([native('Bash'), ...LIB], OPTS);
    expect(s.tools.map((t) => t.name)).toEqual(['nexus-librarian__corpus_search', 'nexus-librarian__corpus_answer', 'nexus-librarian__corpus_list']);
    expect(s.deferredByServer).toEqual({ 'nexus-librarian': 2 });
    expect(s.tools[0]!.description).toBe('Search the indexed libraries for passages that match a query');
  });
  it('ignores native tools and MCP tools of a server with no direct tool (auto-inject, not pinned)', () => {
    const s = collectLiftToolSurface([native('Bash'), mcp('other', 'x', 'd', false), mcp('other', 'y', 'd', false)], { pinned: new Set(), deferredLoading: true });
    expect(s).toEqual({ tools: [], deferredByServer: {} });
  });
  it('with deferred loading off every tool of a pinned server is direct', () => {
    const s = collectLiftToolSurface(LIB, { pinned: new Set(['nexus-librarian']), deferredLoading: false });
    expect(s.tools.length).toBe(5);
    expect(s.deferredByServer).toEqual({});
    expect(collectLiftToolSurface(LIB, { pinned: new Set(), deferredLoading: false }).tools.length).toBe(3); // unpinned: only the essential tier
  });
  it('groups several servers in canonical order', () => {
    const s = collectLiftToolSurface([...LIB, mcp('nexus-ontology', 'data_query', 'Run a query.', true)], { pinned: new Set(['nexus-librarian', 'nexus-ontology']), deferredLoading: true });
    expect(new Set(s.tools.map((t) => t.server))).toEqual(new Set(['nexus-librarian', 'nexus-ontology']));
  });
});

describe('buildPlannerToolSection', () => {
  it('empty / undefined surface → null (no section)', () => {
    expect(buildPlannerToolSection(undefined)).toBeNull();
    expect(buildPlannerToolSection({ tools: [], deferredByServer: {} })).toBeNull();
  });
  it('lists names + short descriptions grouped by server and counts the deferred tools', () => {
    const sec = buildPlannerToolSection(collectLiftToolSurface(LIB, OPTS))!;
    expect(sec.text.startsWith('TOOLS THE AGENT CAN CALL DIRECTLY (besides the shell')).toBe(true);
    expect(sec.text).toContain('- nexus-librarian: nexus-librarian__corpus_search — Search the indexed libraries for passages that match a query; nexus-librarian__corpus_answer — ');
    expect(sec.text).toContain('+2 more via SearchTools');
    expect(sec.servers).toEqual(['nexus-librarian']);
    expect(sec.tools).toBe(3);
    expect(sec.chars).toBe(sec.text.length);
  });
  it('caps at 24 tools and 1,800 chars and says what was left out', () => {
    const many = Array.from({ length: 40 }, (_, i) => mcp('big', `tool_${i}`, 'Does the thing number ' + i + ' and goes on for a while.', true));
    const sec = buildPlannerToolSection(collectLiftToolSurface(many, { pinned: new Set(['big']), deferredLoading: true }))!;
    expect(sec.tools).toBeLessThanOrEqual(SURFACE_MAX_TOOLS);
    expect(sec.chars).toBeLessThanOrEqual(SURFACE_MAX_CHARS);
    expect(sec.text).toMatch(/\+\d+ more callable directly \(not listed\)/);
    const longDesc = Array.from({ length: 24 }, (_, i) => mcp('wide', `t${i}`, 'd'.repeat(200), true));
    const sec2 = buildPlannerToolSection(collectLiftToolSurface(longDesc, { pinned: new Set(['wide']), deferredLoading: true }))!;
    expect(sec2.chars).toBeLessThanOrEqual(SURFACE_MAX_CHARS);
    expect(sec2.tools).toBeLessThan(24);
  });
});

describe('planner prompt + persona', () => {
  const base = { task: 'T', observations: 'O', envReport: 'ENV' };
  it('no surface → the prompt and persona are exactly today\'s', () => {
    expect(buildPlannerUserPrompt({ ...base, toolSurface: undefined })).toBe(buildPlannerUserPrompt(base));
    expect(buildPlannerUserPrompt({ ...base, toolSurface: { tools: [], deferredByServer: {} } })).toBe(buildPlannerUserPrompt(base));
    expect(plannerSystem({} as NodeJS.ProcessEnv)).toBe(PLANNER_SYSTEM_V1);
    expect(plannerSystem({} as NodeJS.ProcessEnv, undefined, undefined)).toBe(PLANNER_SYSTEM_V1);
    expect(plannerSystem({} as NodeJS.ProcessEnv, undefined, { toolSurface: false })).toBe(PLANNER_SYSTEM_V1);
    expect(plannerSystem({} as NodeJS.ProcessEnv, 'offer', { toolSurface: false })).toBe(plannerSystem({} as NodeJS.ProcessEnv, 'offer'));
  });
  it('the section sits after the environment report and before the observations', () => {
    const out = buildPlannerUserPrompt({ ...base, toolSurface: collectLiftToolSurface(LIB, OPTS) });
    const iEnv = out.indexOf('ENVIRONMENT REPORT');
    const iTools = out.indexOf('TOOLS THE AGENT CAN CALL DIRECTLY');
    const iObs = out.indexOf('WHAT THE AGENT HAS OBSERVED');
    expect(iEnv).toBeGreaterThanOrEqual(0);
    expect(iTools).toBeGreaterThan(iEnv);
    expect(iObs).toBeGreaterThan(iTools);
    expect(out.startsWith('TASK:\nT')).toBe(true);
  });
  it('the clause is added before the output instruction, only when asked, and the existing text is otherwise intact', () => {
    const on = plannerSystem({} as NodeJS.ProcessEnv, undefined, { toolSurface: true });
    expect(on).toBe(PLANNER_SYSTEM_V1.replace('Output ONLY the plan', LIFT_TOOL_SURFACE_CLAUSE + 'Output ONLY the plan'));
    expect(on).toContain('CALL THAT TOOL by its exact name');
    expect(on).toContain('Setup or less common tools of those servers are found with SearchTools');
    expect(plannerSystem({ CORTEX_LIFT_PLAN_SCOPE: 'task' } as NodeJS.ProcessEnv, 'offer', { toolSurface: true })).toContain(LIFT_TOOL_SURFACE_CLAUSE);
  });
});

describe('buildLiftToolNote', () => {
  it('none → null (the note stays exactly today\'s)', () => {
    expect(buildLiftToolNote(undefined)).toBeNull();
    expect(buildLiftToolNote({ tools: [], deferredByServer: {} })).toBeNull();
  });
  it('names what arrived, counts the deferred rest, tells the model to call a named tool', () => {
    const n = buildLiftToolNote(collectLiftToolSurface(LIB, OPTS))!;
    expect(n.text).toBe('Now directly callable: nexus-librarian__corpus_search, nexus-librarian__corpus_answer, nexus-librarian__corpus_list (+2 more from these servers via SearchTools). If the request named one of them, call it now.');
    expect(n.servers).toEqual(['nexus-librarian']);
    expect(n.tools).toBe(3);
  });
  it('names at most 12 and counts the rest', () => {
    const many = Array.from({ length: 20 }, (_, i) => mcp('big', `t${i}`, 'd', true));
    const n = buildLiftToolNote(collectLiftToolSurface(many, { pinned: new Set(['big']), deferredLoading: true }))!;
    expect(n.tools).toBe(NOTE_MAX_NAMES);
    expect(n.text).toContain('big__t11, and 8 more');
    expect(n.text).not.toContain('big__t12');
    expect(n.text).not.toContain('SearchTools'); // nothing deferred
  });
});

describe('planNamesAnyTool', () => {
  it('true only when the plan contains a listed exact name', () => {
    const names = ['nexus-librarian__corpus_list'];
    expect(planNamesAnyTool('1. Call nexus-librarian__corpus_list now.', names)).toBe(true);
    expect(planNamesAnyTool('1. Run a shell search.', names)).toBe(false);
    expect(planNamesAnyTool('anything', [])).toBe(false);
  });
});
