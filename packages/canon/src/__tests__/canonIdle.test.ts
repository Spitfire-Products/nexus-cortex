/**
 * canonIdle — collapse of idle scheduled turns in the canonical line (2026-12-17). Fixtures are made-up sessions; no store, no network.
 * Covers: an idle run collapsed (records AND sidecar events), a monitor turn that restarted a job kept whole, a mail turn that sent a
 * reply kept whole, a mixed run (blocked notices + warm-ping + quiet poll + monitor), a span across a compaction boundary (events cuts
 * preserved in order), a second harness's format (nexus-cortex, grok, gemini tool names), the epoch / switch, an unsettled exchange at
 * EOF, chain integrity of the output, and prefix stability while a span grows.
 */
import { describe, it, expect } from 'vitest';
import { IdleCollapser, SCHEDULED_TAGS, isReadOnlyShell, isReadOnlyToolUse, resolveIdleOptions, renderSpanText, type IdleOptions } from '../canonIdle.js';

const FROM = Date.parse('2026-11-01T00:00:00Z');
const TAGS = ['[nightly-check]', '[warm-ping]', '[quiet-poll]'];   // neutral made-up tags: the built-in list is empty
const opts = (o: Partial<IdleOptions> = {}): IdleOptions => resolveIdleOptions({ fromMs: FROM, tags: TAGS, ...o }, {} as NodeJS.ProcessEnv);

/** A recorder standing in for the translator's writers: ordered log of ('rec' | 'ev' | 'cut') so interleaving can be asserted. */
function harness(o: Partial<IdleOptions> = {}, harnessName = 'claude-code') {
  const log: { k: 'rec' | 'ev' | 'cut'; v?: any; raw?: string }[] = [];
  const c = new IdleCollapser({
    write: (s) => log.push({ k: 'rec', v: JSON.parse(s), raw: s }), pushEvent: (l) => log.push({ k: 'ev', raw: l }), markCut: () => log.push({ k: 'cut' }),
    harness: harnessName, nativeRel: `native/${harnessName}/p/S.jsonl`, options: opts(o),
  });
  return { c, log, recs: () => log.filter((x) => x.k === 'rec').map((x) => x.v), evs: () => log.filter((x) => x.k === 'ev').length };
}

/** A made-up Claude Code session writer: sequential uuids, a parent chain over canonical records, native line numbers. */
function session(startIso = '2026-12-10T08:00:00Z') {
  let n = 0, line = 0, last: string | null = null; const t0 = Date.parse(startIso);
  const ts = () => new Date(t0 + n * 60_000).toISOString();
  const mk = (type: string, extra: any = {}) => {
    n++; line++;
    const r = { parentUuid: last, isSidechain: false, type, ...extra, uuid: `u${n}`, timestamp: ts(), sessionId: 'S', provenance: { harness: 'claude-code', native: 'native/claude-code/p/S.jsonl', line, ref: 'abc123def456' } };
    last = r.uuid; return JSON.stringify(r) + '\n';
  };
  const ev = (type = 'queue-operation') => { line++; return JSON.stringify({ type, operation: 'enqueue', timestamp: ts() }); };
  return {
    mk, ev, get line() { return line; },
    fire: () => mk('system', { subtype: 'scheduled_task_fire', content: 'Running scheduled task' }),
    sched: (text: string) => mk('user', { isMeta: true, turnOrigin: 'scheduled', promptSource: 'system', message: { role: 'user', content: text } }),
    human: (text: string) => mk('user', { turnOrigin: 'human', message: { role: 'user', content: text } }),
    asst: (blocks: any[]) => mk('assistant', { message: { role: 'assistant', content: blocks } }),
    result: (id: string, content = 'ok') => mk('user', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } }),
    tail: () => [mk('system', { subtype: 'stop_hook_summary', content: '' }), mk('system', { subtype: 'turn_duration', content: '' })],
    blocked: (reason: string) => mk('system', { subtype: 'informational', content: `UserPromptSubmit operation blocked by hook:\n${reason}`, promptSubmitEnding: { ending: { kind: 'blocked_by_hook', reason }, promptKept: false } }),
    boundary: () => mk('system', { subtype: 'compact_boundary', content: 'compacted', compactMetadata: { trigger: 'auto' } }),
    summary: () => mk('user', { isCompactSummary: true, message: { role: 'user', content: 'SUMMARY' } }),
  };
}
const MON = '[nightly-check] Every 20 min while this session is open. (1) CHECK what is in flight ...';
const WARM = '[warm-ping] user idle, warm cache with one word response.';
const MAIL = '[quiet-poll] check agent-home mail';
/** One scheduled exchange; `tools` = [command...] run in order (Bash), `reply` = final text. Events are fed through `events`. */
function exchange(c: IdleCollapser, s: ReturnType<typeof session>, text: string, tools: string[], reply: string, o: { events?: boolean } = { events: true }) {
  if (o.events) { c.event(s.ev()); c.event(s.ev('attachment')); }
  c.record(s.fire()); c.record(s.sched(text));
  if (o.events) c.event(s.ev('api-request'));
  tools.forEach((cmd, i) => { const id = `t${s.line}-${i}`; c.record(s.asst([{ type: 'tool_use', id, name: 'Bash', input: { command: cmd } }])); c.record(s.result(id, 'out')); });
  c.record(s.asst([{ type: 'text', text: reply }]));
  for (const t of s.tail()) c.record(t);
}
const JOBS = 'bash ~/scripts/job.sh ls';
const MAILREAD = 'python3 ~/agent-home/scripts/mail.py read';

describe('tags are configuration, not code', () => {
  it('the built-in list is empty and env / option supply it', () => {
    expect(SCHEDULED_TAGS).toEqual([]);
    expect(resolveIdleOptions({}, {} as NodeJS.ProcessEnv).tags).toEqual([]);
    expect(resolveIdleOptions({}, { CANON_IDLE_TAGS: '[a-tag], [b-tag]' } as unknown as NodeJS.ProcessEnv).tags).toEqual(['[a-tag]', '[b-tag]']);
    expect(resolveIdleOptions({ fileTags: ['[c-tag]'] }, { CANON_IDLE_TAGS: '[c-tag],[d-tag]' } as unknown as NodeJS.ProcessEnv).tags).toEqual(['[c-tag]', '[d-tag]']);
  });
  it('no tags configured: harness-marked turns still collapse (tag key from their text); tag-led plain turns and blocked notices do not', () => {
    const { c, recs } = harness({ tags: [] }); const s = session();
    exchange(c, s, MON, [JOBS], 'ok'); exchange(c, s, MON, [JOBS], 'ok');
    c.record(s.blocked('[quiet-poll] no new mail')); c.record(s.blocked('[quiet-poll] no new mail'));
    c.record(s.human('[nightly-check] typed by a person')); c.finish(s.line);
    expect(recs().filter((r) => r.subtype === 'canon_idle_span').map((r) => r.idleSpan.counts)).toEqual([{ 'nightly-check': 2 }]);
    expect(recs().filter((r) => r.subtype === 'informational').length).toBe(2);
    const plain = harness({ tags: [] }); let n = 0;
    const mk = (type: string, content: any) => JSON.stringify({ uuid: `p${++n}`, parentUuid: n > 1 ? `p${n - 1}` : null, type, timestamp: new Date(Date.parse('2026-12-11T00:00:00Z') + n * 1000).toISOString(), message: { role: type, content }, provenance: { line: n } }) + '\n';
    for (let i = 0; i < 3; i++) { plain.c.record(mk('user', '[nightly-check] tick')); plain.c.record(mk('assistant', [{ type: 'text', text: 'ok' }])); }
    plain.c.finish(n); expect(plain.recs().length).toBe(6);                              // no marker, no configured tag: nothing is scheduled
  });
});

describe('read-only command allow-list', () => {
  const ok = [JOBS, MAILREAD, 'python3 ~/agent-home/scripts/mail.py read --peek', 'date', 'TZ=America/Los_Angeles date +%T', 'vastai show instances', 'timeout 20 vastai show instances',
    'tail -n 20 /tmp/x.log | grep -c DIED', 'ls -la ~/.bench/jobs && df -h /tmp', 'git -C /x status --short', 'cd /home/runner/workspace && bash scripts/job.sh tail ssi-recorder 5',
    'ps -eo pid,args | grep "[n]ode"', 'cat a.json | jq .name', 'echo hi 2>&1', 'date >/dev/null 2>&1', 'sed -n "1,5p" f', 'find . -name "*.log" -mtime -1', 'tmux ls', 'sleep 2; date'];
  const bad = ['bash scripts/job.sh start x -- sleep 9', 'bash scripts/job.sh stop x', 'python3 ~/agent-home/scripts/mail.py send home "hi"', 'echo x > /tmp/f', 'echo x >> f', 'rm -rf /tmp/x',
    'sed -i s/a/b/ f', 'curl https://x', 'git commit -am x', 'git push', 'date &', 'cat <<EOF\nx\nEOF', 'echo $(rm f)', 'echo `rm f`', 'find . -delete', 'find . -exec rm {} ;',
    'tee f', 'kill 1', 'npm install', 'python3 -c "print(1)"', 'for i in 1 2; do date; done', 'awk \'{print > "f"}\'', 'mail.py send x', 'cp a b', 'vastai destroy instance 1', 'tmux kill-server', ''];
  it.each(ok)('allows %s', (c) => expect(isReadOnlyShell(c)).toBe(true));
  it.each(bad)('rejects %j', (c) => expect(isReadOnlyShell(c)).toBe(false));
  it('tool names: read tools yes; write / agent / cron / MCP / background no; other harnesses by concept', () => {
    for (const n of ['Read', 'Grep', 'Glob', 'ToolSearch', 'CronList', 'BashOutput', 'read_file', 'search_file_content', 'list_directory', 'cortex_read']) expect(isReadOnlyToolUse({ name: n, input: {} }), n).toBe(true);
    for (const n of ['Write', 'Edit', 'Agent', 'Task', 'CronCreate', 'CronDelete', 'mcp__x__y', 'WebFetch', 'NotebookEdit', 'TaskCreate', 'write_file', 'replace']) expect(isReadOnlyToolUse({ name: n, input: {} }), n).toBe(false);
    expect(isReadOnlyToolUse({ name: 'Bash', input: { command: 'date', run_in_background: true } })).toBe(false);
    expect(isReadOnlyToolUse({ name: 'run_terminal_command', input: { command: 'df -h' } })).toBe(true);        // grok-build
    expect(isReadOnlyToolUse({ name: 'run_shell_command', input: { command: 'rm x' } })).toBe(false);          // gemini-cli
  });
});

describe('collapse of idle runs', () => {
  it('3 idle monitor exchanges + their events become ONE span; the next human prompt is re-parented to it; times in PT with the zone', () => {
    const { c, log, recs } = harness(); const s = session('2026-12-10T08:07:00Z');
    c.record(s.human('hello'));
    for (let i = 0; i < 3; i++) exchange(c, s, MON, [JOBS, 'date'], 'Nothing new, feed jobs running.');
    c.event(s.ev()); c.record(s.human('what is the status?'));
    c.finish(s.line);
    const out = recs();
    expect(out.map((r) => r.type + ':' + (r.subtype ?? ''))).toEqual(['user:', 'system:canon_idle_span', 'user:']);
    const span = out[1];
    expect(span.kind).toBe('canon-idle-span');
    expect(span.idleSpan.counts).toEqual({ 'nightly-check': 3 });
    expect(span.idleSpan.exchanges).toBe(3);
    expect(span.idleSpan.eventsCollapsed.n).toBe(10);                                  // 3 per exchange + the one queued right before the closing human prompt
    expect(span.idleSpan.recordsCollapsed).toBe(3 * (1 + 1 + 4 + 1 + 2));                   // fire, user, 2x(tool_use+result), reply, 2 tail records
    expect(span.content).toMatch(/^Nothing new between 2026-12-10 \d\d:\d\d:\d\d P[SD]T and 2026-12-10 \d\d:\d\d:\d\d P[SD]T \(America\/Los_Angeles\): 3 "nightly-check" turns\.$/);
    expect(span.idleSpan.firstTs).toMatch(/Z$/);
    expect(span.idleSpan.native.lineStart).toBeLessThan(span.idleSpan.native.lineEnd);
    expect(span.uuid).toBe(`idle-span-${span.idleSpan.firstUuid}`);
    expect(span.provenance.harness).toBe('claude-code');
    expect(log.filter((x) => x.k === 'ev').length).toBe(0);                              // no event of the window survives in the sidecar
    expect(out[2].parentUuid).toBe(span.uuid);                                           // chain integrity: renderer must not lose upstream context
    expect(span.parentUuid).toBe(out[0].uuid);
    // every parentUuid of the output resolves to an earlier output uuid
    const seen = new Set<string>(); for (const r of out) { if (r.parentUuid) expect(seen.has(r.parentUuid)).toBe(true); seen.add(r.uuid); }
  });

  it('a monitor turn that restarted a job is kept whole and breaks the run', () => {
    const { c, recs } = harness(); const s = session();
    exchange(c, s, MON, [JOBS], 'ok'); exchange(c, s, MON, [JOBS], 'ok');
    exchange(c, s, MON, [JOBS, 'bash scripts/job.sh start ssi-recorder -- python3 rec.py'], 'restarted ssi-recorder');
    exchange(c, s, MON, [JOBS], 'ok'); exchange(c, s, MON, [JOBS], 'ok'); exchange(c, s, MON, [JOBS], 'ok');
    c.record(s.human('go')); c.finish(s.line);
    const types = recs().map((r) => (r.subtype === 'canon_idle_span' ? `SPAN${r.idleSpan.exchanges}` : r.subtype === 'scheduled_task_fire' ? 'fire' : r.type));
    expect(types.filter((t) => t.startsWith('SPAN'))).toEqual(['SPAN2', 'SPAN3']);
    const kept = recs().filter((r) => JSON.stringify(r).includes('job.sh start'));
    expect(kept.length).toBe(1);                                                         // the restart exchange is present raw (tool_use) …
    expect(recs().some((r) => r.type === 'assistant' && JSON.stringify(r).includes('restarted ssi-recorder'))).toBe(true);   // … with its reply
    expect(recs().filter((r) => r.subtype === 'scheduled_task_fire').length).toBe(1);    // only the kept exchange keeps its fire marker
  });

  it('a mail turn that SENT a reply is kept whole; a mail turn that only read is idle', () => {
    const { c, recs } = harness(); const s = session();
    exchange(c, s, MAIL, [MAILREAD], 'no new'); exchange(c, s, MAIL, [MAILREAD], 'no new');
    exchange(c, s, MAIL, [MAILREAD, 'python3 ~/agent-home/scripts/mail.py send macbook "READY abc"'], 'replied to macbook');
    c.record(s.human('x')); c.finish(s.line);
    expect(recs().filter((r) => r.subtype === 'canon_idle_span').length).toBe(1);
    expect(JSON.stringify(recs())).toContain('mail.py send macbook');
    expect(recs().find((r) => r.subtype === 'canon_idle_span').idleSpan.counts).toEqual({ 'quiet-poll': 2 });
  });

  it('mixed run: blocked notices + keep-warm + poll + check become one span with per-tag counts and the blocked count', () => {
    const { c, recs } = harness(); const s = session('2026-12-10T10:00:00Z');
    c.record(s.blocked('[quiet-poll] no new mail')); c.record(s.blocked('[warm-ping] skipped (active 7m ago)'));
    exchange(c, s, WARM, [], 'ok'); exchange(c, s, MAIL, [MAILREAD], 'none'); c.record(s.blocked('[nightly-check] nothing new (quiet 20m, heartbeat in 100m)'));
    exchange(c, s, MON, ['date'], 'quiet');
    c.record(s.human('back')); c.finish(s.line);
    const span = recs().find((r) => r.subtype === 'canon_idle_span');
    expect(recs().length).toBe(2);
    expect(span.idleSpan.counts).toEqual({ 'quiet-poll': 2, 'warm-ping': 2, 'nightly-check': 2 });
    expect(span.idleSpan.blockedNotices).toBe(3);
    expect(span.content).toContain('2 "quiet-poll" turns, 2 "warm-ping" turns, 2 "nightly-check" turns');
    expect(span.content).toContain('3 of them were stopped by the gate');
  });

  it('a blocked notice that is not a scheduled tag (another hook) is kept; a single idle exchange is not worth a span', () => {
    const { c, recs } = harness(); const s = session();
    c.record(s.blocked('[hold-claim] reply held')); c.record(s.blocked('[hold-claim] reply held'));
    exchange(c, s, MON, [JOBS], 'ok'); c.record(s.human('x')); c.finish(s.line);
    expect(recs().some((r) => r.subtype === 'canon_idle_span')).toBe(false);
    expect(recs().length).toBe(2 + 7 + 1);                                               // 2 notices + one raw exchange (fire, turn, call, result, reply, 2 tail) + the human prompt
  });

  it('a long reply, a big exchange and a background command each keep the exchange whole', () => {
    type S = ReturnType<typeof session>;
    const odd: ((c: IdleCollapser, s: S) => void)[] = [
      (c, s) => exchange(c, s, MON, [JOBS], 'x'.repeat(700)),
      (c, s) => { c.record(s.fire()); c.record(s.sched(MON)); c.record(s.asst([{ type: 'tool_use', id: 'big', name: 'Bash', input: { command: 'date' } }])); c.record(s.result('big', 'y'.repeat(120_000))); c.record(s.asst([{ type: 'text', text: 'ok' }])); },
      (c, s) => { c.record(s.fire()); c.record(s.sched(MON)); c.record(s.asst([{ type: 'tool_use', id: 'bg', name: 'Bash', input: { command: 'date', run_in_background: true } }])); c.record(s.result('bg')); c.record(s.asst([{ type: 'text', text: 'ok' }])); },
    ];
    for (const oddOne of odd) {
      const { c, recs } = harness(); const s = session();
      exchange(c, s, MON, [JOBS], 'ok'); exchange(c, s, MON, [JOBS], 'ok');           // a span of 2 ...
      oddOne(c, s);                                                                     // ... the odd exchange breaks it and stays raw
      exchange(c, s, MON, [JOBS], 'ok'); exchange(c, s, MON, [JOBS], 'ok'); c.record(s.human('x')); c.finish(s.line);
      const spans = recs().filter((r) => r.subtype === 'canon_idle_span');
      expect(spans.map((x) => x.idleSpan.exchanges)).toEqual([2, 2]);
    }
  });
});

describe('compaction boundary', () => {
  it('spans never cross a boundary; events cuts are kept in order relative to the kept events', () => {
    const { c, log, recs } = harness(); const s = session();
    c.event(s.ev('mode'));                                                            // kept event 1 (before any window)
    exchange(c, s, MON, [JOBS], 'ok'); exchange(c, s, MON, [JOBS], 'ok');
    c.cut(); c.record(s.boundary()); c.record(s.summary());                           // translator: cut(), then the boundary record
    c.event(s.ev('mode'));
    exchange(c, s, MON, [JOBS], 'ok'); exchange(c, s, MON, [JOBS], 'ok'); exchange(c, s, MON, [JOBS], 'ok');
    c.record(s.human('end')); c.finish(s.line);
    const subtypes = recs().map((r) => r.subtype ?? r.type);
    expect(subtypes).toEqual(['canon_idle_span', 'compact_boundary', 'user', 'canon_idle_span', 'user']);
    expect(recs()[0].idleSpan.exchanges).toBe(2); expect(recs()[3].idleSpan.exchanges).toBe(3);
    const seq = log.map((x) => (x.k === 'rec' ? (x.v.subtype === 'canon_idle_span' ? 'SPAN' : x.v.subtype ?? x.v.type) : x.k));
    expect(seq.indexOf('ev')).toBeLessThan(seq.indexOf('SPAN'));                       // event before the window stays before the span
    expect(seq.indexOf('cut')).toBeGreaterThan(seq.indexOf('SPAN'));                   // the cut comes after the span it was read inside …
    expect(seq.indexOf('cut')).toBeLessThan(seq.indexOf('compact_boundary'));          // … and before the boundary: segment 0 = {event 1}, segment 1 = {event 2}
    expect(log.filter((x) => x.k === 'cut').length).toBe(1);
  });
});

describe('second harness formats', () => {
  const plain = (n: number, extra: any) => JSON.stringify({ uuid: `c${n}`, parentUuid: n > 1 ? `c${n - 1}` : null, timestamp: new Date(Date.parse('2026-12-11T00:00:00Z') + n * 1000).toISOString(), provenance: { line: n, ref: 'r' }, ...extra }) + '\n';
  const mkExchange = (c: IdleCollapser, base: number, tool: string, input: any, reply: string, text = '[warm-ping] ping') => {
    c.record(plain(base, { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }));
    c.record(plain(base + 1, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `id${base}`, name: tool, input }] } }));
    c.record(plain(base + 2, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `id${base}`, content: 'x' }] } }));
    c.record(plain(base + 3, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } }));
  };
  it.each([['nexus-cortex', 'Bash', { command: 'date' }, { command: 'rm -rf x' }], ['grok-build', 'run_terminal_command', { command: 'df -h' }, { command: 'git push' }],
    ['gemini-cli', 'run_shell_command', { command: 'ls' }, { command: 'echo x > f' }]])('%s: tag-led read-only exchanges collapse, effectful ones stay (no scheduled_task_fire record needed)', (h, tool, okIn, badIn) => {
    const { c, recs } = harness({}, h);
    mkExchange(c, 1, tool, okIn, 'ok'); mkExchange(c, 5, tool, okIn, 'ok'); mkExchange(c, 9, tool, badIn, 'did it'); mkExchange(c, 13, tool, okIn, 'ok');
    c.finish(16);
    const kinds = recs().map((r) => (r.subtype === 'canon_idle_span' ? `span${r.idleSpan.exchanges}` : r.type));
    expect(kinds).toEqual(['span2', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant']);   // 4th exchange alone stays raw
    expect(recs()[0].provenance.harness).toBe(h);
    expect(recs()[1].parentUuid).toBe(recs()[0].uuid);
  });
  it('a human prompt that merely mentions a tag mid-text is never a scheduled turn', () => {
    const { c, recs } = harness();
    for (let i = 0; i < 4; i++) c.record(plain(i + 1, { type: 'user', message: { role: 'user', content: `please look at the [nightly-check] cron ${i}` } }));
    c.finish(4); expect(recs().length).toBe(4);
  });
});

describe('epoch, switch, EOF and growth', () => {
  it('records before the collapse epoch are never collapsed (forward-only); after it they are', () => {
    const { c, recs } = harness({ fromMs: Date.parse('2026-12-10T09:00:00Z') }); const s = session('2026-12-10T08:00:00Z');   // 1 minute per record
    for (let i = 0; i < 6; i++) exchange(c, s, MON, [JOBS], 'ok', { events: false });    // 8 records each => ~48 min: all before 09:00 except the tail
    for (let i = 0; i < 12; i++) exchange(c, s, MON, [JOBS], 'ok', { events: false });
    c.record(s.human('x')); c.finish(s.line);
    const span = recs().find((r) => r.subtype === 'canon_idle_span');
    expect(Date.parse(span.idleSpan.firstTs)).toBeGreaterThanOrEqual(Date.parse('2026-12-10T09:00:00Z'));
    expect(recs().filter((r) => r.subtype === 'scheduled_task_fire').length).toBeGreaterThan(5);                        // the early ones stay raw
  });
  it('no epoch (Infinity) or enabled:false collapses nothing and passes every line byte-identical', () => {
    for (const o of [{ fromMs: Infinity }, { enabled: false } as Partial<IdleOptions>]) {
      const { c, log } = harness(o); const s = session(); const raws: string[] = [];
      const orig = c.record.bind(c); c.record = (l: string) => { raws.push(l); orig(l); };
      for (let i = 0; i < 3; i++) exchange(c, s, MON, [JOBS], 'ok', { events: false }); c.finish(s.line);
      if (o.enabled === false) continue;                                              // (enabled:false is applied by the translator not constructing a collapser)
      expect(log.filter((x) => x.k === 'rec').map((x) => x.raw)).toEqual(raws);
    }
  });
  it('an exchange still being answered at EOF (open tool call, no reply) is kept raw; a settled one at EOF collapses', () => {
    const open = harness(); const so = session();
    exchange(open.c, so, MON, [JOBS], 'ok'); exchange(open.c, so, MON, [JOBS], 'ok');
    open.c.record(so.fire()); open.c.record(so.sched(MON)); open.c.record(so.asst([{ type: 'tool_use', id: 'late', name: 'Bash', input: { command: JOBS } }]));
    open.c.finish(so.line);
    const k = open.recs().map((r) => (r.subtype === 'canon_idle_span' ? 'span' + r.idleSpan.exchanges : r.subtype ?? r.type));
    expect(k).toEqual(['span2', 'scheduled_task_fire', 'user', 'assistant']);
    const settled = harness(); const ss = session();
    exchange(settled.c, ss, MON, [JOBS], 'ok'); exchange(settled.c, ss, MON, [JOBS], 'ok'); exchange(settled.c, ss, MON, [JOBS], 'ok'); settled.c.finish(ss.line);
    expect(settled.recs().map((r) => r.subtype)).toEqual(['canon_idle_span']);
  });
  it('a span that grows between syncs keeps its uuid and everything before it byte-identical (so only the open tail is rewritten)', () => {
    const run = (extra: number) => {
      const h = harness(); const s = session();
      h.c.record(s.human('start')); h.c.event(s.ev('mode'));
      for (let i = 0; i < 2 + extra; i++) exchange(h.c, s, MON, [JOBS], 'ok');
      h.c.finish(s.line); return h.log;
    };
    const a = run(0), b = run(5);
    const spanA = a.find((x) => x.v?.subtype === 'canon_idle_span')!.v, spanB = b.find((x) => x.v?.subtype === 'canon_idle_span')!.v;
    expect(spanB.uuid).toBe(spanA.uuid);
    expect(spanB.idleSpan.exchanges).toBe(spanA.idleSpan.exchanges + 5);
    const prefix = (l: typeof a) => l.slice(0, l.findIndex((x) => x.v?.subtype === 'canon_idle_span')).map((x) => x.raw);
    expect(prefix(b)).toEqual(prefix(a));                                              // everything before the span is the same bytes in both runs
    expect(prefix(a).length).toBe(1);                                                  // the human prompt; the event queued before the first fire belongs to the window
  });
  it('memory stays bounded: only the first (minRun-1) exchange keeps raw lines; a 500-exchange run collapses into one record', () => {
    const { c, recs } = harness(); const s = session();
    for (let i = 0; i < 500; i++) exchange(c, s, i % 2 ? MON : WARM, [i % 2 ? JOBS : 'date'], 'ok', { events: i % 7 === 0 });
    c.finish(s.line);
    expect(recs().length).toBe(1);
    expect(recs()[0].idleSpan.exchanges).toBe(500);
    expect(recs()[0].idleSpan.counts).toEqual({ 'nightly-check': 250, 'warm-ping': 250 });
  });
  it('span text: singular, PT conversion across DST (PST in Dec, PDT in July)', () => {
    expect(renderSpanText({ firstTs: '2026-12-10T16:00:05.000Z', lastTs: '2026-12-10T17:30:00.000Z', counts: { 'nightly-check': 1, 'quiet-poll': 2 }, blockedNotices: 0 }))
      .toBe('Nothing new between 2026-12-10 08:00:05 PST and 2026-12-10 09:30:00 PST (America/Los_Angeles): 1 "nightly-check" turn, 2 "quiet-poll" turns.');
    expect(renderSpanText({ firstTs: '2026-07-01T07:00:00Z', lastTs: '2026-07-01T07:00:01Z', counts: { 'warm-ping': 3 }, blockedNotices: 1 })).toContain('2026-07-01 00:00:00 PDT');
  });
});
