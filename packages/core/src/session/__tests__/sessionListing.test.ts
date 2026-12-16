import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SESSION_PAGE_SIZE, sessionAge, isScheduledOrigin, displayFolder, promptPreview, firstPromptOfLines, readFirstPrompt,
  buildSessionPage, formatSessionRowLines, sessionPageFooter, loadSessionPage, rowTags, sessionListHeader, sessionModelText, NO_MODEL_TEXT, type SessionListItem,
} from '../sessionListing.js';
import { JSONLHistoryStore } from '../JSONLHistoryStore.js';

const NOW = new Date('2026-12-16T12:00:00Z');
const mk = (i: number, extra: Partial<SessionListItem> = {}): SessionListItem => ({
  sessionId: `${String(i).padStart(8, '0')}-aaaa-bbbb-cccc-dddddddddddd`, lastModified: new Date(NOW.getTime() - i * 3600_000), messageCount: i + 1, fileSize: 2048 * (i + 1), ...extra,
});

describe('rows', () => {
  it('age wording', () => {
    expect(sessionAge(new Date(NOW.getTime() - 20_000), NOW)).toBe('just now');
    expect(sessionAge(new Date(NOW.getTime() - 5 * 60_000), NOW)).toBe('5m ago');
    expect(sessionAge(new Date(NOW.getTime() - 3 * 3600_000), NOW)).toBe('3h ago');
    expect(sessionAge(new Date(NOW.getTime() - 30 * 3600_000), NOW)).toBe('yesterday');
    expect(sessionAge(new Date(NOW.getTime() - 4 * 86400_000), NOW)).toBe('4d ago');
    expect(sessionAge(new Date(NOW.getTime() - 14 * 86400_000), NOW)).toBe('2w ago');
    expect(sessionAge(new Date('2026-01-02T00:00:00Z'), NOW)).toBe('2026-01-02');
  });
  it('the current session is marked, the scheduled one is flagged, an old record has neither folder nor flag', () => {
    const items = [mk(0), mk(1, { meta: { origin: 'schedule', cwd: '/home/x/proj' } }), mk(2, { meta: { origin: 'new' } })];
    const p = buildSessionPage(items, { currentSessionId: items[0]!.sessionId, now: NOW, home: '/home/x' });
    expect(p.rows.map((r) => [r.n, r.current, r.scheduled, r.folder])).toEqual([[1, true, false, undefined], [2, false, true, '~/proj'], [3, false, false, undefined]]);
    expect(rowTags(p.rows[0]!)).toEqual(['this window']);
    expect(rowTags(p.rows[1]!)).toEqual(['scheduled']);
    expect(rowTags({ current: true, scheduled: true })).toEqual(['this window', 'scheduled']);
  });
  it('isScheduledOrigin', () => {
    expect(isScheduledOrigin('schedule')).toBe(true);
    for (const v of ['new', 'resume', '', undefined, null, 3]) expect(isScheduledOrigin(v)).toBe(false);
  });
  it('displayFolder: home becomes ~, a long path is cut from the left', () => {
    expect(displayFolder('/home/x', '/home/x')).toBe('~');
    expect(displayFolder('/home/xy/proj', '/home/x')).toBe('/home/xy/proj');
    expect(displayFolder('/a/' + 'b'.repeat(60), undefined, 20)!.length).toBe(20);
    expect(displayFolder(undefined, '/h')).toBeUndefined();
  });
});

describe('paging', () => {
  const items = Array.from({ length: 45 }, (_, i) => mk(i));
  it('pages of 20: three pages for 45, numbers run across pages', () => {
    expect(SESSION_PAGE_SIZE).toBe(20);
    const p1 = buildSessionPage(items, { now: NOW });
    const p3 = buildSessionPage(items, { now: NOW, page: 3 });
    expect([p1.rows.length, p1.pageCount, p1.total, p1.rows[0]!.n, p1.rows[19]!.n]).toEqual([20, 3, 45, 1, 20]);
    expect([p3.rows.length, p3.rows[0]!.n, p3.rows[4]!.n]).toEqual([5, 41, 45]);
    expect(p1.ids.length).toBe(45);
  });
  it('a page out of range is clamped; a bad page is page 1', () => {
    expect(buildSessionPage(items, { page: 99 }).page).toBe(3);
    expect(buildSessionPage(items, { page: 0 }).page).toBe(1);
    expect(buildSessionPage(items, { page: NaN as any }).page).toBe(1);
    expect(buildSessionPage([], {}).pageCount).toBe(1);
  });
  it('the footer says where you are and how to move', () => {
    expect(sessionPageFooter({ page: 1, pageCount: 3, total: 45 })).toBe('page 1 of 3 (45 sessions)  ·  /continue 2 shows the next');
    expect(sessionPageFooter({ page: 2, pageCount: 3, total: 45 })).toContain('/continue 3 shows the next');
    expect(sessionPageFooter({ page: 2, pageCount: 3, total: 45 })).toContain('/continue 1 shows the previous');
    expect(sessionPageFooter({ page: 1, pageCount: 1, total: 4 })).toBe('page 1 of 1 (4 sessions)');
    expect(sessionPageFooter({ page: 1, pageCount: 1, total: 0 })).toBe('No previous sessions.');
  });
});

describe('row text', () => {
  it('two lines when the record has a folder or a first prompt, one when it has neither', () => {
    const p = buildSessionPage([mk(0, { meta: { cwd: '/w/proj', origin: 'schedule' }, firstPrompt: 'check the mailbox' }), mk(1)], { now: NOW, currentSessionId: mk(0).sessionId });
    const a = formatSessionRowLines(p.rows[0]!);
    expect(a.length).toBe(2);
    expect(a[0]).toContain('[this window, scheduled]');
    expect(a[1]).toContain('/w/proj');
    expect(a[1]).toContain('“check the mailbox”');
    expect(formatSessionRowLines(p.rows[1]!).length).toBe(1);
  });
  it('lines are capped to the width (80 and 120 columns)', () => {
    const p = buildSessionPage([mk(0, { meta: { cwd: '/w/' + 'x'.repeat(100) }, firstPrompt: 'y'.repeat(100) })], { now: NOW });
    for (const w of [78, 118]) for (const l of formatSessionRowLines(p.rows[0]!, w)) expect(l.length).toBeLessThanOrEqual(w);
  });
});

describe('first prompt', () => {
  it('preview drops reminders and notes, flattens space, caps', () => {
    expect(promptPreview('<system-reminder>x</system-reminder>\n  hello   world ')).toBe('hello world');
    expect(promptPreview('<harness-note source="a">n</harness-note> real ask')).toBe('real ask');
    expect(promptPreview('a'.repeat(100), 10)).toBe('aaaaaaaaa…');
    expect(promptPreview('   ')).toBeUndefined();
    expect(promptPreview(5)).toBeUndefined();
  });
  it('the first USER message of the head, string or block content', () => {
    const lines = [JSON.stringify({ type: 'system' }), JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'first\nask' }] } }), JSON.stringify({ type: 'user', message: { content: 'second' } })];
    expect(firstPromptOfLines(lines)).toBe('first ask');
    expect(firstPromptOfLines(['not json', JSON.stringify({ type: 'user', message: { content: 'plain' } })])).toBe('plain');
    expect(firstPromptOfLines([])).toBeUndefined();
  });
});

describe('loadSessionPage over a real store (scratch dir)', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slist-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (id: string, prompt: string, ageH: number, meta?: object) => {
    const f = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(f, JSON.stringify({ type: 'user', message: { content: prompt } }) + '\n' + JSON.stringify({ type: 'assistant', message: { content: 'ok' } }) + '\n');
    const t = new Date(Date.now() - ageH * 3600_000); fs.utimesSync(f, t, t);
    if (meta) fs.writeFileSync(path.join(dir, `${id}.meta.json`), JSON.stringify(meta));
  };
  it('reads folder, origin and first prompt for the page only; an old session has none', async () => {
    write('aaaaaaaa-0000-0000-0000-000000000001', 'old ask', 5);
    write('bbbbbbbb-0000-0000-0000-000000000002', 'poll the mailbox', 2, { cwd: '/w/p', origin: 'schedule' });
    write('cccccccc-0000-0000-0000-000000000003', 'new ask', 1, { cwd: '/w/q', origin: 'new', title: 'T' });
    const store = new JSONLHistoryStore({ baseDir: dir } as any);
    const p = await loadSessionPage(store as any, { currentSessionId: 'cccccccc-0000-0000-0000-000000000003', page: 1 });
    expect(p.rows.map((r) => r.shortId)).toEqual(['cccccccc', 'bbbbbbbb', 'aaaaaaaa']);
    expect(p.rows[0]).toMatchObject({ current: true, scheduled: false, folder: '/w/q', firstPrompt: 'new ask', title: 'T' });
    expect(p.rows[1]).toMatchObject({ current: false, scheduled: true, folder: '/w/p', firstPrompt: 'poll the mailbox' });
    expect(p.rows[2]).toMatchObject({ current: false, scheduled: false, folder: undefined, firstPrompt: 'old ask' });
    expect(fs.existsSync(path.join(dir, 'aaaaaaaa-0000-0000-0000-000000000001.meta.json'))).toBe(false);   // an old record is never rewritten
  });
  it('readFirstPrompt reads only the head of a large file', async () => {
    const f = path.join(dir, 'big.jsonl');
    fs.writeFileSync(f, JSON.stringify({ type: 'user', message: { content: 'head ask' } }) + '\n' + 'x'.repeat(300_000));
    expect(await readFirstPrompt(f)).toBe('head ask');
    expect(await readFirstPrompt(path.join(dir, 'missing.jsonl'))).toBeUndefined();
  });
});

describe('this window\'s own session (A0-3)', () => {
  it('a current id with no row says so in the header', () => {
    const page = buildSessionPage([mk(1), mk(2)], { currentSessionId: 'ffffffff-0000-0000-0000-000000000000', now: NOW });
    expect(page.windowSessionListed).toBe(false);
    expect(sessionListHeader(page)).toBe('this window: new session, nothing saved yet');
  });
  it('a current id that has a row: no header (the row carries the mark)', () => {
    const items = [mk(1), mk(2)];
    const page = buildSessionPage(items, { currentSessionId: items[0]!.sessionId, now: NOW });
    expect(page.windowSessionListed).toBe(true); expect(sessionListHeader(page)).toBe('');
  });
  it('no current id at all: no header', () => expect(sessionListHeader(buildSessionPage([mk(1)], { now: NOW }))).toBe(''));
});

describe('folder and model of a session written by the orchestrator (workspace file) are listed (A0-3)', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-meta-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const SID = '11111111-2222-3333-4444-555555555555';
  const writeSession = () => fs.writeFileSync(path.join(dir, `${SID}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello there' } }) + '\n');

  it('4.141.44 layout: title in the flat file, cwd / origin / model only in the workspace file -> the merged read has all of them', async () => {
    writeSession();
    fs.writeFileSync(path.join(dir, `${SID}.meta.json`), JSON.stringify({ title: 'hello', sessionId: SID }));
    fs.mkdirSync(path.join(dir, '-work-proj'), { recursive: true });
    fs.writeFileSync(path.join(dir, '-work-proj', `${SID}.meta.json`), JSON.stringify({ cwd: '/work/proj', origin: 'new', currentModel: 'deepseek-v4-flash' }));
    const store = new JSONLHistoryStore({ baseDir: dir });
    const meta: any = await store.loadMetadataMerged(SID);
    expect(meta).toMatchObject({ title: 'hello', cwd: '/work/proj', origin: 'new', currentModel: 'deepseek-v4-flash' });
    const page = await loadSessionPage(store, { now: NOW, home: '/home/x' });
    expect(page.rows[0]).toMatchObject({ folder: '/work/proj', model: 'deepseek-v4-flash', title: 'hello' });
  });
  it('the flat file wins where both have a field', async () => {
    writeSession();
    fs.writeFileSync(path.join(dir, `${SID}.meta.json`), JSON.stringify({ title: 'flat', cwd: '/flat' }));
    fs.mkdirSync(path.join(dir, '-work-proj'), { recursive: true });
    fs.writeFileSync(path.join(dir, '-work-proj', `${SID}.meta.json`), JSON.stringify({ title: 'ws', cwd: '/ws', currentModel: 'm' }));
    const meta: any = await new JSONLHistoryStore({ baseDir: dir }).loadMetadataMerged(SID);
    expect(meta).toMatchObject({ title: 'flat', cwd: '/flat', currentModel: 'm' });
  });
  it('an old session with no metadata anywhere is still listed, with no folder', async () => {
    writeSession();
    const page = await loadSessionPage(new JSONLHistoryStore({ baseDir: dir }), { now: NOW });
    expect(page.rows[0]!.folder).toBeUndefined();
  });
});

describe('the model of a session (one wording for every TUI)', () => {
  it('shows the id the record holds, a dash when it holds none, an ellipsis when long', () => {
    expect(NO_MODEL_TEXT).toBe('—');
    const table: Array<[string, string | undefined | null, string]> = [
      ['recorded', 'deepseek-v4-flash', 'deepseek-v4-flash'],
      ['not recorded', undefined, '—'],
      ['null', null, '—'],
      ['blank', '   ', '—'],
      ['padded', ' gpt-4o ', 'gpt-4o'],
      ['long', 'a-very-long-model-identifier-from-some-provider', 'a-very-long-model-identif…'],
    ];
    for (const [name, m, want] of table) expect(sessionModelText(m), name).toBe(want);
  });
  it('the list row carries the model column, "—" for an older record, and still fits the width', () => {
    const p = buildSessionPage([mk(0, { meta: { currentModel: 'deepseek-v4-flash' } }), mk(1)], { now: NOW });
    expect(formatSessionRowLines(p.rows[0]!)[0]).toContain('deepseek-v4-flash');
    expect(formatSessionRowLines(p.rows[1]!)[0]).toMatch(/KB  —$/);
    for (const w of [60, 78]) for (const l of formatSessionRowLines(p.rows[0]!, w)) expect(l.length).toBeLessThanOrEqual(w);
  });
});
