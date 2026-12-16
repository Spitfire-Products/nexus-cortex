import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { planScan, isHomeOrAbove, findPruneArgs, findPruneShell, HOME_NOT_SCANNED, scanHomeAllowed } from '../scanExclusions.js';
import { collectWorkspaceDelta } from '../../training/judgeEvidence.js';
import { ENV_RECON_COMMAND, envReconCommand } from '../../training/liftPlanner.js';
import { WorkspaceSnapshot } from '../workspaceSnapshot.js';

describe('isHomeOrAbove', () => {
  const table: Array<[string, string, string, boolean]> = [
    ['home itself (macOS)', '/Users/ann', '/Users/ann', true], ['home with a trailing slash', '/Users/ann/', '/Users/ann', true],
    ['the folder above home', '/Users', '/Users/ann', true], ['the root', '/', '/Users/ann', true],
    ['a project under home', '/Users/ann/work/app', '/Users/ann', false], ['Documents under home', '/Users/ann/Documents', '/Users/ann', false],
    ['another user\'s folder', '/Users/bob', '/Users/ann', false], ['a prefix that is not a parent', '/Users/an', '/Users/ann', false],
    ['linux home', '/home/ann', '/home/ann', true], ['a linux project', '/home/ann/src/app', '/home/ann', false], ['/tmp', '/tmp', '/home/ann', false],
  ];
  for (const [name, cwd, home, want] of table) it(name, () => expect(isHomeOrAbove(cwd, home)).toBe(want));
  it('no home known: only the root counts', () => { expect(isHomeOrAbove('/', undefined)).toBe(true); expect(isHomeOrAbove('/x', undefined)).toBe(false); });
});

describe('planScan', () => {
  it('home folder on darwin: not scanned', () => {
    const p = planScan('/Users/ann', '/Users/ann', 'darwin', false);
    expect(p.skip).toBe(true); expect(p.reason).toBe(HOME_NOT_SCANNED); expect(findPruneArgs(p)).toEqual([]);
  });
  it('root and the folder above home on darwin: not scanned', () => {
    expect(planScan('/', '/Users/ann', 'darwin', false).skip).toBe(true);
    expect(planScan('/Users', '/Users/ann', 'darwin', false).skip).toBe(true);
  });
  it('a project under home on darwin: scanned, with `-path ./Library -prune -o` in front (macOS always prunes ./Library)', () => {
    const p = planScan('/Users/ann/work/app', '/Users/ann', 'darwin', false);
    expect(p.skip).toBe(false); expect(findPruneArgs(p)).toEqual(['-path', './Library', '-prune', '-o']); expect(findPruneShell(p)).toBe('-path ./Library -prune -o');
  });
  it('linux: home is not scanned, a project is', () => {
    expect(planScan('/home/ann', '/home/ann', 'linux', false).skip).toBe(true);
    expect(findPruneArgs(planScan('/home/ann/app', '/home/ann', 'linux', false))).toEqual([]);   // nothing added: the command line is unchanged
  });
  it('lever on, home on darwin: pruned and capped', () => {
    const p = planScan('/Users/ann', '/Users/ann', 'darwin', true);
    expect(p.skip).toBe(false); expect(p.maxDepth).toBe(4); expect(p.timeoutMs).toBe(8000);
    const a = findPruneArgs(p).join(' ');
    expect(a).toContain('-maxdepth 4');
    expect(a).toContain('-path ./Library'); expect(a).toContain('-path ./.Trash'.replace('-path', '-name').replace('./', ''));
    expect(a).toContain('-name node_modules'); expect(a).toContain('-name .git'); expect(a).toContain(') -prune -o');
  });
  it('lever on, linux home: no Library prune, still caches and node_modules', () => {
    const a = findPruneArgs(planScan('/home/ann', '/home/ann', 'linux', true)).join(' ');
    expect(a).not.toContain('Library'); expect(a).toContain('-name node_modules'); expect(a).toContain('-name .cache');
  });
  it('lever on, the folder above home: other users\' folders are pruned, home is kept', () => {
    const p = planScan('/Users', '/Users/ann', 'darwin', true, () => ['ann', 'bob', 'Shared']);
    const a = findPruneArgs(p).join(' ');
    expect(a).toContain('-path ./bob'); expect(a).toContain('-path ./Shared'); expect(a).not.toContain('-path ./ann');
  });
  it('findPruneShell quotes for /bin/sh and escapes the parentheses', () => {
    const s = findPruneShell(planScan('/Users/ann', '/Users/ann', 'darwin', true));
    expect(s.startsWith('-maxdepth 4 \\( -path ./Library')).toBe(true); expect(s).toContain('\\) -prune -o');
  });
  it('the lever: CORTEX_SCAN_HOME', () => { expect(scanHomeAllowed({ CORTEX_SCAN_HOME: '1' } as any)).toBe(true); expect(scanHomeAllowed({} as any)).toBe(false); expect(scanHomeAllowed({ CORTEX_SCAN_HOME: '0' } as any)).toBe(false); });
});

describe('the call sites', () => {
  const dirs: string[] = []; const saved = process.env.HOME; const savedLever = process.env.CORTEX_SCAN_HOME;
  const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-')); dirs.push(d); return d; };
  afterEach(() => { process.env.HOME = saved; if (savedLever === undefined) delete process.env.CORTEX_SCAN_HOME; else process.env.CORTEX_SCAN_HOME = savedLever; for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  const cfg = { delta: true, deltaMaxFiles: 3, deltaHeadLines: 5, deltaMaxChars: 4000 } as any;

  it('judge evidence for the home folder says it was not scanned (and runs no command)', () => {
    const home = tmp(); process.env.HOME = home; delete process.env.CORTEX_SCAN_HOME;
    fs.writeFileSync(path.join(home, 'notes.txt'), 'x');
    expect(collectWorkspaceDelta(home, Date.now() - 60_000, cfg)).toBe(`WORKSPACE DELTA: ${HOME_NOT_SCANNED}`);
  });
  it('judge evidence for a project folder (under a home) is unchanged: a changed file is listed', () => {
    const home = tmp(); process.env.HOME = home; delete process.env.CORTEX_SCAN_HOME;
    const proj = path.join(home, 'project'); fs.mkdirSync(proj);
    fs.writeFileSync(path.join(proj, 'result.txt'), 'hello\n');
    const out = collectWorkspaceDelta(proj, Date.now() - 60_000, cfg);
    expect(out).toContain('WORKSPACE DELTA (files modified this task):'); expect(out).toContain('result.txt'); expect(out).not.toContain(HOME_NOT_SCANNED);
  });
  it('with the lever on the home folder is scanned (pruned): a Library file is not listed, a normal one is', () => {
    const home = tmp(); process.env.HOME = home; process.env.CORTEX_SCAN_HOME = '1';
    fs.mkdirSync(path.join(home, 'Library'), { recursive: true }); fs.writeFileSync(path.join(home, 'Library', 'secret.txt'), 'x');
    fs.writeFileSync(path.join(home, 'notes.txt'), 'x');
    const out = collectWorkspaceDelta(home, Date.now() - 60_000, cfg);
    expect(out).toContain('notes.txt');
    if (process.platform === 'darwin') expect(out).not.toContain('secret.txt');
  });
  it('the environment recon: home (any platform) -> both finds point at /dev/null; a project on linux -> the constant byte for byte', () => {
    const home = tmp(); process.env.HOME = home; delete process.env.CORTEX_SCAN_HOME;
    expect(envReconCommand(path.join(home, 'p'), 'linux')).toBe(ENV_RECON_COMMAND);
    for (const platform of ['darwin', 'linux']) {
      const cmd = envReconCommand(home, platform);
      expect(cmd).not.toContain('find . '); expect(cmd.split('find /dev/null ').length - 1).toBe(ENV_RECON_COMMAND.split('find . ').length - 1);
      expect(cmd).toContain('ls -1A');
    }
  });
  it('the environment recon on macOS for a project: BOTH finds carry `-path ./Library -prune -o` and an explicit -print', () => {
    const home = tmp(); process.env.HOME = home;
    const cmd = envReconCommand(path.join(home, 'p'), 'darwin');
    const finds = cmd.match(/find \. -maxdepth \d [^|]*/g) ?? [];
    expect(finds).toHaveLength(2);
    for (const f of finds) { expect(f).toContain('-path ./Library -prune -o'); expect(f).toContain('-print'); }
    expect(cmd.replace(/ -path \.\/Library -prune -o/g, '').replace(/ -print/g, '')).toBe(ENV_RECON_COMMAND);   // nothing else changed
  });
  it('a workspace snapshot of the home folder is refused (no git add -A over home)', () => {
    const home = tmp(); process.env.HOME = home; delete process.env.CORTEX_SCAN_HOME;
    const logs: string[] = [];
    const snap = new (WorkspaceSnapshot as any)({ workspace: home, gitDir: path.join(tmp(), 'g'), log: (m: string) => logs.push(m) });
    expect(snap.init()).toBe(false);
    expect(logs.join('\n')).toContain(HOME_NOT_SCANNED);
  });
});
