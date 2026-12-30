/**
 * CORTEX_RESEARCH_GATE, slice 2 (SHADOW): the gate records what it would do and changes nothing the model sees.
 * A scripted provider drives a two-turn session in a temporary project through BOTH turn loops.
 *
 *  - dark = control: unset and `off` make no gate object and no event; request bodies and history equal each other, and equal a capture taken
 *    on the code BEFORE the slice when RG_GOLDEN_DIR points at one (a missing file there is written: that is how the capture was made).
 *  - shadow = off for everything the model sees; only the decision store gains `research_gate` rows.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { APIClient, type APIResponse } from '../APIClient.js';
import { ResearchGate } from '../researchGate.js';

// F224: every orchestrator built in this file is cleaned up in afterEach, before its folders are removed (also when a test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

const recallMock = vi.hoisted(() => ({ hits: 0, prompts: [] as string[] }));
vi.mock('../../recall/promptRecall.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../recall/promptRecall.js')>();
  return {
    ...actual,
    warmRecall: async (...a: any[]) => (recallMock.hits ? undefined : (actual.warmRecall as any)(...a)),
    // Stands in for the engine: it "delivered" hits and adds nothing to the request.
    recallForPrompt: async (prompt: string, source: any, session: any, opts: any) => {
      if (!recallMock.hits) return (actual.recallForPrompt as any)(prompt, source, session, opts);
      recallMock.prompts.push(prompt);
      opts.onChosen?.(Array.from({ length: recallMock.hits }, () => ({ abs: '/nowhere/x.md', score: 1, label: 'memory' })), 10, 'sgrep', { warm: true, waitedMs: 0 }, 1);
      return null;
    },
  };
});

const MODEL = 'claude-haiku-4-5';
type Loop = 'sendMessage' | 'streamMessage';
const LOOPS: Loop[] = ['sendMessage', 'streamMessage'];
type Call = [name: string, input: (root: string) => Record<string, unknown>];
/** One entry per provider response: a batch of tool calls, or the final text of a turn. */
type Step = Call[] | string | { wall: true };

const write = (rel: string, body = 'export const x = 1;\n'): Call => ['Write', (r) => ({ file_path: path.join(r, rel), content: body })];
const read = (rel: string): Call => ['Read', (r) => ({ file_path: path.join(r, rel) })];
const recallTool = (query: string): Call => ['MemoryRecall', () => ({ query })];
const nodeTest: Call = ['Bash', () => ({ command: 'node --test packages/alpha/check.test.mjs' })];

/** A first request is narrowed to Bash (the orient step): a session that opens with another tool is refused by the profile. */
const ORIENT: Step = [['Bash', () => ({ command: 'ls' })]];
const TURN_1: Step[] = [
  [write('packages/beta/src/first.ts')],
  [read('packages/alpha/src/widget.ts'), recallTool('packages/alpha')],
  [write('packages/alpha/src/second.ts')],
  'FINAL one.',
];
const TURN_2: Step[] = [
  [nodeTest],
  [write('packages/alpha/broken', 'x\n')],
  [nodeTest],
  [write('packages/alpha/src/third.ts')],
  'FINAL two.',
];

class ScriptedProvider extends APIClient {
  public requests: any[] = [];
  private n = 0;
  constructor(private readonly root: string, private readonly steps: Step[]) { super(); }
  private next(): any {
    const step = this.steps[this.n] ?? 'FINAL: done.';
    this.n++;
    const usage = { input_tokens: 1000 * this.n, output_tokens: 7 };
    if (typeof step === 'string') return { id: `m${this.n}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: step }], stop_reason: 'end_turn', usage };
    // A reasoning-only answer cut at the output cap: the harness's own handling of it records events.
    if (!Array.isArray(step)) return { id: `m${this.n}`, type: 'message', role: 'assistant', content: [{ type: 'thinking', thinking: 'spiral '.repeat(4000), signature: 'sig' }], stop_reason: 'max_tokens', usage: { input_tokens: 1000, output_tokens: 65536 } };
    const content = step.map(([name, input], i) => ({ type: 'tool_use', id: `t${this.n}_${i}`, name, input: input(this.root) }));
    return { id: `m${this.n}`, type: 'message', role: 'assistant', content, stop_reason: 'tool_use', usage };
  }
  private keep(req: any): void { this.requests.push(JSON.parse(JSON.stringify(req, (k, v) => (k === 'signal' || k === 'abortSignal' ? undefined : v)))); }
  override async sendRequest(req: any): Promise<APIResponse> { this.keep(req); return { data: this.next(), status: 200, headers: {} }; }
  override streamRequest(req: any): any {
    this.keep(req);
    const d = this.next();
    async function* none(): AsyncGenerator<any> { /* finalMessage carries the content */ }
    return { chunks: none(), finalMessage: Promise.resolve(d) };
  }
}

function makeProject(dir: string): void {
  const put = (rel: string, body: string): void => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); };
  put('package.json', '{"name":"root","private":true}\n');
  put('packages/alpha/package.json', '{"name":"alpha"}\n');
  put('packages/alpha/src/widget.ts', 'export const widget = 1;\n');
  put('packages/alpha/check.test.mjs', "import test from 'node:test';\nimport fs from 'node:fs';\ntest('flag', () => { if (fs.existsSync(new URL('./broken', import.meta.url))) throw new Error('broken'); });\n");
  put('packages/beta/package.json', '{"name":"beta"}\n');
  put('packages/beta/src/gear.ts', 'export const gear = 1;\n');
}

/** Take out what differs between two runs of the same code: places, ids, clocks. */
const VOLATILE = new Set(['uuid', 'parentUuid', 'timestamp', 'executionTime', 'processGroupPGID', 'backgroundPIDs', 'sessionId', 'conversationId', 'durationMs', 'latencyMs', 'mtime']);
function normalize(value: unknown, dir: string): string {
  return JSON.stringify(value, (k, v) => (VOLATILE.has(k) ? undefined : v), 1)
    .split(fs.realpathSync(dir)).join('<ROOT>').split(dir).join('<ROOT>').split(path.basename(dir)).join('<DIR>')
    .split(os.homedir()).join('<HOME>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z?/g, '<TS>')
    .replace(/duration_ms:? [\d.]+/g, 'duration_ms <N>')
    .replace(/\([\d.]+ms\)/g, '(<N>ms)');
}

async function settle(store: string): Promise<void> {
  const size = (): number => { try { return fs.statSync(store).size; } catch { return -1; } };
  let last = size(); let quiet = Date.now(); const t0 = Date.now();
  while (Date.now() - t0 < 5000) {
    await new Promise((r) => setTimeout(r, 50));
    const now = size();
    if (now !== last) { last = now; quiet = Date.now(); } else if (Date.now() - quiet >= 250) return;
  }
}

function events(store: string): any[] {
  try { return fs.readFileSync(store, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind); } catch { return []; }
}

const newOrchestrator = async (dir: string, api: APIClient, extra: Record<string, unknown> = {}): Promise<any> => {
  const orch = await createOrchestrator({
  defaultModelId: MODEL, projectPath: dir, workingDirectory: dir, storageDir: path.join(dir, '.cortex/sessions'), debug: false,
  loopControl: { maxConsecutiveErrors: 999, maxToolIterations: 50, maxLoopRepetitions: 999 },
  __apiClientOverride: api, ...extra,
} as any, { enablePermissions: false });
  built.push(orch);
  return orch;
};

async function turn(orch: any, loop: Loop, prompt: string): Promise<void> {
  if (loop === 'sendMessage') await orch.sendMessage(prompt);
  else for await (const _c of orch.streamMessage(prompt)) { /* drain */ }
}

interface Run { requests: string; history: string; events: any[]; gate: unknown; dir: string }

async function session(base: string, loop: Loop, scripts: Step[][] = [TURN_1, TURN_2], extra: Record<string, unknown> = {}, between?: (orch: any, i: number) => Promise<void>): Promise<Run> {
  // The executors' read tracker is process-wide: a run must not see the files an earlier run read (they show in the repository-state note).
  ((await import('@nexus-cortex/executors')) as any).FileReadTracker.clearSession();
  const dir = fs.mkdtempSync(path.join(base, 'p-'));
  makeProject(dir);
  const api = new ScriptedProvider(dir, scripts.flat());
  const orch = await newOrchestrator(dir, api, extra);
  await orch.createSession(dir, MODEL);
  for (let i = 0; i < scripts.length; i++) {
    await turn(orch, loop, `please do step ${i + 1}`);
    await between?.(orch, i);
  }
  const store: string = orch.decisionsStorePath();
  await settle(store);
  const run: Run = { requests: normalize(api.requests, dir), history: normalize(orch.getMessageHistory(), dir), events: events(store), gate: orch.researchGate, dir };
  await orch.cleanup().catch(() => {});
  return run;
}

const gateRows = (run: Run): any[] => run.events.filter((e) => e.kind === 'research_gate').map((e) => e.detail);
const brief = (rows: any[]): string[] => rows.filter((d) => d.action !== 'skipped').map((d) => `${d.action}:${d.area}`);
const otherKinds = (run: Run): string[] => run.events.map((e) => e.kind).filter((k) => k !== 'research_gate').sort();

const PINNED: Record<string, string | undefined> = {
  CORTEX_LIFT_PLAN: 'false', CORTEX_ENDTURN_RESOLVER: 'false', CORTEX_LIFT_NUDGE: 'false', CORTEX_ENDTURN_GATE: 'false',
  CORTEX_RESEARCH_GATE: undefined, CORTEX_RECALL: undefined, CORTEX_WORK_RECALL: undefined, CORTEX_AGENT_DEPTH: undefined, CORTEX_AGENT_MODE: undefined,
  CORTEX_SUBAGENT: undefined, CORTEX_RECORD_DECISIONS: undefined, CORTEX_LOOKUP_PRIOR_DECISIONS: undefined,
};

describe('research gate, shadow wiring (both turn loops)', () => {
  let base: string;
  const saved: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined): void => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-shadow-'));
    for (const [k, v] of Object.entries(PINNED)) { saved[k] = process.env[k]; set(k, v); }
    saved.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
    set('ANTHROPIC_API_KEY', 'test-placeholder-not-used');
    vi.stubGlobal('fetch', async () => { throw new Error('no network in this test'); });
    recallMock.hits = 0; recallMock.prompts.length = 0;
  });
  afterEach(async () => {
    await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined)));
    // cleanup() does not wait for the harness's background writes (event appends, registry files): the pause lets them land before a removal.
    await new Promise((r) => setTimeout(r, 150));
    for (const [k, v] of Object.entries(saved)) set(k, v);
    vi.unstubAllGlobals(); vi.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  for (const loop of LOOPS) {
    describe(loop, () => {
      it('G1 dark = control: unset and off make no gate and no event, and send and store the same bytes (as before the slice, with a capture)', async () => {
        const unset = await session(base, loop);
        process.env.CORTEX_RESEARCH_GATE = 'off';
        const off = await session(base, loop);
        for (const run of [unset, off]) { expect(run.gate).toBeUndefined(); expect(gateRows(run)).toEqual([]); }
        expect(off.requests).toBe(unset.requests);
        expect(off.history).toBe(unset.history);
        expect(otherKinds(off)).toEqual(otherKinds(unset));
        const golden = process.env.RG_GOLDEN_DIR;
        if (golden) {
          const file = path.join(golden, `${loop}.json`);
          const now = JSON.stringify({ requests: unset.requests, history: unset.history, events: otherKinds(unset) });
          if (!fs.existsSync(file)) { fs.mkdirSync(golden, { recursive: true }); fs.writeFileSync(file, now); }
          else fs.writeFileSync(`${file}.last`, now);
          const before = JSON.parse(fs.readFileSync(file, 'utf8'));
          expect(unset.requests).toBe(before.requests);
          expect(unset.history).toBe(before.history);
          expect(otherKinds(unset)).toEqual(before.events);
          // eslint-disable-next-line no-console
          console.log(`[G1 ${loop}] equal to the capture: requests ${unset.requests.length} chars, history ${unset.history.length} chars`);
        }
      });

      it('G2 shadow changes nothing the model sees; G3 it records would_bounce, green, red, would_bounce', async () => {
        const scripts: Step[][] = [[ORIENT, ...TURN_1], TURN_2];
        const off = await session(base, loop, scripts);
        process.env.CORTEX_RESEARCH_GATE = 'shadow';
        const shadow = await session(base, loop, scripts);
        expect(shadow.requests).toBe(off.requests);
        expect(shadow.history).toBe(off.history);
        expect(otherKinds(shadow)).toEqual(otherKinds(off));
        expect(shadow.requests).not.toContain('<research-gate>');
        // Nothing is refused: the writes the gate would have bounced are on disk.
        expect(fs.existsSync(path.join(shadow.dir, 'packages/beta/src/first.ts'))).toBe(true);
        expect(fs.existsSync(path.join(shadow.dir, 'packages/alpha/src/third.ts'))).toBe(true);
        const rows = gateRows(shadow);
        expect(brief(rows)).toEqual(['would_bounce:packages/beta', 'green:packages/alpha', 'green:packages/alpha', 'red:packages/alpha', 'would_bounce:packages/alpha']);
        expect(rows.find((d) => d.action === 'would_bounce')).toMatchObject({ missing: ['read', 'search'], files: ['first.ts'], attempt: 1 });
        expect(rows.find((d) => d.action === 'green')).toMatchObject({ files: ['second.ts'], credit: { read: 'widget.ts', readWasTarget: false, search: 'tool' } });
        for (const d of rows) expect(JSON.stringify(d)).not.toContain(shadow.dir);
      });

      it('the other events of a session are recorded exactly as with the lever off', async () => {
        // The first call is refused by the orient step, so nothing has opened the decision store when the wall arrives.
        const scripts: Step[][] = [[[read('packages/alpha/src/widget.ts')], { wall: true }, ORIENT, 'FINAL.']];
        const off = await session(base, loop, scripts);
        process.env.CORTEX_RESEARCH_GATE = 'shadow';
        const shadow = await session(base, loop, scripts);
        expect(shadow.requests).toBe(off.requests);
        expect(otherKinds(shadow)).toEqual(otherKinds(off));
      });

      it('a call the harness will not run (the orient step) is not judged', async () => {
        process.env.CORTEX_RESEARCH_GATE = 'shadow';
        const run = await session(base, loop, [TURN_1]);
        expect(brief(gateRows(run))).toEqual(['green:packages/alpha']);
      });

      it('the value on behaves as shadow', async () => {
        process.env.CORTEX_RESEARCH_GATE = 'on';
        const run = await session(base, loop, [[ORIENT, [write('packages/beta/src/first.ts')], 'FINAL.']]);
        expect(brief(gateRows(run))).toEqual(['would_bounce:packages/beta']);
        expect(run.requests).not.toContain('<research-gate>');
      });

      it('a sub-agent, a closed tool list and a session that records no decisions get no gate', async () => {
        process.env.CORTEX_RESEARCH_GATE = 'shadow';
        const one: Step[][] = [[ORIENT, [write('packages/beta/src/first.ts')], 'FINAL.']];
        const main = await session(base, loop, one);
        expect(brief(gateRows(main))).toEqual(['would_bounce:packages/beta']);   // the same script IS judged in a main session
        process.env.CORTEX_AGENT_DEPTH = '1';
        const sub = await session(base, loop, one);
        delete process.env.CORTEX_AGENT_DEPTH;
        const closed = await session(base, loop, one, { closedTools: ['Write'] });
        expect(closed.requests).toContain('t1_0');
        process.env.CORTEX_RECORD_DECISIONS = 'false'; process.env.CORTEX_LOOKUP_PRIOR_DECISIONS = 'false';
        const silent = await session(base, loop, one);
        for (const run of [sub, closed, silent]) { expect(run.gate).toBeUndefined(); expect(gateRows(run)).toEqual([]); }
      });

      it('a gate that throws is recorded once and the session goes on unchanged', async () => {
        const off = await session(base, loop, [[ORIENT, ...TURN_1], TURN_2]);
        process.env.CORTEX_RESEARCH_GATE = 'shadow';
        vi.spyOn(ResearchGate.prototype, 'planBatch').mockRejectedValue(new Error('boom'));
        vi.spyOn(ResearchGate.prototype, 'noteResults').mockImplementation(() => { throw new Error('boom'); });
        const broken = await session(base, loop, [[ORIENT, ...TURN_1], TURN_2]);
        expect(broken.requests).toBe(off.requests);
        expect(broken.history).toBe(off.history);
        expect(gateRows(broken).filter((d) => d.reason === 'error')).toHaveLength(1);
      });

      it('compaction ends GREEN', async () => {
        process.env.CORTEX_RESEARCH_GATE = 'shadow';
        const scripts: Step[][] = [[ORIENT, ...TURN_1], [[write('packages/alpha/src/later.ts')], 'FINAL.']];
        const run = await session(base, loop, scripts, {}, async (orch, i) => {
          if (i === 0) await orch.persistCompactBoundary({ mode: 'proactive', kept: orch.messageHistory.slice(-2), droppedCount: 1, reminder: null, tokensBefore: 2, tokensAfter: 1 });
        });
        expect(brief(gateRows(run))).toEqual(['would_bounce:packages/beta', 'green:packages/alpha', 'would_bounce:packages/alpha']);
      });

      it('resume rebuilds the ledger from the stored transcript', async () => {
        process.env.CORTEX_RESEARCH_GATE = 'shadow';
        const dir = fs.mkdtempSync(path.join(base, 'r-'));
        makeProject(dir);
        const first = await newOrchestrator(dir, new ScriptedProvider(dir, TURN_1));
        await first.createSession(dir, MODEL);
        await turn(first, loop, 'please do step 1');
        const id = first.getSessionId();
        const store: string = first.decisionsStorePath();
        await settle(store);
        await first.cleanup().catch(() => {});
        const before = gateRows({ events: events(store) } as Run).length;
        const second = await newOrchestrator(dir, new ScriptedProvider(dir, [[write('packages/alpha/src/after.ts')], 'FINAL.']));
        await second.resumeSession(id, dir);
        await turn(second, loop, 'go on');
        await settle(store);
        await second.cleanup().catch(() => {});
        expect(brief(gateRows({ events: events(store) } as Run).slice(before))).toEqual(['green:packages/alpha']);
      });

      it('the engine\'s own prompt recall gives search credit when the prompt named the area', async () => {
        process.env.CORTEX_RESEARCH_GATE = 'shadow';
        process.env.CORTEX_RECALL = 'true';
        recallMock.hits = 1;
        const dir = fs.mkdtempSync(path.join(base, 'e-'));
        makeProject(dir);
        const orch = await newOrchestrator(dir, new ScriptedProvider(dir, [ORIENT, [read('packages/alpha/src/widget.ts')], [write('packages/alpha/src/e.ts')], 'FINAL.']));
        await orch.createSession(dir, MODEL);
        await turn(orch, loop, 'change the widget in packages/alpha');
        const store: string = orch.decisionsStorePath();
        await settle(store);
        await orch.cleanup().catch(() => {});
        expect(recallMock.prompts.length).toBeGreaterThan(0);
        const rows = gateRows({ events: events(store) } as Run);
        expect(brief(rows)).toEqual(['green:packages/alpha']);
        expect(rows.find((d) => d.action === 'green')?.credit.search).toBe('engine');
      });
    });
  }

  it('the autoresearch Fixer switches the lever off before it makes its orchestrator', () => {
    const fix = fs.readFileSync(new URL('../../../../cli/src/commands/autoresearch/fix.ts', import.meta.url), 'utf8');
    const off = fix.indexOf("process.env.CORTEX_RESEARCH_GATE = 'off'");
    expect(off).toBeGreaterThan(0);
    expect(off).toBeLessThan(fix.indexOf('await createOrchestrator('));
  });
});
