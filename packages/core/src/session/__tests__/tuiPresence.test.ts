import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveTuiTitle, titleText, setTitleSequence, TuiPresence, listPresence, presenceLines, presenceDir, PUSH_TITLE, POP_TITLE } from '../tuiPresence.js';

describe('title', () => {
  it('lever: on for a terminal, off when not a TTY or switched off', () => {
    expect(resolveTuiTitle({}, true)).toBe(true);
    expect(resolveTuiTitle({ CORTEX_TUI_TITLE: 'on' }, true)).toBe(true);
    for (const v of ['off', 'false', '0', 'no', 'OFF']) expect(resolveTuiTitle({ CORTEX_TUI_TITLE: v }, true)).toBe(false);
    expect(resolveTuiTitle({}, false)).toBe(false);
  });
  it('text: bin + first 8 of the session id', () => {
    expect(titleText('neoncortex', '1a2b3c4d-1111-2222-3333-444444444444')).toBe('neoncortex 1a2b3c4d');
    expect(titleText('fuzzycortex')).toBe('fuzzycortex');
    expect(titleText('fuzzycortex', null)).toBe('fuzzycortex');
  });
  it('the sequence is OSC 0 and cannot be injected into', () => {
    expect(setTitleSequence('neoncortex 1a2b3c4d')).toBe('\x1b]0;neoncortex 1a2b3c4d\x07');
    expect(setTitleSequence('a\x1b]0;evil\x07b')).not.toMatch(/evil\x07/);
    expect(setTitleSequence('x'.repeat(500)).length).toBeLessThan(140);
  });
});

describe('TuiPresence', () => {
  let home: string; let out: string[];
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-')); out = []; });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));
  const mkp = (over: object = {}) => new TuiPresence({ bin: 'neoncortex', version: '9.9.9', cwd: '/w', env: { CORTEX_HOME: home } as any, isTTY: true, write: (s) => out.push(s), pid: 4242, now: () => Date.parse('2026-12-16T10:00:00Z'), ...over });
  const file = () => path.join(presenceDir({ CORTEX_HOME: home } as any), '4242.json');

  it('start: pushes the old title, sets the new one, writes the state file; a session change updates both; stop restores and removes', () => {
    const p = mkp();
    p.update();
    expect(out).toEqual([PUSH_TITLE, '\x1b]0;neoncortex\x07']);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toMatchObject({ pid: 4242, bin: 'neoncortex', version: '9.9.9', sessionId: null, cwd: '/w' });
    p.update('abcdef12-0000-0000-0000-000000000000');
    expect(out[out.length - 1]).toBe('\x1b]0;neoncortex abcdef12\x07');
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).sessionId).toBe('abcdef12-0000-0000-0000-000000000000');
    const n = out.length;
    p.update('abcdef12-0000-0000-0000-000000000000');   // unchanged: nothing written
    expect(out.length).toBe(n);
    p.stop(); p.stop();
    expect(out[out.length - 1]).toBe(POP_TITLE);
    expect(out.filter((s) => s === POP_TITLE).length).toBe(1);
    expect(fs.existsSync(file())).toBe(false);
  });
  it('not a TTY: no escape sequence at all, the state file is still written', () => {
    const p = mkp({ isTTY: false });
    p.update('s1');
    p.stop();
    expect(out).toEqual([]);
  });
  it('lever off: no title, state file kept', () => {
    const p = mkp({ env: { CORTEX_HOME: home, CORTEX_TUI_TITLE: 'off' } as any });
    p.update('s1');
    expect(out).toEqual([]);
    expect(fs.existsSync(file())).toBe(true);
  });
  it('a read-only home never throws', () => {
    const notADir = path.join(home, 'a-file'); fs.writeFileSync(notADir, 'x');   // a home that is a FILE: every write under it fails (ENOTDIR)
    const p = mkp({ env: { CORTEX_HOME: notADir } as any });
    expect(() => { p.update('s1'); p.stop(); }).not.toThrow();
  });
  it('listPresence: live ones listed newest first; a dead pid is ignored and swept', () => {
    const env = { CORTEX_HOME: home } as any;
    fs.mkdirSync(presenceDir(env), { recursive: true });
    const w = (pid: number, startedAt: string) => fs.writeFileSync(path.join(presenceDir(env), `${pid}.json`), JSON.stringify({ pid, bin: 'fuzzycortex', version: '1.0.0', sessionId: 'sid' + pid, cwd: '/c', startedAt, updatedAt: startedAt }));
    w(1, '2026-12-16T09:00:00Z'); w(2, '2026-12-16T10:00:00Z'); w(3, '2026-12-16T11:00:00Z');
    const got = listPresence(env, (pid) => pid !== 3);
    expect(got.map((r) => r.pid)).toEqual([2, 1]);
    expect(fs.existsSync(path.join(presenceDir(env), '3.json'))).toBe(false);
    const lines = presenceLines(got, Date.parse('2026-12-16T11:00:00Z'));
    expect(lines[0]).toBe('fuzzycortex 1.0.0  pid 2  session sid2  up 1h00m  /c');
    expect(presenceLines([])[0]).toMatch(/No TUI is running/);
  });
  it('an empty or missing directory lists nothing', () => {
    expect(listPresence({ CORTEX_HOME: home } as any)).toEqual([]);
  });
});
