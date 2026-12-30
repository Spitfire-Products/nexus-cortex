/**
 * The stateless form of OpenAI Responses (CORTEX_RESPONSES_STATELESS / responsesStateless): nothing is stored at the provider and every
 * request carries the whole conversation. Off by default.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { resolveResponsesStateless } from '../embedded.js';
import { startStandIn, tempProject, turn, closeOrchestrator, type StandIn, type Captured } from './embedded/standIn.js';

// F224: every orchestrator built in this file is cleaned up after its test (also when the test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

let standIn: StandIn;
const saved = { ...process.env };
beforeEach(async () => {
  process.env.HELPER_MODEL_ID = 'gpt-6-luna';   // the title request goes to OpenAI Responses too
  process.env.CORTEX_LIFT_PLAN = 'false';      // the planner is another provider's model
  // one request per step: the finish gates re-prompt the model (they have their own test below)
  for (const k of ['CORTEX_ENDTURN_GATE', 'CORTEX_ENDTURN_RESOLVER', 'CORTEX_ENDTURN_REQUIREMENTS', 'CORTEX_ENDTURN_INTEGRITY']) process.env[k] = 'false';
  standIn = await startStandIn();
});
afterEach(async () => {
  await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined)));
  await standIn.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

async function conversation(model: string, streaming: boolean, extra: Record<string, unknown> = {}, resumeExtra = extra) {
  const dir = tempProject();
  const config = (more: Record<string, unknown>) => ({
    defaultModelId: model, projectPath: dir, workingDirectory: dir, storageDir: `${dir}/sessions`, enableMcp: false, ...more,
  });
  let orch: any = await createOrchestrator(config(extra) as any, { permissionMode: 'interactive' } as any);
  built.push(orch);
  await orch.createSession(dir, model);
  standIn.queue({ text: 'answer one heliotrope' });
  await turn(orch, 'question one cinnabar', streaming);
  standIn.queue({ tools: [{ name: 'Glob', args: { pattern: '*.nothing-here' } }] }, { text: 'answer two verdigris' });
  await turn(orch, 'question two umber', streaming);
  const sid = orch.getSessionId();
  await closeOrchestrator(orch);
  orch = await createOrchestrator(config(resumeExtra) as any, { permissionMode: 'interactive' } as any);
  built.push(orch);
  await orch.resumeSession(sid, dir);
  standIn.queue({ text: 'answer three' });
  await turn(orch, 'question three ochre', streaming);
  await closeOrchestrator(orch);
  return standIn.main();
}

/** What the conversation holds, in order, as each request's input must show it. */
const shape = (body: any): string[] => body.input.flatMap((i: any) => {
  if (i.type === 'function_call') return [`call:${i.call_id}`];
  if (i.type === 'function_call_output') return [`output:${i.call_id}`];
  if (i.type === 'reasoning') return [`reasoning:${i.encrypted_content}`];
  const text = JSON.stringify(i.content);
  const words = text.match(/(question (one|two|three) \w+|answer (one|two) \w+)/g) ?? [];
  return words.map((w) => `${i.role}:${w}`);
});

function expectStateless(all: Captured[]) {
  const openai = all.filter((r) => r.url.includes('api.openai.com'));
  expect(all.filter((r) => !r.url.includes("api.openai.com")).map((r) => `${r.url} ${r.body.model} ${r.raw.slice(0, 300)}`)).toEqual([]);
  for (const r of openai) {
    expect(r.body.store).toBe(false);
    expect(r.body).not.toHaveProperty('previous_response_id');
  }
}

describe('stateless OpenAI Responses', () => {
  for (const streaming of [false, true]) {
    it(`${streaming ? 'streaming' : 'non-streaming'}: three turns, a tool round, a restart and a resume`, async () => {
      process.env.CORTEX_RESPONSES_STATELESS = 'openai';
      const main = await conversation('gpt-6-luna', streaming);
      expect(standIn.requests.some((r) => r.title)).toBe(true);
      expectStateless(standIn.requests);
      expect(main).toHaveLength(4);
      for (const r of main) expect(r.body.include).toEqual(['reasoning.encrypted_content']);

      const call = main[2]!.body.input.find((i: any) => i.type === 'function_call');
      const [c, n1, n2, n3] = [call.call_id, ...[0, 1, 2].map((k) => main[k]!.responseId!.replace('resp_', ''))];
      const one = ['user:question one cinnabar'];
      const two = [...one, `reasoning:ENC-${n1}`, 'assistant:answer one heliotrope', 'user:question two umber'];
      const round = [...two, `reasoning:ENC-${n2}`, `call:${c}`, `output:${c}`];
      const three = [...round, `reasoning:ENC-${n3}`, 'assistant:answer two verdigris', 'user:question three ochre'];
      expect(shape(main[0]!.body)).toEqual(one);
      expect(shape(main[1]!.body)).toEqual(two);
      expect(shape(main[2]!.body)).toEqual(round);
      expect(shape(main[3]!.body)).toEqual(three);
      // replayed as received: the provider's own item ids, call id and arguments
      expect(call).toMatchObject({ type: 'function_call', id: `fc_${n2}_${c}`, call_id: c, arguments: '{"pattern":"*.nothing-here"}' });
      expect(main[3]!.body.input.find((i: any) => i.type === 'reasoning')).toEqual({ type: 'reasoning', id: `rs_${n1}`, summary: [], encrypted_content: `ENC-${n1}` });
    }, 90000);
  }

  it('with the finish gates on, their extra requests are stateless and whole too', async () => {
    process.env.CORTEX_RESPONSES_STATELESS = 'openai';
    for (const k of ['CORTEX_ENDTURN_GATE', 'CORTEX_ENDTURN_RESOLVER', 'CORTEX_ENDTURN_REQUIREMENTS', 'CORTEX_ENDTURN_INTEGRITY']) delete process.env[k];
    const main = await conversation('gpt-6-luna', false);
    expectStateless(standIn.requests.filter((r) => r.url.includes('api.openai.com')));
    for (const r of main.filter((x) => x.url.includes('api.openai.com'))) expect(shape(r.body)).toContain('user:question one cinnabar');
  }, 90000);

  it('the factory option does the same as the environment setting', async () => {
    const main = await conversation('gpt-6-luna', false, { responsesStateless: 'openai' });
    expectStateless(standIn.requests);
    expect(shape(main[3]!.body)).toContain('user:question one cinnabar');
  }, 90000);

  it('a turn recorded while chaining is replayed without reasoning items and without item ids', async () => {
    const main = await conversation('gpt-6-luna', false, {}, { responsesStateless: 'openai' });
    const last = main[3]!.body;
    expect(last.store).toBe(false);
    expect(last).not.toHaveProperty('previous_response_id');
    expect(shape(last).filter((s) => !s.startsWith('call:') && !s.startsWith('output:'))).toEqual([
      'user:question one cinnabar', 'assistant:answer one heliotrope', 'user:question two umber', 'assistant:answer two verdigris', 'user:question three ochre',
    ]);
    const call = last.input.find((i: any) => i.type === 'function_call');
    expect(call).not.toHaveProperty('id');
    expect(last.input.some((i: any) => i.type === 'function_call_output' && i.call_id === call.call_id)).toBe(true);
  }, 90000);

  it('off (the default): the chained form, unchanged', async () => {
    const main = await conversation('gpt-6-luna', false);
    for (const r of standIn.requests) {
      expect(r.body).not.toHaveProperty('store');
      expect(r.body).not.toHaveProperty('include');
    }
    expect(main.map((r) => r.body.previous_response_id ?? null)).toEqual([null, main[0]!.responseId, main[1]!.responseId, main[2]!.responseId]);
    expect(shape(main[1]!.body)).toEqual(['user:question two umber']);
    expect(shape(main[3]!.body)).toEqual(['user:question three ochre']);
  }, 90000);

  it('never touches xAI: its Responses requests stay chained and stored', async () => {
    process.env.CORTEX_RESPONSES_STATELESS = 'openai';
    delete process.env.HELPER_MODEL_ID;
    const main = await conversation('grok-4.6-responses', false);
    const xai = main.filter((r) => r.url.includes('api.x.ai'));
    expect(xai.length).toBe(main.length);
    for (const r of xai) expect(r.body.store).toBe(true);
    expect(xai[1]!.body.previous_response_id).toBe(xai[0]!.responseId);
    expect(xai.every((r) => !('include' in r.body))).toBe(true);
  }, 90000);

  it('reads the setting; an unknown value is refused, never read as off', () => {
    expect(resolveResponsesStateless(undefined, {})).toBe(false);
    expect(resolveResponsesStateless(undefined, { CORTEX_RESPONSES_STATELESS: 'off' })).toBe(false);
    expect(resolveResponsesStateless(undefined, { CORTEX_RESPONSES_STATELESS: 'openai' })).toBe(true);
    expect(resolveResponsesStateless('off', { CORTEX_RESPONSES_STATELESS: 'openai' })).toBe(false);
    expect(() => resolveResponsesStateless(undefined, { CORTEX_RESPONSES_STATELESS: 'true' })).toThrow(/unknown value/);
  });
});
