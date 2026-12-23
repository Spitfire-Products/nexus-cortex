/** `cortex librarian|ontology status` lines (core owns the logic): resolve reason, package vs PATH binary, corpora count / ontology config. */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { surfaceStatusLines, SURFACE_SPECS, resolveSurface } from '../surfaceAdmin.js';

let dir = '';
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = ''; });
const bin = (name: string, body: string) => { const p = path.join(dir, name); fs.writeFileSync(p, `#!/bin/sh\n${body}\n`); fs.chmodSync(p, 0o755); };

describe('surfaceStatusLines', () => {
  it('librarian off, binary on PATH: says off, counts corpora through the binary (never imports the package)', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    bin('nexus-librarian', `echo '[{"id":"docs"},{"id":"sop"}]'`);
    const lines = await surfaceStatusLines('librarian', { env: { PATH: dir } });
    expect(lines[0]).toMatch(/^librarian: off — NEXUS_LIBRARIAN is not set to on/);
    expect(lines.join('\n')).toMatch(/binary nexus-librarian on PATH: yes/);
    expect(lines.join('\n')).toMatch(/corpora: 2/);
  });
  it('librarian with no corpora configured and no PATH binary', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    const lines = (await surfaceStatusLines('librarian', { env: { PATH: dir } })).join('\n');
    expect(lines).toMatch(/binary nexus-librarian on PATH: no/); expect(lines).toMatch(/corpora: unknown \(the binary is not on PATH\)/);
    bin('nexus-librarian', `echo 'No corpora configured. Create ~/.cortex/corpora.json' >&2; exit 3`);
    expect((await surfaceStatusLines('librarian', { env: { PATH: dir } })).join('\n')).toMatch(/corpora: 0 — add a folder of documents: cortex librarian add <folder>/);
  });
  it('librarian: adds ONE semantic-search line from `doctor --json` (degraded exits 1 and still counts); an older binary, junk or a failing doctor adds nothing', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    const doctor = (json: string, code: number) => bin('nexus-librarian', `case "$1" in list) echo '[{"id":"docs"},{"id":"sop"}]';; doctor) echo '${json}'; exit ${code};; *) echo 'usage: nexus-librarian list | index' >&2; exit 2;; esac`);
    const sem = async () => (await surfaceStatusLines('librarian', { env: { PATH: dir } })).filter((l) => /semantic search/.test(l));
    doctor('{"ok":false,"corpora":[{"id":"docs","status":"degraded","degraded":"timeout"},{"id":"sop","status":"ok"}]}', 1);
    expect(await sem()).toEqual(['  semantic search: DEGRADED — docs (not answering in time): results use word matching only (details: nexus-librarian doctor)']);
    doctor('{"ok":true,"corpora":[{"id":"docs","status":"ok"},{"id":"sop","status":"off"}]}', 0);
    expect(await sem()).toEqual(['  semantic search: ok']);
    doctor('{"ok":true,"corpora":[{"id":"docs","status":"off"}]}', 0);
    expect(await sem()).toEqual(['  semantic search: off (switched off for the libraries checked)']);
    // the lines before it are untouched, and the new one comes right after `corpora:`
    const all = await surfaceStatusLines('librarian', { env: { PATH: dir } }); expect(all[all.findIndex((l) => l.startsWith('  corpora: 2')) + 1]).toMatch(/^  semantic search: off/);
    // old binary: `doctor` is an unknown verb (usage on stderr, exit 2) → no line
    bin('nexus-librarian', `case "$1" in list) echo '[{"id":"docs"}]';; *) echo 'usage: nexus-librarian list | index' >&2; exit 2;; esac`);
    expect(await sem()).toEqual([]);
    doctor('not json at all', 1); expect(await sem()).toEqual([]);
    doctor('[{"id":"docs"}]', 0); expect(await sem()).toEqual([]);
    // a doctor that hangs past the runner timeout adds nothing and does not fail status
    bin('nexus-librarian', `case "$1" in list) echo '[{"id":"docs"}]';; doctor) exec /bin/sleep 5;; esac`);
    const t0 = Date.now(); const slow = await surfaceStatusLines('librarian', { env: { PATH: dir }, run: { timeoutMs: 300 } }); expect(Date.now() - t0).toBeLessThan(3000);
    expect(slow.join('\n')).toMatch(/corpora: 1/); expect(slow.join('\n')).not.toMatch(/semantic search/);
  });
  it('librarian (0.1.1 binary): every registered library with its scope, then what is not searched here and how to reach it; the semantic line says which were not checked', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    const status = JSON.stringify({ cwd: '/work', registered: 3, searchedHere: 1, libraries: [{ id: 'canon-history', inScope: true, everywhere: true, files: 746, lastIndexed: '2026-12-11T22:58:00Z' }, { id: 'knowledge', root: '/k', inScope: false, everywhere: false, files: 38, lastIndexed: '2026-12-11T22:50:00Z', otherTypes: { '.docx': 191, '.pdf': 85 } }, { id: 'cortex-docs', builtin: true, inScope: false, everywhere: false, files: null, lastIndexed: null }] });
    const doctor = JSON.stringify({ ok: true, corpora: [{ id: 'canon-history', status: 'ok' }], libraries: [{ id: 'canon-history', checked: true }, { id: 'knowledge', checked: false }] });
    bin('nexus-librarian', `case "$1" in status) echo '${status}';; doctor) echo '${doctor}';; *) echo '[]';; esac`);
    const text = (await surfaceStatusLines('librarian', { env: { PATH: dir } })).join('\n');
    expect(text).toMatch(/corpora: 3 registered; a question from \/work searches 1 of them/); expect(text).toMatch(/knowledge  in scope here: NO  everywhere: no  38 files, indexed 2026-12-11T22:50:00Z  \(root \/k\)/);
    expect(text).toMatch(/knowledge: not indexed — unsupported type: 191 .docx, 85 .pdf/); expect(text).toMatch(/not searched from here: knowledge — cortex ask --all, cortex ask --corpus <id>, or cortex librarian scope <id> --everywhere/);
    expect(text).toMatch(/semantic search: ok for canon-history; not checked here: knowledge \(out of scope: nexus-librarian doctor --all\)/);
  });
  it('ontology (0.1.1 binary): lists each source with default / reviewed / read-only / in scope, the next step for a draft, and says an agent call asks but a typed command does not', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    const j = JSON.stringify({ sources: [{ name: 'orders', kind: 'sqlite', where: '/d/orders.db', reviewed: false, default: true, inScope: true }, { name: 'shop', kind: 'sqlite', where: '/d/shop.db', reviewed: true, default: false, inScope: false }], message: 'From /d, a question uses "orders".' });
    bin('nexus-ontology', `echo '${j}'`);
    const text = (await surfaceStatusLines('ontology', { env: { PATH: dir }, cwd: dir, home: dir })).join('\n');
    expect(text).toMatch(/sources: 2 connected/); expect(text).toMatch(/\* orders  sqlite  \/d\/orders\.db  \[default · UNREVIEWED draft · read-only · in scope here\]/); expect(text).toMatch(/shop  sqlite  \/d\/shop\.db  \[reviewed · read-only\]/);
    expect(text).toMatch(/next: look at the draft of "orders", then cortex ontology approve orders/); expect(text).toMatch(/when the AGENT calls them you are asked first/); expect(text).toMatch(/the commands you type yourself/);
  });
  it('ontology (0.1.2 binary): a source whose draft predates the package version gets one note line; nothing extra when the field is absent (0.1.1 binary)', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    const j = JSON.stringify({ sources: [{ name: 'shop', kind: 'sqlite', where: '/d/shop.db', reviewed: true, default: true, inScope: false, definitionsNote: 'The definitions for "shop" were drafted by version 0.1.0; this is 0.1.2.' }, { name: 'orders', kind: 'sqlite', where: '/d/orders.db', reviewed: true, default: false, inScope: false }], message: 'm' });
    bin('nexus-ontology', `echo '${j}'`);
    const lines = await surfaceStatusLines('ontology', { env: { PATH: dir }, cwd: dir, home: dir }); const notes = lines.filter((l) => /^ {4}note: /.test(l));
    expect(notes).toEqual(['    note: The definitions for "shop" were drafted by version 0.1.0; this is 0.1.2.']);
  });
  it('ontology: reports the config file it finds (existence only) or says to create one', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    const cfg = path.join(dir, 'o.json'); fs.writeFileSync(cfg, '{}');
    const withCfg = (await surfaceStatusLines('ontology', { env: { PATH: dir, ONTOLOGY_CONFIG: cfg }, cwd: dir, home: dir })).join('\n');
    expect(withCfg).toContain(`config: ${cfg}`);
    const without = (await surfaceStatusLines('ontology', { env: { PATH: dir }, cwd: dir, home: dir })).join('\n');
    expect(without).toMatch(/config: none — create ~\/\.cortex\/ontology\.json/);
  });
  it('ontology: ONTOLOGY_CONFIG naming a missing file is said as such, not replaced by another config that is found', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    fs.mkdirSync(path.join(dir, '.cortex')); fs.writeFileSync(path.join(dir, '.cortex', 'ontology.json'), '{}');
    const gone = path.join(dir, 'nope.json');
    const out = (await surfaceStatusLines('ontology', { env: { PATH: dir, ONTOLOGY_CONFIG: gone }, cwd: dir, home: dir })).join('\n');
    expect(out).toContain(`config: ONTOLOGY_CONFIG names ${gone}, which is not a file that exists`);
    expect(out).not.toContain(`config: ${path.join(dir, '.cortex', 'ontology.json')}`);
  });
  it('specs name the env switch, package, server and the three tools of each surface', () => {
    expect(SURFACE_SPECS.librarian).toMatchObject({ envKey: 'NEXUS_LIBRARIAN', packageName: '@nexus-cortex/librarian', server: 'nexus-librarian', tools: ['corpus_list', 'corpus_search', 'corpus_answer'] });
    expect(SURFACE_SPECS.ontology).toMatchObject({ envKey: 'NEXUS_ONTOLOGY', packageName: '@nexus-cortex/ontology', server: 'nexus-ontology', tools: ['data_describe', 'data_query', 'data_sql'] });
    expect(resolveSurface('librarian', {}).on).toBe(false); expect(resolveSurface('ontology', {}).on).toBe(false);
  });
});

describe('librarian status: level lines and the file-type note (librarian 0.3+ / old binaries / no binary)', () => {
  const mk = () => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-')); };
  const run = async () => (await surfaceStatusLines('librarian', { env: { PATH: dir } })).join('\n');
  const statusJson = (libs: unknown[]) => JSON.stringify({ cwd: '/work', registered: libs.length, searchedHere: 1, libraries: libs });
  const lib = (extra: Record<string, unknown>) => ({ id: 'kb', root: '/k', inScope: true, everywhere: false, files: 3, lastIndexed: '2026-12-17T00:00:00Z', otherTypes: { '.xyz': 4 }, ...extra });

  it('one level line per library under the semantic-search line, from `doctor --json`; a library without the field gets none; degraded keeps its level lines', async () => {
    mk();
    const doctor = JSON.stringify({ ok: true, corpora: [{ id: 'kb', status: 'ok', level: 2, levelNote: 'word matching + neural embeddings ok' }, { id: 'sop', status: 'off', level: 1, levelNote: 'word matching only: semantic search off for this library' }, { id: 'old', status: 'ok' }] });
    bin('nexus-librarian', `case "$1" in list) echo '[{"id":"kb"},{"id":"sop"},{"id":"old"}]';; doctor) echo '${doctor}';; *) echo 'x' >&2; exit 2;; esac`);
    const lines = (await surfaceStatusLines('librarian', { env: { PATH: dir } }));
    const at = lines.findIndex((l) => l.startsWith('  semantic search: ok'));
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1)).toEqual(['    kb  level: 2 (word matching + neural embeddings ok)', '    sop  level: 1 (word matching only: semantic search off for this library)']);
    const deg = JSON.stringify({ ok: false, corpora: [{ id: 'kb', status: 'degraded', degraded: 'absent', level: 1, levelNote: 'word matching only: sgrep absent' }] });
    bin('nexus-librarian', `case "$1" in list) echo '[{"id":"kb"}]';; doctor) echo '${deg}'; exit 1;; *) exit 2;; esac`);
    const d = await surfaceStatusLines('librarian', { env: { PATH: dir } }); const i = d.findIndex((l) => /semantic search: DEGRADED — kb \(sgrep not installed\)/.test(l));
    expect(i).toBeGreaterThan(-1); expect(d[i + 1]).toBe('    kb  level: 1 (word matching only: sgrep absent)');
  });
  it('a level without a note prints the number; control characters in the note are flattened; nothing at all when no library carries the field (older binary)', async () => {
    mk();
    const noNote = JSON.stringify({ ok: true, corpora: [{ id: 'kb', status: 'ok', level: 2 }, { id: 'weird', status: 'ok', level: 1, levelNote: 'a\u001b[31mb' }] });
    bin('nexus-librarian', `case "$1" in list) echo '[{"id":"kb"},{"id":"weird"}]';; doctor) echo '${noNote}';; *) exit 2;; esac`);
    const t = (await run()).split('\n');
    expect(t).toContain('    kb  level: 2'); expect(t.some((l) => l.includes('\u001b'))).toBe(false); expect(t.find((l) => l.startsWith('    weird'))).toMatch(/^ {4}weird {2}level: 1 \(a .*b\)$/);
    const old = JSON.stringify({ ok: true, corpora: [{ id: 'kb', status: 'ok' }] });
    bin('nexus-librarian', `case "$1" in list) echo '[{"id":"kb"}]';; doctor) echo '${old}';; *) exit 2;; esac`);
    const o = await run(); expect(o).toMatch(/semantic search: ok/); expect(o).not.toMatch(/level:/);
  });
  it('no binary on PATH: no level line and no file-type note, status still answers', async () => {
    mk();
    const t = await run(); expect(t).toMatch(/corpora: unknown \(the binary is not on PATH\)/); expect(t).not.toMatch(/level:|--ext/);
  });
  it('unsupported-type line: names what the binary reports it can read only when the binary shows it (extraction / level present); an old binary gets no claim at all', async () => {
    mk();
    const doctor = JSON.stringify({ ok: true, corpora: [{ id: 'kb', status: 'ok' }] });
    // 0.3+ shape: `level` (and `extraction`) are present
    bin('nexus-librarian', `case "$1" in status) echo '${statusJson([lib({ level: 1, levelNote: 'word matching only: sgrep absent' })])}';; doctor) echo '${doctor}';; *) echo '[]';; esac`);
    let t = await run();
    expect(t).toMatch(/kb: not indexed — unsupported type: 4 \.xyz \(types this library was not told to read: add them with --ext; Word, Excel, PDF and CSV files are read when their type is listed\)/);
    expect(t).not.toMatch(/are not read in this version/); expect(t).not.toMatch(/PDF, Word and Excel are not read/);
    // extraction alone is enough to show the binary reads them
    bin('nexus-librarian', `case "$1" in status) echo '${statusJson([lib({ extraction: { formats: [], complete: true } })])}';; doctor) echo '${doctor}';; *) echo '[]';; esac`);
    expect(await run()).toMatch(/--ext; Word, Excel, PDF and CSV files are read when their type is listed/);
    // 0.1.1 shape: neither field -> the types are named and nothing is claimed about what this version reads
    bin('nexus-librarian', `case "$1" in status) echo '${statusJson([lib({})])}';; doctor) echo '${doctor}';; *) echo '[]';; esac`);
    t = await run(); const line = t.split('\n').find((l) => /unsupported type/.test(l))!;
    expect(line).toBe('      kb: not indexed — unsupported type: 4 .xyz'); expect(t).not.toMatch(/--ext/);
  });
});
