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
  shouldRecallPrompt, RECALL_WINDOW_PROMPTS, tryWarmLock, recallWeight, isHistoryOnly, absoluteScore, discoverCorpora, sgrepBinary, parseSgrep, lexicalHits, mergeHits, recallQuery,
  formatRecallContext, RecallSession, recallForPrompt, recallEnabled, type Corpus, type RecallHit,
  kickHistoryBuild, rescoreHistory, recallModeLabel, recallInjectedDetail, recallSkippedDetail, extraDirs, isConflictFile, historyShardDirs, canonStoreDir, historyDocsDir, historyEnabled,
  stageMemory, stripMachineText, lexicalRank, stemTerm, tokenizeIdentifier, warmRecall, _resetWarmStateForTests, recallQueryDetailed, recallMinScore, focusPassage, looksLikeHistory, historyTerms, historyPointer, LEXICAL_MIN_SCORE, SHARD_MIN_FILES, MEMORY_SHARDS,
} from '../promptRecall.js';
import { commitDocsRoot, _resetCommitsCacheForTests, type RunGit } from '../commitDocs.js';
import { rescoreCommits, commitLabel, commitPassage, COMMITS_WEIGHT, COMMITS_SCORE_CAP, passInjectionFloor } from '../promptRecall.js';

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
    write(path.join(home, '.cortex/skills/s/SKILL.md'), 'z'); write(path.join(home, 'notes/knowledge/k.md'), 'k');
    fs.symlinkSync(path.join(home, '.cortex/skills'), path.join(home, '.claude-skills-link'));
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); fs.symlinkSync(path.join(home, '.cortex/skills'), path.join(home, '.claude/skills'));
    const cs = discoverCorpora({ HOME: home, CORTEX_RECALL_EXTRA_DIRS: `knowledge=${path.join(home, 'notes/knowledge')}` } as NodeJS.ProcessEnv);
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
    expect(out.startsWith('RECALL (automatic')).toBe(true); expect(out.length).toBeLessThanOrEqual(2400); expect(out).toContain('/x/0.md:1-5');
    expect(formatRecallContext([])).toBeNull();
  });
  describe('formatRecallContext carries the matching passage (operator 12-08: pointers alone were never opened)', () => {
    const withDesc = (name: string, desc: string, body = 'x') => { const f = path.join(home, name); fs.writeFileSync(f, `---\nname: ${name}\ndescription: ${desc}\n---\n${body}\n`); return f; };
    it('a fact only in the passage (not in the description) reaches the block', () => {
      const f = withDesc('a.md', 'deploy notes');
      const out = formatRecallContext([hit({ abs: f, file: f, text: 'The   deploy\nscript is   scripts/deploy-nexus-terminal.sh -y -m "msg"; never publish ad hoc.' })])!;
      expect(out).toContain('deploy notes'); expect(out).toContain('scripts/deploy-nexus-terminal.sh -y -m "msg"; never publish ad hoc.');
      expect(out).not.toContain('\n\n'); expect(out).toContain('EXCERPT');
    });
    it('a long passage is cut with an ellipsis and the block stays under the cap', () => {
      const f = withDesc('b.md', 'd');
      const out = formatRecallContext([hit({ abs: f, file: f, text: 'word '.repeat(400) })])!;
      expect(out).toContain('…'); expect(out.length).toBeLessThan(900);
      const many = Array.from({ length: 3 }, (_, i) => hit({ abs: f, file: `/x/${i}.md`, text: 'z'.repeat(2000), score: 0.9 - i * 0.01 }));
      expect(formatRecallContext(many)!.length).toBeLessThanOrEqual(2400);
    });
    it('a passage equal to / starting with the description (or its frontmatter) is not repeated', () => {
      const f = withDesc('c.md', 'Never push the workspace git to GitHub');
      const count = (s: string) => s.split('Never push the workspace git to GitHub').length - 1;
      expect(count(formatRecallContext([hit({ abs: f, file: f, text: 'Never push the workspace git to GitHub' })])!)).toBe(1);
      const starts = formatRecallContext([hit({ abs: f, file: f, text: 'Never push the workspace git to GitHub. Use the deploy script instead.' })])!;
      expect(count(starts)).toBe(1); expect(starts).toContain('Use the deploy script instead.');
      const fm = formatRecallContext([hit({ abs: f, file: f, text: '---\nname: c.md\ndescription: Never push the workspace git to GitHub\n---\nBody fact: use deploy.sh' })])!;
      expect(count(fm)).toBe(1); expect(fm).toContain('Body fact: use deploy.sh'); expect(fm).not.toContain('name: c.md');
    });
    it('without a description the passage is the body', () => {
      const f = path.join(home, 'd.md'); fs.writeFileSync(f, 'no frontmatter');
      expect(formatRecallContext([hit({ abs: f, file: f, text: 'plain passage fact' })])).toContain('plain passage fact');
    });
    it('onChosen still reports the REAL char count of the block (passages included)', async () => {
      const mem = path.join(home, '.cortex/memory'); write(path.join(mem, 'feedback-a.md'), '---\nname: a\ndescription: d\n---\nbody');
      const b = path.join(home, '.cortex/bin/sgrep'); write(b, `#!/bin/sh\nprintf '%s' '[{"path":"feedback-a.md","start":1,"end":2,"content":"the decisive passage fact","scores":{"semantic":0.8,"bm25":10}}]'\n`); fs.chmodSync(b, 0o755);
      let chars = 0; const out = await recallForPrompt('a long enough query about feedback a', 'new', new RecallSession(6, 0.85), { env: { HOME: home, PATH: '', CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv, onChosen: (_h, c) => { chars = c; } });
      expect(out).toContain('the decisive passage fact'); expect(chars).toBe(out!.length);
    });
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


// ───────────────────────────── 2026-12-07 port of the Python recall fixes ─────────────────────────────
/** A memory dir big enough to be sharded: `n` small files + any extras. */
function bigMemory(dir: string, n = 100, extra: Record<string, string> = {}) {
  for (let i = 0; i < n; i++) write(path.join(dir, `note-${String(i).padStart(3, '0')}.md`), `---\nname: note-${i}\ndescription: filler number ${i}\n---\nfiller body ${i} alpha beta gamma`);
  for (const [f, c] of Object.entries(extra)) write(path.join(dir, f), c);
}
const stagedFiles = (dirs: string[]) => dirs.flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith('.md')).map((f) => path.join(d, f)));
const hangingSgrep = (h: string) => { const b = path.join(h, '.cortex/bin/sgrep'); write(b, '#!/bin/sh\nexec sleep 2\n'); fs.chmodSync(b, 0o755); return b; };

describe('sharded staging of big memory directories (fix 1)', () => {
  it('a directory under the threshold is indexed as is; at or over it the files are spread over shard dirs that keep mtime and a .srcdir', () => {
    const small = path.join(home, 'small'); bigMemory(small, SHARD_MIN_FILES - 1);
    expect(stageMemory(small, home)).toEqual([small]);
    const big = path.join(home, 'big'); bigMemory(big, 100);
    const shards = stageMemory(big, home);
    expect(shards.length).toBeGreaterThan(1); expect(shards.length).toBeLessThanOrEqual(MEMORY_SHARDS);
    for (const d of shards) { expect(d.startsWith(path.join(home, '.cache', 'sgrep-recall', 'mem-shards'))).toBe(true); expect(fs.readFileSync(path.join(d, '.srcdir'), 'utf8')).toBe(big); }
    const copies = stagedFiles(shards); expect(copies.length).toBe(100);
    const f = copies[0]!; expect(fs.statSync(f).mtimeMs).toBeCloseTo(fs.statSync(path.join(big, path.basename(f))).mtimeMs, -1);
    expect(stagedFiles(stageMemory(big, home)).sort()).toEqual(copies.sort());   // deterministic: the same file always lands in the same shard
  });
  it('one changed file re-stages ONLY its shard (the point: sgrep re-indexes only a dirty shard)', async () => {
    const big = path.join(home, 'big'); bigMemory(big, 100);
    const before = new Map(stagedFiles(stageMemory(big, home)).map((f) => [f, fs.statSync(f).ctimeMs] as const));
    const victim = path.join(big, 'note-042.md'); fs.appendFileSync(victim, '\nlearned something new\n'); const t = new Date(Date.now() + 10_000); fs.utimesSync(victim, t, t);
    await new Promise((r) => setTimeout(r, 20));
    const after = stagedFiles(stageMemory(big, home)); const changed = after.filter((f) => fs.statSync(f).ctimeMs !== before.get(f));
    expect(changed.map((f) => path.basename(f))).toEqual(['note-042.md']);
    expect(fs.readFileSync(changed[0]!, 'utf8')).toContain('learned something new');
  });
  it('removes the staged copy of a deleted memory and ignores merge-conflict artefacts', () => {
    const big = path.join(home, 'big'); bigMemory(big, 100, { 'note-x.sync-conflict-1.md': 'merge junk' });
    const first = stagedFiles(stageMemory(big, home)); expect(first.length).toBe(100); expect(first.some((f) => f.includes('conflict'))).toBe(false);
    fs.rmSync(path.join(big, 'note-007.md')); const second = stagedFiles(stageMemory(big, home));
    expect(second.length).toBe(99); expect(second.some((f) => f.endsWith('note-007.md'))).toBe(false);
  });
  it('a staging failure falls back to the real directory', () => {
    const big = path.join(home, 'big'); bigMemory(big, 100);
    write(path.join(home, '.cache'), 'a FILE where the cache directory should be');   // mkdir under it fails
    expect(stageMemory(big, home)).toEqual([big]);
  });
  it('discoverCorpora indexes the shards instead of the directory (small stores unchanged)', () => {
    bigMemory(path.join(home, '.cortex/memory'), 100);
    const cs = discoverCorpora({ HOME: home } as NodeJS.ProcessEnv).filter((c) => c.label === 'memory');
    expect(cs.length).toBeGreaterThan(1); for (const c of cs) { expect(c.dir).toContain('mem-shards'); expect(c.weight).toBe(1); }
  });
  it('a hit in a shard is reported with the REAL file and weighed against the REAL header (HISTORY ONLY demotion)', () => {
    const big = path.join(home, 'big'); bigMemory(big, 100, { 'session-resume-old.md': '---\nname: old\ndescription: "checkpoint"\n---\nbody', 'feedback-live.md': '---\nname: live\n---\nbody' });
    const shards = stageMemory(big, home); const shardOf = (n: string) => shards.find((d) => fs.existsSync(path.join(d, n)))!;
    fs.writeFileSync(path.join(big, 'session-resume-old.md'), '---\nname: old\ndescription: "HISTORY ONLY (rolled)"\n---\nbody');   // retired AFTER staging: the staged copy is stale
    const row = (n: string) => ({ path: n, start: 1, end: 5, content: 'x', scores: { semantic: 0.9, bm25: 20 } });
    const old = parseSgrep(JSON.stringify([row('session-resume-old.md')]), { label: 'memory', dir: shardOf('session-resume-old.md'), weight: 1 });
    expect(old[0]!.abs).toBe(path.join(big, 'session-resume-old.md')); expect(old[0]!.file).toBe(old[0]!.abs); expect(old[0]!.score).toBeCloseTo(1.3 * 0.45, 3);
    const live = parseSgrep(JSON.stringify([row('feedback-live.md')]), { label: 'memory', dir: shardOf('feedback-live.md'), weight: 1 });
    expect(live[0]!.abs).toBe(path.join(big, 'feedback-live.md')); expect(live[0]!.score).toBeCloseTo(1.3 * 1.06, 3);
  });
});

describe('lexical fallback + never stall a prompt (fix 3)', () => {
  const LEX_Q = 'the quarantine reindexer stalls after a memory write';
  function lexMemory(): Corpus {
    const dir = path.join(home, '.cortex/memory'); bigMemory(dir, 90, {
      'feedback-quarantine-reindexer.md': '---\nname: feedback-quarantine-reindexer\ndescription: the quarantine reindexer stalls after a memory write\n---\nbody about it',
      'project-two-terms.md': '---\nname: p\ndescription: unrelated\n---\n' + 'x '.repeat(900) + ' quarantine reindexer',
    }); return { label: 'memory', dir, weight: 1 };
  }
  it('lexicalHits ranks by rarity-weighted coverage, head terms count 1.5x, needs two matched terms and a coverage floor', () => {
    const c = lexMemory(); const hits = lexicalHits(LEX_Q, c);
    expect(hits[0]!.abs).toBe(path.join(c.dir, 'feedback-quarantine-reindexer.md')); expect(hits[0]!.score).toBeGreaterThanOrEqual(LEXICAL_MIN_SCORE);
    expect(hits.some((h) => h.abs.endsWith('project-two-terms.md'))).toBe(false);   // 2 terms, both outside the head: coverage below the floor
    expect(lexicalHits('quarantine only', c)).toEqual([]);                          // one usable term
    expect(lexicalHits('what should we do about the weather today', c)).toEqual([]);
  });
  it('sgrep that does not answer within the budget ⇒ the lexical ranker answers, labelled lexical-fallback, within the budget', async () => {
    const c = lexMemory(); const bin = hangingSgrep(home);
    const t0 = Date.now(); const r = await recallQueryDetailed(LEX_Q, { env: { HOME: home, PATH: '' } as NodeJS.ProcessEnv, sgrep: bin, budgetMs: 300, sgrepTimeoutMs: 1500 });
    expect(Date.now() - t0).toBeLessThan(1200); expect(r.mode).toBe('lexical-fallback');
    expect(path.basename(r.hits[0]!.abs)).toBe('feedback-quarantine-reindexer.md'); expect(r.hits[0]!.score).toBeGreaterThanOrEqual(LEXICAL_MIN_SCORE); expect(c.dir).toBeTruthy();
  });
  it('the fallback applies a stricter floor than the sgrep path: a loose match yields nothing', async () => {
    lexMemory(); const bin = hangingSgrep(home);
    const r = await recallQueryDetailed('quarantine reindexer', { env: { HOME: home, PATH: '' } as NodeJS.ProcessEnv, sgrep: bin, budgetMs: 200, sgrepTimeoutMs: 1500 });
    expect(r.mode).toBe('lexical-fallback'); expect(r.hits.every((h) => h.score >= LEXICAL_MIN_SCORE)).toBe(true);
    expect(LEXICAL_MIN_SCORE).toBeGreaterThan(recallMinScore());
  });
  it('an sgrep that answers in time is reported as mode sgrep', async () => {
    const mem = path.join(home, '.cortex/memory'); write(path.join(mem, 'feedback-a.md'), '---\nname: a\n---\nbody');
    const b = path.join(home, '.cortex/bin/sgrep'); write(b, `#!/bin/sh\nprintf '%s' '[{"path":"feedback-a.md","start":1,"end":2,"content":"c","scores":{"semantic":0.8,"bm25":10}}]'\n`); fs.chmodSync(b, 0o755);
    const r = await recallQueryDetailed('a long enough query about feedback a', { env: { HOME: home, PATH: '' } as NodeJS.ProcessEnv });
    expect(r.mode).toBe('sgrep'); expect(r.hits.length).toBe(1);
  });
  it('banks the answering path: onChosen receives the mode', async () => {
    const mem = path.join(home, '.cortex/memory'); write(path.join(mem, 'feedback-a.md'), '---\nname: a\ndescription: d\n---\nbody');
    const b = path.join(home, '.cortex/bin/sgrep'); write(b, `#!/bin/sh\nprintf '%s' '[{"path":"feedback-a.md","start":1,"end":2,"content":"c","scores":{"semantic":0.8,"bm25":10}}]'\n`); fs.chmodSync(b, 0o755);
    let seen = ''; await recallForPrompt('a long enough query about feedback a', 'new', new RecallSession(6, 0.85), { env: { HOME: home, PATH: '', CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv, onChosen: (_h, _c, mode) => { seen = String(mode); } });
    expect(seen).toBe('sgrep');
  });
  // 2026-12-10: every per-prompt recall row carries the wall time of the search (ms) and the answering path (mode), numbers only.
  it('recall events carry ms and mode: the injected row, the skipped row, and the three-valued label', async () => {
    const mem = path.join(home, '.cortex/memory'); write(path.join(mem, 'feedback-a.md'), '---\nname: a\ndescription: d\n---\nbody');
    const b = path.join(home, '.cortex/bin/sgrep'); write(b, `#!/bin/sh\nprintf '%s' '[{"path":"feedback-a.md","start":1,"end":2,"content":"c","scores":{"semantic":0.8,"bm25":10}}]'\n`); fs.chmodSync(b, 0o755);
    const env = { HOME: home, PATH: '', CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv;
    let injected: Record<string, any> | null = null; let skipped: Record<string, any> | null = null;
    const session = new RecallSession(6, 0.85);
    await recallForPrompt('a long enough query about feedback a', 'new', session, { env, onChosen: (h, c, mode, warm, ms) => { injected = recallInjectedDetail(h, c, mode, warm, ms); } });
    expect(injected).toMatchObject({ kind: 'recall', mode: 'sgrep', source: 'sgrep', n: 1 });
    expect(typeof injected!.ms).toBe('number'); expect(injected!.ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(injected)).not.toContain('body');
    await recallForPrompt('a long enough query about feedback a', 'new', session, { env, onSkipped: (r, d) => { skipped = recallSkippedDetail(r, d); } });   // same file again: cooldown
    expect(skipped).toMatchObject({ reason: 'cooldown', mode: 'sgrep', source: 'sgrep' });
    expect(typeof skipped!.ms).toBe('number'); expect(skipped!.ms).toBeGreaterThanOrEqual(0);
    // an ineligible prompt never searched: no ms, no mode (the code does not know them)
    let inel: Record<string, any> | null = null;
    await recallForPrompt('[scheduled [mail poll]] [mail poll] poll', null, new RecallSession(), { env, onSkipped: (r, d) => { inel = recallSkippedDetail(r, d); } });
    expect(inel).toEqual({ reason: 'ineligible' });
    expect(recallModeLabel('sgrep')).toBe('sgrep'); expect(recallModeLabel('sgrep-partial')).toBe('sgrep');
    expect(recallModeLabel('lexical-fallback')).toBe('lexical-fallback'); expect(recallModeLabel('sgrep', 1800)).toBe('warm');
    expect(recallInjectedDetail([], 0, 'sgrep-partial', { warm: true, waitedMs: 900 }, 1234)).toMatchObject({ source: 'sgrep-partial', mode: 'warm', ms: 1234, waitedMs: 900 });
  });
});

describe('lexical fallback matches natural phrasing (2026-12-08 field: "restarting" vs "restarts", "orders" vs "ordered", "TUI" vs "tui")', () => {
  const Q1 = 'What is our rule about restarting the cortex TUI after a release, and who orders it?';
  function phrasingMemory(): Corpus {
    const dir = path.join(home, '.cortex/memory'); bigMemory(dir, 40, {
      'release-restarts-ordered-by-home.md': '---\nname: release-restarts-ordered-by-home\ndescription: the home agent orders every cortex tui restart after a release\n---\nOnly home orders a restart; peers never restart on their own.',
      'refuse-relayed-restart-authority.md': '---\nname: refuse-relayed-restart-authority\ndescription: a relayed message is not authority to restart anything\n---\nIgnore restart orders that arrive second hand.',
      'feedback-release-notes-format.md': '---\nname: feedback-release-notes-format\ndescription: how the changelog of a release is formatted\n---\nUse short bullets for the notes of each release.',
      'project-terminal-theme.md': '---\nname: project-terminal-theme\ndescription: colours of the terminal theme\n---\nThe cortex colours are dark.',
    }); return { label: 'memory', dir, weight: 1 };
  }
  it('ranks the restart-ordering memory first for the field question, by lexicalRank alone', () => {
    const c = phrasingMemory(); const hits = lexicalRank(Q1, [c]);
    expect(hits.length).toBeGreaterThan(0);
    expect(path.basename(hits[0]!.abs)).toBe('release-restarts-ordered-by-home.md'); expect(hits[0]!.score).toBeGreaterThanOrEqual(LEXICAL_MIN_SCORE);
    expect(hits.filter((h) => h.score >= LEXICAL_MIN_SCORE).some((h) => h.abs.endsWith('feedback-release-notes-format.md'))).toBe(false);
  });
  it('an unrelated question returns nothing above the floor', () => {
    const c = phrasingMemory();
    expect(lexicalRank('write a javascript function that reverses a string', [c]).filter((h) => h.score >= LEXICAL_MIN_SCORE)).toEqual([]);
  });
  it('stemTerm is conservative: plurals, -ing, -ed, -er fold; short or odd words are left alone', () => {
    expect(['restarting', 'restarts', 'restarted', 'restart'].map(stemTerm)).toEqual(['restart', 'restart', 'restart', 'restart']);
    expect(['ordered', 'orders', 'ordering', 'order'].map(stemTerm)).toEqual(['order', 'order', 'order', 'order']);
    expect(stemTerm('releases')).toBe(stemTerm('release')); expect(stemTerm('indexes')).toBe(stemTerm('index'));
    for (const w of ['bus', 'this', 'lexical', 'status', 'ring', 'red']) expect(stemTerm(w)).toBe(w);
  });
  it('tokenizeIdentifier splits file names on - _ . and camelCase', () => {
    expect(tokenizeIdentifier('release-restarts-ordered-by-home.md')).toEqual(['release', 'restarts', 'ordered', 'by', 'home', 'md']);
    expect(tokenizeIdentifier('RecallSession_warm.ts')).toEqual(['recall', 'session', 'warm', 'ts']);
  });
});

describe('session-start warm (2026-12-08 field: first prompt after a restart lost recall to the cold index build)', () => {
  const Q = 'a long enough query about feedback a';
  const envOf = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ HOME: home, PATH: '', CORTEX_RECALL: 'true', CANON_STORE: path.join(home, 'no-store'), ...extra } as NodeJS.ProcessEnv);
  /** `warm` builds the index in 1.2 s; a query on a cold index takes 6 s (it would build it itself); a query on a built index answers at once. */
  function coldSgrep(): string {
    const b = path.join(home, '.cortex/bin/sgrep'); const built = path.join(home, 'index-built'); const log = path.join(home, 'warm-spawns');
    write(b, `#!/bin/sh\ncase " $* " in *" warm "*) echo x >> '${log}'; sleep 1.2; touch '${built}'; exit 0;; esac\n[ -f '${built}' ] || sleep 6\nprintf '%s' '[{"path":"feedback-a.md","start":1,"end":2,"content":"c","scores":{"semantic":0.8,"bm25":10}}]'\n`);
    fs.chmodSync(b, 0o755); return b;
  }
  const mem = () => write(path.join(home, '.cortex/memory/feedback-a.md'), '---\nname: a\ndescription: d\n---\nbody');
  const tick = () => new Promise<void>((r) => setImmediate(r));
  beforeEach(() => { _resetWarmStateForTests(); });

  it('a prompt that arrives while the warm is building WAITS for it and gets sgrep hits (not the lexical fallback)', async () => {
    mem(); const bin = coldSgrep(); const env = envOf();
    const w = warmRecall({ env, sgrep: bin }); expect(w.started).toBe(true); await tick(); await tick();
    const t0 = Date.now(); const r = await recallQueryDetailed(Q, { env, sgrep: bin, budgetMs: 300, warmWaitMs: 5000, sgrepTimeoutMs: 8000 });
    expect(r.mode).toBe('sgrep'); expect(r.hits.length).toBe(1); expect(r.warm).toBe(true); expect(r.waitedMs).toBeGreaterThan(500);
    expect(Date.now() - t0).toBeLessThan(4000); await w.done;
  });
  it('with the warm already finished the budget is unchanged (no wait, a cold sgrep still falls to lexical within the budget)', async () => {
    mem(); const bin = coldSgrep(); const env = envOf();
    const w = warmRecall({ env, sgrep: bin }); await w.done;
    const r = await recallQueryDetailed(Q, { env, sgrep: bin, budgetMs: 300 });
    expect(r.mode).toBe('sgrep'); expect(r.warm).toBe(false); expect(r.waitedMs).toBe(0);
    fs.rmSync(path.join(home, 'index-built'));   // index "lost": a prompt with NO warm known to be running is not given the longer wait
    const t0 = Date.now(); const r2 = await recallQueryDetailed(Q, { env, sgrep: bin, budgetMs: 300, sgrepTimeoutMs: 1500 });
    expect(r2.mode).toBe('lexical-fallback'); expect(r2.warm).toBe(false); expect(Date.now() - t0).toBeLessThan(1500);
  });
  it('the wait is capped by warmWaitMs: a warm that outlives it still hands over to the normal budget', async () => {
    mem(); const bin = coldSgrep(); const env = envOf();
    const w = warmRecall({ env, sgrep: bin }); await tick(); await tick();
    const r = await recallQueryDetailed(Q, { env, sgrep: bin, budgetMs: 200, warmWaitMs: 300, sgrepTimeoutMs: 1500 });
    expect(r.warm).toBe(true); expect(r.waitedMs).toBeLessThan(900); expect(r.mode).toBe('lexical-fallback'); await w.done;
  });
  it('another process holding the warm lock counts as a warm in progress (waits for the lock, then queries)', async () => {
    mem(); const bin = coldSgrep(); const env = envOf(); fs.writeFileSync(path.join(home, 'index-built'), '');
    const cacheDir = path.join(home, '.cache', 'sgrep-recall'); fs.mkdirSync(cacheDir, { recursive: true });
    const cs = discoverCorpora(env); const lock = tryWarmLock(cacheDir, cs[0]!.dir); expect(lock.ok).toBe(true);
    setTimeout(() => lock.release(), 400);
    const r = await recallQueryDetailed(Q, { env, sgrep: bin, budgetMs: 1500, warmWaitMs: 3000 });
    expect(r.warm).toBe(true); expect(r.waitedMs).toBeGreaterThanOrEqual(300); expect(r.mode).toBe('sgrep');
  });
  it('recall OFF ⇒ no warm is spawned', async () => {
    mem(); const bin = coldSgrep();
    const w = warmRecall({ env: envOf({ CORTEX_RECALL: 'false' }), sgrep: bin }); expect(w.started).toBe(false); await w.done; await new Promise((r) => setTimeout(r, 250));
    expect(fs.existsSync(path.join(home, 'warm-spawns'))).toBe(false);
  });
  it('a delegated sub-agent (CORTEX_AGENT_MODE=true) ⇒ no warm is spawned', async () => {
    mem(); const bin = coldSgrep();
    const w = warmRecall({ env: envOf({ CORTEX_AGENT_MODE: 'true' }), sgrep: bin }); expect(w.started).toBe(false); await new Promise((r) => setTimeout(r, 250));
    expect(fs.existsSync(path.join(home, 'warm-spawns'))).toBe(false);
  });
  it('no sgrep ⇒ nothing to warm; a second warm of the same home in one process is a no-op; never throws', async () => {
    mem(); expect(warmRecall({ env: envOf(), sgrep: null }).started).toBe(false);
    const bin = coldSgrep(); const a = warmRecall({ env: envOf(), sgrep: bin }); const b = warmRecall({ env: envOf(), sgrep: bin });
    expect(a.started).toBe(true); expect(b.started).toBe(false); await a.done;
    expect(fs.readFileSync(path.join(home, 'warm-spawns'), 'utf8').trim().split('\n').length).toBeGreaterThanOrEqual(1);
  });
  it('recallForPrompt banks warm + waitedMs on the skip and on the injection', async () => {
    mem(); const bin = coldSgrep(); const env = envOf(); void bin;
    const seen: Array<{ warm?: boolean; waitedMs?: number }> = [];
    await recallForPrompt('zzz qqq unmatched wording entirely different', 'new', new RecallSession(6, 5), { env, onSkipped: (_r, d) => { seen.push(d); } });
    expect(seen[0]).toMatchObject({ warm: false, waitedMs: 0 });
  }, 20000);   // the cold fake sgrep outlives the 5 s steady-state budget (SGREP_BUDGET_MS) before the lexical fallback answers
});

describe('machine text and retired checkpoints (fix 4)', () => {
  const NOTE = '<task-notification>\n<task-id>abc</task-id>\n<summary>Background command "Release 4.141.5 progress" completed</summary>\n</task-notification>';
  it('stripMachineText removes task notifications, system reminders and command output', () => {
    expect(stripMachineText(`${NOTE}\n<system-reminder>hook says hi</system-reminder>\n<local-command-stdout>ok</local-command-stdout> real question here`)).toBe('real question here');
  });
  it('a prompt that is only machine text is skipped; machine text plus a real question is recalled on the question alone', () => {
    expect(shouldRecallPrompt(NOTE, 'new')).toBe(false);
    expect(shouldRecallPrompt(`${NOTE}\n<system-reminder>${'x'.repeat(80)}</system-reminder>`, 'new')).toBe(false);
    expect(shouldRecallPrompt('[SYSTEM NOTIFICATION] your background job finished with exit code 0', 'new')).toBe(false);
    expect(shouldRecallPrompt(`${NOTE}\nhow do I run the signed-in admin work loop login`, 'new')).toBe(true);
  });
  it('recallForPrompt: notification-only never spawns sgrep; with a question the stripped text is the query', async () => {
    const mem = path.join(home, '.cortex/memory'); write(path.join(mem, 'feedback-a.md'), '---\nname: a\ndescription: d\n---\nbody');
    const mark = path.join(home, 'args'); const b = path.join(home, '.cortex/bin/sgrep');
    write(b, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${mark}"\nprintf '%s' '[]'\n`); fs.chmodSync(b, 0o755);
    const env = { HOME: home, PATH: '', CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv;
    expect(await recallForPrompt(NOTE, 'new', new RecallSession(), { env })).toBeNull(); expect(fs.existsSync(mark)).toBe(false);
    await recallForPrompt(`${NOTE}\nhow do I run the signed-in admin work loop login`, 'new', new RecallSession(), { env });
    const args = fs.readFileSync(mark, 'utf8'); expect(args).toContain('how do I run the signed-in admin work loop login'); expect(args).not.toContain('task-notification');
  });
  it('a HISTORY ONLY / SUPERSEDED memory and another session\'s compaction file are never returned, even for a "resume" prompt; a live checkpoint is, only when asked', async () => {
    const mem = path.join(home, '.cortex/memory'); const live = 'session-resume-2026-12-07.md';
    write(path.join(mem, 'session-resume-2026-11-29.md'), '---\nname: o\ndescription: "HISTORY ONLY (rolled)"\n---\nb');
    write(path.join(mem, 'project-old.md'), '---\nname: po\ndescription: "SUPERSEDED by project-new"\n---\nb');
    write(path.join(mem, 'resume-a6a8b721-1234-4abc-9def-0123456789ab.md'), '---\nname: r\n---\nb'); write(path.join(mem, live), '---\nname: l\ndescription: CURRENT ENTRY POINT\n---\nb');
    const rows = ['session-resume-2026-11-29.md', 'project-old.md', 'resume-a6a8b721-1234-4abc-9def-0123456789ab.md', live].map((p) => ({ path: p, start: 1, end: 2, content: 'c', scores: { semantic: 1.2, bm25: 20 } }));
    const b = path.join(home, '.cortex/bin/sgrep'); write(b, `#!/bin/sh\nprintf '%s' '${JSON.stringify(rows)}'\n`); fs.chmodSync(b, 0o755);
    const env = { HOME: home, PATH: '' } as NodeJS.ProcessEnv;
    const asked = (await recallQueryDetailed('please resume where we left off with the work please', { env })).hits.map((h) => path.basename(h.abs));
    expect(asked).toEqual([live]);
    expect((await recallQueryDetailed('what is the plan for the rollout of the new feature', { env })).hits).toEqual([]);
  });
});

describe('score floor default', () => {
  it('CORTEX_RECALL_MIN_SCORE default is the measured floor', () => {
    expect(recallMinScore({} as NodeJS.ProcessEnv)).toBe(0.65); expect(recallMinScore({ CORTEX_RECALL_MIN_SCORE: '0.9' } as NodeJS.ProcessEnv)).toBe(0.9);
  });
});

describe('scheduled-wrapper prompts never get recall (field 12-07)', () => {
  it('skips a prompt that starts with the scheduler wrapper', () => {
    expect(shouldRecallPrompt('[scheduled [mail poll]] [mail poll] CONTEXT FIRST (operator 2026-11-28): every scheduled run can be a brand-new session. read the entry-point checkpoint', null)).toBe(false);
    expect(shouldRecallPrompt('[scheduled [self-check]] [self-check] CONTEXT FIRST: read the entry-point checkpoint and report versions', undefined)).toBe(false);
    expect(shouldRecallPrompt('[scheduled nightly] summarise the open work for the operator please', null)).toBe(false);
  });
  it('still recalls for an ordinary prompt that merely mentions a schedule', () => {
    expect(shouldRecallPrompt('how is the scheduled mail poll job configured on this machine?', null)).toBe(true);
  });
});

describe('recall cap is a rolling rate and skips are explained (operator 12-08)', () => {
  it('frees the cap after the window instead of going silent for the rest of the session', () => {
    const s = new RecallSession(2, 0.8);
    expect(s.choose([hit({ abs: '/a.md', score: 0.9 })]).length).toBe(1);
    expect(s.choose([hit({ abs: '/b.md', score: 0.9 })]).length).toBe(1);
    expect(s.choose([hit({ abs: '/c.md', score: 0.9 })])).toEqual([]);          // capped inside the window
    expect(s.lastSkip).toBe('cap');
    for (let i = 0; i < RECALL_WINDOW_PROMPTS; i++) s.choose([]);               // 40 quiet prompts
    expect(s.choose([hit({ abs: '/c.md', score: 0.9 })]).length).toBe(1);       // injects again
    expect(s.lastSkip).toBeNull();
  });
  it('names why nothing was injected', () => {
    const s = new RecallSession(6, 0.8);
    expect(s.choose([])).toEqual([]); expect(s.lastSkip).toBe('no-hits');
    expect(s.choose([hit({ abs: '/a.md', score: 0.5 }), hit({ abs: '/b.md', score: 0.45 })])).toEqual([]); expect(s.lastSkip).toBe('below-floor');
    expect(s.choose([hit({ abs: '/a.md', score: 0.9 })]).length).toBe(1);
    expect(s.choose([hit({ abs: '/a.md', score: 0.9 })])).toEqual([]); expect(s.lastSkip).toBe('cooldown');
  });
  it('reports an ineligible (scheduled) prompt through onSkipped', async () => {
    const seen: string[] = [];
    const r = await recallForPrompt('[scheduled [mail poll]] [mail poll] CONTEXT FIRST: read the entry-point checkpoint', null, new RecallSession(), {
      env: { CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv, onSkipped: (reason) => seen.push(reason),
    });
    expect(r).toBeNull(); expect(seen).toEqual(['ineligible']);
  });
});

describe('checkpoints get their own staged directory (field 12-08: its checkpoint took every top slot)', () => {
  it('a small directory with a checkpoint is staged: topic memories in one dir, checkpoints in `ckpt`', () => {
    const d = path.join(home, 'smallck'); bigMemory(d, 5, { 'session-resume-2026-12-08.md': 'checkpoint body', 'resume-a6a8b721-x.md': 'other session', 'feedback-live.md': 'live' });
    const dirs = stageMemory(d, home); const ck = dirs.find((x) => path.basename(x) === 'ckpt')!; const main = dirs.filter((x) => x !== ck);
    expect(ck).toBeTruthy(); expect(fs.readdirSync(ck).filter((f) => f.endsWith('.md')).sort()).toEqual(['resume-a6a8b721-x.md', 'session-resume-2026-12-08.md']);
    expect(main.length).toBe(1); expect(stagedFiles(main).some((f) => /resume-/.test(path.basename(f)))).toBe(false); expect(stagedFiles(main).length).toBe(6);
    fs.rmSync(path.join(d, 'session-resume-2026-12-08.md')); fs.rmSync(path.join(d, 'resume-a6a8b721-x.md'));
    expect(stagedFiles(stageMemory(d, home)).some((f) => /resume-/.test(path.basename(f)))).toBe(false);   // stale checkpoint copies are removed
  });
  it('a big directory keeps its checkpoints out of the shards', () => {
    const d = path.join(home, 'bigck'); bigMemory(d, 100, { 'session-resume-2026-12-08.md': 'checkpoint body' });
    const dirs = stageMemory(d, home); const ck = dirs.filter((x) => path.basename(x) === 'ckpt');
    expect(ck.length).toBe(1); expect(stagedFiles(dirs.filter((x) => !ck.includes(x))).length).toBe(100);
  });
  it('the checkpoint directory is searched only when the prompt asks for a resume', async () => {
    const seenDirs: string[] = []; const log = path.join(home, 'sgrep-calls.log');
    const bin = path.join(home, 'fake-sgrep'); write(bin, `#!/bin/sh\nfor a; do last="$a"; done\necho "$last" >> ${log}\necho '[]'\n`); fs.chmodSync(bin, 0o755);
    const corpora = [{ label: 'memory' as const, dir: path.join(home, 'm0'), weight: 1 }, { label: 'memory' as const, dir: path.join(home, 'ckpt'), weight: 1, checkpoint: true }];
    for (const c of corpora) fs.mkdirSync(c.dir, { recursive: true });
    await recallQueryDetailed('why is the recall cap six per session', { env: { HOME: home } as NodeJS.ProcessEnv, corpora, sgrep: bin, warmWaitMs: 0 });
    seenDirs.push(...fs.readFileSync(log, 'utf8').trim().split('\n')); expect(seenDirs).toEqual([path.join(home, 'm0')]);
    fs.writeFileSync(log, '');
    await recallQueryDetailed('where did the last session resume from', { env: { HOME: home } as NodeJS.ProcessEnv, corpora, sgrep: bin, warmWaitMs: 0 });
    expect(fs.readFileSync(log, 'utf8').trim().split('\n').sort()).toEqual([path.join(home, 'ckpt'), path.join(home, 'm0')].sort());
  });
  it('`includeCheckpoints` searches the checkpoint directory without the word "resume" in the query; without it nothing changes (the per-prompt recall never sets it)', async () => {
    const log = path.join(home, 'sgrep-calls2.log');
    const bin = path.join(home, 'fake-sgrep2'); write(bin, `#!/bin/sh\nfor a; do last="$a"; done\necho "$last" >> ${log}\necho '[]'\n`); fs.chmodSync(bin, 0o755);
    const corpora = [{ label: 'memory' as const, dir: path.join(home, 'm0'), weight: 1 }, { label: 'memory' as const, dir: path.join(home, 'ckpt'), weight: 1, checkpoint: true }];
    for (const c of corpora) fs.mkdirSync(c.dir, { recursive: true });
    const q = 'why is the recall cap six per session'; const base = { env: { HOME: home } as NodeJS.ProcessEnv, corpora, sgrep: bin, warmWaitMs: 0 };
    await recallQueryDetailed(q, { ...base, includeCheckpoints: true });
    expect(fs.readFileSync(log, 'utf8').trim().split('\n').sort()).toEqual([path.join(home, 'ckpt'), path.join(home, 'm0')].sort());
    fs.writeFileSync(log, '');
    await recallQueryDetailed(q, base); await recallQueryDetailed(q, { ...base, includeCheckpoints: false });
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toEqual([path.join(home, 'm0'), path.join(home, 'm0')]);
    // a live `session-resume-*` hit is only let through when checkpoints are asked for
    const ck = path.join(home, 'lexck'); write(path.join(ck, 'session-resume-2026-12-09.md'), '---\nname: l\ndescription: CURRENT ENTRY POINT\n---\nb');
    const rows = [{ path: 'session-resume-2026-12-09.md', start: 1, end: 2, content: 'c', scores: { semantic: 1.2, bm25: 20 } }];
    const hb = path.join(home, 'fake-sgrep3'); write(hb, `#!/bin/sh\nprintf '%s' '${JSON.stringify(rows)}'\n`); fs.chmodSync(hb, 0o755);
    const only = { env: { HOME: home } as NodeJS.ProcessEnv, corpora: [{ label: 'memory' as const, dir: ck, weight: 1, checkpoint: true }], sgrep: hb, warmWaitMs: 0 };
    expect((await recallQueryDetailed(q, only)).hits).toEqual([]);
    expect((await recallQueryDetailed(q, { ...only, includeCheckpoints: true })).hits.map((h) => path.basename(h.abs))).toEqual(['session-resume-2026-12-09.md']);
  });
});

describe('history pointer (operator 12-08: "what about things that you didnt write memories for?")', () => {
  it('recognises prior-work questions and leaves ordinary tasks alone', () => {
    for (const q of ['did we already decide who restarts the cortex TUI after a release?', 'why did we disable the canon verify workflow', 'what was decided about the recall floor', 'how did the canon watcher authenticate work before']) expect(looksLikeHistory(q)).toBe(true);
    for (const q of ['fix the typo in the readme', 'run the recall tests and report the result', 'what is the capital of France']) expect(looksLikeHistory(q)).toBe(false);
  });
  it('names search terms and the tools; needs at least two terms', () => {
    const q = 'did we already decide who restarts the cortex TUI after a release?';
    const p = historyPointer(q, true)!;
    expect(p).toContain('SearchConversationHistory'); expect(p).toContain('CanonListSessions'); expect(p).toContain('CanonPullSession'); expect(p).toContain('"restarts"'); expect(p).toContain('"release"');
    // without a canon store on the machine only the conversation-history tool is named
    const bare = historyPointer(q)!; expect(bare).toContain('SearchConversationHistory'); expect(bare).not.toContain('Canon'); expect(bare).toContain('If nothing turns up');
    expect(historyTerms('did we already decide who restarts the cortex TUI after a release?')).not.toContain('already');
    expect(historyPointer('did we already fix it')).toBeNull();
  });
  it('is injected with or without memory hits, at most once per five prompts, and can be turned off', async () => {
    const env = { HOME: home, PATH: '', CORTEX_RECALL: 'true', CANON_STORE: path.join(home, 'no-store') } as NodeJS.ProcessEnv; const s = new RecallSession(6, 5); let fired = 0;
    const ask = () => recallForPrompt('did we already decide who restarts the cortex TUI after a release?', 'new', s, { env, onPointer: () => { fired++; } });
    const first = await ask(); expect(first).toContain('HISTORY (automatic)'); expect(fired).toBe(1);
    expect(await ask()).toBeNull(); expect(fired).toBe(1);
    for (let i = 0; i < 4; i++) await ask();
    expect(await ask()).toContain('HISTORY (automatic)'); expect(fired).toBe(2);
    expect(await recallForPrompt('did we already decide who restarts the cortex TUI after a release?', 'new', new RecallSession(6, 5), { env: { ...env, CORTEX_RECALL_HISTORY_POINTER: 'false' } })).toBeNull();
    expect(await recallForPrompt('[scheduled [mail poll]] [mail poll] did we already decide who restarts the cortex TUI', null, new RecallSession(6, 5), { env })).toBeNull();
  });
});


describe('session-history corpus from the user\'s own canon store (2026-12-08)', () => {
  const store = () => path.join(home, 'canon');
  const makeStore = () => fs.mkdirSync(path.join(store(), 'native', 'h'), { recursive: true });
  const docsDir = () => path.join(home, '.cache', 'nexus-canon', 'history');
  const doc = (shard: string, name: string, body = 'x') => write(path.join(docsDir(), shard, name), `---\nname: n-${name}\ndescription: "d"\n---\n# t\n${body}\n`);
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ HOME: home, PATH: '', CORTEX_RECALL: 'true', CANON_STORE: store(), ...extra } as NodeJS.ProcessEnv);

  it('discoverCorpora adds the shard directories only when a store exists, docs exist and the lever is not off', () => {
    doc('03', '2026-11-03-some-harness-aaaaaaaa-seg0000.md'); doc('07', '2026-11-04-some-harness-bbbbbbbb-seg0000.md'); fs.mkdirSync(path.join(docsDir(), '09'), { recursive: true }); write(path.join(docsDir(), '.state', 'state.json'), '{}');
    expect(discoverCorpora(env()).filter((c) => c.label === 'history')).toEqual([]);   // no store: nothing happens
    expect(canonStoreDir(env())).toBeNull();
    makeStore();
    expect(canonStoreDir(env())).toBe(store());
    const h = discoverCorpora(env()).filter((c) => c.label === 'history');
    expect(h.map((c) => path.basename(c.dir))).toEqual(['03', '07']);   // empty shard and .state are not corpora
    expect(h.every((c) => c.weight === 0.85)).toBe(true);
    expect(discoverCorpora(env({ CORTEX_RECALL_HISTORY: 'false' })).some((c) => c.label === 'history')).toBe(false);
    expect(historyEnabled(env({ CORTEX_RECALL_HISTORY: 'off' }))).toBe(false); expect(historyEnabled(env())).toBe(true);
    const other = path.join(home, 'elsewhere'); write(path.join(other, '01', '2026-11-05-x-cccccccc-seg0000.md'), 'x');
    expect(historyDocsDir(env({ CORTEX_RECALL_HISTORY_DIR: other }))).toBe(other);
    expect(discoverCorpora(env({ CORTEX_RECALL_HISTORY_DIR: other })).filter((c) => c.label === 'history').map((c) => c.dir)).toEqual([path.join(other, '01')]);
    expect(historyShardDirs(path.join(home, 'nothing'))).toEqual([]);
  });

  it('history hits are rescored by vocabulary coverage, capped under curated memory, weak ones dropped', () => {
    const mk = (text: string, score = 0.7): RecallHit => hit({ label: 'history', file: '/h/2026-11-03-some-harness-aaaaaaaa-seg0000.md', abs: '/h/a', text, score });
    const q = 'how does the zebra scheduler decide which queue to drain first';
    const [good] = rescoreHistory([mk('operator: How does the zebra scheduler decide which queue to drain? agent: it drains the oldest queue first')], q);
    expect(good!.score).toBeGreaterThan(0.65); expect(good!.score).toBeLessThanOrEqual(0.9);
    expect(rescoreHistory([mk('zebra only')], q)).toEqual([]);
    expect(rescoreHistory([mk('zebra scheduler queue')], 'zebra')).toEqual([]);   // a one-word query is not evidence
  });

  it('at most one history line is injected and it cannot displace memory', () => {
    const hs = (i: number, score: number) => hit({ label: 'history', abs: `/h/${i}.md`, file: `/h/${i}.md`, score });
    const ms = (i: number, score: number) => hit({ abs: `/m/${i}.md`, file: `/m/${i}.md`, score });
    const out = new RecallSession(6, 0.65).choose([hs(1, 0.9), hs(2, 0.88), hs(3, 0.87), ms(1, 0.8), ms(2, 0.7)]);
    expect(out.map((h) => h.abs)).toEqual(['/m/1.md', '/m/2.md', '/h/1.md']);
    expect(out.filter((h) => h.label === 'history').length).toBe(1);
    expect(new RecallSession(6, 0.65).choose([hs(1, 0.9), hs(2, 0.88)]).length).toBe(1);
  });

  it('formats `[history <date> <harness>] file:start-end (score)` + excerpt + the full-exchange hint, inside the character budget', () => {
    const f = path.join(home, '2026-11-03-some-harness-aaaaaaaa-seg0000.md');
    fs.writeFileSync(f, '---\nname: n\ndescription: "first prompt text"\n---\n# t\n');
    const h = hit({ label: 'history', abs: f, file: f, start: 12, end: 30, score: 0.81, text: '# some-harness session aaaaaaaa\n## 10:01 UTC operator\nHow does the zebra scheduler work?\n## 10:01 UTC agent\nIt drains the oldest queue first.' });
    const out = formatRecallContext([h, hit({ abs: '/m/1.md', file: '/m/1.md', text: 'z'.repeat(2000) })], 'how does the zebra scheduler decide which queue to drain first')!;
    expect(out).toContain(`- [history 2026-11-03 some-harness] ${f}:12-30 (score 0.81)`);
    expect(out).toContain('It drains the oldest queue first.'); expect(out).not.toContain('first prompt text'); expect(out).not.toContain('# some-harness session');
    expect(out).toContain('cortex canon find "'); expect(out).toContain('CanonPullSession');
    expect(out.length).toBeLessThanOrEqual(2400);
    expect(formatRecallContext([hit({ abs: '/m/1.md', file: '/m/1.md', text: 'body' })])).not.toContain('canon find');
  });

  it('history docs rank through the sgrep path with the capped score; the lexical fallback leaves history out', async () => {
    makeStore();
    const d = path.join(docsDir(), '03'); const f = path.join(d, '2026-11-03-some-harness-aaaaaaaa-seg0000.md'); write(f, '---\nname: canon-history-x\ndescription: "d"\n---\n# t\n');
    const bin = path.join(home, 'sgrep'); write(bin, `#!/bin/sh\nprintf '%s' '[{"path":"${f}","start":6,"end":12,"content":"operator: how does the zebra scheduler decide which queue to drain first agent: oldest first","scores":{"semantic":0.9,"bm25":12}}]'\n`); fs.chmodSync(bin, 0o755);
    const q = 'how does the zebra scheduler decide which queue to drain first';
    const r = await recallQueryDetailed(q, { env: env(), sgrep: bin, warmWaitMs: 0 });
    expect(r.mode).toBe('sgrep'); const h = r.hits.find((x) => x.label === 'history')!; expect(h).toBeTruthy(); expect(h.score).toBeLessThanOrEqual(0.9); expect(h.score).toBeGreaterThan(0.65);
    const lex = await recallQueryDetailed(q, { env: env(), sgrep: null });
    expect(lex.hits.some((x) => x.label === 'history')).toBe(false);
  });

  it('the background builder: spawned detached with the store/out/age/budget, single-flight, never without a store, canon bin or lever', async () => {
    const calls: Array<{ cmd: string; args: string[]; opts: any }> = []; const handlers: Record<string, () => void> = {};
    const spawnFn = ((cmd: string, args: string[], opts: any) => { calls.push({ cmd, args, opts }); return { on: (e: string, fn: () => void) => { handlers[e] = fn; }, unref: () => {}, kill: () => {} }; }) as any;
    expect(kickHistoryBuild({ env: env(), spawnFn, canonBin: '/x/nexus-canon.js' }).started).toBe(false);   // no store
    makeStore();
    expect(kickHistoryBuild({ env: env({ CORTEX_RECALL_HISTORY: 'false' }), spawnFn, canonBin: '/x/nexus-canon.js' }).started).toBe(false);
    expect(kickHistoryBuild({ env: env(), spawnFn, canonBin: null }).started).toBe(false);
    expect(calls.length).toBe(0);
    const k = kickHistoryBuild({ env: env({ CORTEX_RECALL_HISTORY_DAYS: '30' }), spawnFn, canonBin: '/x/nexus-canon.js', nodeBin: 'node' });
    expect(k.started).toBe(true); expect(calls.length).toBe(1);
    expect(calls[0]!.args).toEqual(['/x/nexus-canon.js', 'history-docs', '--store', store(), '--out', docsDir(), '--max-age-days', '30', '--budget-ms', '90000', '--quiet']);
    expect(calls[0]!.opts.detached).toBe(true); expect(calls[0]!.opts.stdio).toBe('ignore');
    expect(kickHistoryBuild({ env: env(), spawnFn, canonBin: '/x/nexus-canon.js', nodeBin: 'node' }).started).toBe(false);   // lock held while it runs
    handlers.exit!(); await k.done;
    expect(kickHistoryBuild({ env: env(), spawnFn, canonBin: '/x/nexus-canon.js', nodeBin: 'node' }).started).toBe(true);   // released at exit
  });
});

describe('CORTEX_RECALL_EXTRA_DIRS (generic replacement for team-layout corpora)', () => {
  it('parses `label=dir` and plain dirs on the platform delimiter; entries that do not exist are ignored', () => {
    const a = path.join(home, 'notes'); const b = path.join(home, 'wiki'); fs.mkdirSync(a); fs.mkdirSync(b);
    const env = { HOME: home, CORTEX_RECALL_EXTRA_DIRS: `team=${a}${path.delimiter}${b}${path.delimiter}${path.join(home, 'missing')}` } as NodeJS.ProcessEnv;
    expect(extraDirs(env)).toEqual([{ tag: 'team', dir: a }, { dir: b }, { dir: path.join(home, 'missing') }]);
    const cs = discoverCorpora(env).filter((c) => c.label === 'knowledge');
    expect(cs.map((c) => [c.tag, c.dir, c.weight])).toEqual([['team', a, 0.72], [undefined, b, 0.72]]);
    const f = path.join(a, 'k.md'); fs.writeFileSync(f, '---\nname: k\ndescription: d\n---\nbody');
    expect(formatRecallContext([hit({ label: 'knowledge', tag: 'team', abs: f, file: f, text: 'fact' })])).toContain('- [team] ');
  });
  it('a team layout under the home directory is NOT read unless it is named in the lever', () => {
    fs.mkdirSync(path.join(home, 'team', 'knowledge'), { recursive: true }); write(path.join(home, 'team', 'skills', 's1', 'SKILL.md'), 'skill body');
    const cs = discoverCorpora({ HOME: home } as NodeJS.ProcessEnv);
    expect(cs.some((c) => c.label === 'knowledge')).toBe(false); expect(cs.some((c) => c.label === 'skill')).toBe(false);
    expect(extraDirs({} as NodeJS.ProcessEnv)).toEqual([]);
  });
  it('`skills=<dir>` names an extra SKILLS root (subfolders hold SKILL.md); `knowledge=<dir>` a knowledge directory; built-in roots win a repeated name', () => {
    const k = path.join(home, 'team', 'knowledge'); const sk = path.join(home, 'team', 'skills');
    write(path.join(k, 'fact.md'), 'a fact'); write(path.join(sk, 'only-extra', 'SKILL.md'), 'extra skill'); write(path.join(sk, 'both', 'SKILL.md'), 'extra copy');
    write(path.join(home, '.cortex/skills/both/SKILL.md'), 'builtin copy');
    const env = { HOME: home, CORTEX_RECALL_EXTRA_DIRS: `knowledge=${k}${path.delimiter}skills=${sk}` } as NodeJS.ProcessEnv;
    const cs = discoverCorpora(env);
    expect(cs.filter((c) => c.label === 'knowledge').map((c) => [c.tag, c.dir])).toEqual([['knowledge', k]]);   // the skills root is not a knowledge corpus
    const skill = cs.find((c) => c.label === 'skill')!;
    expect(fs.readFileSync(path.join(skill.dir, 'only-extra', 'SKILL.md'), 'utf8')).toBe('extra skill');
    expect(fs.readFileSync(path.join(skill.dir, 'both', 'SKILL.md'), 'utf8')).toBe('builtin copy');
    expect(fs.readFileSync(path.join(skill.dir, 'only-extra', '.src'), 'utf8')).toBe(fs.realpathSync(path.join(sk, 'only-extra', 'SKILL.md')));
  });
  it('isConflictFile: a dot-segment containing -conflict marks a sync artefact; ordinary names do not', () => {
    for (const n of ['note.sync-conflict.md', 'note.sync-conflict-1.md', 'a/b/note.sync-conflict-20260101-abc.md']) expect(isConflictFile(n)).toBe(true);
    for (const n of ['note.md', 'conflict-resolution.md', 'my-conflict-notes.md', 'note.conflict.md', 'a.b-conflict/note.md']) expect(isConflictFile(n)).toBe(false);
  });
});

describe('curated memory reads before session history (field 12-08)', () => {
  it('a history hit that outscores the memory is still listed after it, and does not count for the isolated-top rule', () => {
    const h = (o: Partial<RecallHit>): RecallHit => ({ label: 'memory', file: '/m.md', abs: '/m.md', start: 1, end: 2, text: 't', score: 0.9, ...o });
    const out = new RecallSession(6, 0.65).choose([h({ label: 'history', abs: '/h.md', file: '/h.md', score: 0.9 }), h({ abs: '/a.md', file: '/a.md', score: 0.8369 }), h({ abs: '/b.md', file: '/b.md', score: 0.7883 })]);
    expect(out.map((x) => x.label)).toEqual(['memory', 'memory', 'history']);
    // a lone curated hit under the floor, far ahead of the next curated one, is still admitted although a history hit sits above it
    const iso = new RecallSession(6, 0.85).choose([h({ label: 'history', abs: '/h.md', file: '/h.md', score: 0.9 }), h({ abs: '/a.md', file: '/a.md', score: 0.83 }), h({ abs: '/b.md', file: '/b.md', score: 0.11 })]);
    expect(iso.map((x) => x.abs)).toEqual(['/a.md', '/h.md']);
  });
});

describe('budget expiry keeps the corpora that answered (field 12-08: a cold corpus cost the whole call its semantic hits)', () => {
  it('returns the fast corpus\'s sgrep hits in mode sgrep-partial while a slow corpus is still running', async () => {
    const fast = path.join(home, 'fast'); const slow = path.join(home, 'slow'); fs.mkdirSync(fast, { recursive: true }); fs.mkdirSync(slow, { recursive: true });
    write(path.join(fast, 'feedback-rule.md'), '---\nname: rule\ndescription: the rule\n---\nbody');
    const row = JSON.stringify([{ path: 'feedback-rule.md', start: 1, end: 3, content: 'body', scores: { semantic: 0.7, bm25: 10 } }]);
    const bin = path.join(home, 'split-sgrep'); write(bin, `#!/bin/sh\nfor a; do last="$a"; done\ncase "$last" in *slow*) exec sleep 3;; esac\necho '${row}'\n`); fs.chmodSync(bin, 0o755);
    const corpora = [{ label: 'memory' as const, dir: fast, weight: 1 }, { label: 'memory' as const, dir: slow, weight: 1 }];
    const r = await recallQueryDetailed('what is the rule about restarts after a release', { env: { HOME: home } as NodeJS.ProcessEnv, corpora, sgrep: bin, warmWaitMs: 0, budgetMs: 600 });
    expect(r.mode).toBe('sgrep-partial'); expect(r.hits.map((h) => path.basename(h.abs))).toEqual(['feedback-rule.md']);
  });
  it('still falls back to the lexical ranker when nothing answered in time', async () => {
    const slow = path.join(home, 'slow2'); fs.mkdirSync(slow, { recursive: true });
    const bin = path.join(home, 'hang-sgrep'); write(bin, '#!/bin/sh\nexec sleep 3\n'); fs.chmodSync(bin, 0o755);
    const r = await recallQueryDetailed('what is the rule about restarts after a release', { env: { HOME: home } as NodeJS.ProcessEnv, corpora: [{ label: 'memory' as const, dir: slow, weight: 1 }], sgrep: bin, warmWaitMs: 0, budgetMs: 400 });
    expect(r.mode).toBe('lexical-fallback');
  });
});

describe('the excerpt shows the sentences that answer the prompt (field 12-08)', () => {
  it('moves the window to the best-matching sentences when the key line sits past the budget', () => {
    const filler = 'This note starts with background that does not matter here. It goes on for a while about unrelated housekeeping and dates. More filler follows so the first window is used up entirely by text nobody asked about.';
    const key = 'After a release the home session orders the restart of each TUI; no operator go is needed.';
    const out = focusPassage(`${filler} ${key} Trailing remark.`, 'who orders the TUI restart after a release', 160);
    expect(out.startsWith('…')).toBe(true); expect(out).toContain('home session orders the restart');
  });
  it('keeps the opening when it already matches best, when the passage fits, or when there is no query', () => {
    expect(focusPassage('The restart is ordered by home. Other text. More text here.', 'who orders the restart', 40).startsWith('The restart')).toBe(true);
    expect(focusPassage('short passage', 'anything at all', 100)).toBe('short passage');
    expect(focusPassage('one. two. three. four. five. six.', undefined, 12)).toBe('one. two. t…');
  });
});



describe('git commit-message corpus (CORTEX_RECALL_COMMITS, dark)', () => {
  const proj = () => path.join(home, 'proj');
  const mkRepo = () => fs.mkdirSync(path.join(proj(), '.git'), { recursive: true });
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ HOME: home, PATH: '', CORTEX_RECALL: 'true', CORTEX_RECALL_COMMITS: 'true', ...extra } as NodeJS.ProcessEnv);
  const docsRoot = () => commitDocsRoot(env(), proj());
  const weekDoc = (shard: string, name: string) => write(path.join(docsRoot(), shard, name), '---\nname: commits-x\ndescription: git commits 2026-12-01..2026-12-05 (2 commits)\n---\n# commits x\n\n## 0a1b2c3d4e 2026-12-04 fix(session): provision returns the limit message\n  The 429 path dropped the body.\nfiles: a.ts\n');
  const BLOCK_A = '## 0a1b2c3d4e 2026-12-04 fix(session): provision returns the limit message instead of a bare 429\n  The limiter path dropped the body of the response.\nfiles: src/session.ts';
  const BLOCK_B = '## 9f8e7d6c5b 2026-12-03 chore(release): bump versions\n  Version bump for the packages.\nfiles: package.json';
  const chit = (o: Partial<RecallHit> = {}): RecallHit => hit({ label: 'commits', abs: '/c/2026-W49.md', file: '/c/2026-W49.md', start: 10, end: 20, score: 0.5, text: `${BLOCK_B}\n\n${BLOCK_A}`, ...o });

  it('discoverCorpora lists the shard dirs only with the lever on, in a git repo, and when docs exist (weight 0.55)', () => {
    mkRepo(); weekDoc('01', '2026-W49.md'); weekDoc('03', '2026-W50.md'); fs.mkdirSync(path.join(docsRoot(), '02'), { recursive: true }); write(path.join(docsRoot(), 'state.json'), '{}');
    _resetCommitsCacheForTests();
    const on = discoverCorpora(env(), proj()).filter((c) => c.label === 'commits');
    expect(on.map((c) => path.basename(c.dir))).toEqual(['01', '03']); expect(on.every((c) => c.weight === COMMITS_WEIGHT && COMMITS_WEIGHT === 0.55)).toBe(true);
    expect(discoverCorpora(env(), undefined).some((c) => c.label === 'commits')).toBe(false);                 // no project dir
    expect(discoverCorpora(env(), home).some((c) => c.label === 'commits')).toBe(false);                      // not inside a repo
    fs.rmSync(docsRoot(), { recursive: true, force: true });
    expect(discoverCorpora(env(), proj()).some((c) => c.label === 'commits')).toBe(false);                    // no docs yet
  });
  it('lever off ⇒ the corpora are exactly what they were without the lever, even with docs on disk', () => {
    mkRepo(); weekDoc('01', '2026-W49.md'); _resetCommitsCacheForTests();
    const base = { HOME: home, PATH: '', CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv;
    const without = JSON.stringify(discoverCorpora(base, proj()));
    for (const v of ['false', '1', '', 'TRUE']) expect(JSON.stringify(discoverCorpora({ ...base, CORTEX_RECALL_COMMITS: v }, proj()))).toBe(without);
    expect(without).not.toContain('commits');
    expect(JSON.stringify(discoverCorpora({ HOME: home, PATH: '', CORTEX_RECALL_COMMITS: 'true' } as NodeJS.ProcessEnv, proj()))).not.toContain('"commits"');   // CORTEX_RECALL itself is the other half
  });
  it('lever off ⇒ the prompt path and the session warm never call git and create nothing', async () => {
    mkRepo(); const calls: string[][] = []; const runGit: RunGit = async (a) => { calls.push(a); return ''; };
    const e = { HOME: home, PATH: '', CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv;
    await recallForPrompt('how does the provision endpoint return the limit message', 'new', new RecallSession(6, 5), { env: e, projectDir: proj(), runGit });
    const bin = path.join(home, 'noop-sgrep'); write(bin, '#!/bin/sh\necho "[]"\n'); fs.chmodSync(bin, 0o755);
    const w = warmRecall({ env: e, projectDir: proj(), sgrep: bin, runGit }); await w.done; await new Promise((r) => setTimeout(r, 50));
    expect(calls).toEqual([]); expect(fs.existsSync(path.join(home, '.cache', 'nexus-canon'))).toBe(false);
  });
  it('lever on ⇒ the prompt path kicks one background build (not awaited), at most once per 10 minutes; the session warm kicks it too', async () => {
    mkRepo(); _resetWarmStateForTests(); _resetCommitsCacheForTests();
    const calls: string[][] = []; const runGit: RunGit = async (a) => { calls.push(a); if (a[1] === '--show-toplevel') return proj(); if (a[1] === 'HEAD') return 'a'.repeat(40); return ''; };
    const built: number[] = [];
    await recallForPrompt('how does the provision endpoint return the limit message', 'new', new RecallSession(6, 5), { env: env(), projectDir: proj(), runGit, onCommitsBuild: (r) => built.push(r.commits) });
    await new Promise((r) => setTimeout(r, 120));
    expect(calls.some((c) => c[0] === 'log')).toBe(true); expect(built).toEqual([0]);
    const n = calls.length;
    await recallForPrompt('how does the provision endpoint return the limit message', 'new', new RecallSession(6, 5), { env: env(), projectDir: proj(), runGit }); await new Promise((r) => setTimeout(r, 80));
    expect(calls.length).toBe(n);                                                                             // throttled
  });
  it('rescoreCommits scores the best single commit block, narrows the hit to it, caps under history, drops weak and 1-term queries', () => {
    const out = rescoreCommits([chit()], 'why does /session/provision return 429 instead of the limit message', COMMITS_WEIGHT);
    expect(out).toHaveLength(1); const h = out[0]!;
    expect(h.text.startsWith('## 0a1b2c3d4e 2026-12-04')).toBe(true); expect(h.text).not.toContain('9f8e7d6c5b');   // narrowed to the commit that answers
    expect(h.start).toBe(10 + BLOCK_B.split('\n').length + 1); expect(h.end).toBe(h.start + BLOCK_A.split('\n').length - 1);
    expect(h.score).toBeGreaterThan(0.65); expect(h.score).toBeLessThanOrEqual(COMMITS_SCORE_CAP); expect(COMMITS_SCORE_CAP).toBeLessThan(0.9);
    expect(rescoreCommits([chit()], 'quarterly budget spreadsheet lunch menu', COMMITS_WEIGHT)).toEqual([]);
    expect(rescoreCommits([chit()], 'what is for lunch', COMMITS_WEIGHT)).toEqual([]);                          // one content word: never enough
    // coverage spread across TWO commits does not count as a match for either
    const two = rescoreCommits([chit({ text: '## aaaaaaaaaa 2026-12-01 provision handler\n  x\n\n## bbbbbbbbbb 2026-12-02 limit message wording\n  y' })], 'provision limit message wording', COMMITS_WEIGHT);
    expect(two).toHaveLength(1); expect(two[0]!.text).toContain('limit message wording'); expect(two[0]!.text).not.toContain('aaaaaaaaaa');   // the block that covers >= 55% alone wins
    expect(rescoreCommits([chit({ text: '## aaaaaaaaaa 2026-12-01 provision\n  x\n\n## bbbbbbbbbb 2026-12-02 limit\n  y' })], 'provision limit', COMMITS_WEIGHT)).toEqual([]);   // 100% over both blocks together, 50% in each alone
  });
  it('the cite is `commit <hash> <date>` for one commit block, plain `commit` otherwise; the passage drops the heading marker', () => {
    expect(commitLabel(BLOCK_A)).toBe('commit 0a1b2c3d4e 2026-12-04');
    expect(commitLabel(`---\nname: commits-2026-W49\n---\n# commits 2026-W49\n\n${BLOCK_A}`)).toBe('commit 0a1b2c3d4e 2026-12-04');
    expect(commitLabel(`${BLOCK_B}\n\n${BLOCK_A}`)).toBe('commit'); expect(commitLabel('  continuation of a body\nfiles: a.ts')).toBe('commit'); expect(commitLabel('')).toBe('commit');
    expect(commitPassage(BLOCK_A).startsWith('fix(session): provision returns')).toBe(true);
    const ctx = formatRecallContext([chit({ text: BLOCK_A, start: 14, end: 17, score: 0.74 })], 'why does provision return 429 instead of the limit message')!;
    expect(ctx).toContain('- [commit 0a1b2c3d4e 2026-12-04] /c/2026-W49.md:14-17 (score 0.74)');
    expect(ctx).toContain('> fix(session): provision returns the limit message'); expect(ctx).not.toContain('## 0a1b2c3d4e'); expect(ctx).not.toContain('(history lines');
    expect(formatRecallContext([chit({ text: `${BLOCK_B}\n\n${BLOCK_A}` })], 'x')!).toContain('- [commit] /c/2026-W49.md:10-20');
  });
  it('commits are a raw record, not curated: no isolated-top rescue for them, and they do not break a curated hit\'s isolation', () => {
    expect(passInjectionFloor([chit({ score: 0.7 })], 0.65)).toHaveLength(1); expect(passInjectionFloor([chit({ score: 0.64 })], 0.65)).toEqual([]);
    const m = hit({ abs: '/a.md', file: '/a.md', score: 0.7 }); const lone = passInjectionFloor([chit({ score: 0.8 }), m, hit({ abs: '/b.md', file: '/b.md', score: 0.2 })], 0.85);
    expect(lone.map((x) => x.abs)).toEqual(['/a.md']);                                                             // 0.8 < 0.85 floor and it is not curated; the curated #1 is isolated
    expect(recallWeight('commits', '/c/2026-W49.md')).toBe(1);
  });
  it('commits share the single raw slot with history and always read after curated memory', () => {
    const mem = (n: string, score: number) => hit({ abs: `/${n}.md`, file: `/${n}.md`, score });
    const hist = hit({ label: 'history', abs: '/h.md', file: '/h.md', score: 0.9 });
    const out = new RecallSession(6, 0.65).choose([hist, chit({ abs: '/c1.md', file: '/c1.md', score: 0.8 }), chit({ abs: '/c2.md', file: '/c2.md', score: 0.79 }), mem('a', 0.78), mem('b', 0.7)]);
    expect(out.map((x) => x.label)).toEqual(['memory', 'memory', 'history']);                                       // one raw slot: the best raw hit
    const c = new RecallSession(6, 0.65).choose([chit({ abs: '/c1.md', file: '/c1.md', score: 0.8 }), chit({ abs: '/c2.md', file: '/c2.md', score: 0.79 }), mem('a', 0.78)]);
    expect(c.map((x) => x.label)).toEqual(['memory', 'commits']);
  });
  it('the per-prompt event mix counts commits', () => {
    expect(recallInjectedDetail([hit({}), chit()], 100, 'sgrep', undefined, 5).mix).toEqual({ memory: 1, commits: 1 });
  });
  it('end to end with a fake sgrep: a commits corpus hit is rescored, narrowed and cited; the lexical fallback never ranks commits', async () => {
    mkRepo(); weekDoc('01', '2026-W49.md'); _resetCommitsCacheForTests();
    const dir = path.join(docsRoot(), '01'); const file = path.join(dir, '2026-W49.md');
    const row = JSON.stringify([{ path: '2026-W49.md', start: 10, end: 20, content: `${BLOCK_B}\n\n${BLOCK_A}`, scores: { semantic: 0.5, bm25: 8 } }]);
    const bin = path.join(home, 'commits-sgrep'); write(bin, `#!/bin/sh\nprintf '%s\\n' '${row}'\n`); fs.chmodSync(bin, 0o755);
    const corpora = discoverCorpora(env(), proj()).filter((c) => c.label === 'commits'); expect(corpora).toHaveLength(1);
    const q = 'why does /session/provision return 429 instead of the limit message';
    const r = await recallQueryDetailed(q, { env: env(), corpora, sgrep: bin, warmWaitMs: 0 });
    expect(r.mode).toBe('sgrep'); expect(r.hits).toHaveLength(1); expect(r.hits[0]!.label).toBe('commits'); expect(r.hits[0]!.abs).toBe(file);
    const text = formatRecallContext(r.hits, q)!; expect(text).toContain('[commit 0a1b2c3d4e 2026-12-04]');
    const hang = path.join(home, 'hang-commits'); write(hang, '#!/bin/sh\nexec sleep 3\n'); fs.chmodSync(hang, 0o755);
    expect((await recallQueryDetailed(q, { env: env(), corpora, sgrep: hang, warmWaitMs: 0, budgetMs: 300 })).hits).toEqual([]);   // lexical only: raw records are never ranked that way
    expect((await recallQueryDetailed(q, { env: env(), corpora, sgrep: null })).hits).toEqual([]);
  });
});
