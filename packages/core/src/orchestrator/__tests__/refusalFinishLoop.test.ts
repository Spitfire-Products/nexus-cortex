/**
 * The end of a turn after a PERSON REFUSED an action, on the REAL turn loops with a scripted provider (no model call).
 * Field fault (2026-12-16): after the refusal the end-of-turn reviewer told the model to re-run the command; it did, and a second dialog opened.
 * A finish that reports the refusal and asks what to do instead is complete: no EndTurn nudge, no gate stage, no announce bounce, no advice.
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
const msg = (id: string, content: any[], stop = 'tool_use'): any => ({ id, type: 'message', role: 'assistant', content, stop_reason: stop, usage });
const writeOutside = (id: string, p: string): any => msg(id, [{ type: 'tool_use', id: `toolu_${id}`, name: 'Write', input: { file_path: p, content: 'x' } }]);
const bashTrue = (id: string): any => msg(id, [{ type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: { command: 'true' } }]);
const text = (id: string, t: string): any => msg(id, [{ type: 'text', text: t }], 'end_turn');
const endTurn = (id: string, summary: string): any => msg(id, [{ type: 'tool_use', id: `toolu_${id}`, name: 'EndTurn', input: { summary, citations: [{ reference: 'a.py:1', verbatim_source: 'a line that is nowhere in any tool output' }], confidence: 0.9 } }]);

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
const OUT = path.join(os.tmpdir(), 'refuse-probe-outside.txt');
const ASK = 'I could not write the file because you refused it. What do you want to do instead?';

describe('the end of a turn after a refusal', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refuse-')); for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
  // cleanup() does not wait for the harness's background writes (event appends, registry files): the pause lets them land before a removal.
  afterEach(async () => { await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined))); await new Promise((r) => setTimeout(r, 150)); for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  async function run(script: any[], env: Record<string, string>, mode: 'sendMessage' | 'streamMessage', answer: boolean, judge?: { inputs: any[]; reply: string }) {
    for (const [k, v] of Object.entries({ ...GATE, ...env })) process.env[k] = v;
    const api = new ScriptedAPI(); api.script = script;
    const orch = await createOrchestrator({
      defaultModelId: 'claude-haiku-4-5', projectPath: dir, storageDir: path.join(dir, '.cortex/sessions'), debug: false,
      loopControl: { maxConsecutiveErrors: 999, maxToolIterations: 50, maxLoopRepetitions: 999, turnDeadlineMs: 0 },
      __apiClientOverride: api,
    } as any, { enablePermissions: true });
    built.push(orch);
    await orch.createSession(dir, 'claude-haiku-4-5');
    if (judge) (orch as any).helperMiddleware = { evaluateEndTurn: async (a: any) => { judge.inputs.push(a); return judge.reply; } };
    let asked = 0;
    // The permission dialog is replaced by its outcome: what the middleware returns when a person was asked and answered (PermissionsMiddleware.ts).
    (orch as any).permissionsMiddleware.checkPermission = async (name: string) => {
      if (name !== 'Write') return { allowed: true };
      asked += 1;
      return answer ? { allowed: true } : { allowed: false, refusedByPerson: true, personReason: `${OUT} is outside ${dir}`, reason: 'PERMISSION REQUIRED\nBefore retrying: tell the user' };
    };
    const prompt = 'write the probe file outside the project';
    if (mode === 'sendMessage') await orch.sendMessage(prompt);
    else for await (const _c of orch.streamMessage(prompt)) { /* drain */ }
    await orch.cleanup().catch(() => {});
    return { calls: api.bodies.length, bodies: api.bodies, asked };
  }

  for (const mode of ['sendMessage', 'streamMessage'] as const) {
    describe(mode, () => {
      it('the person said no and the model reports it: the turn ends at once (no EndTurn nudge), the dialog opened once', async () => {
        const r = await run([writeOutside('a1', OUT), text('a2', ASK)], {}, mode, false);
        expect(r.asked).toBe(1);
        expect(r.calls).toBe(2);
        expect(r.bodies[1]!).toContain('THE PERSON REFUSED THIS ACTION');
        expect(r.bodies.join('')).not.toContain('You used tools this turn but have not called EndTurn');
      }, 120000);

      it('CONTROL (no refusal): a tool turn that ends in plain text is still nudged for EndTurn', async () => {
        const r = await run([bashTrue('b1'), text('b2', 'Done.')], {}, mode, false);
        expect(r.calls).toBeGreaterThanOrEqual(3);
        expect(r.bodies.join('')).toContain('have not called EndTurn');
      }, 120000);

      it('an EndTurn with an ungrounded citation after a refusal is accepted as written (no stage says "re-run")', async () => {
        const r = await run([writeOutside('c1', OUT), endTurn('c2', ASK), text('c3', ASK)], {}, mode, false);
        expect(r.bodies.join('')).not.toContain('EndTurn REJECTED');
        expect(r.bodies.join('')).not.toMatch(/RE-RUN the command/);
        expect(r.asked).toBe(1);
      }, 120000);

      it('the announce-then-stop guard does not bounce a refusal report that promises a next step', async () => {
        const r = await run([writeOutside('d1', OUT), text('d2', 'The write was refused. I will try again now.')], { CORTEX_ANNOUNCE_STOP_GUARD: 'on', CORTEX_ENDTURN_GATE: 'false' }, mode, false);
        expect(r.calls).toBe(2);
        expect(r.bodies.join('')).not.toContain('A turn that ends is not continued by anyone');
      }, 120000);

      it('CONTROL (announce guard, no refusal): the same closing line IS bounced', async () => {
        const r = await run([bashTrue('e1'), text('e2', 'The check ran. I will try again now.'), text('e3', 'The check ran. I will try again now.')], { CORTEX_ANNOUNCE_STOP_GUARD: 'on', CORTEX_ENDTURN_GATE: 'false' }, mode, false);
        expect(r.bodies.join('')).toContain('A turn that ends is not continued by anyone');
      }, 120000);
    });
  }
});

describe('the end-of-turn reviewer after a refusal (the judge)', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refuse-j-')); for (const k of [...ENV_KEYS, 'CORTEX_JUDGE_VETO']) { saved[k] = process.env[k]; delete process.env[k]; } });
  // cleanup() does not wait for the harness's background writes (event appends, registry files): the pause lets them land before a removal.
  afterEach(async () => { await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined))); await new Promise((r) => setTimeout(r, 150)); for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const RETRY = 'VERDICT: GAP\nRe-run the exact command in bash. If the approval refusal persists, the task cannot be completed and should be escalated.';
  const echoBash = (id: string): any => msg(id, [{ type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: { command: 'echo hello-world' } }]);
  const groundedEnd = (id: string, summary: string): any => msg(id, [{ type: 'tool_use', id: `toolu_${id}`, name: 'EndTurn', input: { summary, citations: [{ reference: 'out', verbatim_source: 'hello-world' }], confidence: 0.9 } }]);

  async function runJudge(script: any[], mode: 'sendMessage' | 'streamMessage', refuse: boolean) {
    for (const [k, v] of Object.entries({ ...GATE, CORTEX_ENDTURN_RESOLVER: 'on', CORTEX_JUDGE_VETO: 'opinion' })) process.env[k] = v;
    const api = new ScriptedAPI(); api.script = script;
    const judge = { inputs: [] as any[], reply: RETRY };
    const orch = await createOrchestrator({
      defaultModelId: 'claude-haiku-4-5', projectPath: dir, storageDir: path.join(dir, '.cortex/sessions'), debug: false,
      loopControl: { maxConsecutiveErrors: 999, maxToolIterations: 50, maxLoopRepetitions: 999, turnDeadlineMs: 0 },
      __apiClientOverride: api,
    } as any, { enablePermissions: true });
    built.push(orch);
    await orch.createSession(dir, 'claude-haiku-4-5');
    (orch as any).helperMiddleware = { evaluateEndTurn: async (a: any) => { judge.inputs.push(a); return judge.reply; } };
    (orch as any).permissionsMiddleware.checkPermission = async (name: string) =>
      name === 'Write' && refuse ? { allowed: false, refusedByPerson: true, personReason: 'the probe path is outside the project', reason: 'x' } : { allowed: true };
    const prompt = 'write the probe file outside the project';
    if (mode === 'sendMessage') await orch.sendMessage(prompt);
    else for await (const _c of orch.streamMessage(prompt)) { /* drain */ }
    await orch.cleanup().catch(() => {});
    return { bodies: api.bodies, judge };
  }

  for (const mode of ['sendMessage', 'streamMessage'] as const) {
    describe(mode, () => {
      it('refusal then a finish that reports it: the judge is not asked at all, nothing is sent back', async () => {
        const r = await runJudge([writeOutside('j1', OUT), groundedEnd('j2', ASK), text('j3', ASK)], mode, true);
        expect(r.judge.inputs.length).toBe(0);
        expect(r.bodies.join('')).not.toMatch(/Re-run the exact command|should be escalated/);
      }, 120000);

      it('refusal, then other work, then a finish: the judge is told the person refused, and its advice to re-run never reaches the model', async () => {
        const r = await runJudge([writeOutside('k1', OUT), echoBash('k2'), groundedEnd('k3', ASK), text('k4', ASK)], mode, true);
        expect(r.judge.inputs.length).toBeGreaterThan(0);
        expect(r.judge.inputs[0].workProduct).toContain('THE PERSON REFUSED AN ACTION');
        expect(r.judge.inputs[0].workProduct).toMatch(/NOT an acceptable remedy/);
        expect(r.bodies.join('')).not.toMatch(/Re-run the exact command|should be escalated/);
      }, 120000);

      it('CONTROL (no refusal): the same judge reply IS passed to the model as the veto', async () => {
        const r = await runJudge([echoBash('m1'), groundedEnd('m2', 'done'), text('m3', 'done')], mode, false);
        expect(r.judge.inputs.length).toBeGreaterThan(0);
        expect(r.judge.inputs[0].workProduct).not.toContain('PERSON REFUSED');
        expect(r.bodies.join('')).toMatch(/Re-run the exact command/);
      }, 120000);
    });
  }
});

