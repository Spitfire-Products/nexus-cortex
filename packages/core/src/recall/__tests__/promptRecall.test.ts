/**
 * Prompt-time RECALL (CORTEX_RECALL, dark) — pure logic + a fake sgrep binary. No network, no model.
 * Invariants (docs/RECALL_STANDING_RULES_SPEC.md §3): off ⇒ nothing read/spawned/queued; scheduled/poll prompts skipped; absolute scoring; own store
 * first; same-subject dedupe; per-session cap + per-file cooldown; character budget; fail open.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  shouldRecallPrompt, tryWarmLock, recallWeight, isHistoryOnly, absoluteScore, discoverCorpora, sgrepBinary, parseSgrep, lexicalHits, mergeHits, recallQuery,
  formatRecallContext, RecallSession, recallForPrompt, recallEnabled, type Corpus, type RecallHit,
} from '../promptRecall.js';

let home: string;
const write = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const hit = (o: Partial<RecallHit>): RecallHit => ({ label: 'memory', file: '/x/a.md', abs: '/x/a.md', start: 1, end: 5, score: 1, text: 'body', ...o });
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('gating', () => {
  it('lever is the string "true" only', () => {
    expect(recallEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(recallEnabled({ CORTEX_RECALL: '1' } as NodeJS.ProcessEnv)).toBe(false);
    expect(recallEnabled({ CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv)).toBe(true);
  });
  it('skips short, scheduled and poll/cron prompts', () => {
    expect(shouldRecallPrompt('ok', 'new')).toBe(false);
    expect(shouldRecallPrompt('please review the canon store split and tell me what is left', 'schedule')).toBe(false);
    for (const t of ['[mail poll] read the mail now and act on it', '[self-check] versions vs npm and the loop health', '[session-monitor] every 20 min check jobs']) expect(shouldRecallPrompt(t, 'new')).toBe(false);
    expect(shouldRecallPrompt('how do I run the signed-in admin work loop login', 'new')).toBe(true);
  });
});

describe('scoring', () => {
  it('absolute score = semantic + 0.02·min(bm25,40)', () => {
    expect(absoluteScore(0.66, 15)).toBeCloseTo(0.96, 6);
    expect(absoluteScore(0.5, 100)).toBeCloseTo(1.3, 6);
  });
  it('weights: topic memories up, history and index down', () => {
    expect(recallWeight('memory', '/m/feedback-x.md')).toBe(1.06);
    expect(recallWeight('memory', '/m/session-resume-2026-12-04.md')).toBe(0.7);
    expect(recallWeight('memory', '/m/resume-a6a8b721-1234-4abc-9def-0123456789ab.md')).toBe(0.45);   // foreign compaction checkpoint
    expect(recallWeight('memory', '/m/MEMORY.md')).toBe(0.8);
    expect(recallWeight('skill', '/s/SKILL.md')).toBe(1);
  });
  it('parseSgrep scores absolutely, resolves relative paths, and survives garbage', () => {
    const c: Corpus = { label: 'memory', dir: '/mem', weight: 1 };
    const rows = [{ path: 'feedback-a.md', start: 1, end: 9, content: 'x', scores: { semantic: 0.66, bm25: 15, fused: 1 } }, { nope: true }];
    const h = parseSgrep(JSON.stringify(rows), c);
    expect(h.length).toBe(1); expect(h[0]!.abs).toBe('/mem/feedback-a.md'); expect(h[0]!.score).toBeCloseTo(0.96 * 1.06, 3);
    expect(parseSgrep('not json', c)).toEqual([]); expect(parseSgrep('{}', c)).toEqual([]);
  });
});

describe('corpora + binary', () => {
  it('own harness store first, peer Claude Code store lower, skills and knowledge; symlinked dirs deduped', () => {
    write(path.join(home, '.cortex/memory/a.md'), 'x'); write(path.join(home, '.claude/projects/-p/memory/b.md'), 'y');
    write(path.join(home, '.cortex/skills/s/SKILL.md'), 'z'); write(path.join(home, 'agent-home/knowledge/k.md'), 'k');
    fs.symlinkSync(path.join(home, '.cortex/skills'), path.join(home, '.claude-skills-link'));
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); fs.symlinkSync(path.join(home, '.cortex/skills'), path.join(home, '.claude/skills'));
    const cs = discoverCorpora({ HOME: home } as NodeJS.ProcessEnv);
    expect(cs.map((c) => c.label)).toEqual(['memory', 'peer-memory', 'skill', 'knowledge']);
    const sk = cs.find((c) => c.label === 'skill')!;   // skills are STAGED: only SKILL.md copies, with the real path in .src
    expect(fs.readFileSync(path.join(sk.dir, 's', 'SKILL.md'), 'utf8')).toBe('z');
    expect(fs.readFileSync(path.join(sk.dir, 's', '.src'), 'utf8')).toBe(fs.realpathSync(path.join(home, '.cortex/skills/s/SKILL.md')));
    expect(cs[0]!.weight).toBe(1); expect(cs[1]!.weight).toBe(0.6);
  });
  it('sgrepBinary finds $SGREP or ~/.cortex/bin, else null', () => {
    expect(sgrepBinary({ HOME: home, PATH: '' } as NodeJS.ProcessEnv)).toBeNull();
    const b = path.join(home, '.cortex/bin/sgrep'); write(b, '#!/bin/sh\n'); fs.chmodSync(b, 0o755);
    expect(sgrepBinary({ HOME: home, PATH: '' } as NodeJS.ProcessEnv)).toBe(b);
  });
});

describe('lexical fallback + merge', () => {
  it('needs ≥3 distinct query terms and ≥3 matches', () => {
    const dir = path.join(home, 'mem'); write(path.join(dir, 'feedback-deploy.md'), 'never deploy the production release on friday afternoon rollback');
    const c: Corpus = { label: 'memory', dir, weight: 1 };
    expect(lexicalHits('deploy production release friday', c).length).toBe(1);
    expect(lexicalHits('deploy it', c)).toEqual([]);
  });
  it('mergeHits: best per real file; same-subject (name) duplicates across stores collapse to the higher score (own store listed first)', () => {
    const a = path.join(home, 'own/feedback-x.md'), b = path.join(home, 'peer/feedback-x.md');
    write(a, '---\nname: feedback-x\n---\nbody'); write(b, '---\nname: feedback-x\n---\nbody');
    const m = mergeHits([[hit({ abs: a, file: a, score: 1.0, label: 'memory' })], [hit({ abs: b, file: b, score: 0.7, label: 'peer-memory' }), hit({ abs: b, file: b, score: 0.5, label: 'peer-memory' })]]);
    expect(m.length).toBe(1); expect(m[0]!.abs).toBe(a);
  });
});

describe('budget + session', () => {
  it('formatRecallContext caps the characters and names the file:lines and score', () => {
    const many = Array.from({ length: 6 }, (_, i) => hit({ abs: `/x/${i}.md`, file: `/x/${i}.md`, text: 'y'.repeat(900), score: 1 - i * 0.01 }));
    const out = formatRecallContext(many)!;
    expect(out.startsWith('RECALL (automatic')).toBe(true); expect(out.length).toBeLessThan(1400 + 400); expect(out).toContain('/x/0.md:1-5');
    expect(formatRecallContext([])).toBeNull();
  });
  it('RecallSession: an ISOLATED #1 below the floor is admitted (long-prompt proof finding); a tie or a weak hit is not', () => {
    const iso = new RecallSession(6, 0.85).choose([hit({ abs: '/a.md', score: 0.83 }), hit({ abs: '/b.md', score: 0.11 })]);
    expect(iso.map((x) => x.abs)).toEqual(['/a.md']);
    expect(new RecallSession(6, 0.85).choose([hit({ abs: '/a.md', score: 0.83 }), hit({ abs: '/b.md', score: 0.80 })])).toEqual([]);   // related memories tie: needs the floor
    expect(new RecallSession(6, 0.85).choose([hit({ abs: '/a.md', score: 0.5 }), hit({ abs: '/b.md', score: 0.01 })])).toEqual([]);     // too weak even if isolated
    expect(new RecallSession(6, 0.85).choose([hit({ abs: '/a.md', score: 0.83 })]).length).toBe(1);                                      // sole hit
  });
  it('RecallSession: floor, per-file cooldown, total injection cap', () => {
    const s = new RecallSession(2, 0.85);
    const h = [hit({ abs: '/a.md', score: 0.95 }), hit({ abs: '/b.md', score: 0.5 })];
    expect(s.choose(h).map((x) => x.abs)).toEqual(['/a.md']);          // below-floor dropped
    expect(s.choose(h)).toEqual([]);                                    // cooldown
    expect(s.choose([hit({ abs: '/c.md', score: 0.9 })]).length).toBe(1);
    expect(s.choose([hit({ abs: '/d.md', score: 0.99 })])).toEqual([]); // cap (2 injections) reached
  });
});

describe('recallForPrompt (fake sgrep binary)', () => {
  function setup() {
    const mem = path.join(home, '.cortex/memory'); write(path.join(mem, 'feedback-never-push.md'), '---\nname: feedback-never-push\ndescription: Never push the workspace git to GitHub\n---\nbody');
    const mark = path.join(home, 'sgrep-called');
    const bin = path.join(home, '.cortex/bin/sgrep');
    write(bin, `#!/bin/sh\ntouch "${mark}"\nprintf '%s' '[{"path":"feedback-never-push.md","start":1,"end":6,"content":"Never push","scores":{"semantic":0.7,"bm25":14}}]'\n`); fs.chmodSync(bin, 0o755);
    return { mark, env: { HOME: home, PATH: '' } as NodeJS.ProcessEnv };
  }
  it('DARK ⇒ null and sgrep is never spawned', async () => {
    const { mark, env } = setup();
    expect(await recallForPrompt('should I push the workspace git to github now', 'new', new RecallSession(), { env })).toBeNull();
    expect(fs.existsSync(mark)).toBe(false);
  });
  it('ON ⇒ a RECALL block naming the memory; scheduled sessions get nothing', async () => {
    const { mark, env } = setup(); env.CORTEX_RECALL = 'true';
    const out = await recallForPrompt('should I push the workspace git to github now', 'new', new RecallSession(6, 0.85), { env });
    expect(out).toContain('feedback-never-push.md'); expect(out).toContain('Never push the workspace git'); expect(fs.existsSync(mark)).toBe(true);
    expect(await recallForPrompt('should I push the workspace git to github now', 'schedule', new RecallSession(), { env })).toBeNull();
  });
  it('fails open: a broken sgrep ⇒ no hits, no throw', async () => {
    const { env } = setup(); env.CORTEX_RECALL = 'true'; const bin = path.join(home, '.cortex/bin/sgrep'); write(bin, '#!/bin/sh\nexit 3\n'); fs.chmodSync(bin, 0o755);
    expect(await recallQuery('should I push the workspace git to github now', { env })).toEqual([]);
  });
});

describe('cold-index warm lock', () => {
  it('single-flight: one owner per corpus, released lock can be taken again, stale lock is reclaimed', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-'));
    const a = tryWarmLock(d, '/c1'); const b = tryWarmLock(d, '/c1'); const other = tryWarmLock(d, '/c2');
    expect(a.ok).toBe(true); expect(b.ok).toBe(false); expect(other.ok).toBe(true);
    a.release(); expect(tryWarmLock(d, '/c1').ok).toBe(true);
    expect(tryWarmLock(d, '/c1', Date.now() + 200_000).ok).toBe(true); // stale (> 150 s) is reclaimed
    fs.rmSync(d, { recursive: true, force: true });
  });
});

describe('retired (HISTORY ONLY / SUPERSEDED) memories are demoted', () => {
  it('a memory whose header says HISTORY ONLY weighs 0.45 and never outranks the live successor', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-'));
    const old = path.join(d, 'session-resume-2026-11-29.md'); const live = path.join(d, 'session-resume-2026-12-06.md');
    fs.writeFileSync(old, '---\nname: x\ndescription: "HISTORY ONLY (rolled to the next file) — old checkpoint"\n---\nbody'); fs.writeFileSync(live, '---\nname: y\ndescription: "CURRENT ENTRY POINT"\n---\nbody');
    expect(isHistoryOnly(old)).toBe(true); expect(isHistoryOnly(live)).toBe(false);
    expect(recallWeight('memory', old)).toBe(0.45); expect(recallWeight('memory', live)).toBe(0.7);
    fs.rmSync(d, { recursive: true, force: true });
  });
});

