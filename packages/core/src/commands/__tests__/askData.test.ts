import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  askData, askDataFromText, parseDataInput, parseDataAnswer, buildOntologyArgs, renderDataAnswer, ontologyAvailable, ontologyConfigured, ontologyConfigFiles,
  ONTOLOGY_NOT_INSTALLED, DATA_USAGE, withHarnessSetupWording, type DataAnswer,
} from '../askData.js';

const posix = process.platform !== 'win32';
let dir = '';
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = ''; });

/** A throw-away `nexus-ontology` script (injected through resolveBinary — PATH stays untouched). */
function fakeBin(body: string): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-data-'));
  const bin = path.join(dir, 'nexus-ontology');
  fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`); fs.chmodSync(bin, 0o755);
  return bin;
}
/** Make the fake print this object as JSON and exit with the ontology's own convention (0 only for ok). */
function jsonBin(a: DataAnswer): string {
  const bin = fakeBin('cat "$0.json"; exit ' + (a.status === 'ok' ? 0 : 1));
  fs.writeFileSync(bin + '.json', JSON.stringify(a));
  return bin;
}

// Realistic answers, shaped by packages/ontology/src/types.ts `Answer`.
const okAnswer: DataAnswer = {
  status: 'ok',
  question: 'total cost of 4130 waste, 2 to 4 in OD tubes, last quarter',
  columns: [{ name: 'waste_cost', unit: 'USD' }],
  rows: [{ waste_cost: 18423.5 }],
  units: { waste_cost: 'USD' },
  explain: ['fetch sf_scrap_events where reason in (dross, bad_bend, material_defect, drop_off)', 'join sf_parts on part', 'sum(qty * length_in * cost_per_in)'],
  definitionsUsed: [{ id: 'waste_cost', kind: 'metric', definition: 'scrap qty x length x material cost per inch; setup scrap is not waste' }],
  interpretedTime: { from: '2026-07-01', to: '2026-09-30', kind: 'last_quarter', label: 'last quarter (Q3 2026)' },
  interpretation: ['"4130" read as material AISI 4130', '"over 2 in diameter and below 4 in" read as 2 < OD < 4'],
  summary: 'waste_cost = 18423.5 USD',
  warnings: [],
  semanticQuery: { metric: 'waste_cost', filters: [{ dimension: 'part.material', op: 'eq', value: '4130' }, { dimension: 'part.od_in', op: 'gt', value: 2 }], time: { from: '2026-07-01', to: '2026-09-30', kind: 'last_quarter', label: 'last quarter' } },
};
const ambiguousAnswer: DataAnswer = {
  status: 'ambiguous',
  columns: [], rows: [], units: {}, explain: [], definitionsUsed: [], interpretation: [], warnings: [],
  summary: 'Which cost? [material] material cost | [full] fully loaded cost',
  clarifications: [{ kind: 'metric', mention: 'cost', question: 'Which "cost" do you mean?', interpretations: [{ id: 'material', label: 'material cost', definition: 'purchase price of the tube' }, { id: 'full', label: 'fully loaded cost' }] }],
};
const unanswerableAnswer: DataAnswer = {
  status: 'unanswerable', columns: [], rows: [], units: {}, explain: [], definitionsUsed: [], interpretation: ['no table holds shipping dates'], warnings: [],
  summary: 'Cannot answer: missing eb_material_costs. no table holds shipping dates', missing: ['eb_material_costs'], reason: 'missing_table',
};
const refusedAnswer: DataAnswer = {
  status: 'refused', columns: [], rows: [], units: {}, explain: [], definitionsUsed: [], interpretation: [], warnings: [],
  summary: 'Refused: operator identity is excluded by governance', reason: 'governance',
};

describe('renderDataAnswer', () => {
  it('partial: the label names the ignored words right after it (0.1.2); no words, no dash; plain ok unchanged', () => {
    expect(renderDataAnswer({ ...okAnswer, partial: true, ignored: ['stamped', 'lot'] }).split('\n')[0]).toBe('[ok, partial — not used: stamped, lot] waste_cost = 18423.5 USD');
    expect(renderDataAnswer({ ...okAnswer, partial: true }).split('\n')[0]).toBe('[ok, partial] waste_cost = 18423.5 USD'); expect(renderDataAnswer(okAnswer).split('\n')[0]).toBe('[ok] waste_cost = 18423.5 USD');
  });
  it('ok: summary, table with units, time resolution, interpretation, computation, definitions, query', () => {
    const t = renderDataAnswer(okAnswer);
    expect(t.split('\n')[0]).toBe('[ok] waste_cost = 18423.5 USD');
    expect(t).toMatch(/waste_cost \(USD\)\n-+\n18,423\.5/);
    expect(t).toContain('time: last quarter (Q3 2026) -> 2026-07-01..2026-09-30');
    expect(t).toContain('interpretation:\n  - "4130" read as material AISI 4130');
    expect(t).toContain('how it was computed:\n  fetch sf_scrap_events');
    expect(t).toContain('definitions used:\n  metric waste_cost: scrap qty');
    expect(t).toContain('query: metric waste_cost; part.material eq "4130"; part.od_in gt 2; time last quarter 2026-07-01..2026-09-30');
    expect(t).not.toContain('warnings:');
  });
  it('ok: caps the rows shown and says how many more', () => {
    const rows = Array.from({ length: 27 }, (_, i) => ({ material: `m${i}`, cost: i }));
    const t = renderDataAnswer({ ...okAnswer, columns: [{ name: 'material' }, { name: 'cost' }], rows, interpretedTime: undefined });
    expect(t).toContain('m19');
    expect(t).not.toContain('m20');
    expect(t).toContain('... 7 more rows (showing 20 of 27)');
    expect(renderDataAnswer({ ...okAnswer, columns: [{ name: 'material' }, { name: 'cost' }], rows }, { maxRows: 26 })).toContain('... 1 more row (showing 26 of 27)');
  });
  it('ok: no columns declared → the row keys are the header; warnings are listed', () => {
    const t = renderDataAnswer({ status: 'ok', rows: [{ a: 1, b: null }], summary: 's', warnings: ['3 rows had no cost'] });
    expect(t).toMatch(/a {2}b\n-+ {2}-+\n1/);
    expect(t).toContain('warnings:\n  ! 3 rows had no cost');
  });
  it('ambiguous: hands the question back with every choice and the exact --choose to add', () => {
    const t = renderDataAnswer(ambiguousAnswer);
    expect(t.split('\n')[0]).toMatch(/^\[ambiguous\]/);
    expect(t).toContain('? Which "cost" do you mean?');
    expect(t).toContain('   [material] material cost  = purchase price of the tube\n       -> add: --choose "cost=material"');
    expect(t).toContain('   [full] fully loaded cost\n       -> add: --choose "cost=full"');
    expect(t).not.toContain('Which cost? [material]');   // the joined summary would only repeat the choices
  });
  it('unanswerable: reason, what is missing', () => {
    const t = renderDataAnswer(unanswerableAnswer);
    expect(t).toContain('[unanswerable] Cannot answer: missing eb_material_costs.');
    expect(t).toContain('reason: missing_table');
    expect(t).not.toContain('missing:');   // the summary already names it
    expect(renderDataAnswer({ ...unanswerableAnswer, summary: 'Cannot answer.' })).toContain('missing: eb_material_costs');
    expect(t).toContain('interpretation:\n  - no table holds shipping dates');
  });
  it('refused: the reason is shown once (omitted when the summary already says it)', () => {
    expect(renderDataAnswer(refusedAnswer)).toBe('[refused] Refused: operator identity is excluded by governance');
    expect(renderDataAnswer({ ...refusedAnswer, reason: 'source_error', summary: 'Could not read the data source: ECONNREFUSED' }))
      .toBe('[refused] Could not read the data source: ECONNREFUSED\nreason: source_error');
  });
  it('strips terminal control sequences that came out of a database value', () => {
    const t = renderDataAnswer({ ...okAnswer, rows: [{ waste_cost: '1\u001b[2J\u001b]0;pwn\u0007\nx' }] });
    expect(t).not.toMatch(/\u001b/);
    expect(t).not.toContain('pwn');
  });
});

describe('parseDataAnswer', () => {
  it('accepts an Answer, rejects other output', () => {
    expect(parseDataAnswer(JSON.stringify(okAnswer))?.status).toBe('ok');
    expect(parseDataAnswer('error: unknown data source "x"')).toBeUndefined();
    expect(parseDataAnswer('{"hello":1}')).toBeUndefined();
    expect(parseDataAnswer('{"status":"maybe"}')).toBeUndefined();
    expect(parseDataAnswer('[1,2]')).toBeUndefined();
    expect(parseDataAnswer('')).toBeUndefined();
  });
});

describe('parseDataInput', () => {
  it('plain words are the question', () => {
    expect(parseDataInput('how many tubes')).toEqual({ question: 'how many tubes' });
  });
  it('--source and --choose lead the line (any order, = form, repeatable, quoted values)', () => {
    expect(parseDataInput('--source plant --choose cost=material --choose "waste kind=dross" total waste')).toEqual({ question: 'total waste', source: 'plant', choose: ['cost=material', 'waste kind=dross'] });
    expect(parseDataInput(`--choose='a=b c' --source=x q`)).toEqual({ question: 'q', source: 'x', choose: ['a=b c'] });
  });
  it('flags after the question stay part of the question', () => {
    expect(parseDataInput('what about --source here')).toEqual({ question: 'what about --source here' });
  });
  it('shell metacharacters are kept verbatim', () => {
    const q = `what is "$(rm -rf ~)" and \`id\`; echo 'hi' | cat`;
    expect(parseDataInput(`--source s ${q}`).question).toBe(q);
  });
  it('malformed flags are errors', () => {
    expect(parseDataInput('--choose nokv q').error).toMatch(/key=value/);
    expect(parseDataInput('--choose =v q').error).toMatch(/key=value/);
    expect(parseDataInput('--source').error).toMatch(/needs a value/);
    expect(parseDataInput('--source --choose a=b q').error).toMatch(/source name/);
    expect(parseDataInput('   ')).toEqual({ question: '' });
  });
});

describe('buildOntologyArgs', () => {
  it('the question is ONE element; source, choices and --json follow it', () => {
    expect(buildOntologyArgs({ question: 'a b c' })).toEqual(['ask', 'a b c', '--json']);
    expect(buildOntologyArgs({ question: 'q', source: 'plant', choose: ['a=b', 'c=d'] })).toEqual(['ask', 'q', '--source', 'plant', '--choose', 'a=b', '--choose', 'c=d', '--json']);
  });
});

describe('renderDataAnswer: unreviewed (auto-drafted) definitions', () => {
  const W = 'These definitions were drafted automatically and have not been reviewed; treat the figures as provisional (approve with: nexus-ontology approve shop).';
  it('says so on its own line right under the headline, once (not repeated under warnings); other warnings stay in the list', () => {
    const t = renderDataAnswer({ status: 'ok', summary: 'total qty = 26', unreviewed: true, warnings: [W, 'a value spelling was not sampled'] });
    expect(t.split('\n').slice(0, 3)).toEqual(['[ok] total qty = 26', '', `!! UNREVIEWED: ${W}`]);
    expect(t.split(W).length - 1).toBe(1); expect(t).toMatch(/warnings:\n {2}! a value spelling was not sampled/);
  });
  it('an answer without the flag renders exactly as before (the sentence, if some other source ever carried it, stays a plain warning)', () => {
    expect(renderDataAnswer({ status: 'ok', summary: 's', warnings: ['w1'] })).toBe('[ok] s\n\nwarnings:\n  ! w1');
    expect(renderDataAnswer({ status: 'ok', summary: 's', warnings: [W] })).not.toMatch(/UNREVIEWED/);
  });
});

describe('askData', () => {
  it('empty question → usage; "--" question → refused (the child has no separator); nothing spawned', async () => {
    const boom = { resolveBinary: () => { throw new Error('must not resolve'); } };
    expect(await askData({ question: ' ' }, boom)).toEqual({ ok: false, text: DATA_USAGE, exitCode: 2 });
    const r = await askData({ question: '--drop everything' }, boom);
    expect(r.ok).toBe(false); expect(r.text).toMatch(/cannot start with "--"/);
  });
  it('not installed → the NOT_INSTALLED text, exit 2, no status', async () => {
    expect(await askData({ question: 'x' }, { resolveBinary: () => null })).toEqual({ ok: false, text: ONTOLOGY_NOT_INSTALLED, exitCode: 2 });
    expect(ONTOLOGY_NOT_INSTALLED).toContain('npm install -g @nexus-cortex/ontology');
    expect(ONTOLOGY_NOT_INSTALLED).toContain('~/.cortex/ontology.json'); expect(ONTOLOGY_NOT_INSTALLED).toContain('cortex ontology connect');
  });
  it.runIf(posix)('hands a hostile question over as ONE argv element, unchanged', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-data-'));
    const out = path.join(dir, 'args.txt');
    const bin = path.join(dir, 'nexus-ontology');
    fs.writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a" >> "${out}"; done\necho '{"status":"ok","summary":"fine"}'\n`); fs.chmodSync(bin, 0o755);
    const q = `what is "$(touch ${dir}/pwned)" \`touch ${dir}/pwned2\`; touch ${dir}/pwned3 && echo 'x'`;
    const r = await askDataFromText(`--source plant --choose cost=material ${q}`, { resolveBinary: () => bin });
    expect(r).toEqual({ ok: true, text: '[ok] fine', exitCode: 0, status: 'ok' });
    expect(fs.readFileSync(out, 'utf8').split('\0').slice(0, -1)).toEqual(['ask', q, '--source', 'plant', '--choose', 'cost=material', '--json']);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('pwned'))).toEqual([]);
  });
  it.runIf(posix)('each of the four statuses: status parsed, text rendered, ok only for ok, exit code from the child', async () => {
    const ok = await askData({ question: 'q' }, { resolveBinary: () => jsonBin(okAnswer) });
    expect(ok).toMatchObject({ ok: true, exitCode: 0, status: 'ok' }); expect(ok.text).toMatch(/^\[ok\] waste_cost = 18423\.5 USD/);
    for (const a of [ambiguousAnswer, unanswerableAnswer, refusedAnswer]) {
      const r = await askData({ question: 'q' }, { resolveBinary: () => jsonBin(a) });
      expect(r).toMatchObject({ ok: false, exitCode: 1, status: a.status });
      expect(r.text).toMatch(new RegExp(`^\\[${a.status}\\]`));
    }
  });
  it.runIf(posix)('json:true returns the child JSON untouched as text (status still parsed)', async () => {
    const r = await askData({ question: 'q', json: true }, { resolveBinary: () => jsonBin(okAnswer) });
    expect(JSON.parse(r.text)).toEqual(okAnswer); expect(r.status).toBe('ok');
  });
  it.runIf(posix)('non-JSON output is shown raw with an undefined status (success and failure)', async () => {
    const good = await askData({ question: 'q' }, { resolveBinary: () => fakeBin('echo "plain words"') });
    expect(good).toEqual({ ok: true, text: 'plain words', exitCode: 0 });
    expect(good.status).toBeUndefined();
    const bad = await askData({ question: 'q' }, { resolveBinary: () => fakeBin('echo "error: bad config /x/ontology.json: Unexpected token" >&2; exit 1') });
    expect(bad).toEqual({ ok: false, text: 'error: bad config /x/ontology.json: Unexpected token', exitCode: 1 });
    const other = await askData({ question: 'q' }, { resolveBinary: () => fakeBin(`echo '{"foo":1}'; exit 1`) });
    expect(other.status).toBeUndefined(); expect(other.text).toBe('{"foo":1}');
  });
  it.runIf(posix)('timeout → ok:false exit 124, no status, even when partial JSON was printed', async () => {
    const bin = fakeBin(`echo '{"status":"ok","summary":"x"}'; sleep 30`);
    const t0 = Date.now();
    const r = await askData({ question: 'q' }, { resolveBinary: () => bin, timeoutMs: 300 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.ok).toBe(false); expect(r.exitCode).toBe(124); expect(r.status).toBeUndefined(); expect(r.text).toMatch(/timed out/);
  });
});

describe('the built-in demo is never used through the harness', () => {
  it('the child always runs with ONTOLOGY_NO_DEMO=1 (and keeps the rest of the given environment)', async () => {
    const bin = fakeBin(`printf '{"status":"unanswerable","summary":"demo=%s keep=%s","reason":"no_data_source"}' "$ONTOLOGY_NO_DEMO" "$KEEP_ME"; exit 1`);
    const r = await askData({ question: 'waste cost last quarter' }, { resolveBinary: () => bin, env: { ...process.env, KEEP_ME: 'yes' } });
    expect(r.status).toBe('unanswerable'); expect(r.reason).toBe('no_data_source');
    expect(r.text).toContain('demo=1 keep=yes');
  });
});

describe('no data source connected — harness wording', () => {
  const PKG = 'No data source is connected yet. Find candidates with: nexus-ontology detect [dir]   and connect one with: nexus-ontology connect --sqlite <file> | --stdb <database>   (or ask the agent to set it up).';
  const noSource = { status: 'unanswerable', reason: 'no_data_source', summary: PKG, columns: [], rows: [], missing: ['a connected data source'] };
  it('withHarnessSetupWording rewrites only the command prefix, only for reason no_data_source', () => {
    const a = noSource as unknown as DataAnswer;
    const w = withHarnessSetupWording(a);
    expect(w.summary).toBe(PKG.replace('nexus-ontology detect', 'cortex ontology detect').replace('nexus-ontology connect', 'cortex ontology connect'));
    expect(w.summary).not.toContain('nexus-ontology');
    expect(a.summary).toBe(PKG);   // the input is not mutated
    const other = { ...noSource, reason: 'source_error' } as unknown as DataAnswer;
    expect(withHarnessSetupWording(other)).toBe(other);
  });
  it.runIf(posix)('askData shows the cortex form, keeps the package wording out of the text, and leaves --json raw', async () => {
    const bin = jsonBin(noSource as unknown as DataAnswer);
    const r = await askData({ question: 'how many customers' }, { resolveBinary: () => bin });
    expect(r).toMatchObject({ ok: false, status: 'unanswerable', reason: 'no_data_source' });
    expect(r.text).toContain('cortex ontology detect [dir]');
    expect(r.text).toContain('cortex ontology connect --sqlite <file> | --stdb <database>');
    expect(r.text).not.toContain('nexus-ontology');
    const raw = await askData({ question: 'how many customers', json: true }, { resolveBinary: () => bin });
    expect(JSON.parse(raw.text).summary).toBe(PKG);   // machine output is the package's, untouched
  });
});

describe('askDataFromText', () => {
  it('no text → usage; bad flag → error + usage', async () => {
    expect(await askDataFromText('', { resolveBinary: () => null })).toEqual({ ok: false, text: DATA_USAGE, exitCode: 2 });
    const r = await askDataFromText('--choose x q', { resolveBinary: () => null });
    expect(r.ok).toBe(false); expect(r.text).toMatch(/key=value[\s\S]*usage: \/data/);
  });
});

describe('ontology presence / config detection', () => {
  it.runIf(posix)('ontologyAvailable looks at the given PATH', () => {
    const bin = fakeBin('exit 0');
    expect(ontologyAvailable({ PATH: path.dirname(bin) })).toBe(true);
    expect(ontologyAvailable({ PATH: '' })).toBe(false);
  });
  it('config = any of $ONTOLOGY_CONFIG, <cwd>/.cortex/ontology.json, ~/.cortex/ontology.json exists (existence only)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-data-'));
    const cwd = path.join(dir, 'proj'); const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(cwd, '.cortex'), { recursive: true }); fs.mkdirSync(path.join(home, '.cortex'), { recursive: true });
    expect(ontologyConfigFiles({ ONTOLOGY_CONFIG: '/x/y.json' }, cwd, home)).toEqual(['/x/y.json', path.join(cwd, '.cortex', 'ontology.json'), path.join(home, '.cortex', 'ontology.json')]);
    expect(ontologyConfigured({}, cwd, home)).toBe(false);
    fs.writeFileSync(path.join(home, '.cortex', 'ontology.json'), 'not even json');
    expect(ontologyConfigured({}, cwd, home)).toBe(true);
    fs.rmSync(path.join(home, '.cortex', 'ontology.json'));
    fs.writeFileSync(path.join(cwd, '.cortex', 'ontology.json'), '{}');
    expect(ontologyConfigured({}, cwd, home)).toBe(true);
    fs.rmSync(path.join(cwd, '.cortex', 'ontology.json'));
    const envCfg = path.join(dir, 'cfg.json'); fs.writeFileSync(envCfg, '{}');
    expect(ontologyConfigured({ ONTOLOGY_CONFIG: envCfg }, cwd, home)).toBe(true);
    expect(ontologyConfigured({ ONTOLOGY_CONFIG: path.join(dir, 'missing.json') }, cwd, home)).toBe(false);
  });
});

describe('ontology 0.2.0 fields: trust, the citation line, harness wording', () => {
  const base: DataAnswer = { status: 'ok', summary: 'number of orders = 3', columns: [{ name: 'order_count' }], rows: [{ order_count: 3 }], warnings: [] };
  const sources = { tables: ['orders'], columns: ['orders.id'], joins: ['order_tube'], definitions: [{ kind: 'entity', id: 'order', trust: 'reviewed' }, { kind: 'metric', id: 'order_count', trust: 'certified' }, { kind: 'join', id: 'order_tube', trust: 'draft' }], ontologyRevision: 5, ontologyHash: 'abcdef0123456789abcdef' };
  it('shows the trust level under the headline and a "from:" line with the tables, definitions and revision', () => {
    const t = renderDataAnswer({ ...base, trust: 'draft', draftDefinitions: ['join:order_tube'], sources });
    expect(t.split('\n').slice(0, 2)).toEqual(['[ok] number of orders = 3', 'trust: draft — draft: join:order_tube']);
    expect(t).toContain('from: tables orders; joins order_tube; definitions metric order_count (certified), join order_tube (draft); revision 5 (abcdef012345)');
  });
  it('an answer from an older package (no trust, no sources) renders exactly as before', () => {
    const t = renderDataAnswer(base); expect(t).not.toMatch(/trust:|from:/);
  });
  it('the trust line sits after the UNREVIEWED line and a non-ok answer has none', () => {
    const W = 'These definitions were drafted automatically and have not been reviewed; treat the figures as provisional (approve with: nexus-ontology approve shop).';
    expect(renderDataAnswer({ ...base, unreviewed: true, trust: 'draft', warnings: [W] }).split('\n').slice(0, 4)).toEqual(['[ok] number of orders = 3', 'trust: draft', '', `!! UNREVIEWED: ${W.replace('nexus-ontology approve', 'nexus-ontology approve')}`]);
    expect(renderDataAnswer({ status: 'unanswerable', summary: 'Cannot answer', trust: 'draft' })).not.toMatch(/trust:/);
  });
  it('the harness wording also covers the DRAFT warning and the new verbs', () => {
    const a = withHarnessSetupWording({ ...base, warnings: ['DRAFT: this answer relies on definitions nobody has reviewed: join:order_tube. A person can review them (nexus-ontology certify, or approve a proposal).', 'other nexus-ontology review text stays'] });
    expect(a.warnings![0]).toMatch(/\(cortex ontology certify, or approve/); expect(a.warnings![1]).toBe('other nexus-ontology review text stays');
  });
});


describe('ontology 0.2.1: a question with words nothing used is NOT ANSWERED', () => {
  // shaped as nexus-ontology 0.2.1 prints it: no figure, `droppedWords`, and `partial` / `ignored` still set
  const SUMMARY = 'Cannot answer: no definition for "purple". Not used: purple. No figure is given, because it would answer a different question.';
  const dropped: DataAnswer = {
    status: 'unanswerable', reason: 'dropped_words', summary: SUMMARY, droppedWords: ['purple'], partial: true, ignored: ['purple'], missing: ['a definition for "purple"'],
    columns: [], rows: [], units: {}, explain: [], definitionsUsed: [{ id: 'order_count', kind: 'metric', definition: 'number of orders' }], interpretation: ['ignored words (not part of any definition): purple'], warnings: [],
  };
  it('says NOT ANSWERED with the package message and the dropped words; never "partial"', () => {
    const t = renderDataAnswer(dropped);
    expect(t.split('\n').slice(0, 2)).toEqual([`[NOT ANSWERED] ${SUMMARY}`, 'words not used: purple']);
    expect(t).not.toMatch(/partial|\[unanswerable|definitions used|reason:|missing:/);
  });
  it('never shows a figure, even if the object carried one', () => {
    const t = renderDataAnswer({ ...dropped, rows: [{ order_count: 41 }], columns: [{ name: 'order_count' }], explain: ['count orders = 41'], trust: 'reviewed', semanticQuery: { metric: 'order_count' } });
    expect(t).toMatch(/^\[NOT ANSWERED\]/); expect(t).not.toMatch(/41|how it was computed|query:|trust:/);
  });
  it('unreviewed definitions: the warning comes after the dropped words, not between them and the headline', () => {
    const w = 'These definitions were drafted automatically and have not been reviewed; treat the figures as provisional (approve with: nexus-ontology approve shop).';
    expect(renderDataAnswer({ ...dropped, unreviewed: true, warnings: [w] }).split('\n').slice(0, 4)).toEqual([`[NOT ANSWERED] ${SUMMARY}`, 'words not used: purple', '', `!! UNREVIEWED: ${w}`]);
  });
  it('unknown_value: the same form, with the words as given', () => {
    const t = renderDataAnswer({ ...dropped, reason: 'unknown_value', droppedWords: ['Legal', 'department'], ignored: ['Legal', 'department'] });
    expect(t).toMatch(/^\[NOT ANSWERED\] /); expect(t).toContain('words not used: Legal, department'); expect(t).not.toContain('partial');
  });
  it('an answer that is not ok never carries the word "partial"; without droppedWords it keeps its status (an older package does not send the field)', () => {
    const old = renderDataAnswer({ status: 'unanswerable', summary: 'Cannot answer: missing x.', partial: true, ignored: ['lot'] });
    expect(old).toBe('[unanswerable — not used: lot] Cannot answer: missing x.');
    expect(renderDataAnswer({ status: 'refused', summary: 'Refused', partial: true })).toBe('[refused] Refused');
    // a malformed field is not trusted and does not crash
    expect(renderDataAnswer({ status: 'unanswerable', summary: 's', droppedWords: 'purple' as unknown as string[] })).toBe('[unanswerable] s');
  });
  it.runIf(posix)('askData: text is NOT ANSWERED, exit 1, the words are on the result; --json is the package object unchanged', async () => {
    const bin = jsonBin(dropped);
    const r = await askData({ question: 'how many purple orders' }, { resolveBinary: () => bin });
    expect(r).toMatchObject({ ok: false, exitCode: 1, status: 'unanswerable', reason: 'dropped_words', droppedWords: ['purple'] });
    expect(r.text.startsWith('[NOT ANSWERED] ')).toBe(true);
    const raw = await askData({ question: 'how many purple orders', json: true }, { resolveBinary: () => bin });
    expect(JSON.parse(raw.text)).toEqual(dropped);
  });
  it('allowPartial adds --allow-partial (and only then)', () => {
    expect(buildOntologyArgs({ question: 'q', source: 's', allowPartial: true })).toEqual(['ask', 'q', '--source', 's', '--allow-partial', '--json']);
    expect(buildOntologyArgs({ question: 'q', allowPartial: false })).toEqual(['ask', 'q', '--json']);
  });
});
