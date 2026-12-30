/**
 * CORTEX_ANNOUNCE_STOP_GUARD on the REAL turn loops (sendMessage + streamMessage) with a scripted provider (no model call).
 * The provider mock records every request body; the correction is observed there (getMessageHistory() hides system reminders).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { APIClient, type APIResponse } from '../APIClient.js';

// F224: every orchestrator built in this file is cleaned up in afterEach, before its folders are removed (also when a test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

process.env.ANTHROPIC_API_KEY ||= 'sk-ant-test-dummy-never-sent'; // the factory validates a key even with an API override; nothing is ever sent

const CORRECTION = 'A turn that ends is not continued by anyone: do that work now in this turn.';
const PROBE = 'probe.txt'; // relative to the project dir, written by run()
const usage = { input_tokens: 10, output_tokens: 5 };
const toolMsg = (id: string): any => ({ id, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'Read', input: { file_path: PROBE } }], stop_reason: 'tool_use', usage });
const textMsg = (id: string, text: string): any => ({ id, type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage });
const endTurnMsg = (id: string): any => ({ id, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'EndTurn', input: { summary: 'looked', citations: [], confidence: 0.9 } }], stop_reason: 'tool_use', usage });

const ANNOUNCE = 'I read the files. I will start the tests now.';
const BLOCKED = 'I will send the report when the build finishes.';
const FINAL = 'The search found nothing; all checks done and verified.';

class ScriptedAPI extends APIClient {
  public script: any[] = [];
  public bodies: string[] = [];
  private i = 0;
  private next(req: any): any {
    try { this.bodies.push(JSON.stringify(req)); } catch { this.bodies.push(''); }
    return this.script[Math.min(this.i++, this.script.length - 1)];
  }
  override async sendRequest(req?: any): Promise<APIResponse> { return { data: this.next(req), status: 200, headers: {} }; }
  override streamRequest(req?: any): any {
    const d = this.next(req);
    async function* none(): AsyncGenerator<any> { /* finalMessage carries the content */ }
    return { chunks: none(), finalMessage: Promise.resolve(d) };
  }
}

const ENV_KEYS = ['CORTEX_ANNOUNCE_STOP_GUARD', 'CORTEX_ENDTURN_GATE', 'CORTEX_AGENT_DEPTH', 'CORTEX_AGENT_MODE', 'CORTEX_ENDTURN_RESOLVER', 'CORTEX_ENDTURN_REQUIREMENTS', 'CORTEX_ENDTURN_INTEGRITY', 'CORTEX_LIFT_PLAN', 'MENTORSHIP_ENABLED'];
// the EndTurn gate on, every model-backed reviewer off (they would call out to a provider)
const GATE = { CORTEX_ENDTURN_GATE: 'true', CORTEX_ENDTURN_RESOLVER: 'false', CORTEX_ENDTURN_REQUIREMENTS: 'false', CORTEX_ENDTURN_INTEGRITY: 'false', CORTEX_LIFT_PLAN: 'false' };
const count = (hay: string, needle: string): number => hay.split(needle).length - 1;

describe('announce-stop guard on the real turn loops', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'announce-')); for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(async () => { await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined))); for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  async function run(script: any[], env: Record<string, string>, mode: 'sendMessage' | 'streamMessage') {
    for (const [k, v] of Object.entries({ CORTEX_ENDTURN_GATE: 'false', CORTEX_ENDTURN_RESOLVER: 'false', CORTEX_ENDTURN_REQUIREMENTS: 'false', CORTEX_ENDTURN_INTEGRITY: 'false', CORTEX_LIFT_PLAN: 'false', MENTORSHIP_ENABLED: 'false', ...env })) process.env[k] = v;
    fs.writeFileSync(path.join(dir, 'probe.txt'), 'probe line one\nprobe line two\n');
    const api = new ScriptedAPI(); api.script = script;
    const orch = await createOrchestrator({
      defaultModelId: 'claude-haiku-4-5', projectPath: dir, storageDir: path.join(dir, '.cortex/sessions'), debug: false,
      loopControl: { maxConsecutiveErrors: 999, maxToolIterations: 50, maxLoopRepetitions: 999, turnDeadlineMs: 0 },
      __apiClientOverride: api,
    } as any, { enablePermissions: false });
    built.push(orch);
    await orch.createSession(dir, 'claude-haiku-4-5');
    if (mode === 'sendMessage') await orch.sendMessage('find zzz');
    else for await (const _c of orch.streamMessage('find zzz')) { /* drain */ }
    await orch.cleanup().catch(() => {});
    return { calls: api.bodies.length, bodies: api.bodies };
  }

  for (const mode of ['sendMessage', 'streamMessage'] as const) {
    describe(mode, () => {
      it('ON, plain first reply: fires once, the turn continues, the correction is in request 2 exactly once', async () => {
        const r = await run([textMsg('a1', ANNOUNCE), toolMsg('a2'), textMsg('a3', FINAL)], { CORTEX_ANNOUNCE_STOP_GUARD: 'on' }, mode);
        expect(r.calls).toBe(3);
        expect(count(r.bodies[0]!, CORRECTION)).toBe(0);
        expect(count(r.bodies[1]!, CORRECTION)).toBe(1);
        expect(r.bodies[1]!).toContain('«I will start the tests now.»');
        expect(count(r.bodies[2]!, CORRECTION)).toBe(1); // history carries it, not a second copy
      }, 120000);

      it('ON, after tools ran: a plain final message that promises work is bounced once', async () => {
        const r = await run([toolMsg('b1'), textMsg('b2', ANNOUNCE), toolMsg('b3'), textMsg('b4', FINAL)], { CORTEX_ANNOUNCE_STOP_GUARD: 'on' }, mode);
        expect(r.calls).toBe(4);
        expect(count(r.bodies[2]!, CORRECTION)).toBe(1);
        expect(count(r.bodies[1]!, CORRECTION)).toBe(0);
      }, 120000);

      it('ON: a second announcement in the same turn is let through (one correction only)', async () => {
        const r = await run([textMsg('c1', ANNOUNCE), textMsg('c2', 'Still fine. I will run the build next.'), textMsg('c3', FINAL)], { CORTEX_ANNOUNCE_STOP_GUARD: 'on' }, mode);
        expect(r.calls).toBe(2);
        expect(count(r.bodies[1]!, CORRECTION)).toBe(1);
      }, 120000);

      it('ON: a stated blocker ends the turn with one request and no correction', async () => {
        const r = await run([textMsg('d1', BLOCKED), toolMsg('d2'), textMsg('d3', FINAL)], { CORTEX_ANNOUNCE_STOP_GUARD: 'on' }, mode);
        expect(r.calls).toBe(1);
        expect(r.bodies[0]!).not.toContain(CORRECTION);
      }, 120000);

      it('ON: an ordinary final answer is untouched', async () => {
        const r = await run([textMsg('e1', FINAL)], { CORTEX_ANNOUNCE_STOP_GUARD: 'on' }, mode);
        expect(r.calls).toBe(1);
      }, 120000);

      it('OFF: the same announcement ends the turn after ONE request', async () => {
        const r = await run([textMsg('f1', ANNOUNCE), toolMsg('f2'), textMsg('f3', FINAL)], { CORTEX_ANNOUNCE_STOP_GUARD: 'off' }, mode);
        expect(r.calls).toBe(1);
        expect(r.bodies[0]!).not.toContain(CORRECTION);
      }, 120000);

      it('lever unset behaves exactly like off', async () => {
        const r = await run([textMsg('g1', ANNOUNCE), textMsg('g2', FINAL)], {}, mode);
        expect(r.calls).toBe(1);
      }, 120000);

      it('sub-agent (CORTEX_AGENT_DEPTH>0): no fire even with the lever on', async () => {
        const r = await run([textMsg('h1', ANNOUNCE), toolMsg('h2'), textMsg('h3', FINAL)], { CORTEX_ANNOUNCE_STOP_GUARD: 'on', CORTEX_AGENT_DEPTH: '1' }, mode);
        expect(r.calls).toBe(1);
        expect(r.bodies[0]!).not.toContain(CORRECTION);
      }, 120000);

      it('EndTurn offered: the guard fires on the final message after an EndTurn attestation', async () => {
        const r = await run([toolMsg('i1'), endTurnMsg('i2'), textMsg('i3', ANNOUNCE), toolMsg('i4'), textMsg('i5', FINAL)], { CORTEX_ANNOUNCE_STOP_GUARD: 'on', ...GATE }, mode);
        const withCorrection = r.bodies.filter((b) => b.includes(CORRECTION)).length;
        expect(withCorrection).toBeGreaterThanOrEqual(1);
        // the correction enters a request only AFTER the announcing message, never before
        expect(r.bodies[0]!).not.toContain(CORRECTION);
        expect(r.bodies[1]!).not.toContain(CORRECTION);
        const first = r.bodies.findIndex((b) => b.includes(CORRECTION));
        expect(first).toBeGreaterThanOrEqual(3);
      }, 120000);

      it('EndTurn offered: while an EndTurn nudge is still owed it goes first, the guard waits for the fallback-accept', async () => {
        const r = await run([toolMsg('j1'), textMsg('j2', 'Looked around.'), textMsg('j3', 'Nothing more.'), textMsg('j4', ANNOUNCE), textMsg('j5', FINAL)], { CORTEX_ANNOUNCE_STOP_GUARD: 'on', ...GATE }, mode);
        expect(r.calls).toBe(5);
        expect(count(r.bodies[4]!, CORRECTION)).toBe(1);
        for (const b of r.bodies.slice(0, 4)) expect(b).not.toContain(CORRECTION);
      }, 120000);
    });
  }
});
