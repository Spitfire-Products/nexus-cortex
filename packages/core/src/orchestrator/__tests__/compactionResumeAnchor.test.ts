/**
 * 2026-12-08 field defect: every /resume of a long session compacted on the first prompt on a HEURISTIC estimate (626,764 vs a real 347,670;
 * threshold 451,643; availableForHistory 602,191). The usage anchor lived in memory only. Resume now seeds it from the last stored assistant
 * record's usage.inputTokens; an unanchored first pass only compacts at the hard limit. No model, no network: fake budget manager + hooks.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CortexOrchestrator } from '../CortexOrchestrator.js';
import { findResumeUsageAnchor, deferUnanchoredFirstPassCompaction, hasUnpersistedCompaction } from '../compactionResume.js';


const THRESHOLD = 451_643, HARD = 602_191;
const saved = { ...process.env };
beforeEach(() => { delete process.env.CORTEX_COMPACTION_THRESHOLD_TOKENS; delete process.env.CORTEX_SUBAGENT; process.env.CORTEX_PRESSURE_NOTICE = 'true'; });
afterEach(() => { process.env = { ...saved }; });

const user = (text: string, uuid: string) => ({ uuid, type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const asst = (text: string, uuid: string, inputTokens?: number) =>
  ({ uuid, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...(inputTokens !== undefined ? { usage: { inputTokens, outputTokens: 900 } } : {}) });

/** A resumed history: older traffic, a model reply carrying `lastUsage` (or none), then a short follow-up and the new prompt. */
function history(lastUsage?: number) {
  return [user('x'.repeat(40_000), 'u1'), asst('y'.repeat(40_000), 'a1', lastUsage === undefined ? undefined : lastUsage - 100),
    user('z'.repeat(40_000), 'u2'), asst('reply', 'a2', lastUsage), user('next prompt', 'u3')];
}

function resumed(messages: any[], heuristicTokens: number) {
  const queued: string[] = []; const fired: string[] = [];
  const o: any = Object.create((CortexOrchestrator as any).prototype);
  o.config = { autoCompact: true, debug: false, useHelperModels: false, projectPath: '/tmp/car-proj' };
  o.contextBudgetManager = {
    estimateTotalTokens: () => heuristicTokens, getCompactionThreshold: () => THRESHOLD,
    calculateBudget: () => ({ availableForHistory: HARD }), selectMessages: () => { throw new Error('stop after the compaction decision'); },
  };
  o.convertToCanonicalMessages = (m: any[]) => m;
  o.hooks = { enabled: () => true, has: (e: string) => e === 'PreCompact', queueContext: (_e: string, t: string) => queued.push(t), fire: async (e: string) => { fired.push(e); return { contexts: [], ran: 1 }; } };
  o.getDecisionStore = () => null; o.helperMiddleware = {}; o.currentToolTokens = 0; o.currentSessionId = 's'; o.lastPressureBand = 0; o.lastCheckpointBand = 0;
  o.messageHistory = messages;
  o.seedResumeCompactionState(messages);
  const model: any = { id: 'deepseek-flash', provider: 'deepseek', compaction: { strategy: 'proactive', behavior: {} }, limits: { contextWindow: 1_000_000 } };
  const origError = console.error; console.error = () => {};
  const run = async () => { try { await o.ensureHistoryFitsModel(model); } finally { console.error = origError; } };
  return { o, run, queued, fired };
}

describe('findResumeUsageAnchor / deferUnanchoredFirstPassCompaction (pure)', () => {
  it('picks the LAST assistant record with a positive inputTokens; ignores zero usage, user records and sessions without usage', () => {
    expect(findResumeUsageAnchor(history(347_670))).toEqual({ index: 3, promptTokens: 347_670 });
    const zero = history(347_670); (zero[3] as any).usage.inputTokens = 0;
    expect(findResumeUsageAnchor(zero)).toEqual({ index: 1, promptTokens: 347_570 });
    expect(findResumeUsageAnchor(history())).toBeNull();
    expect(findResumeUsageAnchor([])).toBeNull();
  });
  it('defers only an unanchored reading below a known hard limit', () => {
    expect(deferUnanchoredFirstPassCompaction({ estimateSource: 'heuristic', currentTokens: 542_000, hardLimit: HARD })).toBe(true);
    expect(deferUnanchoredFirstPassCompaction({ estimateSource: 'heuristic', currentTokens: 700_000, hardLimit: HARD })).toBe(false);
    expect(deferUnanchoredFirstPassCompaction({ estimateSource: 'usage-anchored', currentTokens: 100, hardLimit: HARD })).toBe(false);
    expect(deferUnanchoredFirstPassCompaction({ estimateSource: 'heuristic', currentTokens: 542_000, hardLimit: 0 })).toBe(false);
  });
});

describe('ensureHistoryFitsModel on a resumed session', () => {
  it('last real usage 347,670 (heuristic would read 626,764): usage-anchored, NO compaction, notice no higher than band 1 at 77%', async () => {
    const t = resumed(history(347_670), 626_764); await t.run();
    expect(t.o.lastUsageAnchor.promptTokens).toBe(347_670);
    expect(t.fired).not.toContain('PreCompact');
    expect(t.queued.length).toBe(1);
    expect(t.queued[0]).toContain('band 1'); expect(t.queued[0]).toContain('~77%'); expect(t.queued[0]).not.toMatch(/139%|band [2-9]/);
  });
  it('last real usage 470,000 (above the threshold): compaction happens', async () => {
    const t = resumed(history(470_000), 626_764); await t.run();
    expect(t.o.lastUsageAnchor.promptTokens).toBe(470_000);
    expect(t.fired).toContain('PreCompact');
  });
  it('no usage anywhere, heuristic 1.2 x threshold: no compaction, no notice, no checkpoint before the first real call; the second pass is back to today\'s rule', async () => {
    const t = resumed(history(), Math.round(1.2 * THRESHOLD)); await t.run();
    expect(t.o.lastUsageAnchor).toBeNull();
    expect(t.fired).toEqual([]); expect(t.queued).toEqual([]); expect(t.o.lastCheckpointBand).toBe(0);
    await t.run().catch(() => {});
    expect(t.fired).toContain('PreCompact'); // the flag was consumed by pass one
  });
  it('no usage anywhere, heuristic above the hard limit (availableForHistory): compaction proceeds', async () => {
    const t = resumed(history(), HARD + 1); await t.run();
    expect(t.fired).toContain('PreCompact');
  });
  it('a NON-resumed orchestrator is unchanged: an unanchored heuristic above the threshold still compacts', async () => {
    const t = resumed(history(), Math.round(1.2 * THRESHOLD));
    t.o.firstCompactionPassAfterResume = false; t.o.pendingResumeAnchor = null;
    await t.run();
    expect(t.fired).toContain('PreCompact');
  });
});

describe('a stored session compacted in memory without a boundary (field 2026-12-08, session 2c20983c)', () => {
  const a = (n: number) => ({ type: 'assistant', usage: { inputTokens: n } }); const u = { type: 'user' };
  it('detects the drop in real prompt tokens and refuses to anchor on the later, smaller readings', () => {
    const legacy = [u, a(120_000), u, a(430_000), u, a(170_000), u, a(339_146)];   // 430k -> 170k: messages were dropped from the live view only
    expect(hasUnpersistedCompaction(legacy)).toBe(true);
    expect(findResumeUsageAnchor(legacy)).toBeNull();
    expect(hasUnpersistedCompaction(legacy, 5)).toBe(false);                        // the drop sits before a PERSISTED boundary: the later readings are valid
    expect(findResumeUsageAnchor(legacy, 5)).toEqual({ index: 7, promptTokens: 339_146 });
  });
  it('ordinary growth, small sessions and mild dips are not a compaction', () => {
    expect(hasUnpersistedCompaction([u, a(10_000), u, a(60_000), u, a(200_000), u, a(180_000)])).toBe(false);
    expect(hasUnpersistedCompaction([u, a(40_000), u, a(9_000)])).toBe(false);     // under 50k: never compacted
    expect(hasUnpersistedCompaction([u, { type: 'assistant' }, u, a(0)])).toBe(false);
  });
  it('such a resume is never deferred: the heuristic is the only reading and it is acted on', () => {
    expect(deferUnanchoredFirstPassCompaction({ estimateSource: 'heuristic', currentTokens: 500_000, hardLimit: 602_000 })).toBe(true);
    expect(deferUnanchoredFirstPassCompaction({ estimateSource: 'heuristic', currentTokens: 500_000, hardLimit: 602_000, unpersistedCompaction: true })).toBe(false);
  });
});

