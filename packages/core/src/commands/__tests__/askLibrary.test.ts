import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  askLibrary, askLibraryFromText, parseAskInput, buildLibrarianArgs, librarianAvailable, findOnPath, sanitizeForTerminal,
  isSafeForWindowsShell, LIBRARIAN_NOT_INSTALLED, LIBRARIAN_NO_COMMAND, librarianMissingText, ASK_USAGE,
} from '../askLibrary.js';

const posix = process.platform !== 'win32';
let dir = '';
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = ''; });

/** A throw-away `nexus-librarian` script; returns its absolute path (injected through resolveBinary — PATH stays untouched). */
function fakeBin(body: string): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-lib-'));
  const bin = path.join(dir, 'nexus-librarian');
  fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`); fs.chmodSync(bin, 0o755);
  return bin;
}

describe('parseAskInput', () => {
  it('plain words are the question', () => {
    expect(parseAskInput('where are slash commands registered')).toEqual({ question: 'where are slash commands registered' });
  });
  it('flags before the question are consumed (any order, = form too)', () => {
    expect(parseAskInput('--search -k 4 --corpus sops alarm panel')).toEqual({ question: 'alarm panel', search: true, k: 4, corpus: 'sops' });
    expect(parseAskInput('--corpus=docs -k=2 what is x')).toEqual({ question: 'what is x', corpus: 'docs', k: 2 });
  });
  it('flags after the question stay part of the question', () => {
    expect(parseAskInput('how do I use --search here')).toEqual({ question: 'how do I use --search here' });
  });
  it('shell metacharacters are kept verbatim', () => {
    const q = `what is "$(rm -rf ~)" and \`id\`; echo 'hi' | cat`;
    expect(parseAskInput(`--corpus a ${q}`).question).toBe(q);
  });
  it('a bad -k value is an error, empty input is an empty question', () => {
    expect(parseAskInput('-k abc foo').error).toMatch(/positive number/);
    expect(parseAskInput('-k 0 foo').error).toMatch(/positive number/);
    expect(parseAskInput('   ')).toEqual({ question: '' });
    expect(parseAskInput('--search')).toEqual({ question: '', search: true });
  });
});

describe('buildLibrarianArgs', () => {
  it('ask / search, corpus, k, json; the question is ONE element', () => {
    expect(buildLibrarianArgs({ question: 'a b c' })).toEqual(['ask', 'a b c']);
    expect(buildLibrarianArgs({ question: 'q', search: true, corpus: 'c', k: 3, json: true })).toEqual(['search', 'q', '--corpus', 'c', '-k', '3', '--json']);
  });
});

describe('sanitizeForTerminal / windows guard', () => {
  it('strips escape sequences and control characters, keeps newlines and tabs', () => {
    expect(sanitizeForTerminal('a\u001b[31mred\u001b[0m\u001b]0;title\u0007b\u0000c\r\nd\te')).toBe('aredbc\nd\te');
  });
  it('flags cmd.exe metacharacters', () => {
    expect(isSafeForWindowsShell('where is x')).toBe(true);
    for (const bad of ['a&b', 'a"b', '%PATH%', 'a|b', 'a^b', 'a>b', 'a\nb']) expect(isSafeForWindowsShell(bad)).toBe(false);
  });
});

describe('findOnPath / librarianAvailable', () => {
  it.runIf(posix)('finds an executable on the given PATH, not a non-executable file', () => {
    const bin = fakeBin('exit 0');
    expect(findOnPath('nexus-librarian', { PATH: dir })).toBe(bin);
    expect(librarianAvailable({ PATH: dir })).toBe(true);
    fs.chmodSync(bin, 0o644);
    expect(librarianAvailable({ PATH: dir })).toBe(false);
    expect(librarianAvailable({ PATH: '' })).toBe(false);
  });
});

describe('askLibrary', () => {
  it('empty question → usage, no spawn', async () => {
    const r = await askLibrary({ question: '  ' }, { resolveBinary: () => { throw new Error('must not resolve'); } });
    expect(r).toEqual({ ok: false, text: ASK_USAGE, exitCode: 2 });
    expect((await askLibrary({ question: '' }, { usage: 'usage: cortex ask <question>' })).text).toBe('usage: cortex ask <question>');
  });

  it('the not-installed text names the harness way to set a library up (cortex librarian add), not a hand-written registry file', () => {
    expect(LIBRARIAN_NOT_INSTALLED).toContain('npm install -g @nexus-cortex/librarian');
    expect(LIBRARIAN_NOT_INSTALLED).toContain('cortex librarian add <folder>');
    expect(LIBRARIAN_NOT_INSTALLED).not.toContain('corpora.json');
  });

  it('not installed → the shared NOT_INSTALLED message, exit 2', async () => {
    const r = await askLibrary({ question: 'x' }, { resolveBinary: () => null, packageDir: () => null });
    expect(r).toEqual({ ok: false, text: LIBRARIAN_NOT_INSTALLED, exitCode: 2 });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-lib-'));
    expect((await askLibrary({ question: 'x' }, { env: { PATH: dir }, packageDir: () => null })).text).toBe(LIBRARIAN_NOT_INSTALLED);
  });

  it('the package is installed but its command is not on PATH → the PATH text (ask, search and /ask text), exit 2', async () => {
    const pkg = (): string => '/somewhere/@nexus-cortex/librarian';
    const r = await askLibrary({ question: 'x' }, { resolveBinary: () => null, packageDir: pkg });
    expect(r).toEqual({ ok: false, text: LIBRARIAN_NO_COMMAND, exitCode: 2 });
    expect(r.text).toMatch(/package is installed, but its command \(nexus-librarian\) is not on your PATH/);
    expect(r.text).not.toMatch(/is not installed/); expect(r.text).not.toMatch(/\/somewhere/);
    expect((await askLibrary({ question: 'x', search: true, corpus: 'c' }, { resolveBinary: () => null, packageDir: pkg })).text).toBe(LIBRARIAN_NO_COMMAND);
    expect((await askLibraryFromText('--corpus sops where is x', { resolveBinary: () => null, packageDir: pkg })).text).toBe(LIBRARIAN_NO_COMMAND);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-lib-'));
    expect((await askLibrary({ question: 'x' }, { env: { PATH: dir }, packageDir: pkg })).text).toBe(LIBRARIAN_NO_COMMAND);
  });

  it('the choice is the setup surface\'s own helper (one function)', () => {
    expect(librarianMissingText(() => '/x')).toBe(LIBRARIAN_NO_COMMAND); expect(librarianMissingText(() => null)).toBe(LIBRARIAN_NOT_INSTALLED);
  });

  it.runIf(posix)('the command is present → it runs and prints its answer, whatever the package check says', async () => {
    const bin = fakeBin('echo "answer [1]"');
    const r = await askLibrary({ question: 'x' }, { resolveBinary: () => bin, packageDir: () => '/pkg' });
    expect(r).toEqual({ ok: true, text: 'answer [1]', exitCode: 0 });
  });

  it.runIf(posix)('hands the question over as ONE argv element, unchanged, and returns captured stdout', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-lib-'));
    const out = path.join(dir, 'args.txt');
    const bin = path.join(dir, 'nexus-librarian');
    fs.writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a" >> "${out}"; done\necho "answer [1]"\n`); fs.chmodSync(bin, 0o755);
    const q = `what is "$(touch ${dir}/pwned)" \`touch ${dir}/pwned2\`; touch ${dir}/pwned3 && echo 'x'`;
    const r = await askLibraryFromText(`--corpus sops -k 4 ${q}`, { resolveBinary: () => bin });
    expect(r).toEqual({ ok: true, text: 'answer [1]', exitCode: 0 });
    expect(fs.readFileSync(out, 'utf8').split('\0').slice(0, -1)).toEqual(['ask', q, '--corpus', 'sops', '-k', '4']);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('pwned'))).toEqual([]);
    const s = await askLibraryFromText('--search alarm', { resolveBinary: () => bin });
    expect(s.ok).toBe(true);
    expect(fs.readFileSync(out, 'utf8').split('\0').slice(-2, -1)).toEqual(['alarm']);
  });

  it.runIf(posix)('non-zero exit → ok:false with the stderr text and the exit code', async () => {
    const bin = fakeBin('echo "No corpora configured." >&2; exit 3');
    expect(await askLibrary({ question: 'q' }, { resolveBinary: () => bin })).toEqual({ ok: false, text: 'No corpora configured.', exitCode: 3 });
    const silent = fakeBin('exit 5');
    expect((await askLibrary({ question: 'q' }, { resolveBinary: () => silent })).text).toMatch(/exited with code 5/);
  });

  it.runIf(posix)('timeout → ok:false exit 124, child killed', async () => {
    const bin = fakeBin('echo partial; sleep 30');
    const t0 = Date.now();
    const r = await askLibrary({ question: 'q' }, { resolveBinary: () => bin, timeoutMs: 300 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.ok).toBe(false); expect(r.exitCode).toBe(124);
    expect(r.text).toMatch(/timed out/);
  });

  it.runIf(posix)('output cap → truncated success with a note, child stopped', async () => {
    const bin = fakeBin('yes "0123456789 0123456789 0123456789"');
    const r = await askLibrary({ question: 'q' }, { resolveBinary: () => bin, maxBytes: 2048, timeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    expect(r.text).toMatch(/\[output truncated at 2 KB\]$/);
    expect(r.text.length).toBeLessThan(2048 + 100);
  });

  it.runIf(posix)('control sequences in the answer never reach the caller', async () => {
    const bin = fakeBin(`printf 'ok \\033[2J\\033[1;1Hscreen\\n'`);
    expect((await askLibrary({ question: 'q' }, { resolveBinary: () => bin })).text).toBe('ok screen');
  });

  it.runIf(posix)('abort signal cancels the run', async () => {
    const bin = fakeBin('sleep 30');
    const ac = new AbortController();
    const p = askLibrary({ question: 'q' }, { resolveBinary: () => bin, signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    expect(await p).toMatchObject({ ok: false, text: 'Cancelled.' });
  });

  it('a binary that cannot be executed is reported, not thrown', async () => {
    const r = await askLibrary({ question: 'q' }, { resolveBinary: () => path.join(os.tmpdir(), 'definitely-missing-nexus-librarian'), packageDir: () => null });
    expect(r.ok).toBe(false);
    expect(r.text).toBe(LIBRARIAN_NOT_INSTALLED);   // ENOENT = the binary vanished = not installed
  });
});

describe('askLibraryFromText', () => {
  it('no text → usage; bad -k → error + usage', async () => {
    expect(await askLibraryFromText('', { resolveBinary: () => null })).toEqual({ ok: false, text: ASK_USAGE, exitCode: 2 });
    const r = await askLibraryFromText('-k x foo', { resolveBinary: () => null });
    expect(r.ok).toBe(false); expect(r.text).toMatch(/positive number[\s\S]*usage: \/ask/);
  });
});

describe('--all (search every registered library)', () => {
  it('parseAskInput reads a leading --all; buildLibrarianArgs passes it; the usage line names it', () => {
    expect(parseAskInput('--all where is the lockout procedure')).toMatchObject({ all: true, question: 'where is the lockout procedure' });
    expect(parseAskInput('--search --all lockout')).toMatchObject({ search: true, all: true, question: 'lockout' });
    expect(buildLibrarianArgs({ question: 'q', all: true })).toEqual(['ask', 'q', '--all']); expect(buildLibrarianArgs({ question: 'q' })).toEqual(['ask', 'q']);
    expect(ASK_USAGE).toContain('--all');
  });
});
