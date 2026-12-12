/**
 * The recall LIBRARY slot (NEXUS_LIBRARIAN=auto, per-prompt recall on): at most one `library` line in the recall block, from the project's own library, in its own
 * slot. Fake sgrep binary for the memory side, an injected `library` callback for the slot (the real search is covered in config/__tests__/projectLibrary.test.ts).
 * DARK IDENTITY: with no `library` callback (lever unset / on / sub-agent) the block, the events and the sgrep spawns are exactly what they were.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { RecallSession, recallForPrompt, recallInjectedDetail, recallSkippedDetail, formatLibraryLine, RECALL_WINDOW_PROMPTS, type RecallLibraryDetail } from '../promptRecall.js';
import type { LibrarySlotHit, LibrarySlotOutcome } from '../../config/projectLibrary.js';

let home: string;
const write = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'librecall-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const PROMPT = 'should I push the workspace git to github now';
function setup(withMemory = true): NodeJS.ProcessEnv {
  if (withMemory) {
    write(path.join(home, '.cortex/memory/feedback-never-push.md'), '---\nname: feedback-never-push\ndescription: Never push the workspace git to GitHub\n---\nbody');
    const bin = path.join(home, '.cortex/bin/sgrep');
    write(bin, `#!/bin/sh\nprintf '%s' '[{"path":"feedback-never-push.md","start":1,"end":6,"content":"Never push","scores":{"semantic":0.7,"bm25":14}}]'\n`); fs.chmodSync(bin, 0o755);
  } else { fs.mkdirSync(path.join(home, '.cortex/memory'), { recursive: true }); const bin = path.join(home, '.cortex/bin/sgrep'); write(bin, '#!/bin/sh\nprintf "[]"\n'); fs.chmodSync(bin, 0o755); }
  return { HOME: home, PATH: '', CORTEX_RECALL: 'true' } as NodeJS.ProcessEnv;
}
const hit = (o: Partial<LibrarySlotHit> = {}): LibrarySlotHit => ({ corpus: 'project', file: 'guide/deploy.md', heading: 'Pushing to GitHub', start: 12, end: 30, passage: 'To publish the workspace run the deploy script; never push the extracted directory by hand.', root: '/proj/docs', ...o });
const slot = (hits: LibrarySlotHit[], extra: Partial<LibrarySlotOutcome> = {}) => { const calls: string[] = []; const fn = async (q: string): Promise<LibrarySlotOutcome> => { calls.push(q); return { hits, ms: 5, asked: true, ...extra }; }; return { fn, calls }; };

describe('the line format', () => {
  it('file › heading : lines, then a quoted excerpt; the root joins the relative file; no score', () => {
    const l = formatLibraryLine(hit(), PROMPT);
    expect(l).toBe('- [library project] /proj/docs/guide/deploy.md › Pushing to GitHub:12-30\n  > "To publish the workspace run the deploy script; never push the extracted directory by hand."');
    expect(l).not.toMatch(/score/);
  });
  it('without a root the relative file stands; a long passage is focused to the same 350-char excerpt budget; no heading, no passage are fine', () => {
    expect(formatLibraryLine(hit({ root: undefined }))).toContain('- [library project] guide/deploy.md ›');
    const long = 'Unrelated text goes here. '.repeat(40) + 'The deploy script publishes the workspace to GitHub safely.';
    const l = formatLibraryLine(hit({ passage: long }), 'deploy script publishes workspace github');
    expect(l.split('\n')[1]!.length).toBeLessThanOrEqual(350 + 8); expect(l).toContain('deploy script publishes');
    expect(formatLibraryLine(hit({ heading: '', passage: '' }))).toBe('- [library project] /proj/docs/guide/deploy.md:12-30');
  });
});

describe('DARK identity: no library callback ⇒ exactly the block recall produced before', () => {
  it('the same corpus, the same prompt: identical text with and without the (absent) slot; events carry no `library` key', async () => {
    const env = setup();
    const a: Array<Record<string, unknown>> = []; const b: Array<Record<string, unknown>> = [];
    const without = await recallForPrompt(PROMPT, 'new', new RecallSession(6, 0.65), { env, onChosen: (h, c, m, w, ms) => { a.push(recallInjectedDetail(h, c, m, w, ms)); } });
    const explicitUndefined = await recallForPrompt(PROMPT, 'new', new RecallSession(6, 0.65), { env, library: undefined, onChosen: (h, c, m, w, ms, lib) => { b.push(recallInjectedDetail(h, c, m, w, ms, lib)); } });
    expect(without).toContain('feedback-never-push.md'); expect(explicitUndefined).toBe(without);
    expect(JSON.stringify(a[0]).replace(/"ms":\d+/, '')).toBe(JSON.stringify(b[0]).replace(/"ms":\d+/, ''));
    expect('library' in a[0]!).toBe(false); expect('library' in b[0]!).toBe(false);
    expect(without).not.toContain('[library');
  });
  it('no hit, no slot: the skip event is unchanged (no `library` key)', async () => {
    const env = setup(false); let d: Record<string, unknown> | undefined;
    expect(await recallForPrompt(PROMPT, 'new', new RecallSession(), { env, onSkipped: (r, x) => { d = recallSkippedDetail(r, x); } })).toBeNull();
    expect(d && 'library' in d).toBe(false);
  });
  it('CORTEX_RECALL off ⇒ null and the slot is never asked (the slot is part of recall, not a second system)', async () => {
    const env = setup(); delete env.CORTEX_RECALL; const s = slot([hit()]);
    expect(await recallForPrompt(PROMPT, 'new', new RecallSession(), { env, library: s.fn })).toBeNull(); expect(s.calls).toEqual([]);
  });
  it('an ineligible prompt (scheduled / too short) never asks the library', async () => {
    const env = setup(); const s = slot([hit()]);
    await recallForPrompt(PROMPT, 'schedule', new RecallSession(), { env, library: s.fn }); await recallForPrompt('ok', 'new', new RecallSession(), { env, library: s.fn });
    expect(s.calls).toEqual([]);
  });
});

describe('the slot', () => {
  it('memory hit + library hit: the memory lines are byte-identical to the memory-only block and the library line is appended in its own slot', async () => {
    const env = setup(); const base = await recallForPrompt(PROMPT, 'new', new RecallSession(6, 0.65), { env });
    const s = slot([hit()]);
    let lib: RecallLibraryDetail | undefined; let chosenN = -1;
    const out = await recallForPrompt(PROMPT, 'new', new RecallSession(6, 0.65), { env, library: s.fn, onChosen: (h, _c, _m, _w, _ms, l) => { chosenN = h.length; lib = l; } });
    expect(out).toBe(`${base}\n${formatLibraryLine(hit(), PROMPT)}`);   // nothing displaced, nothing reworded
    expect(s.calls).toEqual([PROMPT]); expect(chosenN).toBe(1); expect(lib).toMatchObject({ asked: true, shown: true, ms: 5 }); expect(lib!.skipped).toBeUndefined();
  });
  it('library only (no memory hit): a block with the intro and the one library line; it counts as an injection against the cap', async () => {
    const env = setup(false); const session = new RecallSession(1, 0.65);
    const out = await recallForPrompt('how do we deploy the workspace to github safely', 'new', session, { env, library: slot([hit()]).fn });
    expect(out).toMatch(/^RECALL \(automatic/); expect((out!.match(/^- \[/gm) ?? []).length).toBe(1); expect(out).toContain('- [library project]');
    // the cap (max 1 per window) is now used up: the next prompt neither asks nor shows the library
    const s2 = slot([hit({ file: 'other.md' })]); let d: Record<string, unknown> | undefined;
    expect(await recallForPrompt('how do we deploy the workspace to github safely', 'new', session, { env, library: s2.fn, onSkipped: (r, x) => { d = recallSkippedDetail(r, x); } })).toBeNull();
    expect(s2.calls).toEqual([]); expect(d).toMatchObject({ reason: 'cap', library: { asked: false, shown: false, ms: 0, skipped: 'cap' } });
    expect(RECALL_WINDOW_PROMPTS).toBe(40);
  });
  it('repeat suppression: the same file is not shown again for 10 prompts; another file is; after the cooldown it returns', async () => {
    const env = setup(false); const session = new RecallSession(99, 0.65); const q = 'how do we deploy the workspace to github safely';
    const a = hit(); const b = hit({ file: 'guide/other.md' });
    const ask = async (hits: LibrarySlotHit[]) => { let l: RecallLibraryDetail | undefined; const out = await recallForPrompt(q, 'new', session, { env, library: slot(hits).fn, onChosen: (_h, _c, _m, _w, _ms, x) => { l = x; }, onSkipped: (r, x) => { l = x.library; } }); return { out, l }; };
    expect((await ask([a])).out).toContain('deploy.md');
    const rep = await ask([a]); expect(rep.out).toBeNull(); expect(rep.l).toMatchObject({ asked: true, shown: false, skipped: 'repeat' });
    expect((await ask([a, b])).out).toContain('guide/other.md');    // the repeated best hit is skipped, the next one shows
    for (let i = 0; i < 9; i++) await ask([]);                        // prompts pass (no hits)
    expect((await ask([a])).out).toContain('deploy.md');              // cooldown over
  });
  it('the librarian\'s own floors decide: an off-topic prompt (no hits) adds nothing, and says so (no-hits)', async () => {
    const env = setup(false); let d: Record<string, unknown> | undefined;
    expect(await recallForPrompt('what is the capital of australia and its population', 'new', new RecallSession(), { env, library: slot([]).fn, onSkipped: (r, x) => { d = recallSkippedDetail(r, x); } })).toBeNull();
    expect(d).toMatchObject({ reason: 'no-hits', library: { asked: true, shown: false, skipped: 'no-hits' } });
  });
  it('no recall floor is applied to the library hit (its scores are not comparable): it shows even when memory is below the floor', async () => {
    const env = setup(); const bin = path.join(home, '.cortex/bin/sgrep');
    write(bin, `#!/bin/sh\nprintf '%s' '[{"path":"feedback-never-push.md","start":1,"end":6,"content":"Never push","scores":{"semantic":0.3,"bm25":2}}]'\n`); fs.chmodSync(bin, 0o755);   // a weak memory hit: below the floor and not isolated-strong
    const out = await recallForPrompt(PROMPT, 'new', new RecallSession(6, 0.65), { env, library: slot([hit()]).fn });
    expect(out).toContain('- [library project]'); expect(out).not.toContain('feedback-never-push.md');
  });
  it('time box / failure: a slot that reports a timeout or error adds nothing and banks the reason; a slot that THROWS is contained', async () => {
    const env = setup(false); const q = 'how do we deploy the workspace to github safely';
    let d: Record<string, unknown> | undefined;
    expect(await recallForPrompt(q, 'new', new RecallSession(), { env, library: slot([], { skipped: 'timeout' }).fn, onSkipped: (r, x) => { d = recallSkippedDetail(r, x); } })).toBeNull();
    expect(d).toMatchObject({ library: { asked: true, shown: false, skipped: 'timeout' } });
    const boom = async (): Promise<LibrarySlotOutcome> => { throw new Error('boom'); };
    expect(await recallForPrompt(q, 'new', new RecallSession(), { env, library: boom, onSkipped: (r, x) => { d = recallSkippedDetail(r, x); } })).toBeNull();
    expect(d).toMatchObject({ library: { asked: false, shown: false, skipped: 'error' } });
  });
  it('the slot starts beside the memory search, not after it', async () => {
    const env = setup(false); const order: string[] = [];
    const fn = async (): Promise<LibrarySlotOutcome> => { order.push('slot-start'); return { hits: [], ms: 0, asked: true }; };
    await recallForPrompt('how do we deploy the workspace to github safely', 'new', new RecallSession(), { env, library: fn, onSkipped: () => { order.push('skipped'); } });
    expect(order).toEqual(['slot-start', 'skipped']);
  });
});

describe('events carry no path, file name or document text', () => {
  it('the `library` detail is only {asked, shown, ms, skipped?}', async () => {
    const env = setup(); const seen: unknown[] = [];
    await recallForPrompt(PROMPT, 'new', new RecallSession(6, 0.65), { env, library: slot([hit()]).fn, onChosen: (h, c, m, w, ms, l) => { seen.push(recallInjectedDetail(h, c, m, w, ms, l)); } });
    const detail = seen[0] as { library: Record<string, unknown> };
    expect(Object.keys(detail.library).sort()).toEqual(['asked', 'ms', 'shown']);
    const text = JSON.stringify(seen[0]);
    for (const leak of ['deploy.md', 'guide', 'Pushing to GitHub', 'publish the workspace', '/proj/docs']) expect(text).not.toContain(leak);
  });
});
