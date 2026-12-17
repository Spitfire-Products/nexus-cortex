/**
 * The /help key list is one table for every TUI, and it states what the TERMINAL decides (new line, Option key, Home / End).
 */
import { describe, it, expect } from 'vitest';
import { KEY_HELP, keyHelpFor } from '../tuiKeyHelp';
import { keymapFooterHint, TUI_KEYMAP } from '../tuiKeymap';

const text = (surface: 'chalk' | 'ink-app' | 'ink-chat') => keyHelpFor(surface).filter(Boolean).map((e) => `${e!.key} ${e!.desc}`).join('\n');

describe('keyHelpFor', () => {
  it('names Ctrl+J as the new-line key, and Shift+Enter only where the terminal sends it', () => {
    for (const surface of ['chalk', 'ink-app', 'ink-chat'] as const) {
      const row = keyHelpFor(surface).find((e) => e && e.key === 'Ctrl+J')!;
      expect(row.desc).toMatch(/^New line/);
      expect(row.desc).toMatch(/Shift\+Enter only where your terminal sends it/);
      expect(row.desc).toMatch(/Terminal\.app/);
    }
  });
  it('states the Option / Meta setting for word moves and that Terminal.app never sends Home / End', () => {
    const t = text('chalk');
    expect(t).toMatch(/Use Option as Meta/); expect(t).toMatch(/Esc\+/);
    expect(t).toMatch(/Terminal\.app keeps those two for scrolling/);
  });
  it('Ctrl+O is the paste first, the documents otherwise (the same words everywhere)', () => {
    for (const surface of ['chalk', 'ink-app'] as const) expect(text(surface)).toMatch(/Ctrl\+O Expand a collapsed paste.*document previews/);
  });
  it('Ctrl+Z (undo) and Alt+Z (redo) are listed for both composers; the small Ink chat has neither', () => {
    for (const surface of ['chalk', 'ink-app'] as const) {
      expect(text(surface)).toMatch(/Ctrl\+Z Undo the last edit/); expect(text(surface)).toMatch(/Alt\+Z Redo/);
      expect(text(surface)).toMatch(/Ctrl\+L/);
    }
    expect(text('ink-chat')).not.toMatch(/Ctrl\+Z/); expect(text('ink-chat')).not.toMatch(/Alt\+Z/);
  });
  it('no blank row at the start or end and never two in a row', () => {
    for (const surface of ['chalk', 'ink-app', 'ink-chat'] as const) {
      const rows = keyHelpFor(surface);
      expect(rows[0]).not.toBeNull(); expect(rows[rows.length - 1]).not.toBeNull();
      rows.forEach((r, i) => { if (r === null) expect(rows[i + 1]).not.toBeNull(); });
    }
    expect(KEY_HELP.length).toBeGreaterThan(10);
  });
});

describe('keymapFooterHint with the Ctrl+O words', () => {
  it('without them it is the plain table line (unchanged)', () => {
    expect(keymapFooterHint('ink-app')).toBe('/ commands • ↑↓ history • ←→ cursor • Ctrl+J new line • Enter send');
  });
  it('with them it names Ctrl+O before Enter send, drops the self-evident cursor hint, and fits 80 columns with the box padding', () => {
    for (const w of ['documents', 'expand paste', 'collapse paste']) {
      const h = keymapFooterHint('ink-app', { ctrlO: w });
      expect(h).toBe(`/ commands • ↑↓ history • Ctrl+J new line • Ctrl+O ${w} • Enter send`);
      expect([...h].length).toBeLessThanOrEqual(78);
    }
    expect(TUI_KEYMAP['ink-app'].some((b) => b.action === 'cursor')).toBe(true);
  });
});
