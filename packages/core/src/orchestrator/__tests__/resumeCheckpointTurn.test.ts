/**
 * 2026-12-08 field defect (4.141.16, session 2c20983c): after `/resume` of a legacy session the first prompt landed in checkpoint band 1,
 * the helper checkpoint ran, and then NO assistant record was ever written again; every later prompt "ended" in ~2 s with no text and no error.
 *
 * Offline reproduction with a scripted provider (no network). Two parts:
 *  1. A synthetic resumed session (always runs): the checkpoint band-1 path with a SLOW helper, the main request must be sent and answered.
 *  2. The REAL stored session when REPRO_SESSION_FILE points at its JSONL (skipped otherwise; the file holds private conversation, never committed).
 *  3. Provider failure: a provider that throws on the first stream must surface an error to the caller (streamMessage used to end silently).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { APIClient } from '../APIClient.js';
import { approxCharsOf } from '../compactionResume.js';

// F224: every orchestrator built in this file is cleaned up after its test (also when the test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

type Mode = 'ok' | 'throw' | 'abort' | 'hang';
class Provider extends APIClient {
  public requests: Array<{ n: number; chars: number; roles: string[]; problems: string[] }> = [];
  constructor(public mode: Mode = 'ok') { super(); }
  override streamRequest(req: any): any {
    const msgs: any[] = req.messages ?? [];
    const problems: string[] = [];
    // strict chat/completions pairing check: every assistant tool_calls id must be answered by a following tool message
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        const need = new Set(m.tool_calls.map((t: any) => t.id)); let j = i + 1;
        while (j < msgs.length && msgs[j].role === 'tool') { need.delete(msgs[j].tool_call_id); j++; }
        if (need.size) problems.push(`assistant@${i} tool_calls without tool reply: ${need.size}`);
      }
      if (m.role === 'tool' && !(msgs[i - 1] && (msgs[i - 1].role === 'tool' || (msgs[i - 1].role === 'assistant' && msgs[i - 1].tool_calls)))) problems.push(`tool@${i} orphan`);
    }
    this.requests.push({ n: msgs.length, chars: JSON.stringify(msgs).length, roles: msgs.slice(0, 0).map(() => ''), problems });
    const mode = this.mode;
    const final = { id: 'c1', object: 'chat.completion', created: 1, model: 'deepseek-v4-flash', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1234, completion_tokens: 2, total_tokens: 1236 } };
    async function* chunks(): AsyncGenerator<any> {
      if (mode === 'throw') throw new Error('400 simulated provider rejection');
      if (mode === 'abort') { const e: any = new Error('aborted'); e.name = 'AbortError'; throw e; }
      if (mode === 'hang') await new Promise(() => { /* never */ });
      yield { type: 'text_delta', delta: 'ok', data: {} };
      yield { type: 'message_stop', data: { usage: { inputTokens: 1234, outputTokens: 2 } } };
    }
    return { chunks: chunks(), finalMessage: mode === 'hang' ? new Promise(() => {}) : Promise.resolve(final) };
  }
}

const saved = { ...process.env };
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-ckpt-'));
  process.env.HOME = dir; process.env.CORTEX_HOME = dir;
  process.env.CORTEX_PRESSURE_NOTICE = 'true'; process.env.CORTEX_RECALL = 'true';
  process.env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || 'test-key';
  delete process.env.CORTEX_SUBAGENT;
});
afterEach(async () => { await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined))); process.env = { ...saved }; });

const asst = (i: number, text: string, usage?: number): any => ({ uuid: `a${i}`, timestamp: new Date(1e12 + i * 1000).toISOString(), type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, timeline: { sessionId: 'S', conversationId: 'C', turnNumber: i }, model: { id: 'deepseek-flash', provider: 'deepseek', apiPattern: 'chat/completions' }, ...(usage ? { usage: { inputTokens: usage, outputTokens: 5 } } : {}) });
const usr = (i: number, text: string): any => ({ uuid: `u${i}`, timestamp: new Date(1e12 + i * 1000 - 500).toISOString(), type: 'user', message: { role: 'user', content: text }, timeline: { sessionId: 'S', conversationId: 'C', turnNumber: i } });

async function boot(provider: Provider, sessionJsonl: string, sessionId: string, threshold: number, helperDelayMs = 50) {
  const storage = path.join(dir, 'sessions'); fs.mkdirSync(storage, { recursive: true });
  fs.copyFileSync(sessionJsonl, path.join(storage, `${sessionId}.jsonl`));
  process.env.CORTEX_COMPACTION_THRESHOLD_TOKENS = String(threshold);
  const orch: any = await createOrchestrator({
    defaultModelId: 'deepseek-flash', projectPath: dir, storageDir: storage, debug: false, useHelperModels: true, autoCompact: true,
    __apiClientOverride: provider,
  } as any, { enablePermissions: false });
  built.push(orch);
  const summary = 'S'.repeat(19000);
  let helperCalls = 0;
  orch.helperMiddleware.summarizeForResume = async () => { helperCalls++; await new Promise((r) => setTimeout(r, helperDelayMs)); return { summary, helperModelId: 'deepseek-flash', cost: 0.08 }; };
  await orch.resumeSession(sessionId, dir);
  return { orch, helperCalls: () => helperCalls, storage };
}
async function drain(gen: AsyncGenerator<any>, ms = 20000): Promise<{ chunks: number; types: string[]; error?: string; timedOut?: boolean }> {
  const types: string[] = []; let timedOut = false; let error: string | undefined; let chunks = 0;
  const run = (async () => { try { for await (const c of gen) { chunks++; types.push(c.type); } } catch (e: any) { error = String(e?.message ?? e); } })();
  await Promise.race([run, new Promise<void>((r) => setTimeout(() => { timedOut = true; r(); }, ms))]);
  return { chunks, types, error, timedOut };
}
const lines = (f: string) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function synthetic(): string {
  const f = path.join(dir, 'synth.jsonl'); const recs: any[] = [];
  for (let i = 0; i < 40; i++) { recs.push(usr(i, `question ${i} ` + 'q'.repeat(2000))); recs.push(asst(i, `answer ${i} ` + 'a'.repeat(2000), 3000 + i * 100)); }
  fs.writeFileSync(f, recs.map((r) => JSON.stringify(r)).join('\n') + '\n'); return f;
}

describe('resumed legacy session, first prompt in checkpoint band 1', () => {
  it('synthetic: checkpoint runs, the main request is sent and answered, an assistant record is appended', async () => {
    const p = new Provider('ok'); const { orch, helperCalls, storage } = await boot(p, synthetic(), 'S', 6000);
    const before = lines(path.join(storage, 'S.jsonl')).length;
    const r = await drain(orch.streamMessage('did we already decide who restarts the cortex TUI after a release?'));
    expect(r.error).toBeUndefined(); expect(r.timedOut).toBeFalsy();
    expect(helperCalls()).toBe(1);
    expect(p.requests.length).toBe(1);
    const after = lines(path.join(storage, 'S.jsonl'));
    expect(after.length - before).toBeGreaterThanOrEqual(2); // user + assistant
    expect(after[after.length - 1].type).toBe('assistant');
  }, 60000);

  it('a provider failure on the first stream is SURFACED to the caller (not a silent end); repeated prompts keep failing visibly and the turn number does not advance', async () => {
    const p = new Provider('throw'); const { orch, storage } = await boot(p, synthetic(), 'S', 6000);
    const asstBefore = lines(path.join(storage, 'S.jsonl')).filter((x: any) => x.type === 'assistant').length;
    const r1 = await drain(orch.streamMessage('hello'));
    const r2 = await drain(orch.streamMessage('hello again'));
    expect(p.requests.length).toBe(2);
    expect(r1.error ?? '').toContain('400 simulated provider rejection');
    expect(r2.error ?? '').toContain('400 simulated provider rejection');
    const all = lines(path.join(storage, 'S.jsonl')); const recs = all.filter((x: any) => x.type === 'user').slice(-2);
    expect(all.filter((x: any) => x.type === 'assistant').length).toBe(asstBefore);  // no assistant record after the prompts, as in the field
    expect(recs[0].timeline.turnNumber).toBe(recs[1].timeline.turnNumber);     // the same turnNumber twice, as in the field (it only advances at a completed turn)
  }, 60000);

  it('a user abort of the stream stays quiet (no error to the caller)', async () => {
    const p = new Provider('abort'); const { orch } = await boot(p, synthetic(), 'S', 6000);
    const r = await drain(orch.streamMessage('hello'));
    expect(r.error).toBeUndefined(); expect(r.timedOut).toBeFalsy();
  }, 60000);

  (process.env.REPRO_HANG ? it : it.skip)('H1 probe: a provider that never answers - the turn stays open (no timeout in the harness)', async () => {
    const p = new Provider('hang'); const { orch } = await boot(p, synthetic(), 'S', 6000);
    const r = await drain(orch.streamMessage('hello'), 4000);
    // eslint-disable-next-line no-console
    console.log('HANG', JSON.stringify({ requests: p.requests.length, timedOut: r.timedOut, error: r.error }));
  }, 60000);

  const real = process.env.REPRO_SESSION_FILE;
  (real ? it : it.skip)('REAL stored session 2c20983c: first prompt after /resume', async () => {
    const id = '2c20983c-0137-4f77-ba68-7f12b135955f';
    const thr = Number(process.env.REPRO_THRESHOLD || 451643);
    const p = new Provider('ok'); const { orch, helperCalls, storage } = await boot(p, real!, id, thr);
    const t0 = Date.now(); const turnBefore = orch.turnNumber;
    // Calibration: chars-per-real-token of the request view, from stored usage records that precede the FIRST compaction (history was whole then).
    const hist: any[] = orch.messageHistory; const usageIdx: Array<[number, number]> = [];
    hist.forEach((m, i) => { const u = Number(m?.usage?.inputTokens ?? 0); if (m.type === 'assistant' && u > 0) usageIdx.push([i, u]); });
    let firstDrop = usageIdx.length; for (let k = 1; k < usageIdx.length; k++) if (usageIdx[k][1] < 0.8 * usageIdx[k - 1][1]) { firstDrop = k; break; }
    const [ci, ctok] = usageIdx[firstDrop - 1];
    const calChars = approxCharsOf(orch.convertToCanonicalMessages(hist.slice(0, ci)));
    const fullChars = approxCharsOf(orch.convertToCanonicalMessages(hist));
    // eslint-disable-next-line no-console
    console.log('CALIB', JSON.stringify({ calIdx: ci, calRealTokens: ctok, calRequestViewChars: calChars, charsPerToken: +(calChars / ctok).toFixed(2), fullRequestViewChars: fullChars, fullEstTokensAtCalRatio: Math.round(fullChars / (calChars / ctok)), records: hist.length }));
    const r = await drain(orch.streamMessage('did we already decide who restarts the cortex TUI after a release?'));
    const after = lines(path.join(storage, `${id}.jsonl`));
    // eslint-disable-next-line no-console
    console.log('REPRO', JSON.stringify({ ms: Date.now() - t0, turnBefore, turnAfter: orch.turnNumber, helperCalls: helperCalls(), requests: p.requests, drain: r, lastType: after[after.length - 1].type, records: after.length, band: orch.lastCheckpointBand, anchor: orch.lastUsageAnchor?.promptTokens }));
    expect(r.error).toBeUndefined();
  }, 120000);
});
