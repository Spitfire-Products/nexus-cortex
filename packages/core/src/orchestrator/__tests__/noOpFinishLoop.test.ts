/**
 * CORTEX_NOOP_FINISH on the REAL turn loops with a scripted provider (no model call): the scheduled idle poll of the field report.
 * "Same state - no mail, ending the turn" after one polling tool call must end the turn ONCE, with the EndTurn gate on.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { APIClient, type APIResponse } from '../APIClient.js';

// F224: every orchestrator built in this file is cleaned up in afterEach, before its folders are removed (also when a test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

process.env.ANTHROPIC_API_KEY ||= 'sk-ant-test-dummy-never-sent';

const usage = { input_tokens: 10, output_tokens: 5 };
const pollMsg = (id: string): any => ({ id, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: { command: 'true' } }], stop_reason: 'tool_use', usage });
const textMsg = (id: string, text: string): any => ({ id, type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage });
const endTurnMsg = (id: string, summary: string): any => ({ id, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'EndTurn', input: { summary, citations: [{ reference: 'mail.py:1', verbatim_source: 'a line that is nowhere in any tool output' }], confidence: 0.9 } }], stop_reason: 'tool_use', usage });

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

const ENV_KEYS = ['CORTEX_NOOP_FINISH', 'CORTEX_ANNOUNCE_STOP_GUARD', 'CORTEX_ENDTURN_GATE', 'CORTEX_AGENT_DEPTH', 'CORTEX_ENDTURN_RESOLVER', 'CORTEX_ENDTURN_REQUIREMENTS', 'CORTEX_ENDTURN_INTEGRITY', 'CORTEX_LIFT_PLAN', 'MENTORSHIP_ENABLED', 'CORTEX_TOOL_ANCHOR'];
const GATE = { CORTEX_ENDTURN_GATE: 'true', CORTEX_ENDTURN_RESOLVER: 'false', CORTEX_ENDTURN_REQUIREMENTS: 'false', CORTEX_ENDTURN_INTEGRITY: 'false', CORTEX_LIFT_PLAN: 'false', MENTORSHIP_ENABLED: 'false', CORTEX_TOOL_ANCHOR: 'off' };
const FIELD = 'Same state - no mail, ending the turn';

describe('idle scheduled turn ends once', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noop-')); for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(async () => { await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined))); for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  async function run(script: any[], env: Record<string, string>, mode: 'sendMessage' | 'streamMessage') {
    for (const [k, v] of Object.entries({ ...GATE, ...env })) process.env[k] = v;
    const api = new ScriptedAPI(); api.script = script;
    const orch = await createOrchestrator({
      defaultModelId: 'claude-haiku-4-5', projectPath: dir, storageDir: path.join(dir, '.cortex/sessions'), debug: false,
      loopControl: { maxConsecutiveErrors: 999, maxToolIterations: 50, maxLoopRepetitions: 999, turnDeadlineMs: 0 },
      __apiClientOverride: api,
    } as any, { enablePermissions: false });
    built.push(orch);
    await orch.createSession(dir, 'claude-haiku-4-5');
    const prompt = '[mail poll] check the mailbox; act only if there is something to do';
    if (mode === 'sendMessage') await orch.sendMessage(prompt);
    else for await (const _c of orch.streamMessage(prompt)) { /* drain */ }
    await orch.cleanup().catch(() => {});
    return { calls: api.bodies.length, bodies: api.bodies };
  }

  for (const mode of ['sendMessage', 'streamMessage'] as const) {
    describe(mode, () => {
      it('REPRODUCTION (lever off): the idle poll that says "no mail, ending the turn" is nudged twice for a missing EndTurn = 4 requests', async () => {
        const r = await run([pollMsg('a1'), textMsg('a2', FIELD)], {}, mode);
        expect(r.calls).toBe(4);
        expect(r.bodies[2]!).toContain('EndTurn');
      }, 120000);

      it('lever ON: the same poll ends after ONE follow-up request (no EndTurn nudge)', async () => {
        const r = await run([pollMsg('b1'), textMsg('b2', FIELD)], { CORTEX_NOOP_FINISH: 'on' }, mode);
        expect(r.calls).toBe(2);
      }, 120000);

      for (const phrase of ['Nothing actionable', 'No new mail.']) {
        it(`lever ON: "${phrase}" ends once`, async () => {
          const r = await run([pollMsg('c1'), textMsg('c2', phrase)], { CORTEX_NOOP_FINISH: 'on' }, mode);
          expect(r.calls).toBe(2);
        }, 120000);
      }

      it('REPRODUCTION (lever off): a poll that calls EndTurn with an ungrounded citation is rejected and chains', async () => {
        const r = await run([pollMsg('d1'), endTurnMsg('d2', FIELD), textMsg('d3', FIELD)], {}, mode);
        expect(r.calls).toBeGreaterThanOrEqual(4);
      }, 120000);

      it('lever ON: the EndTurn whose summary says nothing was actionable is accepted without citation grounding', async () => {
        const r = await run([pollMsg('e1'), endTurnMsg('e2', FIELD), textMsg('e3', FIELD)], { CORTEX_NOOP_FINISH: 'on' }, mode);
        expect(r.calls).toBe(3);
        expect(r.bodies[2]!).not.toContain('EndTurn REJECTED');
      }, 120000);

      it('lever ON + announce guard ON: a closing "I will check again" after "no new mail" is not an announcement', async () => {
        const r = await run([pollMsg('f1'), textMsg('f2', 'No new mail. I will check again.')], { CORTEX_NOOP_FINISH: 'on', CORTEX_ANNOUNCE_STOP_GUARD: 'on', CORTEX_ENDTURN_GATE: 'false' }, mode);
        expect(r.calls).toBe(2);
        expect(r.bodies.join('')).not.toContain('A turn that ends is not continued by anyone');
      }, 120000);

      it('lever OFF + announce guard ON: the same closing line IS bounced once (the guard fires at most once per turn)', async () => {
        const r = await run([pollMsg('g1'), textMsg('g2', 'No new mail. I will check again.'), textMsg('g3', 'No new mail. I will check again.')], { CORTEX_ANNOUNCE_STOP_GUARD: 'on', CORTEX_ENDTURN_GATE: 'false' }, mode);
        expect(r.calls).toBe(3);
        expect(r.bodies.join('').split('A turn that ends is not continued by anyone').length - 1).toBeGreaterThanOrEqual(1);
        expect(r.bodies[1]!).not.toContain('A turn that ends is not continued by anyone');
      }, 120000);

      it('lever ON: a message that reports an error keeps every guard (not a no-op)', async () => {
        const r = await run([pollMsg('h1'), textMsg('h2', 'No new mail, but the poll failed with an error.')], { CORTEX_NOOP_FINISH: 'on' }, mode);
        expect(r.calls).toBe(4);
      }, 120000);
    });
  }
});
