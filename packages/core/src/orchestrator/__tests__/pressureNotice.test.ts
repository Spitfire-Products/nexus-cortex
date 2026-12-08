/**
 * CONTEXT-PRESSURE notice (CORTEX_PRESSURE_NOTICE, dark): renderPressureNotice (pure) + CortexOrchestrator.notifyContextPressure wiring.
 * No model, no network — fake SessionHooks + fake decision store. Same band arithmetic as the checkpoint rung (resolveCheckpointBand).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { CortexOrchestrator } from '../CortexOrchestrator.js';
import { renderPressureNotice } from '../compactionResumeTemplate.js';
import { validateHooksFile, HOOK_EVENTS } from '../../hooks/hooksConfig.js';

const saved = { ...process.env };
function orch(opts: { hookConfigured?: boolean; resume?: boolean } = {}) {
  const queued: Array<{ event: string; text: string }> = []; const fired: Array<{ event: string; payload: any }> = []; const events: any[] = [];
  const o: any = Object.create((CortexOrchestrator as any).prototype);
  o.config = { projectPath: path.join('/tmp', 'pn-proj'), useHelperModels: false };   // helper models OFF: the notice must not depend on the checkpoint
  o.hooks = {
    enabled: () => true, has: (e: string) => e === 'ContextPressure' && !!opts.hookConfigured,
    queueContext: (event: string, text: string) => queued.push({ event, text }),
    fire: async (event: string, payload: any) => { fired.push({ event, payload }); return { contexts: [], ran: 1 }; },
  };
  o.getDecisionStore = () => ({ recordEvent: async (e: any) => { events.push(e); } });
  o.currentSessionId = 's1'; o.lastPressureBand = 0;
  return { o, queued, fired, events };
}
beforeEach(() => { delete process.env.CORTEX_PRESSURE_NOTICE; delete process.env.CORTEX_SUBAGENT; delete process.env.CORTEX_COMPACTION_RESUME; });
afterEach(() => { process.env = { ...saved }; });

describe('renderPressureNotice (pure)', () => {
  const t = renderPressureNotice({ band: 2, pct: 86, tokens: 860, threshold: 1000, memoryDir: '/p/.cortex/memory' });
  it('names the band, percentage and memory directory; asks for the checkpoint, ONE memory per lesson/decision, then continue', () => {
    expect(t).toContain('CONTEXT PRESSURE (band 2, ~86% of the compaction threshold)');
    expect(t).toContain('/p/.cortex/memory');
    for (const k of ['resume checkpoint', 'VERBATIM', 'ONE small memory file each', 'feedback|project|reference', 'lost and re-derived', '(3) then continue', 'resume-session skill']) expect(t).toContain(k);
  });
  it('stays under ~700 chars (excluding a long directory)', () => { expect(t.length).toBeLessThan(750); });
});

describe('notifyContextPressure', () => {
  it('lever OFF: nothing queued, no event, no hook', async () => {
    const { o, queued, fired, events } = orch({ hookConfigured: true });
    await o.notifyContextPressure(900, 1000); await new Promise((r) => setTimeout(r, 10));
    expect(queued).toEqual([]); expect(fired).toEqual([]); expect(events).toEqual([]);
  });
  it('lever ON: exactly one notice per band as tokens rise through bands 1, 2, 3; none when the band is unchanged; works with compaction-resume OFF and helper models off', async () => {
    process.env.CORTEX_PRESSURE_NOTICE = 'true'; process.env.CORTEX_COMPACTION_RESUME = 'false';
    const { o, queued, events } = orch();
    for (const tk of [500, 700]) await o.notifyContextPressure(tk, 1000);          // band 0
    expect(queued.length).toBe(0);
    for (const tk of [760, 780, 840]) await o.notifyContextPressure(tk, 1000);     // band 1 x3
    expect(queued.length).toBe(1);
    for (const tk of [860, 890]) await o.notifyContextPressure(tk, 1000);          // band 2 x2
    expect(queued.length).toBe(2);
    for (const tk of [960, 1000]) await o.notifyContextPressure(tk, 1000);         // band 3 x2
    expect(queued.length).toBe(3);
    await o.notifyContextPressure(900, 1000);                                      // falls back: no re-notice
    expect(queued.length).toBe(3);
    expect(queued.every((q) => q.event === 'UserPromptSubmit')).toBe(true);
    expect(queued[0]!.text).toContain('band 1'); expect(queued[2]!.text).toContain('band 3');
    expect(queued[0]!.text).toContain(path.join('/tmp/pn-proj', '.cortex', 'memory'));
    await new Promise((r) => setTimeout(r, 10));
    expect(events.map((e) => e.kind)).toEqual(['pressure_notice', 'pressure_notice', 'pressure_notice']);
    expect(events[0].detail).toEqual({ band: 1, pct: 76, tokens: 760, threshold: 1000 });   // numbers only, no content
    expect(JSON.stringify(events[0])).not.toContain('CONTEXT PRESSURE');
  });
  it('fires the ContextPressure hook with { band, pct, tokens, threshold } when one is configured', async () => {
    process.env.CORTEX_PRESSURE_NOTICE = 'true';
    const { o, fired } = orch({ hookConfigured: true });
    await o.notifyContextPressure(860, 1000);
    expect(fired).toEqual([{ event: 'ContextPressure', payload: { band: 2, pct: 86, tokens: 860, threshold: 1000 } }]);
  });
  it('sub-agents get no notice (their memory writes belong to the parent)', async () => {
    process.env.CORTEX_PRESSURE_NOTICE = 'true'; process.env.CORTEX_SUBAGENT = '1';
    const { o, queued } = orch(); await o.notifyContextPressure(900, 1000); expect(queued).toEqual([]);
  });
});

describe('ContextPressure is a hook event', () => {
  it('is listed and validates; a file using it is accepted', () => {
    expect(HOOK_EVENTS).toContain('ContextPressure');
    const v = validateHooksFile({ ContextPressure: [{ hooks: [{ type: 'prompt', text: 'x' }] }] }, 'f');
    expect(v.error).toBeUndefined(); expect(Object.keys(v.config!)).toEqual(['ContextPressure']); expect(v.unknownEvents ?? []).toEqual([]);
  });
});
