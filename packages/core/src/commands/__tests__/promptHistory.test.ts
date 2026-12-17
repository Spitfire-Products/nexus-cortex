import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  isExitCommand, HISTORY_MAX_ENTRIES, HISTORY_MAX_CHARS, historyFileEnabled, historyFilePath, parseHistory, pushHistory, historyLine, loadPromptHistory, appendPromptHistory, recordPrompt,
  searchPromptHistory, reverseSearchOpen, reverseSearchType, reverseSearchBackspace, reverseSearchOlder, reverseSearchCurrent, reverseSearchLabel, maskPromptForHistory,
} from '../promptHistory.js';

let home = ''; let env: NodeJS.ProcessEnv = {};
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'phist-')); env = { CORTEX_HOME: home }; });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('pushHistory', () => {
  it('adds newest last, drops an adjacent duplicate and blanks, keeps a non-adjacent duplicate', () => {
    let l: string[] = [];
    for (const t of ['a', 'a', '  ', 'b', 'a']) l = pushHistory(l, t);
    expect(l).toEqual(['a', 'b', 'a']);
  });
  it('is cut to the cap, the oldest go', () => {
    let l: string[] = []; for (let i = 0; i < 7; i++) l = pushHistory(l, 'p' + i, 5);
    expect(l).toEqual(['p2', 'p3', 'p4', 'p5', 'p6']);
  });
});

describe('the file', () => {
  it('lives under the cortex home, owner-only, one JSON line per prompt, newest last, loaded back in order', () => {
    expect(historyFilePath(env)).toBe(path.join(home, '.cortex', 'prompt-history.jsonl'));
    expect(appendPromptHistory('first', env, 1)).toBe(true); expect(appendPromptHistory('second', env, 2)).toBe(true);
    const f = historyFilePath(env);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    const lines = fs.readFileSync(f, 'utf8').trim().split('\n'); expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!)).toEqual({ t: 2, text: 'second' });
    expect(loadPromptHistory(env)).toEqual(['first', 'second']);
  });
  it('a file created wider is brought to 0600 on the next write', () => {
    const f = historyFilePath(env); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '', { mode: 0o644 }); fs.chmodSync(f, 0o644);
    appendPromptHistory('x', env); expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });
  it('a prompt over the cap is not written (it stays in the session list); blank is not written', () => {
    expect(historyLine('x'.repeat(HISTORY_MAX_CHARS + 1), 1)).toBeNull();
    expect(historyLine('x'.repeat(HISTORY_MAX_CHARS), 1)).not.toBeNull();
    expect(historyLine('   ', 1)).toBeNull();
    const l = recordPrompt([], 'y'.repeat(HISTORY_MAX_CHARS + 5), env);
    expect(l).toHaveLength(1); expect(fs.existsSync(historyFilePath(env))).toBe(false);
  });
  it('recordPrompt writes once for a new prompt and not at all for an adjacent duplicate', () => {
    let l = recordPrompt([], 'hello', env); l = recordPrompt(l, 'hello', env); l = recordPrompt(l, 'again', env);
    expect(l).toEqual(['hello', 'again']); expect(fs.readFileSync(historyFilePath(env), 'utf8').trim().split('\n')).toHaveLength(2);
  });
  it('CORTEX_TUI_HISTORY=off reads and writes nothing; the in-session list still grows', () => {
    const off = { ...env, CORTEX_TUI_HISTORY: 'off' };
    expect(historyFileEnabled(off)).toBe(false); expect(historyFileEnabled(env)).toBe(true); expect(historyFileEnabled({ ...env, CORTEX_TUI_HISTORY: 'false' })).toBe(false);
    expect(recordPrompt([], 'secret plan', off)).toEqual(['secret plan']); expect(fs.existsSync(historyFilePath(off))).toBe(false);
    appendPromptHistory('x', env); expect(loadPromptHistory(off)).toEqual([]);
  });
  it('torn and foreign lines are skipped; a file over the cap is trimmed on load (newest kept) and rewritten', () => {
    const f = historyFilePath(env); fs.mkdirSync(path.dirname(f), { recursive: true });
    const rows = Array.from({ length: HISTORY_MAX_ENTRIES + 20 }, (_, i) => JSON.stringify({ t: i, text: 'p' + i }));
    fs.writeFileSync(f, ['not json', '{"t":1}', ...rows, '{"t":2,"text":"tor'].join('\n') + '\n', { mode: 0o600 });
    const l = loadPromptHistory(env);
    expect(l).toHaveLength(HISTORY_MAX_ENTRIES); expect(l[0]).toBe('p20'); expect(l[l.length - 1]).toBe('p' + (HISTORY_MAX_ENTRIES + 19));
    expect(parseHistory(fs.readFileSync(f, 'utf8'))).toHaveLength(HISTORY_MAX_ENTRIES); expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });
  it('a missing file or home is an empty history, never an error', () => { expect(loadPromptHistory({ CORTEX_HOME: path.join(home, 'nope') })).toEqual([]); });
  it('a prompt carrying a secret is stored masked (token shapes, an environment secret value, a vault-style header)', () => {
    const e = { ...env, MY_SERVICE_API_KEY: 'zzzz-live-value-123456789' };
    appendPromptHistory('use sk-abcdefghijklmnopqrstuvwxyz0123 and zzzz-live-value-123456789 and Authorization: Bearer abcdefghijklmnopqrstu', e);
    const stored = fs.readFileSync(historyFilePath(e), 'utf8');
    expect(stored).not.toContain('sk-abcdefghij'); expect(stored).not.toContain('zzzz-live-value'); expect(stored).not.toContain('abcdefghijklmnopqrstu');
    expect(stored).toContain('and');
    expect(maskPromptForHistory('plain words only', env)).toBe('plain words only');
  });
});

describe('exit commands', () => {
  it('/exit and /quit are not kept (list or file); other slash commands are', () => {
    expect(isExitCommand('/exit')).toBe(true); expect(isExitCommand(' /QUIT ')).toBe(true); expect(isExitCommand('/exit now')).toBe(false); expect(isExitCommand('/model')).toBe(false);
    let l: string[] = ['a']; l = recordPrompt(l, '/exit', env); l = recordPrompt(l, '/quit', env); l = recordPrompt(l, '/model', env);
    expect(l).toEqual(['a', '/model']); expect(historyLine('/exit', 1)).toBeNull(); expect(pushHistory(['a'], '/exit')).toEqual(['a']);
    expect(fs.readFileSync(historyFilePath(env), 'utf8')).not.toContain('/exit');
  });
});

describe('search', () => {
  const list = ['deploy the site', 'run tests', 'Deploy again', 'fix the bug', 'run tests'];
  it('newest first, case-insensitive substring, each text once; empty query = everything', () => {
    expect(searchPromptHistory(list, 'deploy')).toEqual(['Deploy again', 'deploy the site']);
    expect(searchPromptHistory(list, 'run')).toEqual(['run tests']);
    expect(searchPromptHistory(list, '')).toEqual(['run tests', 'fix the bug', 'Deploy again', 'deploy the site']);
    expect(searchPromptHistory(list, 'zzz')).toEqual([]);
  });
  it('the reducer: typing narrows, Ctrl+R again goes older and stops at the oldest, Backspace widens, the label is the bash form', () => {
    let s = reverseSearchOpen(list, 'half typed');
    expect(reverseSearchCurrent(s)).toBe('run tests'); expect(reverseSearchLabel(s)).toBe("(reverse-i-search)`': run tests");
    s = reverseSearchType(s, 'de'); expect(reverseSearchLabel(s)).toBe("(reverse-i-search)`de': Deploy again");
    s = reverseSearchOlder(s); expect(reverseSearchCurrent(s)).toBe('deploy the site');
    s = reverseSearchOlder(s); expect(reverseSearchCurrent(s)).toBe('deploy the site');
    s = reverseSearchType(s, 'x'); expect(reverseSearchCurrent(s)).toBeNull(); expect(reverseSearchLabel(s)).toBe("(failed reverse-i-search)`dex': ");
    s = reverseSearchBackspace(s); expect(reverseSearchCurrent(s)).toBe('Deploy again'); expect(s.draft).toBe('half typed');
  });
  it('a multi-line match is one row, and a long label is cut with an ellipsis', () => {
    const s = reverseSearchOpen(['line one\nline two'], '');
    expect(reverseSearchLabel(s)).toBe("(reverse-i-search)`': line one ⏎ line two");
    const cut = reverseSearchLabel(reverseSearchOpen(['w'.repeat(200)], ''), 40); expect([...cut]).toHaveLength(40); expect(cut.endsWith('…')).toBe(true);
  });
});
