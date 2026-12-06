/**
 * Wiring test for the STANDING RULES lens inside CortexOrchestrator.processToolTraining (2026-12-05).
 * No model, no network: the orchestrator prototype is exercised with a fake DecisionStore. Invariants (docs/RECALL_STANDING_RULES_SPEC.md §1):
 *  - lever off ⇒ the SAME result object (bench byte-identity), with or without a store
 *  - lever on + matching command ⇒ the reminder is PREPENDED, an engagement event is banked, and the store's record() sees the RAW content
 *    (the rule text is never persisted as an errorSnippet that later priors would re-inject)
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CortexOrchestrator } from '../CortexOrchestrator.js';
import { _resetStandingRulesCache } from '../../training/standingRules.js';

function fakeStore() {
  const recorded: any[] = []; const events: any[] = [];
  return {
    recorded, events,
    stats: async () => ({ total: 0, failures: 0 }), recent: async () => [], familyFailures: async () => ({ count: 0, distinctInputs: 0, recent: [] }),
    approachFailures: async () => ({ count: 0, distinctInputs: 0, recent: [] }),
    record: async (r: any) => { recorded.push(r); }, recordEvent: async (e: any) => { events.push(e); },
  };
}
function orch(store: any) {
  const o: any = Object.create((CortexOrchestrator as any).prototype);
  o.config = {}; o.currentSessionId = 'sess-1'; o.applySliceNudge = () => {}; o.getDecisionStore = () => store;
  return o;
}
const toolUse = { id: 'u1', name: 'Bash', input: { command: 'df -h /home' } };
const res = () => ({ tool_use_id: 'u1', tool_name: 'Bash', content: 'Filesystem Size Used\n/dev/vdd 256G 46G' });

describe('processToolTraining × STANDING RULES', () => {
  let dir: string; const saved = { ...process.env };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-')); _resetStandingRulesCache();
    const f = path.join(dir, 'r.tsv'); fs.writeFileSync(f, '(^|[\\s;&|(])df(\\s|$)\tworkspace-storage-quota-ceiling.md\tdf shows the disk, not the quota.');
    process.env.CORTEX_STANDING_RULES_FILE = f; delete process.env.CORTEX_STANDING_RULES; process.env.CORTEX_RECORD_DECISIONS = 'true';
  });
  afterEach(() => { process.env = { ...saved }; fs.rmSync(dir, { recursive: true, force: true }); _resetStandingRulesCache(); });

  it('lever OFF ⇒ same object, with a store and without', async () => {
    const r = res(); expect(await orch(fakeStore()).processToolTraining(toolUse, r)).toBe(r);
    const r2 = res(); expect(await orch(undefined).processToolTraining(toolUse, r2)).toBe(r2);
  });

  it('lever ON ⇒ prepended; engagement event banked; the store recorded the RAW content only', async () => {
    process.env.CORTEX_STANDING_RULES = 'true';
    const store = fakeStore(); const failing = { ...res(), content: 'Filesystem Size Used\nerror: command failed' };
    const out = await orch(store).processToolTraining({ ...toolUse, input: { command: 'df -h && false' } }, failing);
    expect(out.content.startsWith('<system-reminder>STANDING RULE (workspace-storage-quota-ceiling.md)')).toBe(true);
    expect(out.content.endsWith(failing.content)).toBe(true);
    expect(store.recorded.length).toBe(1);
    expect(JSON.stringify(store.recorded[0])).not.toContain('STANDING RULE');   // never persisted into errorSnippet
    await new Promise((r) => setTimeout(r, 10));
    expect(store.events.some((e) => e.kind === 'steering_injected' && e.detail?.kind === 'standing_rule' && e.detail?.ruleId === 'workspace-storage-quota-ceiling.md')).toBe(true);
  });

  it('lever ON without a store still applies the rule (tools-only turns the store off)', async () => {
    process.env.CORTEX_STANDING_RULES = 'true';
    const out = await orch(undefined).processToolTraining(toolUse, res());
    expect(out.content).toContain('STANDING RULE');
  });

  it('lever ON but a non-matching command ⇒ same object', async () => {
    process.env.CORTEX_STANDING_RULES = 'true';
    const r = res(); expect(await orch(fakeStore()).processToolTraining({ ...toolUse, input: { command: 'ls' } }, r)).toBe(r);
  });
});
