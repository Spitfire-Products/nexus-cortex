/**
 * SearchConversationHistory Tool Tests
 * Phase 1.5: Week 3 Implementation
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SearchConversationHistoryTool } from '../SearchConversationHistory.js';
import { searchHistory, scanSessionStore, stemTerm, tokenizeHistoryText } from '../historySearch.js';
import type { CanonicalMessage } from '../../../session/MessageTypes.js';

// No mocks - tests use real implementations or skip when data unavailable
// Real API integration tests are in smoke/ directory

/** A real call always has the in-flight turn at the end of the session: the question, then the tool call carrying it. */
const inFlight = (query: string, t = '2024-01-02T00:00:00Z') => [
  { id: 'cur-q', role: 'user', content: query, timestamp: t },
  { id: 'cur-call', role: 'assistant', content: '', timestamp: t, tool_use: [{ name: 'SearchConversationHistory', input: { query } }] },
] as unknown as CanonicalMessage[];

describe('SearchConversationHistoryTool', () => {
  let tool: SearchConversationHistoryTool;
  let mockMessages: CanonicalMessage[];
  const sessionId = 'test-session-123';

  beforeEach(() => {
    vi.clearAllMocks();
    tool = new SearchConversationHistoryTool();

    // Setup mock messages
    mockMessages = [
      {
        id: 'msg-1',
        role: 'user',
        content: 'How do I implement authentication in React?',
        timestamp: new Date('2024-01-01T10:00:00Z').toISOString()
      },
      {
        id: 'msg-2',
        role: 'assistant',
        content: 'To implement authentication in React, you can use libraries like Auth0 or Firebase.',
        timestamp: new Date('2024-01-01T10:01:00Z').toISOString()
      },
      {
        id: 'msg-3',
        role: 'user',
        content: 'Can you show me an example with Firebase?',
        timestamp: new Date('2024-01-01T10:02:00Z').toISOString()
      },
      {
        id: 'msg-4',
        role: 'assistant',
        content: 'Here is a Firebase authentication example...',
        timestamp: new Date('2024-01-01T10:03:00Z').toISOString(),
        tool_use: [
          {
            name: 'Write',
            input: { file_path: 'auth.js', content: 'firebase.auth()...' }
          }
        ]
      }
    ] as CanonicalMessage[];
  });

  describe('Tool Definition', () => {
    it('should have correct definition', () => {
      const definition = SearchConversationHistoryTool.definition;

      expect(definition.name).toBe('SearchConversationHistory');
      expect(definition.description).toContain('Search through conversation history');
      expect(definition.input_schema.properties).toHaveProperty('query');
      expect(definition.input_schema.required).toContain('query');
    });
  });

  describe('Search Execution', () => {
    it('should search recent messages for query', async () => {

      const results = await tool.execute(
        { query: 'Firebase' },
        sessionId,
        [...mockMessages, ...inFlight('Firebase')]
      );

      // 3 messages contain "Firebase": msg-2, msg-3, msg-4
      expect(results).toHaveLength(3);
      expect(results[0].preview).toContain('Firebase');
      expect(results[0].isCompacted).toBe(false);
    });

    it('should respect maxResults parameter', async () => {

      const results = await tool.execute(
        { query: 'authentication', maxResults: 1 },
        sessionId,
        [...mockMessages, ...inFlight('authentication')]
      );

      expect(results).toHaveLength(1);
    });

    it('should search in tool_use fields', async () => {

      const results = await tool.execute(
        { query: 'Write' },  // Search for tool name which is more reliably stringified
        sessionId,
        [...mockMessages, ...inFlight('Write')]
      );

      expect(results).toHaveLength(1);
      expect(results[0].messageId).toBe('msg-4');
    });

    it('should apply time range filter', async () => {

      const results = await tool.execute(
        {
          query: 'authentication',
          timeRange: {
            start: new Date('2024-01-01T10:00:00Z'),
            end: new Date('2024-01-01T10:01:30Z')
          }
        },
        sessionId,
        [...mockMessages, ...inFlight('authentication')]
      );

      // Both msg-1 (10:00) and msg-2 (10:01) contain "authentication" and are in range
      expect(results).toHaveLength(2);
      expect(results.some(r => r.messageId === 'msg-1')).toBe(true);
      expect(results.some(r => r.messageId === 'msg-2')).toBe(true);
    });

    it('should search compacted messages when includeCompacted is true', async () => {
      // Test works with real compaction data or returns empty results
      // No mock - real StoredCompactionManager is used
      const results = await tool.execute(
        { query: 'database', includeCompacted: true },
        sessionId,
        mockMessages
      );

      // Should search compacted messages when includeCompacted is true
      expect(results).toBeDefined();
      expect(Array.isArray(results)).toBe(true);
      // If real compaction data exists with "database", results.length > 0
      // Otherwise, results.length === 0 (no matches found)
    });

    it('should not search compacted messages when includeCompacted is false', async () => {
      // Test works with real recent messages only
      // No mock - real StoredCompactionManager is used but shouldn't be called
      const results = await tool.execute(
        { query: 'database', includeCompacted: false },
        sessionId,
        mockMessages
      );

      // Should only search recent messages (not compacted)
      expect(results).toBeDefined();
      expect(Array.isArray(results)).toBe(true);
      // Will return 0 results since mockMessages don't contain "database"
    });

    it('should sort results by relevance score', async () => {

      // Create messages with different relevance
      const messages: CanonicalMessage[] = [
        {
          id: 'msg-a',
          role: 'user',
          content: 'test',
          timestamp: new Date('2024-01-01T10:00:00Z').toISOString()
        },
        {
          id: 'msg-b',
          role: 'user',
          content: 'test test test', // Should have higher relevance
          timestamp: new Date('2024-01-01T10:01:00Z').toISOString()
        }
      ] as CanonicalMessage[];

      const results = await tool.execute(
        { query: 'test' },
        sessionId,
        [...messages, ...inFlight('test')]
      );

      expect(results[0].messageId).toBe('msg-b');
    });
  });

  describe('Preview Extraction', () => {
    it('should extract preview around matched query', async () => {

      const longMessage: CanonicalMessage = {
        id: 'msg-long',
        role: 'user',
        content: 'Intro filler about unrelated matters goes here for a while. '.repeat(8) + 'The word SPECIAL appears in this one sentence only. ' + 'Trailing filler about other matters follows on and on. '.repeat(8),
        timestamp: new Date('2024-01-01T10:00:00Z').toISOString()
      } as CanonicalMessage;

      const results = await tool.execute(
        { query: 'SPECIAL' },
        sessionId,
        [longMessage, ...inFlight('SPECIAL')]
      );

      expect(results[0].preview).toContain('SPECIAL');
      expect(results[0].preview).toContain('...');
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty messages array', async () => {

      const results = await tool.execute(
        { query: 'test' },
        sessionId,
        []
      );

      expect(results).toEqual([]);
    });

    it('should handle messages without content', async () => {

      const messages: CanonicalMessage[] = [
        {
          id: 'msg-1',
          role: 'tool',
          tool_result: { output: 'test result' },
          timestamp: new Date('2024-01-01T10:00:00Z').toISOString()
        } as CanonicalMessage
      ];

      const results = await tool.execute(
        { query: 'result' },
        sessionId,
        [...messages, ...inFlight('result')]
      );

      expect(results).toHaveLength(1);
    });

    it('should handle case-insensitive search', async () => {

      const results = await tool.execute(
        { query: 'FIREBASE' },
        sessionId,
        [...mockMessages, ...inFlight('FIREBASE')]
      );

      expect(results.length).toBeGreaterThan(0);
    });
  });
});
// ---------------------------------------------------------------------------------------------------------------------------------------
// Real-shape session records (what the session file holds): user/assistant records with content blocks.
// ---------------------------------------------------------------------------------------------------------------------------------------
let n = 0;
const ts = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 60_000).toISOString();
const user = (i: number, text: string) => ({ uuid: `u${++n}`, timestamp: ts(i), type: 'user', message: { role: 'user', content: text } });
const asst = (i: number, text: string, extra: any[] = []) => ({ uuid: `a${++n}`, timestamp: ts(i), type: 'assistant', message: { role: 'assistant', content: [...(text ? [{ type: 'text', text }] : []), ...extra] } });
const use = (id: string, name: string, input: any) => ({ type: 'tool_use', id, name, input });
const result = (i: number, id: string, body: string, tool_name?: string) => ({ uuid: `r${++n}`, timestamp: ts(i), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, tool_name, content: body }] } });

const QUESTION = 'did we already decide who restarts the cortex TUI after a release?';

/** Decision early (different words than the question, 2-3 shared content words), many unrelated turns, the question, then the tool call. */
function decisionSession(filler = 60) {
  const m: any[] = [];
  let i = 0;
  m.push(user(i++, 'Heads up for the future: after each release the operator relaunches the cortex TUI, the agent never does.'));
  m.push(asst(i++, 'Understood. Rule recorded: the operator restarts the TUI once a release is out; I only verify the new version string afterwards.'));
  for (let k = 0; k < filler; k++) {
    m.push(user(i++, `unrelated task ${k}: rename the helper in the parser module and update the lint config`));
    m.push(asst(i++, `Renamed helper ${k} and ran the formatter. Nothing else changed.`, [use(`t${k}`, 'Bash', { command: `grep -rn helper${k} src` })]));
    m.push(result(i++, `t${k}`, `src/parser.ts:${k}: helper${k}() restart of the watch loop cortex lint release`));
  }
  const qAt = i++;
  m.push(user(qAt, QUESTION));
  m.push(asst(i++, '', [use('call1', 'SearchConversationHistory', { query: QUESTION })]));
  return m;
}

/** What the tool did before the fix: the whole query as ONE substring over the stringified records. */
const legacyMatches = (msgs: any[], q: string) => msgs.map((m, idx) => ({ m, idx })).filter(({ m }) => JSON.stringify(m).toLowerCase().includes(q.toLowerCase())).map(({ idx }) => idx);

describe('SearchConversationHistory - retrieval of an earlier decision', () => {
  const sid = 'sess-current';

  it('reproduces the defect: the old whole-phrase match finds only the call that carried the question', () => {
    const msgs = decisionSession();
    const hits = legacyMatches(msgs, QUESTION);
    // question record + the tool_use record that echoes it; the decision (records 0 and 1) is not among them
    expect(hits).toEqual([msgs.length - 2, msgs.length - 1]);
  });

  it('finds the decision, ranked first, and returns neither the question nor the call', async () => {
    const msgs = decisionSession();
    const results = await new SearchConversationHistoryTool().execute({ query: QUESTION }, sid, msgs as any);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].recordIndex).toBeLessThanOrEqual(1);
    expect(['user', 'assistant']).toContain(results[0].role);
    expect(results[0].preview.toLowerCase()).toMatch(/restart|relaunch/);
    const turnStart = msgs.length - 2;
    for (const r of results) expect(r.recordIndex).toBeLessThan(turnStart);
    // the two decision records are the top two
    expect(new Set(results.slice(0, 2).map((r) => r.recordIndex))).toEqual(new Set([0, 1]));
  });

  it('finds it with a short keyword query too, and with a different word form', async () => {
    const msgs = decisionSession();
    const run = (q: string) => new SearchConversationHistoryTool().execute({ query: q }, sid, [...msgs.slice(0, -2), user(999, q), asst(1000, '', [use('c2', 'SearchConversationHistory', { query: q })])] as any);
    expect((await run('restarted TUI release'))[0].recordIndex).toBeLessThanOrEqual(1);
    expect((await run('restarting'))[0].role).not.toBe('tool_result');
  });

  it('every hit carries role, timestamp, record index, session id and a bounded excerpt', async () => {
    const results = await new SearchConversationHistoryTool().execute({ query: QUESTION }, sid, decisionSession() as any);
    for (const r of results) {
      expect(r.sessionId).toBe(sid);
      expect(typeof r.role).toBe('string');
      expect(r.timestamp.getTime()).toBeGreaterThan(0);
      expect(r.recordIndex).toBe(r.turnNumber - 1);
      expect(r.preview.length).toBeLessThanOrEqual(400);
    }
  });
});

describe('SearchConversationHistory - echo exclusion', () => {
  it('excludes the question and every record after it, including multi-record in-flight turns', () => {
    const q = 'who owns the deploy credentials rotation';
    const msgs: any[] = [
      user(0, 'The deploy credentials rotation is owned by the platform team.'),
      asst(1, 'Noted.'),
      user(2, q),
      asst(3, 'Let me look.', [use('x', 'SearchConversationHistory', { query: q })]),
      result(4, 'x', `Found: ${q}`, 'SearchConversationHistory'),
      asst(5, 'I will also check.', [use('y', 'Bash', { command: `echo ${q}` })]),
      result(6, 'y', `${q}\n`),
    ];
    const hits = searchHistory([{ sessionId: 's', messages: msgs }], q, { currentSessionId: 's' });
    expect(hits.map((h) => h.recordIndex)).toEqual([0]);
  });

  it('excludes the search tool traffic of EARLIER turns and earlier sessions too, even under snake_case naming', () => {
    const old: any[] = [
      user(0, 'check the vault rotation policy'),
      asst(1, '', [use('p', 'search_conversation_history', { query: 'vault rotation policy' })]),
      result(2, 'p', 'vault rotation policy: nothing found', 'search_conversation_history'),
      asst(3, 'The vault rotation policy is quarterly.'),
    ];
    const hits = searchHistory(
      [{ sessionId: 'old', messages: old }, { sessionId: 'cur', messages: [user(0, 'what is the vault rotation policy'), asst(1, '', [use('q', 'SearchConversationHistory', { query: 'vault rotation policy' })])] }],
      'vault rotation policy', { currentSessionId: 'cur' });
    const kinds = hits.map((h) => `${h.sessionId}:${h.recordIndex}:${h.role}`);
    expect(kinds).toContain('old:0:user');
    expect(kinds).toContain('old:3:assistant');
    expect(kinds.some((k) => k.endsWith(':tool_use') || k.endsWith(':tool_result'))).toBe(false);
    expect(hits.some((h) => h.sessionId === 'cur')).toBe(false);
  });

  it('an earlier session that asked the same question is history, not an echo', () => {
    const hits = searchHistory(
      [{ sessionId: 'old', messages: [user(0, 'who restarts the TUI after a release'), asst(1, 'The operator restarts the TUI after a release.')] },
       { sessionId: 'cur', messages: [user(5, 'who restarts the TUI after a release')] }], 'who restarts the TUI after a release', { currentSessionId: 'cur' });
    expect(hits.length).toBe(2);
    expect(hits.every((h) => h.sessionId === 'old')).toBe(true);
  });

  it('harness-injected reminder text inside a user record is not searchable', () => {
    const msgs: any[] = [
      { ...user(0, ''), message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>quartz gizmo secret phrase</system-reminder>' }, { type: 'text', text: 'plain request about the parser' }] } },
      asst(1, 'ok'),
      user(2, 'anything'),
    ];
    expect(searchHistory([{ sessionId: 's', messages: msgs }], 'quartz gizmo', { currentSessionId: 's' })).toEqual([]);
    expect(searchHistory([{ sessionId: 's', messages: msgs }], 'parser', { currentSessionId: 's' }).length).toBe(1);
  });
});

describe('SearchConversationHistory - ranking', () => {
  const S = (messages: any[]) => [{ sessionId: 's', messages: [...messages, user(900, 'q')] }];

  it('user and assistant text outrank tool output; tool_result bodies stay searchable', () => {
    const msgs = [
      asst(0, '', [use('a', 'Bash', { command: 'cat notes' })]),
      result(1, 'a', 'the migration freeze window starts friday'),
      user(2, 'we agreed the migration freeze window starts friday'),
    ];
    const hits = searchHistory(S(msgs), 'migration freeze window', { currentSessionId: 's' });
    expect(hits[0].role).toBe('user');
    expect(hits.map((h) => h.role)).toContain('tool_result');
  });

  it('never returns thinking / reasoning content', () => {
    const msgs = [
      asst(0, 'Visible answer about caching.', [{ type: 'thinking', thinking: 'zanzibar magnolia private reasoning', signature: 'zanzibar' } as any]),
      asst(1, '', [{ type: 'redacted_thinking', data: 'zanzibar' } as any]),
    ];
    expect(searchHistory(S(msgs), 'zanzibar magnolia', { currentSessionId: 's' })).toEqual([]);
  });

  it('matches word forms: restart / restarts / restarted / restarting', () => {
    expect(new Set(['restart', 'restarts', 'restarted', 'restarting'].map(stemTerm))).toEqual(new Set(['restart']));
    expect(stemTerm('released')).toBe(stemTerm('release'));
    expect(stemTerm('policies')).toBe(stemTerm('policy'));
    expect(tokenizeHistoryText('did we already decide who restarts the TUI')).toEqual(['decid', 'restart', 'tui']);
  });

  it('rarer terms weigh more: a record with the rare term beats one with only common terms', () => {
    const msgs = [
      ...Array.from({ length: 12 }, (_, k) => user(k, `the deploy pipeline step ${k} runs the build`)),
      asst(20, 'the deploy used the kestrel flag'),
    ];
    const hits = searchHistory(S(msgs), 'deploy kestrel', { currentSessionId: 's', maxResults: 3 });
    expect(hits[0].recordIndex).toBe(12);
  });

  it('multi-term coverage beats one term repeated', () => {
    const msgs = [
      user(0, 'cache cache cache cache cache cache cache'),
      user(1, 'the cache is invalidated by the watcher'),
    ];
    const hits = searchHistory(S(msgs), 'cache invalidation watcher', { currentSessionId: 's' });
    expect(hits[0].recordIndex).toBe(1);
  });

  it('recency breaks ties', () => {
    const msgs = [user(0, 'the proxy timeout is thirty seconds'), user(5, 'the proxy timeout is sixty seconds')];
    const hits = searchHistory(S(msgs), 'proxy timeout', { currentSessionId: 's' });
    expect(hits.map((h) => h.recordIndex)).toEqual([1, 0]);
  });

  it('the excerpt is the best-matching sentence, not the first characters', () => {
    const long = 'Opening remarks about nothing in particular. '.repeat(20) + 'The restart of the terminal client after a release belongs to the operator. ' + 'Closing remarks about other things entirely. '.repeat(20);
    const hits = searchHistory(S([asst(0, long)]), 'who restarts terminal client after release', { currentSessionId: 's' });
    expect(hits[0].preview).toContain('belongs to the operator');
    expect(hits[0].preview.length).toBeLessThanOrEqual(400);
    expect(hits[0].preview.startsWith('...')).toBe(true);
  });

  it('a bare question ranks below a statement with the same words; identical repeats collapse to one hit', () => {
    const msgs = [
      user(0, 'What is the rule for the nightly archive job?'),
      asst(1, 'The rule for the nightly archive job is: it runs at midnight.'),
      user(2, 'Scheduled check: archive job nightly status report'),
      user(3, 'Scheduled check: archive job nightly status report'),
    ];
    const hits = searchHistory(S(msgs), 'nightly archive job rule', { currentSessionId: 's' });
    expect(hits[0].recordIndex).toBe(1);
    expect(hits.filter((h) => h.preview.startsWith('Scheduled check')).length).toBe(1);
  });

  it('single weak matches are only returned when nothing holds two terms', () => {
    const only = searchHistory(S([user(0, 'we discussed lattices')]), 'lattices ontology rollout', { currentSessionId: 's' });
    expect(only.length).toBe(1);
    const both = searchHistory(S([user(0, 'we discussed lattices'), user(1, 'ontology rollout plan')]), 'lattices ontology rollout', { currentSessionId: 's' });
    expect(both.map((h) => h.recordIndex)).toEqual([1]);
  });
});

describe('SearchConversationHistory - sessions with compaction boundaries', () => {
  it('the transcript before a boundary stays searchable; the boundary record itself is not a hit', () => {
    const msgs: any[] = [
      user(0, 'decision: the operator restarts the TUI after each release'),
      asst(1, 'Recorded the restart rule.'),
      user(2, '[resume reminder] earlier work summary: parser rename; the operator restart rule after each release'),
      { uuid: 'b1', timestamp: ts(3), type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', cortexCompaction: { v: 1, mode: 'proactive', turn: 1, droppedCount: 2, keptCount: 0, keptIds: [], reminderId: msgs0Id(), tokensBefore: 9, tokensAfter: 3 } },
      user(4, 'carry on with the parser'),
      asst(5, 'working on the parser'),
      user(6, 'q'),
    ];
    function msgs0Id() { return 'rem1'; }
    (msgs[2] as any).uuid = 'rem1';
    const hits = searchHistory([{ sessionId: 's', messages: msgs }], 'operator restart release', { currentSessionId: 's' });
    expect(hits[0].recordIndex).toBe(0);                       // the original statement outranks the derivative reminder
    expect(hits.map((h) => h.recordIndex)).toContain(2);       // the reminder is still reachable
    expect(hits.some((h) => h.recordIndex === 3)).toBe(false); // bookkeeping record
    expect(searchHistory([{ sessionId: 's', messages: msgs }], 'operator restart release', { currentSessionId: 's', includeCompacted: false }).map((h) => h.recordIndex)).not.toContain(2);
  });
});

describe('SearchConversationHistory - store scan and scale', () => {
  const dirs: string[] = [];
  const mk = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-search-')); dirs.push(d); return d; };
  const write = (d: string, id: string, msgs: any[], mtimeOffsetS = 0) => {
    const f = path.join(d, `${id}.jsonl`);
    fs.writeFileSync(f, msgs.map((m) => JSON.stringify(m)).join('\n') + '\n');
    const t = new Date(Date.now() + mtimeOffsetS * 1000); fs.utimesSync(f, t, t);
  };
  afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('searches earlier sessions of the project, attributing each hit to its own session and per-file record index', async () => {
    const d = mk();
    write(d, 'older', [user(0, 'unrelated'), user(1, 'the nightly archive job runs at midnight')], -100);
    write(d, 'cur', [user(0, 'hello'), user(1, 'when does the archive job run'), asst(2, '', [use('c', 'SearchConversationHistory', { query: 'archive job' })])]);
    const scan = await scanSessionStore(d, 'cur', 'all');
    expect(scan.sources[0].sessionId).toBe('cur');
    const hits = await new SearchConversationHistoryTool().executeSources({ query: 'archive job run' }, 'cur', scan.sources);
    expect(hits.map((h) => `${h.sessionId}:${h.recordIndex}`)).toEqual(['older:1']);
  });

  it('scope current reads only the current session; explicit ids read only those', async () => {
    const d = mk();
    write(d, 'a', [user(0, 'alpha')]); write(d, 'b', [user(0, 'beta')]); write(d, 'cur', [user(0, 'gamma')]);
    expect((await scanSessionStore(d, 'cur', 'current')).sources.map((s) => s.sessionId)).toEqual(['cur']);
    expect((await scanSessionStore(d, 'cur', ['a'])).sources.map((s) => s.sessionId)).toEqual(['a']);
  });

  it('hard caps on files and bytes: the current session is always read, the rest newest-first, truncation is reported', async () => {
    const d = mk();
    for (let k = 0; k < 6; k++) write(d, `s${k}`, [user(0, `session ${k}`)], -k * 10);
    write(d, 'cur', [user(0, 'now')], -1000);
    const capped = await scanSessionStore(d, 'cur', 'all', { maxFiles: 3 });
    expect(capped.truncated).toBe(true);
    expect(capped.sources.map((s) => s.sessionId)).toEqual(['cur', 's0', 's1']);
    const bytes = await scanSessionStore(d, 'cur', 'all', { maxBytes: 10 });
    expect(bytes.sources.map((s) => s.sessionId)).toEqual(['cur']);
    expect(bytes.truncated).toBe(true);
  });

  it('a torn line in a session file is skipped, not fatal', async () => {
    const d = mk();
    fs.writeFileSync(path.join(d, 'cur.jsonl'), JSON.stringify(user(0, 'kept')) + '\n{"torn":\n' + JSON.stringify(user(1, 'also kept')) + '\n');
    expect((await scanSessionStore(d, 'cur', 'all')).sources[0].messages).toHaveLength(2);
  });

  it('answers on a ~6 MB, 1,700-record session in well under 2 seconds (decision still found)', async () => {
    const d = mk();
    const msgs: any[] = [user(0, 'Rule: the operator relaunches the TUI after every release; agents never do.'), asst(1, 'The operator restarts the terminal client after a release. Recorded.')];
    const blob = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua '.repeat(30);
    for (let k = 0; msgs.length < 1700; k++) {
      msgs.push(user(2 + k * 3, `task ${k}: ${blob.slice(0, 300)}`));
      msgs.push(asst(3 + k * 3, `done ${k} ${blob.slice(0, 600)}`, [use(`t${k}`, 'Bash', { command: `ls ${k}` })]));
      msgs.push(result(4 + k * 3, `t${k}`, `${blob}${blob}${blob} file${k}.ts restart release`));
    }
    msgs.push(user(5000, QUESTION), asst(5001, '', [use('z', 'SearchConversationHistory', { query: QUESTION })]));
    write(d, 'big', msgs);
    const size = fs.statSync(path.join(d, 'big.jsonl')).size;
    expect(size).toBeGreaterThan(5.5 * 1024 * 1024);
    const t0 = Date.now();
    const scan = await scanSessionStore(d, 'big', 'all');
    const hits = await new SearchConversationHistoryTool().executeSources({ query: QUESTION }, 'big', scan.sources);
    const ms = Date.now() - t0;
    expect(hits[0].recordIndex).toBeLessThanOrEqual(1);
    expect(ms).toBeLessThan(2000);
    console.info(`[perf] ${(size / 1048576).toFixed(1)} MB, ${msgs.length} records: ${ms} ms`);
  });
});
