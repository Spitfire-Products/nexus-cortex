/**
 * F225: `cleanup()` waits (bounded) for the file writes its orchestrator started (event rows, the two meta files, the session title), and the
 * orchestrator starts no new write after `cleanup()` resolved. Scripted provider; no model call. The slow writes are made slow here.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { APIClient, type APIResponse } from '../APIClient.js';

// How the decision store's next appends behave: null = the real call at once.
const append = vi.hoisted(() => ({ gate: null as null | (() => Promise<void>), done: 0 }));
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  const appendFile = async (...args: Parameters<typeof real.appendFile>) => {
    const slow = append.gate && String(args[0]).endsWith('decisions.jsonl');
    if (slow) await append.gate!();
    await real.appendFile(...args);
    if (slow) append.done++;
  };
  return { ...real, appendFile, default: { ...real, appendFile } };
});

process.env.ANTHROPIC_API_KEY ||= 'sk-ant-test-dummy-never-sent';

const usage = { input_tokens: 10, output_tokens: 5 };
const reply = (id: string): any => ({ id, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', usage });
class Scripted extends APIClient {
  override async sendRequest(): Promise<APIResponse> { return { data: reply('r' + Math.random()), status: 200, headers: {} }; }
  override streamRequest(): any { async function* none(): AsyncGenerator<any> { /* */ } return { chunks: none(), finalMessage: Promise.resolve(reply('s' + Math.random())) }; }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Every file and folder under `root` as `relative path | size | mtime`. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const s = fs.statSync(p);
      out.push(`${path.relative(root, p)}|${e.isDirectory() ? 'dir' : s.size}|${s.mtimeMs}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out.sort();
}
const read = (root: string, suffix: string): string =>
  snapshot(root).map((l) => l.split('|')[0]!).filter((f) => f.endsWith(suffix)).map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');

describe('cleanup() and the writes the orchestrator started', () => {
  let dir: string;
  const built: Array<{ cleanup(): Promise<void> }> = [];

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drain-')); process.env.CORTEX_ENDTURN_GATE = 'false'; append.gate = null; append.done = 0; });
  afterEach(async () => {
    append.gate = null;
    await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined)));
    vi.restoreAllMocks();
    delete process.env.CORTEX_ENDTURN_GATE;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function make(title: () => Promise<string> = async () => ''): Promise<any> {
    const orch: any = await createOrchestrator({
      defaultModelId: 'claude-haiku-4-5', projectPath: dir, workingDirectory: dir, storageDir: path.join(dir, '.cortex/sessions'), debug: false,
      loopControl: { maxConsecutiveErrors: 999, maxToolIterations: 50, maxLoopRepetitions: 999, turnDeadlineMs: 0 }, __apiClientOverride: new Scripted(),
    } as any, { enablePermissions: false });
    built.push(orch);
    vi.spyOn(orch.helperMiddleware, 'generateSessionTitle').mockImplementation(title);
    return orch;
  }
  /** An event row the way the call sites write one: through the gates' wrapper, not awaited. */
  const event = (orch: any, kind: string) => orch.gateDeps().recordEvent(kind, { n: 1 });
  const turn = async (orch: any, mode: 'sendMessage' | 'streamMessage') => {
    await orch.createSession(dir, 'claude-haiku-4-5');
    if (mode === 'sendMessage') await orch.sendMessage('hi'); else for await (const _c of orch.streamMessage('hi')) { /* drain */ }
  };

  it('resolves after an event append that settles late', async () => {
    const orch = await make();
    append.gate = () => sleep(300);
    event(orch, 'late_row');
    await orch.cleanup();
    expect(append.done).toBe(1);
    expect(read(dir, 'decisions.jsonl')).toContain('late_row');
  });

  it('resolves at the bound when a write never settles, and leaves no timer', async () => {
    const orch = await make();
    append.gate = () => new Promise<void>(() => { /* never */ });
    orch.cleanupDrainMs = 250;
    event(orch, 'never_row');
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const t0 = Date.now();
    await orch.cleanup();
    const ms = Date.now() - t0;
    expect(ms).toBeGreaterThanOrEqual(240);
    expect(ms).toBeLessThan(2000);
    const bound = set.mock.calls.findIndex((c) => c[1] === 250);
    expect(bound).toBeGreaterThanOrEqual(0);
    expect(clear.mock.calls.map((c) => c[0])).toContain(set.mock.results[bound]!.value);
  }, 20000);

  it('clears the bound timer when the writes end early', async () => {
    const orch = await make();
    append.gate = () => sleep(50);
    orch.cleanupDrainMs = 60000;
    event(orch, 'early_row');
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    await orch.cleanup();
    expect(append.done).toBe(1);
    const bound = set.mock.calls.findIndex((c) => c[1] === 60000);
    expect(bound).toBeGreaterThanOrEqual(0);
    expect(clear.mock.calls.map((c) => c[0])).toContain(set.mock.results[bound]!.value);
  }, 20000);

  it('waits for a write that starts while it is already waiting', async () => {
    const orch = await make();
    let started = 0;
    append.gate = async () => {
      await sleep(100);
      if (++started === 1) event(orch, 'second_row');   // started during the drain, by the first write
    };
    event(orch, 'first_row');
    await orch.cleanup();
    expect(append.done).toBe(2);
    expect(read(dir, 'decisions.jsonl')).toContain('second_row');
  });

  it('waits for a slow write of the meta file (cache metrics)', async () => {
    const orch = await make();
    await orch.createSession(dir, 'claude-haiku-4-5');
    const save = orch.historyStore.saveMetadata.bind(orch.historyStore);
    let saved = 0;
    vi.spyOn(orch.historyStore, 'saveMetadata').mockImplementation(async (...args: unknown[]) => { await sleep(200); await save(...args); saved++; });
    await orch.sendMessage('hi');
    await orch.cleanup();
    expect(saved).toBe(2);   // the workspace meta file, then the flat one
    expect(read(dir, '.meta.json')).toContain('cacheMetrics');
  });

  for (const mode of ['sendMessage', 'streamMessage'] as const) {
    it(`${mode}: waits for the title, and nothing under the project folder changes after it resolved`, async () => {
      const orch = await make(async () => { await sleep(250); return 'A late enough title'; });
      await turn(orch, mode);
      await orch.cleanup();
      const atOnce = snapshot(dir);
      expect(read(dir, '.meta.json')).toContain('A late enough title');
      await sleep(500);
      expect(snapshot(dir)).toEqual(atOnce);
    });
  }

  it('a title that arrives after the bound drops its write', async () => {
    let arrived = false;
    const orch = await make(async () => { await sleep(600); arrived = true; return 'Too late title'; });
    orch.cleanupDrainMs = 100;
    await turn(orch, 'sendMessage');
    await orch.cleanup();
    const atOnce = snapshot(dir);
    await sleep(900);
    expect(arrived).toBe(true);
    expect(read(dir, '.meta.json')).not.toContain('Too late title');
    expect(snapshot(dir)).toEqual(atOnce);
  }, 20000);

  it('starts no new write after it resolved', async () => {
    const orch = await make();
    await turn(orch, 'sendMessage');
    await orch.cleanup();
    const atOnce = snapshot(dir);
    await sleep(20);
    event(orch, 'after_cleanup');
    await orch.bankSteeringEvent('after_cleanup_awaited', {});
    await orch.persistCacheMetrics('claude-haiku-4-5');
    await orch.generateAndSaveSessionTitle('again');
    await sleep(300);
    expect(snapshot(dir)).toEqual(atOnce);
  });
});
