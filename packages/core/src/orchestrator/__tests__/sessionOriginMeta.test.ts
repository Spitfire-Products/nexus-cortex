/**
 * A NEW session records the folder it began in and how (CORTEX_SESSION_SOURCE=schedule for a scheduled job) in its .meta.json, on the first turn,
 * so the /continue list can show them. A resumed session keeps what it had. Scripted provider; no model call.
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
const reply = (id: string): any => ({ id, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', usage });
class Scripted extends APIClient {
  override async sendRequest(): Promise<APIResponse> { return { data: reply('r' + Math.random()), status: 200, headers: {} }; }
  override streamRequest(): any { async function* none(): AsyncGenerator<any> { /* */ } return { chunks: none(), finalMessage: Promise.resolve(reply('s' + Math.random())) }; }
}
const findMeta = (root: string): string[] => {
  const out: string[] = [];
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.meta.json')) out.push(p); } };
  if (fs.existsSync(root)) walk(root);
  return out;
};

describe('session origin metadata', () => {
  let dir: string; let src: string | undefined;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sorigin-')); src = process.env.CORTEX_SESSION_SOURCE; delete process.env.CORTEX_SESSION_SOURCE; process.env.CORTEX_ENDTURN_GATE = 'false'; });
  // cleanup() does not wait for the harness's background writes (event appends, registry files): the pause lets them land before a removal.
  afterEach(async () => { await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined))); await new Promise((r) => setTimeout(r, 150)); if (src === undefined) delete process.env.CORTEX_SESSION_SOURCE; else process.env.CORTEX_SESSION_SOURCE = src; delete process.env.CORTEX_ENDTURN_GATE; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  async function newSessionMeta(mode: 'sendMessage' | 'streamMessage', source?: string) {
    if (source) process.env.CORTEX_SESSION_SOURCE = source;
    const orch = await createOrchestrator({
      defaultModelId: 'claude-haiku-4-5', projectPath: dir, storageDir: path.join(dir, '.cortex/sessions'), debug: false,
      loopControl: { maxConsecutiveErrors: 999, maxToolIterations: 50, maxLoopRepetitions: 999, turnDeadlineMs: 0 }, __apiClientOverride: new Scripted(),
    } as any, { enablePermissions: false });
    built.push(orch);
    const s = await orch.createSession(dir, 'claude-haiku-4-5');
    if (mode === 'sendMessage') await orch.sendMessage('hi'); else for await (const _c of orch.streamMessage('hi')) { /* drain */ }
    await orch.cleanup().catch(() => {});
    // the metadata write is fire-and-forget after the turn: wait for it
    let mine: string | undefined;
    for (let i = 0; i < 40 && !mine; i++) { mine = findMeta(dir).find((f) => f.includes(s.sessionId)); if (!mine) await new Promise((r) => setTimeout(r, 100)); }
    return mine ? JSON.parse(fs.readFileSync(mine, 'utf8')) : null;
  }

  for (const mode of ['sendMessage', 'streamMessage'] as const) {
    it(`${mode}: a person's new session records its folder and origin 'new'`, async () => {
      const m = await newSessionMeta(mode);
      expect(m).not.toBeNull();
      expect(m.cwd).toBe(dir);
      expect(m.origin).toBe('new');
    }, 60000);
    it(`${mode}: a session started by the schedule records origin 'schedule'`, async () => {
      const m = await newSessionMeta(mode, 'schedule');
      expect(m.origin).toBe('schedule');
      expect(m.cwd).toBe(dir);
    }, 60000);
  }
});
