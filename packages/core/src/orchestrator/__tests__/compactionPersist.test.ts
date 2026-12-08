/**
 * 2026-12-08 field defect: compaction was never persisted. The in-memory history lost the dropped messages but the append-only session file kept
 * every one, so a /resume reloaded all of them (a field agent 67dd864d: real 286,561 tokens before a restart, 427,268 -> 446,961 after, 95-99% of the
 * 451,724 threshold; macbook 2c20983c: one compaction per restart, pre-compaction estimates 488k -> 532k -> 626k -> 816k).
 * Now a compaction appends ONE `compact_boundary` record (kept message ids + the reminder id); resume rebuilds the model view from the LAST boundary.
 * Real JSONLHistoryStore on a temp dir; the orchestrator is a prototype shell with a fake budget manager (no model, no network).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import { CortexOrchestrator } from '../CortexOrchestrator.js';
import { JSONLHistoryStore } from '../../session/JSONLHistoryStore.js';
import { buildModelView, isCortexCompactBoundary } from '../../session/compactBoundary.js';
import { isCompactionResumeMessage, approxCharsOf } from '../compactionResume.js';
import { SearchConversationHistoryTool } from '../../tools/historical/SearchConversationHistory.js';
import { GetConversationSegmentTool } from '../../tools/historical/GetConversationSegment.js';

const THRESHOLD = 10_000;
const saved = { ...process.env };
let dir: string; let store: JSONLHistoryStore; let seq = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'compact-persist-')); store = new JSONLHistoryStore({ baseDir: dir });
  delete process.env.CORTEX_COMPACTION_THRESHOLD_TOKENS; delete process.env.CORTEX_SUBAGENT; delete process.env.CORTEX_COMPACTION_RESUME; seq = 0;
});
afterEach(() => { process.env = { ...saved }; rmSync(dir, { recursive: true, force: true }); });

const ts = () => new Date(Date.UTC(2026, 11, 8, 12, 0, seq++)).toISOString();
const user = (text: string, uuid: string): any => ({ uuid, timestamp: ts(), type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const asst = (text: string, uuid: string, inputTokens?: number): any =>
  ({ uuid, timestamp: ts(), type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...(inputTokens !== undefined ? { usage: { inputTokens, outputTokens: 50 } } : {}) });
const toolUse = (id: string, uuid: string): any =>
  ({ uuid, timestamp: ts(), type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] } });
const toolRes = (id: string, uuid: string): any =>
  ({ uuid, timestamp: ts(), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

/** Prototype shell of the orchestrator wired to the real store. `keep` decides which stored messages the selector keeps. */
function shell(sessionId: string, history: any[], keep: (all: any[]) => any[]) {
  const o: any = Object.create((CortexOrchestrator as any).prototype);
  o.config = { autoCompact: true, debug: false, useHelperModels: true, projectPath: dir };
  o.historyStore = store; o.currentSessionId = sessionId; o.currentConversationId = 'c'; o.turnNumber = 7;
  o.contextBudgetManager = {
    estimateTotalTokens: () => 999_999, getCompactionThreshold: () => THRESHOLD,
    calculateBudget: () => ({ availableForHistory: 40_000 }), selectMessages: (all: any[]) => keep(all),
  };
  o.convertToCanonicalMessages = (m: any[]) => m;
  o.hooks = { enabled: () => false, has: () => false, fire: async () => ({ contexts: [], ran: 0 }), compacted: async () => {} };
  o.getDecisionStore = () => null; o.currentToolTokens = 0; o.lastPressureBand = 0; o.lastCheckpointBand = 0; o.pinnedTaskText = '';
  o.compactionThrash = { record: () => false };
  o.helperMiddleware = { summarizeForResume: async () => ({ summary: 'MEMORY: the widget is half built', helperModelId: 'helper-x', cost: 0 }) };
  o.writeResumeMemoryFile = () => {}; o.buildCompactionWorkspaceState = () => '';
  o.messageHistory = history;
  return o;
}
const model: any = { id: 'deepseek-flash', provider: 'deepseek', api: { pattern: 'chat' }, compaction: { strategy: 'proactive', behavior: {} }, limits: { contextWindow: 1_000_000 } };
const quiet = async (fn: () => Promise<void>) => { const e = console.error; console.error = () => {}; try { await fn(); } finally { console.error = e; } };

/** Append to the file AND the in-memory history, like the live turn loop. */
async function turn(o: any, sid: string, ...msgs: any[]) { for (const m of msgs) { await store.appendMessage(sid, m); o.messageHistory.push(m); } }
const ids = (ms: any[]) => ms.map((m) => m.uuid);
const sha = (p: string, n?: number) => createHash('sha256').update(readFileSync(p).subarray(0, n)).digest('hex');

/** 12 plain messages (u0 a0 u1 a1 ...), a compaction that keeps the last `keepN`, returns the live shell. */
async function compactedSession(sid: string, keepN = 4) {
  const msgs: any[] = [];
  for (let i = 0; i < 6; i++) { msgs.push(user(`question ${i} ` + 'x'.repeat(200), `u${i}`), asst(`answer ${i} ` + 'y'.repeat(200), `a${i}`, 5_000 + i)); }
  const o = shell(sid, [], (all) => all.slice(-keepN));
  await turn(o, sid, ...msgs);
  await quiet(() => o.ensureHistoryFitsModel(model));
  return o;
}

describe('compaction is persisted as ONE compact_boundary record', () => {
  it('(a) proactive compaction appends reminder + boundary; the resumed model view equals the in-memory post-compaction history', async () => {
    const sid = 'sess-a';
    const o = await compactedSession(sid);
    const live = o.messageHistory;
    expect(isCompactionResumeMessage(live[0])).toBe(true);               // the reminder leads the live history
    expect(ids(live).slice(1)).toEqual(['u4', 'a4', 'u5', 'a5']);

    const full = await store.loadSession(sid);
    const boundaries = full.filter(isCortexCompactBoundary);
    expect(boundaries).toHaveLength(1);
    expect(full.length).toBe(12 + 1 /* reminder */ + 1 /* boundary */);   // nothing dropped from the file
    expect((boundaries[0] as any).compactMetadata).toMatchObject({ trigger: 'auto' });
    expect((boundaries[0] as any).cortexCompaction).toMatchObject({ v: 1, mode: 'proactive', turn: 7, droppedCount: 8, keptCount: 4, reminderId: live[0].uuid });

    const view = buildModelView(full as any[]);
    expect(ids(view.messages)).toEqual(ids(live));                        // same ids, same order, reminder first
    expect(view.messages.filter(isCompactionResumeMessage)).toHaveLength(1);
    expect(ids(view.messages)).not.toContain('u0');
    expect(view.postBoundaryIndex).toBe(live.length);                    // nothing after the boundary yet
    // the estimator reads the resumed view like the live one, not the 12-message file
    expect(approxCharsOf(view.messages)).toBe(approxCharsOf(live));
    expect(approxCharsOf(view.messages)).toBeLessThan(approxCharsOf(full as any[]) * 0.7);
  });

  it('(b) two compactions: resume starts after the LAST boundary', async () => {
    const sid = 'sess-b';
    const o = await compactedSession(sid);
    for (let i = 6; i < 10; i++) await turn(o, sid, user(`q${i} ` + 'x'.repeat(200), `u${i}`), asst(`r${i} ` + 'y'.repeat(200), `a${i}`, 6_000 + i));
    o.contextBudgetManager.selectMessages = (all: any[]) => all.slice(-3);
    await quiet(() => o.ensureHistoryFitsModel(model));
    const live = o.messageHistory;
    expect(live.filter(isCompactionResumeMessage)).toHaveLength(1);       // the older reminder is superseded
    const full = await store.loadSession(sid);
    expect(full.filter(isCortexCompactBoundary)).toHaveLength(2);
    const view = buildModelView(full as any[]);
    expect(ids(view.messages)).toEqual(ids(live));
    expect(ids(view.messages).filter((i) => /^[ua]\d+$/.test(i))).toEqual(['a8', 'u9', 'a9']);
  });

  it('(c) a session with no boundary record loads as the same message list (also a Claude-Code-shaped boundary without cortex data)', async () => {
    const sid = 'sess-c';
    const plain = [user('hello', 'u1'), asst('hi', 'a1', 100), user('again', 'u2')];
    for (const m of plain) await store.appendMessage(sid, m);
    const foreign: any = { uuid: 'cc1', timestamp: ts(), type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 9 } };
    await store.appendMessage(sid, foreign);
    const full = await store.loadSession(sid);
    const view = buildModelView(full as any[]);
    expect(view.messages).toEqual(full);                                    // untouched, same list
    expect(view.postBoundaryIndex).toBe(0);
    expect(view.boundary).toBeNull();
    expect(buildModelView([]).messages).toEqual([]);
  });

  it('(d) the historical tools still reach a pre-boundary message through the full file', async () => {
    const sid = 'sess-d';
    await compactedSession(sid);
    const full = await store.loadSession(sid);                              // loadSession itself stays the full transcript
    expect(ids(full as any[])).toContain('u0');
    const hits = await new SearchConversationHistoryTool().execute({ query: 'question 0' } as any, sid, full as any);
    expect(hits.length).toBeGreaterThan(0);
    expect(JSON.stringify(hits)).toContain('question 0');
    const seg = await new GetConversationSegmentTool().execute({ turnRange: { start: 1, end: 2 }, format: 'full' } as any, sid, full as any);
    expect(JSON.stringify(seg)).toContain('question 0');
  });

  it('(e) a cut that would split a tool_use / tool_result pair keeps the pair together', async () => {
    const sid = 'sess-e';
    const msgs = [user('task', 'u0'), toolUse('t1', 'tu1'), toolRes('t1', 'tr1'), asst('done with t1', 'a1', 5_000), user('next', 'u1'), asst('ok', 'a2', 5_100)];
    const o = shell(sid, [], (all) => all.filter((m) => ['tr1', 'u1', 'a2'].includes(m.uuid)));   // keeps the RESULT but drops its tool_use
    await turn(o, sid, ...msgs);
    await quiet(() => o.ensureHistoryFitsModel(model));
    const view = buildModelView(await store.loadSession(sid) as any[]);
    const vi = ids(view.messages);
    expect(vi).toContain('tr1'); expect(vi).toContain('tu1');
    expect(vi.indexOf('tu1')).toBeLessThan(vi.indexOf('tr1'));
    // and the mirror case: the tool_use is kept, its result was cut
    const sid2 = 'sess-e2';
    const o2 = shell(sid2, [], (all) => all.filter((m) => ['tu1', 'u1', 'a2'].includes(m.uuid)));
    await turn(o2, sid2, ...msgs);
    await quiet(() => o2.ensureHistoryFitsModel(model));
    const v2 = ids(buildModelView(await store.loadSession(sid2) as any[]).messages);
    expect(v2).toContain('tu1'); expect(v2).toContain('tr1');
  });

  it('(f) the file is strictly append-only across compaction + resume + another turn', async () => {
    const sid = 'sess-f';
    const o = shell(sid, [], (all) => all.slice(-4));
    for (let i = 0; i < 6; i++) await turn(o, sid, user(`q${i} ` + 'x'.repeat(200), `u${i}`), asst(`r${i} ` + 'y'.repeat(200), `a${i}`, 5_000));
    const path = store.getSessionPath(sid);
    const before = readFileSync(path); const beforeHash = sha(path);
    await quiet(() => o.ensureHistoryFitsModel(model));
    const afterCompaction = readFileSync(path);
    expect(createHash('sha256').update(afterCompaction.subarray(0, before.length)).digest('hex')).toBe(beforeHash);
    expect(afterCompaction.length).toBeGreaterThan(before.length);
    buildModelView(await store.loadSession(sid) as any[]);                  // a resume reads, never writes
    expect(sha(path)).toBe(createHash('sha256').update(afterCompaction).digest('hex'));
    await store.appendMessage(sid, user('one more', 'u-new'));
    expect(createHash('sha256').update(readFileSync(path).subarray(0, afterCompaction.length)).digest('hex')).toBe(createHash('sha256').update(afterCompaction).digest('hex'));
  });

  it('messages appended AFTER the boundary come back after the kept ones; the display transcript is untouched', async () => {
    const sid = 'sess-after';
    const o = await compactedSession(sid);
    await turn(o, sid, user('follow-up', 'u-after'), asst('reply', 'a-after', 7_000));
    const full = await store.loadSession(sid);
    const view = buildModelView(full as any[]);
    expect(ids(view.messages).slice(-2)).toEqual(['u-after', 'a-after']);
    expect(ids(view.messages)).toEqual(ids(o.messageHistory));
    expect(view.postBoundaryIndex).toBe(view.messages.length - 2);
    expect(ids(full as any[])).toContain('u0');                              // loadSession = whole transcript
  });

  it('a boundary line that is torn / has no kept ids is ignored (resume = today\'s full load)', async () => {
    const sid = 'sess-bad';
    for (const m of [user('a', 'u1'), asst('b', 'a1', 10)]) await store.appendMessage(sid, m);
    await store.appendMessage(sid, { uuid: 'bad', timestamp: ts(), type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', cortexCompaction: { v: 1, mode: 'proactive' } } as any);
    const full = await store.loadSession(sid);
    expect(buildModelView(full as any[]).messages).toEqual(full);
  });

  it('no reminder was appended (lever off): the boundary still records the cut', async () => {
    process.env.CORTEX_COMPACTION_RESUME = 'off';
    const sid = 'sess-off';
    const o = await compactedSession(sid);
    expect(o.messageHistory.some(isCompactionResumeMessage)).toBe(false);
    const view = buildModelView(await store.loadSession(sid) as any[]);
    expect(ids(view.messages)).toEqual(ids(o.messageHistory));
    expect(ids(view.messages)).toEqual(['u4', 'a4', 'u5', 'a5']);
  });
});

describe('(g) the resume usage anchor comes from AFTER the last boundary', () => {
  it('ignores a kept pre-boundary usage record; uses the first post-boundary one', async () => {
    const sid = 'sess-g';
    const o = await compactedSession(sid);                                   // kept a4 (9... usage 5004) and a5 (5005) sit BEFORE the boundary
    const noUsageYet = buildModelView(await store.loadSession(sid) as any[]);
    const fresh: any = shell(sid, [], (a) => a);
    fresh.seedResumeCompactionState(noUsageYet.messages, noUsageYet.postBoundaryIndex);
    expect(fresh.pendingResumeAnchor).toBeNull();                            // nothing measured after the cut: heuristic + first-pass guard
    // legacy call shape (no boundary): still anchors on the last usage record
    fresh.seedResumeCompactionState(noUsageYet.messages);
    expect(fresh.pendingResumeAnchor).toMatchObject({ promptTokens: 5005 });

    await turn(o, sid, user('after', 'u-after'), asst('reply', 'a-after', 123_456));
    const view = buildModelView(await store.loadSession(sid) as any[]);
    fresh.seedResumeCompactionState(view.messages, view.postBoundaryIndex);
    expect(fresh.pendingResumeAnchor).toMatchObject({ promptTokens: 123_456 });
    expect(fresh.pendingResumeAnchor.record).toBe(view.messages[view.messages.length - 1]);
  });
});

describe('resumeSession wiring', () => {
  it('resumes with the model view, anchors after the boundary, and still shows the full transcript through getMessageHistory', async () => {
    const sid = 'sess-resume';
    const live = await compactedSession(sid);
    await turn(live, sid, user('follow-up', 'u-after'), asst('reply', 'a-after', 123_456));
    const liveIds = ids(live.messageHistory);

    const o: any = Object.create((CortexOrchestrator as any).prototype);
    o.config = { autoCompact: true, debug: false, useHelperModels: false, projectPath: dir, storageDir: dir, defaultModelId: 'deepseek-flash' };
    o.historyStore = store; o.messageHistory = [];
    o.hooks = { endSession: async () => {}, sessionCreated: () => {}, enabled: () => false, has: () => false };
    o.helperMiddleware = {}; o.bankFeatureExposureOnce = () => {};
    o.canonicalConversionCache = new Map(); o.injectedApiContent = new Map();
    o.cacheMetricsAccumulator = { reset: () => {}, fromJSON: () => {} };
    o.executorRegistry = { updateConfig: () => {} };
    const session = await o.resumeSession(sid, dir);

    expect(ids(o.messageHistory)).toEqual(liveIds);                        // exactly what the model last saw
    expect(ids(o.messageHistory)).not.toContain('u0');
    expect(session.messageCount).toBe(12 + 1 + 1 + 2);                     // the file: 12 + reminder + boundary + 2 new
    expect(o.turnNumber).toBe(8);                                          // user messages in the FULL file (6 + reminder + follow-up)
    expect(o.pendingResumeAnchor).toMatchObject({ promptTokens: 123_456 });
    const shown = ids(o.getMessageHistory());                              // TUI scrollback: nothing hidden, no boundary record
    for (const id of ['u0', 'a0', 'u3', 'u4', 'u-after', 'a-after']) expect(shown).toContain(id);
    expect(shown.filter((i) => !i)).toHaveLength(0);
    expect(o.getMessageHistory().some(isCortexCompactBoundary)).toBe(false);
    // a message appended live after the resume shows up once, after the transcript
    const n = user('typed now', 'u-now'); o.messageHistory.push(n);
    expect(ids(o.getMessageHistory()).slice(-1)).toEqual(['u-now']);
    expect(ids(o.getMessageHistory()).filter((i: string) => i === 'u4')).toHaveLength(1);

    // legacy session (no boundary): loads the whole file exactly as before, display base unused
    const legacySid = 'sess-legacy';
    for (const m of [user('a', 'l1'), asst('b', 'l2', 10), user('c', 'l3')]) await store.appendMessage(legacySid, m);
    await o.resumeSession(legacySid, dir);
    expect(ids(o.messageHistory)).toEqual(['l1', 'l2', 'l3']);
    expect(o.resumeDisplayBase).toBeNull();
    expect(o.pendingResumeAnchor).toMatchObject({ promptTokens: 10 });
  });
});
