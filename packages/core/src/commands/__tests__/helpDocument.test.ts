import { describe, it, expect } from 'vitest';
import { buildHelpDocument, helpWindow, helpScrollTarget, wrapWords } from '../helpDocument.js';
import { slashCommandRegistry } from '../SlashCommandRegistry.js';

const stub: any = {
  getAllCommands: () => [
    { name: 'model', altName: 'm', category: 'models', description: 'Show or change the model used for this session, with a long description that has to wrap onto a second row', subcommands: [{ name: 'picker', description: 'Open the picker' }] },
    { name: 'exit', category: 'system', description: 'Leave' },
    { name: 'empty', category: 'nothing-here', description: 'never shown: its category is unknown' },
  ],
  getCategories: () => [{ name: 'models', label: 'Models', icon: '*' }, { name: 'system', label: 'System', icon: '' }],
};

describe('wrapWords', () => {
  it('wraps at words, never past the width, and keeps every word', () => {
    const rows = wrapWords('alpha beta gamma delta epsilon', 12);
    expect(rows).toEqual(['alpha beta', 'gamma delta', 'epsilon']);
    for (const w of [8, 20, 60]) for (const r of wrapWords('one two three four five six seven eight nine ten', w)) expect([...r].length).toBeLessThanOrEqual(Math.max(8, w));
  });
  it('cuts a word longer than the row and returns one empty row for no text', () => {
    expect(wrapWords('x'.repeat(20), 8)).toEqual(['xxxxxxxx', 'xxxxxxxx', 'xxxx']);
    expect(wrapWords('', 10)).toEqual(['']);
  });
});

describe('buildHelpDocument', () => {
  it('every row fits the width, at 40, 80 and 120 columns', () => {
    for (const w of [40, 80, 120]) for (const r of buildHelpDocument(w, { registry: stub })) expect([...r.text].length, r.text).toBeLessThanOrEqual(w);
  });
  it('title counts the commands, categories come in the registry order, an unknown category is left out', () => {
    const doc = buildHelpDocument(80, { registry: stub });
    expect(doc[0]).toMatchObject({ kind: 'title', text: 'CORTEX Help  (3 commands)' });
    const sections = doc.filter((r) => r.kind === 'section').map((r) => r.text);
    expect(sections).toEqual(['* Models', 'System', 'Keyboard Shortcuts']);
    expect(doc.some((r) => r.text.includes('/empty'))).toBe(false);
  });
  it('a long description wraps under itself; the lead marks where the command name ends; subcommands are indented', () => {
    const doc = buildHelpDocument(60, { registry: stub });
    const i = doc.findIndex((r) => r.kind === 'command' && r.text.includes('/model'));
    expect(doc[i]!.text).toContain('/model (/m)'); expect(doc[i]!.lead).toBe(2 + '/model (/m)'.length);
    expect(doc[i + 1]!.kind).toBe('command'); expect(doc[i + 1]!.lead).toBeUndefined();   // a continuation row
    const sub = doc.find((r) => r.kind === 'sub')!;
    expect(sub.text.startsWith('      picker')).toBe(true);
  });
  it('carries the key list of the surface: Ctrl+J first, the terminal facts, Ctrl+Z undo in both', () => {
    const chalk = buildHelpDocument(100, { registry: stub, surface: 'chalk' }).map((r) => r.text.trim()).join(' ').replace(/\s+/g, ' ');   // rows wrap: read them as one text
    expect(chalk).toMatch(/Ctrl\+J New line/); expect(chalk).toMatch(/Shift\+Enter only where your terminal sends it/); expect(chalk).toMatch(/Ctrl\+Z Undo/); expect(chalk).toMatch(/Alt\+Z Redo/);
    expect(buildHelpDocument(100, { registry: stub, surface: 'ink-app' }).map((r) => r.text).join('\n')).toMatch(/Ctrl\+Z\s+Undo/);
  });
  it('the real registry builds a document with no row wider than 80', () => {
    const doc = buildHelpDocument(80);
    expect(doc.length).toBeGreaterThan(50);
    for (const r of doc) expect([...r.text].length).toBeLessThanOrEqual(80);
    expect(slashCommandRegistry.getAllCommands().length).toBeGreaterThan(10);
  });
});

describe('the reader window', () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ kind: 'text' as const, text: `r${i}` }));
  it('helpWindow clamps the top and returns height rows', () => {
    expect(helpWindow(rows, -5, 10).top).toBe(0);
    expect(helpWindow(rows, 100, 10)).toMatchObject({ top: 40, max: 40 });
    expect(helpWindow(rows, 7, 10).rows.map((r) => r.text)).toEqual(Array.from({ length: 10 }, (_, i) => `r${i + 7}`));
    expect(helpWindow(rows.slice(0, 3), 2, 10)).toMatchObject({ top: 0, max: 0 });
  });
  it('scroll keys: one row, a page (minus one row of overlap), top, bottom; others are not scroll keys', () => {
    const t: Array<[string, number, number | null]> = [
      ['up', 5, 4], ['up', 0, 0], ['down', 5, 6], ['down', 40, 40], ['pagedown', 0, 9], ['space', 35, 40], ['pageup', 3, 0], ['pageup', 20, 11],
      ['home', 12, 0], ['end', 0, 40], ['x', 3, null],
    ];
    for (const [k, top, want] of t) expect(helpScrollTarget(k, top, 10, 50), `${k} from ${top}`).toBe(want);
  });
});
