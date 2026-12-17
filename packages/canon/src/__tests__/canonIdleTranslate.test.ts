/**
 * canonIdle through canonTranslate (2026-12-17): the collapse in the real translator, on local fixture stores (no network).
 * Native bytes are never touched; the canonical line carries ONE canon-idle-span per idle run; a span that grows between syncs rewrites
 * only the open tail part (sealed parts keep their blob); records before the epoch are never collapsed; the switch turns it off;
 * a second harness's format (nexus-cortex identity branch) collapses the same way; incremental == from scratch.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { canonTranslate } from '../canonTranslate.js';
import { orderChunks } from '../canonSegments.js';
import { sidecarFiles } from '../sidecar.js';

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'canon-idle-'));
const git = (cwd: string, args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function fixtureStore(name: string) {
  const root = path.join(tmp, name); const bare = path.join(root, 'remote.git'); const store = path.join(root, 'store'); const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]); execFileSync('git', ['init', '-q', '-b', 'main', store]);
  git(store, ['remote', 'add', 'origin', bare]); git(store, ['config', 'user.email', 't@t']); git(store, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(store, '.gitkeep'), '');
  fs.mkdirSync(path.join(store, 'canon'), { recursive: true });
  fs.writeFileSync(path.join(store, 'canon', 'IDLE_TAGS.json'), JSON.stringify({ tags: ['[nightly-check]', '[warm-ping]', '[quiet-poll]'] }));   // the store-level tag lever (neutral made-up tags) git(store, ['add', '-A']); git(store, ['commit', '-qm', 'seed']); git(store, ['push', '-q', 'origin', 'main']);
  return { store, home };
}
const commit = (store: string) => { git(store, ['add', '-A']); try { git(store, ['commit', '-qm', 'native']); } catch { /* nothing */ } };
const filesOf = (dir: string, base: string) => orderChunks(fs.readdirSync(dir).filter((f) => f === base || f.startsWith(base + '.part-') || f.startsWith(base + '.seg-')).map((f) => path.join(dir, f)));
const cat = (files: string[]) => Buffer.concat(files.map((f) => fs.readFileSync(f)));
const lines = (b: Buffer) => b.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

/** A made-up Claude Code native session builder (one record per line, like the harness writes it). */
function nativeSession(startIso: string, id = 'S1') {
  let n = 0, last: string | null = null; const t0 = Date.parse(startIso); const out: string[] = [];
  const ts = () => new Date(t0 + n * 30_000).toISOString();
  const push = (type: string, extra: any, chain = true) => { n++; const uuid = `${id}-${n}`; out.push(JSON.stringify({ parentUuid: chain ? last : undefined, isSidechain: false, type, ...extra, uuid, timestamp: ts(), sessionId: id })); if (chain) last = uuid; return uuid; };
  const ev = (type: string, extra: any = {}) => { n++; out.push(JSON.stringify({ type, ...extra, timestamp: ts(), sessionId: id })); };
  const api = {
    out, ev,
    human: (t: string) => push('user', { turnOrigin: 'human', message: { role: 'user', content: t } }),
    asst: (blocks: any[]) => push('assistant', { requestId: `req${n}`, message: { role: 'assistant', id: `m${n}`, model: 'claude-x', content: blocks } }),
    result: (tid: string) => push('user', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'out' }] } }),
    idle: (tag: string, cmd = 'bash ~/scripts/job.sh ls', reply = 'Nothing new.') => {
      ev('queue-operation', { operation: 'enqueue', content: tag }); ev('attachment', { attachment: { type: 'hook_additional_context', content: ['x'.repeat(300)] } });
      push('system', { subtype: 'scheduled_task_fire', content: 'Running scheduled task' });
      push('user', { isMeta: true, turnOrigin: 'scheduled', promptSource: 'system', message: { role: 'user', content: `${tag} do the check` } });
      ev('api-request', { params: { model: 'x' } });
      const tid = `tu${n}`; api.asst([{ type: 'tool_use', id: tid, name: 'Bash', input: { command: cmd } }]); api.result(tid);
      api.asst([{ type: 'text', text: reply }]);
      push('system', { subtype: 'stop_hook_summary', content: '' }); push('system', { subtype: 'turn_duration', content: '' });
    },
    blocked: (reason: string) => push('system', { subtype: 'informational', content: `UserPromptSubmit operation blocked by hook:\n${reason}`, promptSubmitEnding: { ending: { kind: 'blocked_by_hook', reason }, promptKept: false } }),
    work: (k: number) => { const tid = `w${n}`; api.human(`do work ${k}`); api.asst([{ type: 'tool_use', id: tid, name: 'Write', input: { file_path: `/x/${k}`, content: 'y'.repeat(900) } }]); api.result(tid); api.asst([{ type: 'text', text: `done ${k}` }]); },
    text: () => out.map((l) => l + '\n').join(''),
  };
  return api;
}
function put(store: string, proj: string, id: string, body: string, harness = 'claude-code') {
  const f = path.join(store, 'native', harness, proj, `${id}.jsonl`); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); commit(store); return f;
}
const FROM = '2026-01-01T00:00:00Z';
const SEAL = 2 * 1024;

describe('translate collapses idle runs (claude-code natives)', () => {
  const { store, home } = fixtureStore('cc');
  const s = nativeSession('2026-12-10T08:00:00Z');
  s.human('start'); for (let i = 0; i < 4; i++) s.work(i);
  for (let i = 0; i < 6; i++) { s.idle('[nightly-check]'); if (i % 2) s.blocked('[quiet-poll] no new mail'); }
  s.idle('[nightly-check]', 'bash scripts/job.sh start ssi-recorder -- python3 rec.py', 'restarted ssi-recorder');       // an effect: kept whole
  for (let i = 0; i < 3; i++) s.idle('[warm-ping]', 'date', 'ok');
  s.human('what happened?');
  const nativeFile = put(store, '-proj', 'S1', s.text());
  const nativeSha = sha(fs.readFileSync(nativeFile));
  const cdir = path.join(store, 'canon', 'claude-code', '-proj');

  it('one span for the first run, the restart exchange kept whole, one span for the warm-ping run; native untouched; chain valid', async () => {
    const r = await canonTranslate({ store, home, sealBytes: SEAL, idleCollapseFrom: FROM });
    expect(r.errors).toEqual([]);
    expect(r.diverged ?? []).toEqual([]);
    const recs = lines(cat(filesOf(cdir, 'S1.jsonl')));
    const spans = recs.filter((x) => x.subtype === 'canon_idle_span');
    expect(spans.length).toBe(2);
    expect(spans[0].idleSpan.counts).toEqual({ 'nightly-check': 6, 'quiet-poll': 3 });
    expect(spans[0].idleSpan.exchanges).toBe(9);
    expect(spans[0].idleSpan.native.file).toBe('native/claude-code/-proj/S1.jsonl');
    expect(spans[1].idleSpan.counts).toEqual({ 'warm-ping': 3 });
    expect(JSON.stringify(recs)).toContain('job.sh start ssi-recorder');
    expect(JSON.stringify(recs)).toContain('restarted ssi-recorder');
    const ids = new Set<string>(); for (const x of recs) { if (x.parentUuid) expect(ids.has(x.parentUuid), `${x.uuid} parent`).toBe(true); ids.add(x.uuid); }
    const ev = sidecarFiles(path.join(cdir, 'S1.jsonl')); const evText = ev.length ? cat(ev).toString('utf8') : '';
    expect(spans[0].idleSpan.eventsCollapsed.n).toBeGreaterThan(12);
    expect((evText.match(/hook_additional_context/g) ?? []).length).toBeLessThanOrEqual(1 + 1);                  // only the restart exchange's attachment (+ at most one boundary leftover) remains
    expect(sha(fs.readFileSync(nativeFile))).toBe(nativeSha);                                                   // the native tier is untouched
  });

  it('the switch: idleCollapse=false gives the old output; CANON_IDLE_COLLAPSE=0 too; collapse saves bytes', async () => {
    const on = cat(filesOf(cdir, 'S1.jsonl')).length + cat(sidecarFiles(path.join(cdir, 'S1.jsonl'))).length;
    const off = fixtureStore('cc-off'); put(off.store, '-proj', 'S1', s.text());
    await canonTranslate({ store: off.store, home: off.home, sealBytes: SEAL, idleCollapse: false });
    const offDir = path.join(off.store, 'canon', 'claude-code', '-proj');
    expect(lines(cat(filesOf(offDir, 'S1.jsonl'))).some((x) => x.subtype === 'canon_idle_span')).toBe(false);
    const offBytes = cat(filesOf(offDir, 'S1.jsonl')).length + cat(sidecarFiles(path.join(offDir, 'S1.jsonl'))).length;
    expect(on).toBeLessThan(offBytes * 0.8);
    const env = fixtureStore('cc-env'); put(env.store, '-proj', 'S1', s.text());
    process.env.CANON_IDLE_COLLAPSE = '0';
    try { await canonTranslate({ store: env.store, home: env.home, sealBytes: SEAL, idleCollapseFrom: FROM }); } finally { delete process.env.CANON_IDLE_COLLAPSE; }
    expect(lines(cat(filesOf(path.join(env.store, 'canon', 'claude-code', '-proj'), 'S1.jsonl'))).some((x) => x.subtype === 'canon_idle_span')).toBe(false);
  });

  it('forward-only: an epoch after every record collapses nothing and equals the switch-off output byte for byte', async () => {
    const a = fixtureStore('cc-late'); put(a.store, '-proj', 'S1', s.text());
    await canonTranslate({ store: a.store, home: a.home, sealBytes: SEAL, idleCollapseFrom: '2027-01-01T00:00:00Z' });
    const b = fixtureStore('cc-off2'); put(b.store, '-proj', 'S1', s.text());
    await canonTranslate({ store: b.store, home: b.home, sealBytes: SEAL, idleCollapse: false });
    const d = (x: string) => path.join(x, 'canon', 'claude-code', '-proj');
    expect(sha(cat(filesOf(d(a.store), 'S1.jsonl')))).toBe(sha(cat(filesOf(d(b.store), 'S1.jsonl'))));
    expect(sha(cat(sidecarFiles(path.join(d(a.store), 'S1.jsonl'))))).toBe(sha(cat(sidecarFiles(path.join(d(b.store), 'S1.jsonl')))));
  });

  it('no epoch given: the first run writes canon/IDLE_COLLAPSE.json (now + margin) and so collapses nothing already stored', async () => {
    const x = fixtureStore('cc-epoch'); put(x.store, '-proj', 'S1', s.text());
    await canonTranslate({ store: x.store, home: x.home, sealBytes: SEAL });
    const ep = JSON.parse(fs.readFileSync(path.join(x.store, 'canon', 'IDLE_COLLAPSE.json'), 'utf8'));
    expect(Date.parse(ep.from)).toBeGreaterThan(Date.now());
    expect(lines(cat(filesOf(path.join(x.store, 'canon', 'claude-code', '-proj'), 'S1.jsonl'))).some((r) => r.subtype === 'canon_idle_span')).toBe(false);
  });
});

describe('a growing span is append-only: only the open tail is rewritten', () => {
  it('12 syncs on a session stored as sealed native parts + a growing tail part: sealed canonical parts keep their blob, the span keeps its uuid while it grows, incremental == from scratch', async () => {
    const { store, home } = fixtureStore('grow');
    const s = nativeSession('2026-12-11T08:00:00Z', 'G1');
    const dir = path.join(store, 'native', 'claude-code', '-proj'); fs.mkdirSync(dir, { recursive: true });
    s.human('start'); let from = 0;   // native layout: every sync closes the previous native part (sealed) and opens a new tail part
    const cdir = path.join(store, 'canon', 'claude-code', '-proj'); const base = 'G1.jsonl';
    const sealed = new Map<string, string>(); let tailUuid = ''; let prevEx = 0; let grew = 0;
    for (let k = 0; k < 12; k++) {
      if (k < 6) s.work(k);                                                          // syncs 0-5: real work closes each idle run (their spans seal); syncs 6-11: ONE run keeps growing
      s.idle('[nightly-check]'); s.idle('[warm-ping]', 'date', 'ok'); if (k % 3 === 0) s.blocked('[warm-ping] skipped (active 3m ago)');
      fs.writeFileSync(path.join(dir, `G1.jsonl.part-${String(k).padStart(4, '0')}`), s.out.slice(from).map((l) => l + '\n').join('')); from = s.out.length;   // this sync's new records = the open tail part
      commit(store);
      const r = await canonTranslate({ store, home, sealBytes: SEAL, idleCollapseFrom: FROM });
      expect(r.diverged ?? []).toEqual([]);
      const files = filesOf(cdir, base);
      const recs = lines(cat(files)); const spans = recs.filter((x) => x.subtype === 'canon_idle_span');
      const last = spans[spans.length - 1]!;
      if (k >= 6) {                                                                   // the growing span: same record id, more exchanges each sync, nothing before it moved
        if (k === 6) tailUuid = last.uuid;
        expect(last.uuid).toBe(tailUuid);
        if (k > 6) { expect(last.idleSpan.exchanges).toBeGreaterThan(prevEx); grew++; }
        prevEx = last.idleSpan.exchanges;
      }
      const now = new Map(files.map((f) => [path.basename(f), sha(fs.readFileSync(f))]));
      for (const [name, h] of sealed) expect(now.get(name), `sealed canonical part ${name} changed at sync ${k}`).toBe(h);
      const names = [...now.keys()]; const open = names[names.length - 1];
      for (const [name, h] of now) if (name !== open && !sealed.has(name)) sealed.set(name, h);
    }
    expect(grew).toBe(5);
    expect(sealed.size).toBeGreaterThan(0);
    const inc = sha(cat(filesOf(cdir, base)));
    const sc = fixtureStore('grow-scratch'); const sdir = path.join(sc.store, 'native', 'claude-code', '-proj'); fs.mkdirSync(sdir, { recursive: true });
    for (const f of fs.readdirSync(dir)) fs.copyFileSync(path.join(dir, f), path.join(sdir, f)); commit(sc.store);
    await canonTranslate({ store: sc.store, home: sc.home, sealBytes: SEAL, idleCollapseFrom: FROM });
    expect(sha(cat(filesOf(path.join(sc.store, 'canon', 'claude-code', '-proj'), base)))).toBe(inc);
  }, 120_000);
});

describe('another harness (nexus-cortex identity branch)', () => {
  it('canonical-format natives: tag-led read-only exchanges collapse, a Write exchange stays', async () => {
    const { store, home } = fixtureStore('cortex');
    let n = 0; const out: string[] = []; const t0 = Date.parse('2026-12-12T00:00:00Z'); let last: string | null = null;
    const rec = (type: string, message: any, extra: any = {}) => { n++; const uuid = `c${n}`; out.push(JSON.stringify({ uuid, parentUuid: last, type, timestamp: new Date(t0 + n * 1000).toISOString(), message, ...extra })); last = uuid; };
    const ex = (tag: string, tool: string, input: any, reply: string) => {
      rec('user', { role: 'user', content: [{ type: 'text', text: `${tag} tick` }] });
      const id = `id${n}`; rec('assistant', { role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input }] });
      rec('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'o' }] }); rec('assistant', { role: 'assistant', content: [{ type: 'text', text: reply }] });
    };
    for (let i = 0; i < 3; i++) ex('[warm-ping]', 'Bash', { command: 'date' }, 'ok');
    ex('[warm-ping]', 'Write', { file_path: '/x', content: 'y' }, 'wrote a file');
    ex('[warm-ping]', 'Bash', { command: 'date' }, 'ok');
    rec('user', { role: 'user', content: 'a human prompt' });
    put(store, 'ws', 'C1', out.map((l) => l + '\n').join(''), 'nexus-cortex');
    const r = await canonTranslate({ store, home, sealBytes: SEAL, idleCollapseFrom: FROM });
    expect(r.errors).toEqual([]);
    const recs = lines(cat(filesOf(path.join(store, 'canon', 'nexus-cortex', 'ws'), 'C1.jsonl')));
    expect(recs.map((x) => (x.subtype === 'canon_idle_span' ? `span${x.idleSpan.exchanges}` : x.type))).toEqual(['span3', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
    expect(recs[0].provenance.harness).toBe('nexus-cortex');
  });
});
