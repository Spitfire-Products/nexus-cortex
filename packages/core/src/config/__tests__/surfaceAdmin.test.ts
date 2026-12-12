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
  it('ontology: reports the config file it finds (existence only) or says to create one', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    const cfg = path.join(dir, 'o.json'); fs.writeFileSync(cfg, '{}');
    const withCfg = (await surfaceStatusLines('ontology', { env: { PATH: dir, ONTOLOGY_CONFIG: cfg }, cwd: dir, home: dir })).join('\n');
    expect(withCfg).toContain(`config: ${cfg}`);
    const without = (await surfaceStatusLines('ontology', { env: { PATH: dir }, cwd: dir, home: dir })).join('\n');
    expect(without).toMatch(/config: none — create ~\/\.cortex\/ontology\.json/);
  });
  it('specs name the env switch, package, server and the three tools of each surface', () => {
    expect(SURFACE_SPECS.librarian).toMatchObject({ envKey: 'NEXUS_LIBRARIAN', packageName: '@nexus-cortex/librarian', server: 'nexus-librarian', tools: ['corpus_list', 'corpus_search', 'corpus_answer'] });
    expect(SURFACE_SPECS.ontology).toMatchObject({ envKey: 'NEXUS_ONTOLOGY', packageName: '@nexus-cortex/ontology', server: 'nexus-ontology', tools: ['data_describe', 'data_query', 'data_sql'] });
    expect(resolveSurface('librarian', {}).on).toBe(false); expect(resolveSurface('ontology', {}).on).toBe(false);
  });
});
