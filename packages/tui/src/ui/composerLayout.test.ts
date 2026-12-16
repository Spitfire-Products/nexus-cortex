import { describe, it, expect } from 'vitest';
import { layoutRows, layoutComposer, cursorRowOf, composerCap, COMPOSER_INDENT } from './composerLayout.js';
import { stringCells } from './cellWidth.js';

describe('layoutRows', () => {
  it('one short line is one row', () => expect(layoutRows('hello', 80).map(r => r.text)).toEqual(['hello']));
  it('every logical line is its own row, empty lines too', () => expect(layoutRows('a\n\nb', 80).map(r => r.text)).toEqual(['a', '', 'b']));
  it('wraps at the last space that fits, no row wider than the room', () => {
    const rows = layoutRows('the quick brown fox jumps over the lazy dog', 24);
    expect(rows.length).toBeGreaterThan(1);
    for (const r of rows) expect(COMPOSER_INDENT + r.cells).toBeLessThanOrEqual(23);
    expect(rows.map(r => r.text).join('')).toBe('the quick brown fox jumps over the lazy dog');
  });
  it('a word longer than the room is cut', () => {
    const rows = layoutRows('x'.repeat(100), 30);
    for (const r of rows) expect(r.cells).toBeLessThanOrEqual(26);
    expect(rows.map(r => r.text).join('')).toBe('x'.repeat(100));
  });
  it('wide characters are measured in cells', () => {
    const rows = layoutRows('日本語'.repeat(20), 30);
    for (const r of rows) expect(r.cells).toBeLessThanOrEqual(26);
    expect(rows.map(r => r.text).join('')).toBe('日本語'.repeat(20));
  });
  it('rows cover the text: start/end line up (soft wraps adjoin, newlines skip one)', () => {
    const t = 'aaaa bbbb cccc\ndddd eeee';
    const rows = layoutRows(t, 14);
    expect(rows[0]!.start).toBe(0);
    for (const r of rows) expect(t.slice(r.start, r.end)).toBe(r.text);
  });
});

describe('cursor row', () => {
  it('end of text is on the last row', () => { const rows = layoutRows('a\nb', 80); expect(cursorRowOf(rows, 3)).toBe(1); });
  it('end of a line followed by a newline stays on that row', () => { const rows = layoutRows('a\nb', 80); expect(cursorRowOf(rows, 1)).toBe(0); });
  it('a cursor on a soft wrap belongs to the row that continues', () => {
    const rows = layoutRows('aaaa bbbb cccc', 12);
    const i = rows[0]!.end; expect(cursorRowOf(rows, i)).toBe(1);
  });
});

describe('layoutComposer: cap and scroll', () => {
  const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  it('shows at most `cap` rows, the cursor row in view (cursor at the end: the last rows)', () => {
    const l = layoutComposer(text, text.length, 80, 8);
    expect(l.rows).toHaveLength(8); expect(l.total).toBe(30); expect(l.top).toBe(22);
    expect(l.rows[l.cursorRow]!.text).toBe('line 30');
  });
  it('cursor moved to the first line scrolls back', () => {
    const l = layoutComposer(text, 0, 80, 8, 22);
    expect(l.top).toBe(0); expect(l.cursorRow).toBe(0);
  });
  it('keeps the previous top while the cursor stays inside the window (no jumping)', () => {
    const l = layoutComposer(text, text.indexOf('line 15'), 80, 8, 12);
    expect(l.top).toBe(12);
  });
  it('column includes the indent and counts cells', () => {
    expect(layoutComposer('日本', 1, 80, 5).cursorCol).toBe(COMPOSER_INDENT + stringCells('日'));
  });
  it('composerCap follows the pane height within 3..10', () => {
    expect(composerCap(24)).toBe(10); expect(composerCap(14)).toBe(4); expect(composerCap(8)).toBe(3); expect(composerCap(undefined)).toBe(10);
  });
});
