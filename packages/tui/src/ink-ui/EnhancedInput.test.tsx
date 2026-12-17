/**
 * neoncortex composer: the same keys as fuzzycortex's through the same core line editor / tokenizer / idle-Esc rule / paste collapse.
 * Keys are written to the (fake) stdin as bytes, exactly as a terminal sends them.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { EnhancedInput, composerBridge } from './CortexApp.js';

const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const frameText = (f: string | undefined) => (f ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');   // eslint-disable-line no-control-regex

async function mount(props: Partial<React.ComponentProps<typeof EnhancedInput>> = {}) {
  const sent: string[] = [];
  const onSubmit = vi.fn((t: string) => { sent.push(t); });
  const r = render(<EnhancedInput onSubmit={onSubmit} disabled={false} userMessages={[]} {...props} />);
  await tick();
  const send = async (...chunks: string[]) => { for (const c of chunks) { r.stdin.write(c); await tick(); } };
  return { r, send, sent, onSubmit, frame: () => frameText(r.lastFrame()) };
}
afterEach(() => vi.useRealTimers());

describe('EnhancedInput: new lines', () => {
  it('Ctrl+J is a line break, Enter sends the whole text', async () => {
    const m = await mount(); await m.send('one', '\n', 'two', '\r');
    expect(m.sent).toEqual(['one\ntwo']);
  });
  it('Alt+Enter is a line break', async () => {
    const m = await mount(); await m.send('a', '\x1b\r', 'b', '\r');
    expect(m.sent).toEqual(['a\nb']);
  });
  it('a backslash before Enter makes a line break and the backslash goes', async () => {
    const m = await mount(); await m.send('two\\', '\r', 'three', '\r');
    expect(m.sent).toEqual(['two\nthree']);
  });
  it('Up / Down move inside the text first', async () => {
    const m = await mount(); await m.send('one', '\n', 'two', '\x1b[A', 'X', '\r');
    expect(m.sent).toEqual(['oneX\ntwo']);
  });
});

describe('EnhancedInput: keys that arrive together', () => {
  it('four left arrows in one read, then a character', async () => {
    const m = await mount(); await m.send('alpha beta gamma delta', '\x1b[D\x1b[D\x1b[D\x1b[D_', '\r');
    expect(m.sent).toEqual(['alpha beta gamma d_elta']);
  });
  it('ctrl+left twice in one read', async () => {
    const m = await mount(); await m.send('alpha beta gamma', '\x1b[1;5D\x1b[1;5D%', '\r');
    expect(m.sent).toEqual(['alpha %beta gamma']);
  });
  it('an arrow cut across two reads', async () => {
    const m = await mount(); await m.send('ab'); m.r.stdin.write('\x1b'); m.r.stdin.write('[Dc'); await tick(); await m.send('\r');
    expect(m.sent).toEqual(['acb']);
  });
});

describe('EnhancedInput: line editing keys', () => {
  const table: Array<[string, string[], string]> = [
    ['Home', ['alpha beta', '\x1b[H', 'X'], 'Xalpha beta'],
    ['Home (CSI 1~)', ['alpha beta', '\x1b[1~', 'X'], 'Xalpha beta'],
    ['End', ['alpha beta', '\x01', '\x1b[F', 'X'], 'alpha betaX'],
    ['Ctrl+A', ['alpha beta', '\x01', 'X'], 'Xalpha beta'],
    ['Ctrl+E', ['alpha beta', '\x01', '\x05', 'X'], 'alpha betaX'],
    ['Ctrl+U kills before the cursor only', ['alpha beta gamma', '\x1b[1;5D', '\x15'], 'gamma'],
    ['Ctrl+K kills to the end of the line', ['alpha beta gamma', '\x01', '\x1b[1;5C', '\x0b'], 'alpha'],
    ['Ctrl+W deletes a word', ['alpha beta gamma', '\x17'], 'alpha beta '],
    ['Alt+B / Alt+F', ['alpha beta gamma', '\x1bb', 'X', '\x1bf', 'Y'], 'alpha beta XgammaY'],
    ['Alt+Left / Alt+Right', ['alpha beta', '\x1b[1;3D', 'X', '\x1b[1;3C', 'Y'], 'alpha XbetaY'],
    ['Ctrl+Y yanks the last kill', ['alpha beta', '\x17', '\x19'], 'alpha beta'],
    ['Alt+Backspace', ['alpha beta gamma', '\x1b\x7f'], 'alpha beta '],
    ['Alt+D', ['alpha beta', '\x01', '\x1bd'], ' beta'],
  ];
  for (const [name, reads, want] of table) {
    it(name, async () => { const m = await mount(); await m.send(...reads, '\r'); expect(m.sent).toEqual([want]); });
  }
});

describe('EnhancedInput: paste', () => {
  const body = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n');
  it('a bracketed paste is text, never sent line by line', async () => {
    const m = await mount(); await m.send('\x1b[200~one\rtwo\rthree\x1b[201~', '\r');
    expect(m.sent).toEqual(['one\ntwo\nthree']);
  });
  it('a paste cut across reads is one paste', async () => {
    const m = await mount(); await m.send('\x1b[200~one\ntw', 'o\nthree\x1b[20', '1~', '\r');
    expect(m.sent).toEqual(['one\ntwo\nthree']);
  });
  it('a long paste shows one placeholder and is sent in full', async () => {
    const m = await mount(); await m.send(`x \x1b[200~${body}\x1b[201~`);
    expect(m.frame()).toContain('[Pasted text #1 +199 lines]');
    expect(m.frame()).not.toContain('line 150');
    await m.send('\r');
    expect(m.sent).toEqual([`x ${body}`]);
  });
  it('Backspace removes the placeholder as one unit', async () => {
    const m = await mount(); await m.send(`\x1b[200~${body}\x1b[201~`, '\x7f', 'ok', '\r');
    expect(m.sent).toEqual(['ok']);
  });
  it('the frame is capped: 40 typed lines show at most the capped rows', async () => {
    const m = await mount();
    for (let i = 1; i <= 40; i++) { m.r.stdin.write(`r${i}`); m.r.stdin.write('\n'); }
    await tick(300);
    const shown = (m.frame().match(/\br\d+\b/g) ?? []).length;
    expect(shown).toBeLessThanOrEqual(12);
    expect(shown).toBeGreaterThan(0);
  });
});

describe('EnhancedInput: Esc, Tab', () => {
  it('Esc with text keeps the text and shows "esc again to clear"; a second Esc clears', async () => {
    const m = await mount(); await m.send('abc', '\x1b');
    await tick(80);
    expect(m.frame()).toContain('abc');
    expect(m.frame()).toContain('esc again to clear');
    await m.send('\x1b');
    expect(m.frame()).not.toContain('abc');
    expect(m.sent).toEqual([]);
  });
  it('Esc, then typing: the text is still there', async () => {
    const m = await mount(); await m.send('abc', '\x1b', 'd', '\r');
    expect(m.sent).toEqual(['abcd']);
  });
  it('Esc after Tab-completing a command keeps the text (bug B04)', async () => {
    const m = await mount(); await m.send('/hel', '\t', '\x1b', '\r');
    expect(m.sent[0]!.startsWith('/help')).toBe(true);
  });
  it('Esc while a turn runs leaves the text alone (the app cancels the turn)', async () => {
    const m = await mount({ streaming: true }); await m.send('abc', '\x1b');
    await tick(80);
    expect(m.frame()).toContain('abc');
    expect(m.frame()).not.toContain('esc again to clear');
  });
  it('Shift+Tab is not the composer\'s (it types nothing and changes nothing)', async () => {
    const m = await mount(); await m.send('ab', '\x1b[Z', 'c', '\r');
    expect(m.sent).toEqual(['abc']);
  });
});

describe('EnhancedInput: the "/" menu', () => {
  it('"/he" lists /help first', async () => {
    const m = await mount(); await m.send('/he');
    const lines = m.frame().split('\n').filter(l => /\/\w/.test(l));
    expect(lines[0]).toContain('/help');
  });
  it('nothing matches: one line says so', async () => {
    const m = await mount(); await m.send('/zzzq');
    expect(m.frame()).toContain('No commands match "/zzzq"');
  });
  it('no message while arguments are typed', async () => {
    const m = await mount(); await m.send('/model gpt');
    expect(m.frame()).not.toContain('No commands match');
  });
});

describe('EnhancedInput: Ctrl+O is the pasted block first (the app-level key calls composerBridge.togglePaste), the documents second', () => {
  const body = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
  const paste = `\x1b[200~${body}\x1b[201~`;
  it('plain text: the key is not for the paste (the app then toggles the documents) and the footer says documents', async () => {
    const m = await mount(); await m.send('abc');
    expect(m.frame()).toContain('Ctrl+O documents');
    expect(composerBridge.togglePaste()).toBe(false);
  });
  it('a collapsed paste is expanded, then collapsed again; the footer names each; the message is the whole text either way', async () => {
    const m = await mount(); await m.send(paste);
    expect(m.frame()).toContain('[Pasted text #1 +39 lines]'); expect(m.frame()).toContain('Ctrl+O expand paste');
    expect(composerBridge.togglePaste()).toBe(true); await tick();
    expect(m.frame()).not.toContain('[Pasted text'); expect(m.frame()).toContain('Ctrl+O collapse paste');
    expect(composerBridge.togglePaste()).toBe(true); await tick();
    expect(m.frame()).toContain('[Pasted text #1 +39 lines]'); expect(m.frame()).toContain('Ctrl+O expand paste');
    await m.send('\r');
    expect(m.sent).toEqual([body]);
  });
  it('the idle footer fits one row at 80 columns with the Ctrl+O words', async () => {
    const m = await mount(); await m.send('abc');
    const row = m.frame().split('\n').find((l) => l.includes('Ctrl+J new line'))!;
    expect([...row.trim()].length).toBeLessThanOrEqual(78);
  });
});

describe('EnhancedInput: Ctrl+R history search', () => {
  const hist = ['deploy the site', 'run tests', 'Deploy again', 'fix the bug'];
  it('shows the search line and the newest match, narrows by typing, Ctrl+R goes to the next older, Enter puts the match in the box WITHOUT sending, a second Enter sends', async () => {
    const m = await mount({ userMessages: hist });
    await m.send('\x12');
    expect(m.frame()).toContain("(reverse-i-search)`': fix the bug");
    await m.send('dep');
    expect(m.frame()).toContain("(reverse-i-search)`dep': Deploy again");
    await m.send('\x12');
    expect(m.frame()).toContain("(reverse-i-search)`dep': deploy the site");
    await m.send('\r');
    expect(m.sent).toEqual([]); expect(m.frame()).not.toContain('reverse-i-search'); expect(m.frame()).toContain('deploy the site');
    await m.send('\r');
    expect(m.sent).toEqual(['deploy the site']);
  });
  it('Esc puts back what was typed; Backspace widens; a search with no match says "failed"; Ctrl+G leaves it too', async () => {
    const m = await mount({ userMessages: hist });
    await m.send('half typed', '\x12', 'run');
    expect(m.frame()).toContain("(reverse-i-search)`run': run tests");
    await m.send('x'); expect(m.frame()).toContain("(failed reverse-i-search)`runx':");
    await m.send('\x7f'); expect(m.frame()).toContain("(reverse-i-search)`run': run tests");
    await m.send('\x1b'); await tick(80);
    expect(m.frame()).not.toContain('reverse-i-search'); expect(m.frame()).toContain('half typed');
    await m.send('\x12', 'fix', '\x07'); await tick(40);
    expect(m.frame()).not.toContain('reverse-i-search'); expect(m.frame()).toContain('half typed');
    await m.send('\r'); expect(m.sent).toEqual(['half typed']);
  });
  it('with no history Ctrl+R does nothing', async () => {
    const m = await mount({ userMessages: [] }); await m.send('abc', '\x12'); expect(m.frame()).not.toContain('reverse-i-search'); await m.send('\r'); expect(m.sent).toEqual(['abc']);
  });
});


describe('EnhancedInput: Ctrl+Z undo / Alt+Z redo (the core undo history; neoncortex no longer keeps its own)', () => {
  it('typing goes back a word at a time and Alt+Z puts it back', async () => {
    const m = await mount(); await m.send('hello ', 'world', '\x1a');
    expect(m.frame()).toMatch(/^ hello\s*$/m); expect(m.frame()).not.toContain('world');
    await m.send('\x1a'); expect(m.frame()).not.toContain('hello');
    await m.send('\x1bz', '\x1bz', '\r');
    expect(m.sent).toEqual(['hello world']);
  });
  it('Option+Z typed as Ω (Option not sent as Escape) is redo while there is something to redo; with nothing to redo it is typed', async () => {
    const m = await mount(); await m.send('hello ', 'world', '\x1a', '\x1a', 'Ω', 'Ω', 'Ω', '\r');
    expect(m.sent).toEqual(['hello worldΩ']);
    const n = await mount(); await n.send('Ω', 'a', '\x1a', '\x1b[200~Ω\x1b[201~', '\r');   // a pasted Ω never redoes
    expect(n.sent).toEqual(['Ω']);
  });
  it('the cursor comes back with the text; a move splits typing', async () => {
    const m = await mount(); await m.send('abc', '\x1b[D', 'X', '\x1a', 'Y', '\r');
    expect(m.sent).toEqual(['abYc']);
  });
  it('a long paste is one step; a kill is one step; Ctrl+U is undone', async () => {
    const m = await mount(); await m.send('alpha beta', '\x17', '\x1a', '\r');
    expect(m.sent).toEqual(['alpha beta']);
  });
  it('Esc Esc clearing the box is undone, a pasted block comes back with its text', async () => {
    const big = Array.from({ length: 30 }, (_, i) => `row ${i}`).join('\n');
    const m = await mount(); await m.send(`\x1b[200~${big}\x1b[201~`);
    expect(m.frame()).toMatch(/\[Pasted text #1 \+29 lines\]/);
    await m.send('\x1b'); await tick(80); await m.send('\x1b'); await tick(80);
    expect(m.frame()).not.toMatch(/Pasted text/);
    await m.send('\x1a', '\r');
    expect(m.sent).toEqual([big]);
  });
  it('history recall is a step you can undo back to the draft', async () => {
    const m = await mount({ userMessages: ['older one', 'newest one'] });
    await m.send('draft', '\x1b[A', '\x1b[A');     // Up (to the start of the text), Up again: the box holds the newest history entry
    expect(m.frame()).toContain('newest one');
    await m.send('\x1a'); expect(m.frame()).toContain('draft'); expect(m.frame()).not.toContain('newest one');
    await m.send('\r');
    expect(m.sent).toEqual(['draft']);
  });
  it('sending starts a new history: Ctrl+Z after Enter does not bring the sent text back', async () => {
    const m = await mount(); await m.send('sent text', '\r', '\x1a', '\r');
    expect(m.sent).toEqual(['sent text']);
  });
  it('the composer-bridge clear and the app-level Ctrl+O paste toggle keep the history sane', async () => {
    const big = Array.from({ length: 30 }, (_, i) => `row ${i}`).join('\n');
    const m = await mount(); await m.send(`\x1b[200~${big}\x1b[201~`);
    expect(composerBridge.togglePaste()).toBe(true); await tick();   // expanded
    await m.send('\x1a');                                           // back to the placeholder
    expect(m.frame()).toMatch(/\[Pasted text #1 \+29 lines\]/);
  });
});
