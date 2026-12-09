import { describe, it, expect } from 'vitest';
import { RESUME_MEMORY_PROMPT, renderResumeMemoryPrompt, buildRebuildInstructions, resolveCheckpointBand, resolveRearmBand } from '../compactionResumeTemplate';
import { buildCompactionResumeReminder } from '../compactionResume';

describe('HB-COMPACTION-RESUME v2 (4.108.2): the resume-session protocol ported into the harness', () => {
  it('the memory prompt carries the skill sections and substitutes the conversation + target', () => {
    for (const sec of ['## 0. WORK ORDER', '## 1. STATE — DONE', '## 2. STATE — OUTSTANDING', '## 3. DECISIONS', '## 4. ARTIFACTS', '## 5. TRAPS', '## 6. CURRENT WORK']) expect(RESUME_MEMORY_PROMPT).toContain(sec);
    const p = renderResumeMemoryPrompt('HELLO-HISTORY', 4321);
    expect(p).toContain('HELLO-HISTORY'); expect(p).toContain('~4321 tokens'); expect(p).not.toContain('{{CONVERSATION}}');
  });
  it('the rebuild protocol mirrors the wake protocol: re-read, verify on disk, no redo, start at item 1, observation wins', () => {
    const r = buildRebuildInstructions();
    for (const k of ['Re-read the WORK ORDER', 'Trust the files on disk', 'Do NOT redo', 'Start with §2 item 1', 'observation wins']) expect(r).toContain(k);
    const t = buildCompactionResumeReminder({ turn: 9, droppedCount: 3, keptCount: 5, tokensBefore: 100, tokensAfter: 50, resumeText: 'm', taskText: 't', rebuild: r, memorySource: 'checkpoint' });
    expect(t).toContain('REBUILD PROTOCOL'); expect(t).toContain('at the pre-compaction checkpoint'); expect(t.endsWith('</system-reminder>')).toBe(true);
  });
  it('pressure rung: band 0 below 75% of the threshold, band 1 at 75%, +1 per 10%, env-tunable and clamped', () => {
    expect(resolveCheckpointBand(0, 1000, {})).toBe(0);
    expect(resolveCheckpointBand(740, 1000, {})).toBe(0);
    expect(resolveCheckpointBand(750, 1000, {})).toBe(1);
    expect(resolveCheckpointBand(849, 1000, {})).toBe(1);
    expect(resolveCheckpointBand(850, 1000, {})).toBe(2);
    expect(resolveCheckpointBand(1000, 1000, {})).toBe(3);
    expect(resolveCheckpointBand(600, 1000, { CORTEX_COMPACTION_CHECKPOINT_PCT: '0.5' })).toBe(2);
    expect(resolveCheckpointBand(600, 1000, { CORTEX_COMPACTION_CHECKPOINT_PCT: 'junk' })).toBe(0);
    expect(resolveCheckpointBand(990, 1000, { CORTEX_COMPACTION_CHECKPOINT_PCT: '5' })).toBe(1); // clamped to 0.99
    expect(resolveCheckpointBand(500, 0, {})).toBe(0);
  });
});

describe('v3 rung re-arm', () => {
  it('re-arms so only the LAST band before the threshold fires on later cycles (unless the level is already above it)', () => {
    const env = { CORTEX_COMPACTION_CHECKPOINT_PCT: '0.75', CORTEX_COMPACTION_CHECKPOINT_STEP: '0.10' } as any;
    // bands: 0.75→1, 0.85→2, 0.95→3; last band = 3 → re-arm at 2 → next checkpoint fires at ≥95%
    expect(resolveRearmBand(5000, 14000, env)).toBe(2);
    expect(resolveCheckpointBand(13400, 14000, env)).toBe(3);   // 95.7% → fires after re-arm at 2
    expect(resolveCheckpointBand(12000, 14000, env)).toBe(2);   // 85.7% → does NOT fire after re-arm at 2
    // post-compaction level already in the last band → re-arm there (fires again only after the next compaction)
    expect(resolveRearmBand(13500, 14000, env)).toBe(3);
    expect(resolveRearmBand(5000, 0, env)).toBe(0);
  });
});

describe('4.108.4 rebuild protocol names the in-session recall rail', () => {
  it('lists the historical tools and, when given, the session record path', () => {
    const r = buildRebuildInstructions({ sessionPath: '/w/.cortex/sessions/abc.jsonl' });
    for (const t of ['SearchConversationHistory', 'GetConversationSegment', 'RequestHistoricalContext', 'ListCompactionBoundaries']) expect(r).toContain(t);
    expect(r).toContain('/w/.cortex/sessions/abc.jsonl');
    expect(r).toContain('(6)');
    expect(buildRebuildInstructions()).not.toContain('session record at');
  });
});

// 2026-12-09 (operator): explicit pressure rungs at the resume-session percentages + late compaction.
describe('explicit pressure rungs and late compaction', () => {
  it('CORTEX_PRESSURE_BANDS replaces the PCT/STEP arithmetic', async () => {
    const m = await import('../compactionResumeTemplate.js');
    const env = { CORTEX_PRESSURE_BANDS: '0.35,0.65,0.85,0.95' } as any;
    expect(m.resolvePressureBands(env)).toEqual([0.35, 0.65, 0.85, 0.95]);
    const band = (r: number) => m.resolveCheckpointBand(r * 1000, 1000, env);
    expect([0.2, 0.35, 0.5, 0.65, 0.84, 0.85, 0.94, 0.95, 0.999].map(band)).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4]);
  });
  it('unset or garbage leaves the old arithmetic', async () => {
    const m = await import('../compactionResumeTemplate.js');
    expect(m.resolvePressureBands({} as any)).toBeNull();
    expect(m.resolvePressureBands({ CORTEX_PRESSURE_BANDS: 'x,2,-1' } as any)).toBeNull();
    expect(m.resolveCheckpointBand(760, 1000, {} as any)).toBe(1);   // 0.75 rung
    expect(m.resolveCheckpointBand(500, 1000, {} as any)).toBe(0);
  });
  it('sorts, dedupes and bounds the list', async () => {
    const m = await import('../compactionResumeTemplate.js');
    expect(m.resolvePressureBands({ CORTEX_PRESSURE_BANDS: '0.95, 0.35,0.35 ,0.65' } as any)).toEqual([0.35, 0.65, 0.95]);
  });
  it('the notice re-arms at the post-compaction level with explicit rungs; the helper checkpoint keeps the last-rung re-arm', async () => {
    const m = await import('../compactionResumeTemplate.js');
    const env = { CORTEX_PRESSURE_BANDS: '0.35,0.65,0.85,0.95' } as any;
    expect(m.resolveNoticeRearmBand(500, 1000, env)).toBe(1);   // 0.65, 0.85, 0.95 fire again
    expect(m.resolveRearmBand(500, 1000, env)).toBe(3);          // only 0.95 refires for the helper
    expect(m.resolveNoticeRearmBand(500, 1000, {} as any)).toBe(m.resolveRearmBand(500, 1000, {} as any));
  });
  it('CORTEX_COMPACTION_PCT is clamped to 0.5-0.98 and undefined when unset', async () => {
    const m = await import('../compactionResumeTemplate.js');
    expect(m.resolveCompactionPct({} as any)).toBeUndefined();
    expect(m.resolveCompactionPct({ CORTEX_COMPACTION_PCT: '0.95' } as any)).toBe(0.95);
    expect(m.resolveCompactionPct({ CORTEX_COMPACTION_PCT: '0.2' } as any)).toBe(0.5);
    expect(m.resolveCompactionPct({ CORTEX_COMPACTION_PCT: '1.5' } as any)).toBe(0.98);
    expect(m.resolveCompactionPct({ CORTEX_COMPACTION_PCT: 'abc' } as any)).toBeUndefined();
  });
});
