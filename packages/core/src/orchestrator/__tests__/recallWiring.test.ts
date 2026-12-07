/**
 * Wiring test: CortexOrchestrator.runTurnStartHooks × the built-in RECALL source (CORTEX_RECALL, dark). No model, no network — a fake sgrep binary and
 * a fake SessionHooks. Off ⇒ nothing queued and nothing spawned. On ⇒ one RECALL context queued for THIS turn through hooks.queueContext.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CortexOrchestrator } from '../CortexOrchestrator.js';

let home: string; const saved = { ...process.env };
const write = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
function orch(source: string | null) {
  const queued: Array<{ event: string; text: string }> = [];
  const o: any = Object.create((CortexOrchestrator as any).prototype);
  o.config = { projectPath: path.join(home, 'proj') };
  o.hooks = { enabled: () => true, ensureStarted: async () => {}, has: () => false, sessionSource: source, queueContext: (event: string, text: string) => queued.push({ event, text }) };
  return { o, queued };
}
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-'));
  write(path.join(home, '.cortex/memory/feedback-never-push.md'), '---\nname: feedback-never-push\ndescription: Never push the workspace git to GitHub\n---\nbody');
  const bin = path.join(home, '.cortex/bin/sgrep');
  write(bin, `#!/bin/sh\ntouch "${path.join(home, 'called')}"\nprintf '%s' '[{"path":"feedback-never-push.md","start":1,"end":6,"content":"Never push","scores":{"semantic":0.7,"bm25":14}}]'\n`); fs.chmodSync(bin, 0o755);
  process.env.HOME = home; process.env.PATH = ''; delete process.env.CORTEX_HOME; delete process.env.CORTEX_RECALL;
});
afterEach(() => { process.env = { ...saved }; fs.rmSync(home, { recursive: true, force: true }); });
const PROMPT = 'should I push the workspace git to github now, it has the new changes';

describe('runTurnStartHooks × RECALL', () => {
  it('DARK ⇒ nothing queued, sgrep never spawned', async () => {
    const { o, queued } = orch('new'); expect(await o.runTurnStartHooks(PROMPT)).toBeNull();
    expect(queued).toEqual([]); expect(fs.existsSync(path.join(home, 'called'))).toBe(false);
  });
  it('ON ⇒ one RECALL context queued as UserPromptSubmit; a scheduled session gets none', async () => {
    process.env.CORTEX_RECALL = 'true';
    const a = orch('new'); expect(await a.o.runTurnStartHooks(PROMPT)).toBeNull();
    expect(a.queued.length).toBe(1); expect(a.queued[0]!.event).toBe('UserPromptSubmit'); expect(a.queued[0]!.text).toContain('feedback-never-push.md');
    const b = orch('schedule'); await b.o.runTurnStartHooks(PROMPT); expect(b.queued).toEqual([]);
  });
  it('content blocks are flattened; short prompts get nothing', async () => {
    process.env.CORTEX_RECALL = 'true';
    const a = orch('new'); await a.o.runTurnStartHooks([{ type: 'text', text: PROMPT }]); expect(a.queued.length).toBe(1);
    const b = orch('new'); await b.o.runTurnStartHooks('ok'); expect(b.queued).toEqual([]);
  });
});

describe('RECALL engagement evidence (bench doctrine: an arm must bank that its treatment fired)', () => {
  it('ON banks one steering_injected{kind:recall} event: names, scores, sizes — NO content; DARK banks none', async () => {
    const events: any[] = [];
    const store = { recordEvent: async (e: any) => { events.push(e); } };
    const off = orch('new'); off.o.getDecisionStore = () => store; off.o.currentSessionId = 's1';
    await off.o.runTurnStartHooks(PROMPT); expect(events).toEqual([]);
    process.env.CORTEX_RECALL = 'true';
    const on = orch('new'); on.o.getDecisionStore = () => store; on.o.currentSessionId = 's1';
    await on.o.runTurnStartHooks(PROMPT);
    await new Promise((r) => setTimeout(r, 20));
    expect(events.length).toBe(1);
    const e = events[0]; expect(e.kind).toBe('steering_injected'); expect(e.sessionId).toBe('s1');
    expect(e.detail.kind).toBe('recall'); expect(e.detail.source).toBe('sgrep'); expect(e.detail.n).toBe(1); expect(e.detail.files).toEqual(['feedback-never-push.md']);
    expect(typeof e.detail.chars).toBe('number'); expect(e.detail.scores.length).toBe(1);
    expect(JSON.stringify(e)).not.toContain('Never push the workspace git');   // description/body text is never banked
  });
});

