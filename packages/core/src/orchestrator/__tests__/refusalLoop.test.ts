/**
 * A person's refusal on the REAL turn loops (sendMessage + streamMessage) with a scripted provider (no model call).
 * The provider mock records every request body; the refusal text, the missing failure reminder and the end of the turn are observed there.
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
const writeMsg = (id: string, name: string): any => ({ id, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'Write', input: { file_path: name, content: 'x' } }], stop_reason: 'tool_use', usage });
const textMsg = (id: string, text: string): any => ({ id, type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage });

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

const ENV_KEYS = ['CORTEX_ENDTURN_GATE', 'CORTEX_ENDTURN_RESOLVER', 'CORTEX_ENDTURN_REQUIREMENTS', 'CORTEX_ENDTURN_INTEGRITY', 'CORTEX_LIFT_PLAN', 'MENTORSHIP_ENABLED', 'CORTEX_ANNOUNCE_STOP_GUARD', 'CORTEX_AGENT_DEPTH', 'CORTEX_TOOL_ANCHOR'];
const count = (hay: string, needle: string): number => hay.split(needle).length - 1;
const MARK = 'THE PERSON REFUSED THIS ACTION';
const ENDS = 'The person has refused 2 of your actions in this turn';

describe('person refusal on the real turn loops', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refusal-')); for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
  // cleanup() does not wait for the harness's background writes (event appends, registry files): the pause lets them land before a removal.
  afterEach(async () => { await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined))); await new Promise((r) => setTimeout(r, 150)); for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  async function run(script: any[], handler: any, mode: 'sendMessage' | 'streamMessage') {
    for (const [k, v] of Object.entries({ CORTEX_ENDTURN_GATE: 'false', CORTEX_ENDTURN_RESOLVER: 'false', CORTEX_ENDTURN_REQUIREMENTS: 'false', CORTEX_ENDTURN_INTEGRITY: 'false', CORTEX_LIFT_PLAN: 'false', MENTORSHIP_ENABLED: 'false', CORTEX_TOOL_ANCHOR: 'off' })) process.env[k] = v;
    const api = new ScriptedAPI(); api.script = script;
    const orch = await createOrchestrator({
      defaultModelId: 'claude-haiku-4-5', projectPath: dir, storageDir: path.join(dir, '.cortex/sessions'), debug: false,
      loopControl: { maxConsecutiveErrors: 999, maxToolIterations: 50, maxLoopRepetitions: 999, turnDeadlineMs: 0 },
      __apiClientOverride: api,
    } as any, { enablePermissions: true });
    built.push(orch);
    orch.setApprovalMode({ autoApproveActions: false });
    let asked = 0;
    orch.setApprovalHandler({ ...handler, requestApproval: async (r: any) => { asked++; return handler.requestApproval(r); } });
    await orch.createSession(dir, 'claude-haiku-4-5');
    if (mode === 'sendMessage') await orch.sendMessage('write the file');
    else for await (const _c of orch.streamMessage('write the file')) { /* drain */ }
    await orch.cleanup().catch(() => {});
    return { calls: api.bodies.length, bodies: api.bodies, asked };
  }
  const person = { requestApproval: async () => false };

  for (const mode of ['sendMessage', 'streamMessage'] as const) {
    describe(mode, () => {
      it('the first refusal returns the plain refusal text and the model gets another request (no failure reminder)', async () => {
        const r = await run([writeMsg('a1', 'one.txt'), textMsg('a2', 'Understood, what would you like instead?')], person, mode);
        expect(r.asked).toBe(1);
        expect(r.calls).toBe(2);
        expect(count(r.bodies[1]!, MARK)).toBe(1);
        expect(r.bodies[1]!).not.toContain('REPEATED FAILURE PATTERN');
        expect(r.bodies[1]!).not.toContain('USER REJECTED THIS OPERATION');
        expect(r.bodies[1]!).not.toContain(ENDS);
      }, 120000);

      it('the second refusal in one turn ends the turn: one tools-suppressed request asks the person; no third dialog', async () => {
        const r = await run([writeMsg('b1', 'one.txt'), writeMsg('b2', 'two.txt'), writeMsg('b3', 'three.txt'), textMsg('b4', 'What would you like me to do instead?')], person, mode);
        expect(r.asked).toBe(2);
        expect(r.calls).toBe(3); // tool call 1, tool call 2, then the closing question (never the third tool call)
        expect(r.bodies[2]!).toContain(ENDS);
        expect(r.bodies[2]!).toContain('refusal number 2');
        expect(r.bodies[2]!).not.toContain('REPEATED FAILURE PATTERN');
        expect(r.bodies[2]!).not.toContain('PRIOR DECISIONS');
        const body = JSON.parse(r.bodies[2]!);
        expect(Array.isArray(body.tools) ? body.tools.length : 0).toBe(0); // tools suppressed
      }, 120000);

      it('an approval in between does not reset the count: refuse, approve, refuse ends the turn at the second refusal', async () => {
        let n = 0;
        const mixed = { requestApproval: async () => (++n === 2) };
        const r = await run([writeMsg('c1', 'one.txt'), writeMsg('c2', 'two.txt'), writeMsg('c3', 'three.txt'), textMsg('c4', 'What now?')], mixed, mode);
        expect(r.asked).toBe(3);
        expect(r.calls).toBe(4);
        expect(r.bodies[3]!).toContain(ENDS);
        expect(fs.existsSync(path.join(dir, 'two.txt'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'one.txt'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'three.txt'))).toBe(false);
      }, 120000);

      it('a handler that never asks anyone (deny-all / no terminal) keeps the old wording and is not a refusal', async () => {
        const denyAll = { neverAsks: true, requestApproval: async () => false };
        const r = await run([writeMsg('d1', 'one.txt'), writeMsg('d2', 'two.txt'), textMsg('d3', 'done')], denyAll, mode);
        expect(r.bodies.some((b) => b.includes(MARK))).toBe(false);
        expect(r.bodies.some((b) => b.includes(ENDS))).toBe(false);
        expect(r.bodies[1]!).toContain('USER REJECTED THIS OPERATION');
      }, 120000);
    });
  }
});
