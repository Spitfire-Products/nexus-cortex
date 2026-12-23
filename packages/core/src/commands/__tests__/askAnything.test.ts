import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { askAnything, askAnythingRequest, DATA_ROUTE_TIMEOUT_MS, DOCS_HINT, type AskAnythingOptions } from '../askAnything.js';
import { askLibraryFromText, LIBRARIAN_NOT_INSTALLED, LIBRARIAN_NO_COMMAND, ASK_USAGE } from '../askLibrary.js';
import { askDataFromText, ONTOLOGY_NOT_INSTALLED, type DataAnswer } from '../askData.js';

const posix = process.platform !== 'win32';
let dir = '';
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = ''; });

const answer = (status: DataAnswer['status'], extra: Partial<DataAnswer> = {}): DataAnswer =>
  ({ status, columns: [], rows: [], units: {}, explain: [], definitionsUsed: [], interpretation: [], warnings: [], summary: `${status} summary`, ...extra });

interface Rig { opts: AskAnythingOptions; calls: () => { lib: string[][]; data: string[][] } }
/**
 * Fake `nexus-librarian` and `nexus-ontology` in a temp dir; each logs its argv (NUL separated, one run per line) so a test can see who was asked.
 * `data`: a DataAnswer to print (exit 0 only for ok), a raw shell body, or null = the ontology binary is not installed.
 */
function rig(data: DataAnswer | { sh: string } | null, o: { configured?: boolean; lib?: 'ok' | 'missing' } = {}): Rig {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-any-'));
  const libLog = path.join(dir, 'lib.log'); const dataLog = path.join(dir, 'data.log');
  const lib = path.join(dir, 'nexus-librarian'); const ont = path.join(dir, 'nexus-ontology');
  const logArgs = (f: string): string => `for a in "$@"; do printf '%s\\0' "$a" >> "${f}"; done; printf '\\n' >> "${f}"`;
  fs.writeFileSync(lib, `#!/bin/sh\n${logArgs(libLog)}\necho "library answer [1]"\n`); fs.chmodSync(lib, 0o755);
  if (data) {
    fs.writeFileSync(path.join(dir, 'a.json'), 'status' in data ? JSON.stringify(data) : '');
    const body = 'status' in data ? `cat "${path.join(dir, 'a.json')}"; exit ${data.status === 'ok' ? 0 : 1}` : data.sh;
    fs.writeFileSync(ont, `#!/bin/sh\n${logArgs(dataLog)}\n${body}\n`); fs.chmodSync(ont, 0o755);
  }
  const read = (f: string): string[][] => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\0').filter((x, i, all) => x !== '' || i < all.length - 1)) : []);
  return {
    opts: {
      resolveBinary: () => (o.lib === 'missing' ? null : lib),
      packageDir: () => null,   // the package is never resolved from the real tree here
      resolveOntologyBinary: () => (data ? ont : null),
      ontologyConfigured: () => o.configured ?? true,
    },
    calls: () => ({ lib: read(libLog), data: read(dataLog) }),
  };
}

describe.runIf(posix)('askAnything routing', () => {
  it('ontology binary absent → exactly askLibraryFromText (same result object, no label, data never asked)', async () => {
    const r = rig(null);
    const direct = await askLibraryFromText('where are slash commands', { resolveBinary: r.opts.resolveBinary });
    const routed = await askAnything('where are slash commands', r.opts);
    expect(routed).toEqual(direct);
    expect(Object.keys(routed).sort()).toEqual(['exitCode', 'ok', 'text']);
    expect(routed.text).toBe('library answer [1]');
  });

  it('absent ontology: identical across flags, empty input, bad -k and a librarian that is not installed', async () => {
    const r = rig(null);
    for (const text of ['', '   ', '--search alarm', '--corpus sops -k 3 how many', '-k x foo', 'plain question']) {
      expect(await askAnything(text, r.opts)).toEqual(await askLibraryFromText(text, { resolveBinary: r.opts.resolveBinary }));
    }
    const none = rig(null, { lib: 'missing' });
    expect(await askAnything('q', none.opts)).toEqual({ ok: false, text: LIBRARIAN_NOT_INSTALLED, exitCode: 2 });
    expect((await askAnything('', none.opts)).text).toBe(ASK_USAGE);
  });

  it('binary present but NO config file → librarian, no label, data never asked', async () => {
    const r = rig(answer('ok'), { configured: false });
    const res = await askAnything('what was the total cost of 4130 waste', r.opts);
    expect(res).toEqual({ ok: true, text: 'library answer [1]', exitCode: 0 });
    expect(r.calls().data).toEqual([]);
  });

  it('ok → the data answer, labelled [data], the librarian is not asked', async () => {
    const r = rig(answer('ok', { summary: 'waste_cost = 18423.5 USD' }));
    const res = await askAnything('total cost of 4130 waste last quarter', r.opts);
    expect(res).toMatchObject({ ok: true, exitCode: 0, source: 'data', status: 'ok' });
    expect(res.text).toBe('[data]\n[ok] waste_cost = 18423.5 USD');
    expect(r.calls().lib).toEqual([]);
    expect(r.calls().data).toEqual([['ask', 'total cost of 4130 waste last quarter', '--json']]);
  });

  it('ambiguous → the data answer (the question back to the user), the librarian is not asked', async () => {
    const r = rig(answer('ambiguous', { clarifications: [{ kind: 'metric', mention: 'cost', question: 'Which cost?', interpretations: [{ id: 'material', label: 'material cost' }] }] }));
    const res = await askAnything('cost of tubes', r.opts);
    expect(res).toMatchObject({ ok: false, exitCode: 1, source: 'data', status: 'ambiguous' });
    expect(res.text).toContain('[data]\n[ambiguous]');
    expect(res.text).toContain('--choose "cost=material"');
    expect(r.calls().lib).toEqual([]);
  });

  it('refused with reason source_error (the data source cannot be read) → the librarian answers; a dead database never blocks a documents question', async () => {
    const r = rig(answer('refused', { summary: 'Could not read the data source: ECONNREFUSED', reason: 'source_error' }));
    const res = await askAnything('where is the deploy runbook', r.opts);
    expect(res).toMatchObject({ ok: true, source: 'library' });
    expect(res.text).toBe('[library]\nlibrary answer [1]');
    expect(r.calls().data.length).toBe(1);
    expect(r.calls().lib.length).toBe(1);
  });
  it('ambiguous carries the one-line way out to the documents', async () => {
    const r = rig(answer('ambiguous', { clarifications: [{ kind: 'metric', mention: 'cost', question: 'Which cost?', interpretations: [{ id: 'material', label: 'material cost' }] }] }));
    const res = await askAnything('what did cost go to', r.opts);
    expect(res.text.endsWith(DOCS_HINT)).toBe(true);
    expect(r.calls().lib.length).toBe(0);
  });
  it('refused → the data answer, the librarian is not asked', async () => {
    const r = rig(answer('refused', { summary: 'Refused: governance', reason: 'governance' }));
    const res = await askAnything('who is the operator', r.opts);
    expect(res).toMatchObject({ ok: false, source: 'data', status: 'refused' });
    expect(res.text).toBe('[data]\n[refused] Refused: governance');
    expect(r.calls().lib).toEqual([]);
  });

  it('unanswerable → falls through to the librarian, labelled [library]', async () => {
    const r = rig(answer('unanswerable', { missing: ['x'] }));
    const res = await askAnything('how do I add a slash command', r.opts);
    expect(res).toEqual({ ok: true, text: '[library]\nlibrary answer [1]', exitCode: 0, source: 'library' });
    expect(r.calls().data.length).toBe(1); expect(r.calls().lib).toEqual([['ask', 'how do I add a slash command']]);
  });

  it('unanswerable AND no librarian → the unanswerable reason is shown, not "not installed"', async () => {
    const r = rig(answer('unanswerable', { missing: ['eb_material_costs'], reason: 'missing_table' }), { lib: 'missing' });
    const res = await askAnything('q', r.opts);
    expect(res).toMatchObject({ ok: false, source: 'data', status: 'unanswerable' });
    expect(res.text).toMatch(/^\[data\]\n\[unanswerable\]/);
    // the package is there but its command is not on PATH: the same rule
    const r2 = rig(answer('unanswerable', { missing: ['eb_material_costs'], reason: 'missing_table' }), { lib: 'missing' });
    expect(await askAnything('q', { ...r2.opts, packageDir: () => '/pkg' })).toMatchObject({ ok: false, source: 'data', status: 'unanswerable' });
  });

  it('no data source and the package present but its command off PATH → the PATH text', async () => {
    const none = rig(null, { lib: 'missing' });
    expect(await askAnything('q', { ...none.opts, packageDir: () => '/pkg' })).toEqual({ ok: false, text: LIBRARIAN_NO_COMMAND, exitCode: 2 });
  });

  it('data failure (bad config, non-JSON, exit 1) → librarian', async () => {
    for (const sh of ['echo "error: bad config" >&2; exit 1', 'echo "plain words"', 'exit 7']) {
      const r = rig({ sh });
      expect(await askAnything('q', r.opts)).toMatchObject({ ok: true, text: '[library]\nlibrary answer [1]', source: 'library' });
      expect(r.calls().lib.length).toBe(1);
    }
  });

  it('data timeout → librarian, within the short data timeout (default 20 s, an option)', async () => {
    expect(DATA_ROUTE_TIMEOUT_MS).toBe(20_000);
    const r = rig({ sh: 'sleep 30' });
    const t0 = Date.now();
    const res = await askAnything('slow database question', { ...r.opts, dataTimeoutMs: 300 });
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(res).toMatchObject({ ok: true, text: '[library]\nlibrary answer [1]', source: 'library' });
  });

  it('the data attempt uses dataTimeoutMs, the librarian keeps timeoutMs', async () => {
    const r = rig({ sh: 'sleep 30' });
    const res = await askAnything('q', { ...r.opts, dataTimeoutMs: 200, timeoutMs: 60_000 });
    expect(res.source).toBe('library'); expect(res.ok).toBe(true);
  });

  it('explicit librarian options → librarian only (data never asked, no label)', async () => {
    const r = rig(answer('ok'));
    for (const text of ['--corpus sops what is x', '--search alarm', '-k 2 what is x', '--all what is x']) {
      const res = await askAnything(text, r.opts);
      expect(res).toEqual({ ok: true, text: 'library answer [1]', exitCode: 0 });
    }
    expect(r.calls().data).toEqual([]);
    expect(r.calls().lib.length).toBe(4);
  });

  it('libraryOnly (cortex ask --library) and json output skip the data attempt', async () => {
    const r = rig(answer('ok'));
    expect(await askAnythingRequest({ question: 'q' }, { ...r.opts, libraryOnly: true })).toEqual({ ok: true, text: 'library answer [1]', exitCode: 0 });
    expect(await askAnythingRequest({ question: 'q', json: true }, r.opts)).toMatchObject({ text: 'library answer [1]' });
    expect(r.calls().data).toEqual([]);
  });

  it('a hostile question reaches the data binary as ONE argv element and runs nothing', async () => {
    const r = rig(answer('ok'));
    const q = `what is "$(touch ${dir}/pwned)" \`touch ${dir}/pwned2\`; touch ${dir}/pwned3`;
    await askAnything(q, r.opts);
    expect(r.calls().data).toEqual([['ask', q, '--json']]);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('pwned'))).toEqual([]);
  });

  it('a question starting with "--" is not sent to the data binary (it would be dropped as an option) → librarian', async () => {
    const r = rig(answer('ok'));
    const res = await askAnything('--weird thing', r.opts);
    expect(res.source).toBe('library');
    expect(r.calls().data).toEqual([]);
  });
});

describe.runIf(posix)('askAnything: the library fallback says why the data did not answer', () => {
  it('words nothing used (ontology 0.2.1): one line with the dropped words, then the library answer', async () => {
    const r = rig(answer('unanswerable', { reason: 'dropped_words', droppedWords: ['purple', 'round'], partial: true, ignored: ['purple', 'round'] }));
    const res = await askAnything('how many round purple orders', r.opts);
    expect(res).toEqual({ ok: true, text: '[library] your data did not answer this (words not used: purple, round)\nlibrary answer [1]', exitCode: 0, source: 'library' });
  });

  /** ONTOLOGY_CONFIG names a file that is not there; the binary answers as 0.2.1 does. `ontologyConfigured` is NOT injected: the real check runs. */
  const badConfig = (lib: 'ok' | 'missing' = 'ok'): { opts: AskAnythingOptions; calls: Rig['calls'] } => {
    const r = rig({ sh: 'echo "error: ONTOLOGY_CONFIG names $ONTOLOGY_CONFIG, which does not exist. No other config is used in its place: fix the path." >&2; exit 1' }, { lib });
    const { ontologyConfigured: _drop, ...opts } = r.opts;
    return { opts: { ...opts, env: { ONTOLOGY_CONFIG: path.join(dir, 'nope.json'), CORTEX_HOME: dir, HOME: dir, PATH: '/usr/bin:/bin' } }, calls: r.calls };
  };
  it('a missing ONTOLOGY_CONFIG file is shown in one line before the library answers', async () => {
    const r = badConfig();
    const res = await askAnything('how many orders', r.opts);
    expect(res).toMatchObject({ ok: true, exitCode: 0, source: 'library' });
    expect(res.text).toBe(`[library] the data source could not be read: ONTOLOGY_CONFIG names ${path.join(dir, 'nope.json')}, which does not exist. No other config is used in its place: fix the path.\nlibrary answer [1]`);
    expect(r.calls().data.length).toBe(1);
  });
  it('a question the data binary is never given (leading "--") is not reported as an unreadable data source', async () => {
    const r = badConfig();
    expect((await askAnything('--weird thing', r.opts)).text).toBe('[library]\nlibrary answer [1]');
    expect(r.calls().data).toEqual([]);
  });
  it('a missing ONTOLOGY_CONFIG and no librarian: the data error is the result, not "not installed"', async () => {
    const r = badConfig('missing');
    const res = await askAnything('how many orders', r.opts);
    expect(res).toMatchObject({ ok: false, exitCode: 1, source: 'data' });
    expect(res.status).toBeUndefined();
    expect(res.text).toMatch(/^\[data\]\nerror: ONTOLOGY_CONFIG names .*nope\.json, which does not exist/);
  });
});

describe.runIf(posix)('/data never falls back', () => {
  it('unanswerable and failures stay data results; the librarian is never run', async () => {
    const r = rig(answer('unanswerable', { missing: ['x'] }));
    const u = await askDataFromText('how do I add a slash command', { resolveBinary: r.opts.resolveOntologyBinary });
    expect(u).toMatchObject({ ok: false, status: 'unanswerable' });
    const f = rig({ sh: 'echo "error: bad config" >&2; exit 1' });
    expect(await askDataFromText('q', { resolveBinary: f.opts.resolveOntologyBinary })).toEqual({ ok: false, text: 'error: bad config', exitCode: 1 });
    expect(r.calls().lib).toEqual([]);
    expect(f.calls().lib).toEqual([]);
    expect(await askDataFromText('q', { resolveBinary: () => null })).toEqual({ ok: false, text: ONTOLOGY_NOT_INSTALLED, exitCode: 2 });
  });
});
