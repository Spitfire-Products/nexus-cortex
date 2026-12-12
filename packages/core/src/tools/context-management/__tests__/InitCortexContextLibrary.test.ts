/**
 * The ONE `## Library` pointer section of the generated CORTEX.md (NEXUS_LIBRARIAN on|auto + a corpus in scope). The harness's CORTEX.md generation is the scan
 * PROMPT (`/init` and the InitCortexContext tool hand it to the model, which writes the file), so "byte-identical" means this prompt: without a corpus in scope
 * it is exactly what it was before — no section, no extra line, no extra key on the scan result.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const state = vi.hoisted(() => ({ using: false }));
vi.mock('../../../config/localLibrarian.js', async (orig) => ({ ...(await orig<object>()), resolveLibrarian: () => ({ on: state.using, using: state.using, mode: 'on', reason: 'test' }) }));

import { InitCortexContext } from '../InitCortexContext.js';

let tmp: string; let proj: string; let home: string; const was = { HOME: process.env.HOME, CORTEX_HOME: process.env.CORTEX_HOME, LIBRARIAN_CONFIG: process.env.LIBRARIAN_CONFIG };
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'initlib-')); proj = path.join(tmp, 'project'); home = path.join(tmp, 'home');
  fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(path.join(home, '.cortex'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'vitest' }, dependencies: { zod: '^3.0.0' } })); fs.writeFileSync(path.join(proj, 'README.md'), '# Demo\nA demo project.\n');
  process.env.HOME = home; process.env.CORTEX_HOME = home; delete process.env.LIBRARIAN_CONFIG; state.using = false;
});
afterEach(() => { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete (process.env as Record<string, string | undefined>)[k]; else (process.env as Record<string, string | undefined>)[k] = v; } fs.rmSync(tmp, { recursive: true, force: true }); });
const register = (corpora: unknown[]) => fs.writeFileSync(path.join(home, '.cortex', 'corpora.json'), JSON.stringify({ corpora }));
const SECTION = '## Library\n\nThis project has a searchable document library (`docs`). Use the `nexus-librarian__corpus_search` tool for questions about the project\'s documents; the user can ask with `/ask`.';

describe('no corpus in scope ⇒ the generated prompt is untouched', () => {
  it('surface off, or on without a corpus, or a corpus elsewhere: no section, no key on the scan, identical prompt', async () => {
    const baseline = InitCortexContext.formatScanAsPrompt(await InitCortexContext.scan(proj, { librarySection: null }));
    expect(baseline).not.toMatch(/Library|nexus-librarian/);
    state.using = false; register([{ id: 'docs', paths: [proj], root: proj }]);                       // off: a registry alone changes nothing
    const off = await InitCortexContext.scan(proj); expect('librarySection' in off).toBe(false); expect(InitCortexContext.formatScanAsPrompt(off)).toBe(baseline);
    state.using = true; register([]);                                                                  // on, no corpus
    const none = await InitCortexContext.scan(proj); expect('librarySection' in none).toBe(false); expect(InitCortexContext.formatScanAsPrompt(none)).toBe(baseline);
    register([{ id: 'elsewhere', paths: ['/x'], root: path.join(tmp, 'elsewhere') }]);                 // on, a corpus that does not cover this folder
    expect(InitCortexContext.formatScanAsPrompt(await InitCortexContext.scan(proj))).toBe(baseline);
  });
  it('the global scope never gets the section', async () => {
    state.using = true; register([{ id: 'docs', paths: [proj], root: proj }]);
    expect('librarySection' in (await InitCortexContext.scan(proj, { scope: 'global' }))).toBe(false);
  });
  it('execute() with no data sources is the same message as before', async () => {
    const a = await InitCortexContext.execute({ dry_run: true } as never, proj);
    const b = await InitCortexContext.execute({ dry_run: true } as never, proj, { dataSources: [] });
    expect(b.message).toBe(a.message); expect(a.message).not.toMatch(/Library/);
  });
});

describe('a corpus in scope ⇒ exactly one short section, and only that', () => {
  it('scan carries the section; the prompt adds ONE block before "Write the file to" and nothing else changes', async () => {
    const baseline = InitCortexContext.formatScanAsPrompt(await InitCortexContext.scan(proj, { librarySection: null }));
    state.using = true; register([{ id: 'docs', paths: [proj], root: proj }]);
    const scan = await InitCortexContext.scan(proj); expect(scan.librarySection).toBe(SECTION);
    const prompt = InitCortexContext.formatScanAsPrompt(scan);
    expect(prompt).toContain('```markdown\n' + SECTION + '\n```');
    expect((prompt.match(/^## Library$/gm) ?? []).length).toBe(1); expect((prompt.match(/nexus-librarian__corpus_search/g) ?? []).length).toBe(1);
    // removing the added block gives the baseline back: the rest of the prompt is untouched
    const added = prompt.slice(prompt.indexOf('## Library section'), prompt.indexOf('Write the file to:'));
    expect(prompt.replace(added, '')).toBe(baseline);
    expect(prompt).not.toMatch(/document text|passage/i);
  });
  it('data sources (ontology) ride in the same section as ONE line, only when a library is in scope; never values', async () => {
    state.using = true; register([{ id: 'docs', paths: [proj], root: proj }]);
    const scan = await InitCortexContext.scan(proj, { dataSources: ['sqlite data/app.db', 'connection-variables .env'] });
    expect(scan.librarySection).toBe(`${SECTION}\nData sources found here (not connected): sqlite data/app.db, connection-variables .env`);
    register([]); expect('librarySection' in (await InitCortexContext.scan(proj, { dataSources: ['sqlite x.db'] }))).toBe(false);   // no library => nothing, data sources included
  });
  it('an existing hand-written CORTEX.md is told to replace an older Library section; the file tree and scan data are unchanged', async () => {
    state.using = true; register([{ id: 'docs', paths: [proj], root: proj }]);
    const p = InitCortexContext.formatScanAsPrompt(await InitCortexContext.scan(proj));
    expect(p).toMatch(/replace any older `## Library` section/); expect(p).toContain('### File Structure');
  });
});

// One writer per fact (2026-12-10): orient's machine-authored block owns the library / data facts when it carries them; the scan prompt then yields.
const MACHINE = (extra: string) => `# CORTEX.md (mechanical orient scan — refine with init_cortex_context)\n\n<!-- orient:auto:begin -->\n## Project\ndemo — see README for details.\n\n## Structure (top level)\n- src${extra}\n<!-- orient:auto:end -->\n`;
const MACHINE_LIB = '\n\n## Library\n- A searchable document library covers this folder ("docs"): ask it with `nexus-librarian ask "<question>"` before grepping documents (cited passages).';
const writeDoc = (text: string) => { fs.mkdirSync(path.join(proj, '.cortex'), { recursive: true }); fs.writeFileSync(path.join(proj, '.cortex', 'CORTEX.md'), text); };

describe('the orient block owns the library fact ⇒ the scan prompt states it once, not twice', () => {
  it('a block that already says "## Library": the scan drops its own section, tells the model to keep the block as is, and nothing else changes', async () => {
    state.using = true; register([{ id: 'docs', paths: [proj], root: proj }]);
    writeDoc(MACHINE(''));                                                      // block without the fact: today\'s behaviour (the section is generated)
    const before = await InitCortexContext.scan(proj); expect(before.librarySection).toBe(SECTION);
    const pBefore = InitCortexContext.formatScanAsPrompt(before);
    expect(pBefore).not.toMatch(/machine-authored/); expect(pBefore).toMatch(/replace any older `## Library` section/);
    writeDoc(MACHINE(MACHINE_LIB));                                             // block with the fact: one writer
    const scan = await InitCortexContext.scan(proj); expect('librarySection' in scan).toBe(false);
    const p = InitCortexContext.formatScanAsPrompt(scan);
    expect(p).toMatch(/machine-authored and already states the library \/ data-source facts/);
    expect(p).not.toContain('## Library section'); expect(p).not.toMatch(/replace any older/); expect(p).not.toContain('nexus-librarian__corpus_search');
    expect((p.match(/^## Library$/gm) ?? []).length).toBe(1);                   // only the existing doc's own block (shown to the model as context)
  });
  it('the ontology detect line is not lost: it stays as its own small section, with its own instruction (it never asks to replace the block\'s Library section)', async () => {
    state.using = true; register([{ id: 'docs', paths: [proj], root: proj }]);
    writeDoc(MACHINE(MACHINE_LIB));
    const scan = await InitCortexContext.scan(proj, { dataSources: ['sqlite data/app.db'] });
    expect(scan.librarySection).toBe('## Data sources\n\nData sources found here (not connected): sqlite data/app.db');
    const p = InitCortexContext.formatScanAsPrompt(scan);
    expect(p).toContain('## Data sources section'); expect(p).toContain('```markdown\n## Data sources\n\nData sources found here (not connected): sqlite data/app.db\n```');
    expect(p).not.toMatch(/replace any older `## Library`/); expect(p).not.toContain('nexus-librarian__corpus_search');
  });
  it('a block with only the connected-data fact does not remove the library section (that fact is still the scan\'s)', async () => {
    state.using = true; register([{ id: 'docs', paths: [proj], root: proj }]);
    writeDoc(MACHINE('\n\n## Data\n- Connected data source ("shop"): ask in plain language with `nexus-ontology ask "<question>"`.'));
    const scan = await InitCortexContext.scan(proj); expect(scan.librarySection).toBe(SECTION);
    expect(InitCortexContext.formatScanAsPrompt(scan)).toMatch(/machine-authored/);
  });
  it('a hand-written CORTEX.md (no markers) that happens to have a Library heading is not an orient block: the section is still generated', async () => {
    state.using = true; register([{ id: 'docs', paths: [proj], root: proj }]);
    writeDoc('# Notes\n\n## Library\nmy own words\n');
    const scan = await InitCortexContext.scan(proj); expect(scan.librarySection).toBe(SECTION);
    expect(InitCortexContext.formatScanAsPrompt(scan)).not.toMatch(/machine-authored/);
  });
});
