import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runGenie, resolveGenie, genieAvailable, GENIE_NOT_INSTALLED, GENIE_PASSTHROUGH_NOTE, GENIE_EXIT_NOT_INSTALLED, GENIE_PACKAGE } from '../genieSurface.js';

// the private names are assembled here so this file itself never spells them out
const PRIVATE_REPO = ['nexus', 'genie'].join('-');
const PRIVATE_ORG = ['Spitfire', 'Products'].join('-');
const FORBIDDEN_NAMES = new RegExp(`${PRIVATE_REPO}|${PRIVATE_ORG}`, 'i');
const FORBIDDEN = new RegExp(`${PRIVATE_REPO}|spitfire|github|https?:\\/\\/|\\.com`, 'i');
const made: string[] = [];
function fakePackage(opts: { bin?: unknown; entry?: string; body?: string } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-genie-'));
  made.push(dir);
  const entry = opts.entry ?? 'cli.js';
  fs.mkdirSync(path.dirname(path.join(dir, entry)), { recursive: true });
  fs.writeFileSync(path.join(dir, entry), opts.body ?? '');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fake', version: '0.0.0', bin: opts.bin === undefined ? { whatever: entry } : opts.bin }));
  return dir;
}
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** A fake package CLI: writes its argv + one env var to the file named by FAKE_OUT, then exits with the code in FAKE_EXIT. */
const RECORDER = `require('fs').writeFileSync(process.env.FAKE_OUT, JSON.stringify({ argv: process.argv.slice(2), tty: process.stdin.isTTY === true })); process.exit(Number(process.env.FAKE_EXIT || 0));`;

describe('the not-installed paragraph', () => {
  it('is ONE plain paragraph that says what it is, that it is private and not on the registry, and the generic install route', () => {
    expect(GENIE_NOT_INSTALLED).not.toMatch(/\n/);
    expect(GENIE_NOT_INSTALLED).toMatch(/checked, step-by-step procedure with revisions/);
    expect(GENIE_NOT_INSTALLED).toMatch(/separately licensed private package/);
    expect(GENIE_NOT_INSTALLED).toMatch(/not on the public package registry/);
    expect(GENIE_NOT_INSTALLED).toMatch(/npm i -g <tarball or git URL>/);
  });
  it('names no repository, organisation, host, URL or customer', () => {
    for (const text of [GENIE_NOT_INSTALLED, GENIE_PASSTHROUGH_NOTE]) {
      expect(text).not.toMatch(FORBIDDEN);
    }
  });
});

describe('resolveGenie (the package is looked for at call time, never imported)', () => {
  it('absent: null / not available', () => {
    expect(resolveGenie({ packageDir: () => null })).toBeNull();
    expect(genieAvailable({ packageDir: () => null })).toBe(false);
  });
  it('present: this Node runs the entry the package.json bin names (object form and string form)', () => {
    const a = fakePackage();
    expect(resolveGenie({ packageDir: () => a })).toEqual({ command: process.execPath, args: [path.join(a, 'cli.js')], packageDir: a });
    const b = fakePackage({ bin: 'dist/main.js', entry: 'dist/main.js' });
    expect(resolveGenie({ packageDir: () => b })?.args).toEqual([path.join(b, 'dist', 'main.js')]);
  });
  it('a package whose bin file is missing, or points outside the package, or has no bin, is not usable', () => {
    const missing = fakePackage(); fs.rmSync(path.join(missing, 'cli.js'));
    expect(resolveGenie({ packageDir: () => missing })).toBeNull();
    expect(resolveGenie({ packageDir: () => fakePackage({ bin: { x: '../escape.js' } }) })).toBeNull();
    expect(resolveGenie({ packageDir: () => fakePackage({ bin: null }) })).toBeNull();
  });
  it('the default lookup is the package name through node resolution (nothing here imports it)', () => {
    expect(GENIE_PACKAGE).toBe('@nexus-cortex/genie');
    expect(genieAvailable()).toBe(false);   // not installed beside core in this tree's module path
  });
});

describe('runGenie without the package', () => {
  const absent = { packageDir: () => null };
  const run = async (args: string[]) => {
    let out = ''; let err = '';
    const code = await runGenie(args, { ...absent, out: (t) => { out += t; }, err: (t) => { err += t; } });
    return { code, out, err };
  };
  it('--help works: the paragraph and the pass-through note on stdout, exit 0', async () => {
    for (const flag of ['--help', '-h']) {
      const r = await run([flag]);
      expect(r).toEqual({ code: 0, out: `${GENIE_NOT_INSTALLED}\n\n${GENIE_PASSTHROUGH_NOTE}\n`, err: '' });
    }
  });
  it('anything else: the paragraph on stderr and a non-zero exit', async () => {
    for (const args of [[], ['read', 'a.pdf'], ['--help', 'run'], ['--version']]) {
      const r = await run(args);
      expect(r).toEqual({ code: GENIE_EXIT_NOT_INSTALLED, out: '', err: `${GENIE_NOT_INSTALLED}\n` });
      expect(r.code).not.toBe(0);
    }
  });
});

describe('runGenie with the package (a fake CLI)', () => {
  it('passes every argument unchanged (flags, spaces, shell characters, --help, --json) and returns the exit code', async () => {
    const dir = fakePackage({ body: RECORDER });
    const outFile = path.join(dir, 'out.json');
    const argSets = [
      ['read', 'a b.pdf', '--json'],
      ['run', '--draft-cmd', 'echo "x" | cat; $(id)', '--out', '/tmp/o'],
      ['--help'], ['-h'], ['--version'], [], ['--', '-x', ''],
    ];
    for (const args of argSets) {
      for (const exit of [0, 2, 9]) {
        const code = await runGenie(args, { packageDir: () => dir, env: { ...process.env, FAKE_OUT: outFile, FAKE_EXIT: String(exit) } });
        expect(code).toBe(exit);
        expect(JSON.parse(fs.readFileSync(outFile, 'utf8')).argv).toEqual(args);
      }
    }
  });
  it('nothing is printed by the wrapper when the package is there (the package owns the screen)', async () => {
    const dir = fakePackage({ body: RECORDER });
    let printed = '';
    await runGenie(['x'], { packageDir: () => dir, env: { ...process.env, FAKE_OUT: path.join(dir, 'o.json') }, out: (t) => { printed += t; }, err: (t) => { printed += t; } });
    expect(printed).toBe('');
  });
  it('a child killed by a signal gives 128 + the signal number', async () => {
    const dir = fakePackage({ body: `process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000);` });
    expect(await runGenie([], { packageDir: () => dir })).toBe(128 + 15);
  });
  it('the child gets the terminal handed over: stdin / stdout / stderr are inherited, not piped', async () => {
    const dir = fakePackage({ body: RECORDER });
    let seen: unknown;
    const spawnFn = ((cmd: string, args: string[], o: { stdio?: unknown }) => { seen = o.stdio; return (require('child_process') as typeof import('child_process')).spawn(cmd, args, { ...(o as object), stdio: 'ignore' } as never); }) as never;
    await runGenie([], { packageDir: () => dir, spawnFn, env: { ...process.env, FAKE_OUT: path.join(dir, 'o.json') } });
    expect(seen).toBe('inherit');
  });
});

describe('nothing private in the public source', () => {
  it('this module and its CLI wrapper name no private repository or organisation', () => {
    for (const f of [path.resolve(__dirname, '..', 'genieSurface.ts'), path.resolve(__dirname, '..', '..', '..', '..', 'cli', 'src', 'commands', 'genie', 'index.ts')]) {
      expect(fs.readFileSync(f, 'utf8'), f).not.toMatch(FORBIDDEN_NAMES);
    }
  });
});
