/**
 * The REAL approval dialog (ink-testing-library): only its own keys answer. The field case: "/help" + Return typed into a
 * "Permission Required" dialog was taken as YES and a file was written.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { render } from 'ink-testing-library';
import { ApprovalDialog } from './ApprovalDialog.js';
import { APPROVAL_TYPEAHEAD_MS } from '@nexus-cortex/core';

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const request = { toolName: 'Write', toolInput: { file_path: '/w/output.txt', content: 'x' }, reason: 'create output.txt', timestamp: new Date() };
const loadSession = { toolName: 'nexus-browser__load_session', toolInput: {}, reason: 'release github.com?', timestamp: new Date(), kind: 'load_session' as const, site: 'github.com' };

function mount(req: typeof request | typeof loadSession = request) {
  const answers: string[] = [];
  const choices: string[] = [];
  const r = render(
    <ApprovalDialog
      pendingApproval={{ request: req as never, resolve: () => {} }}
      onApprove={() => answers.push('approve')}
      onDeny={() => answers.push('deny')}
      onApproveAndYolo={() => answers.push('yolo')}
      onChoose={(c) => choices.push(c.value)}
    />,
  );
  return { ...r, answers, choices };
}
/** Type one chunk the way a terminal delivers it, then let Ink process it. */
async function send(stdin: { write(s: string): void }, s: string) { stdin.write(s); await tick(25); }
const SETTLE = APPROVAL_TYPEAHEAD_MS + 80;

describe('ApprovalDialog key handling (three-button dialog)', () => {
  it('"/help" then Return decides nothing; the dialog stays, with a hint and the highlight on No', async () => {
    const d = mount(); await tick(SETTLE);
    for (const ch of '/help') await send(d.stdin, ch);
    await send(d.stdin, '\r');
    expect(d.answers).toEqual([]);
    const f = d.lastFrame() ?? '';
    expect(f).toContain('Permission Required');
    expect(f).toContain('Not an answer');
    expect(f).toMatch(/❯ 3\./);
    expect(f).not.toMatch(/❯ 1\./);
    await send(d.stdin, '\r');                       // a second Return still decides nothing
    expect(d.answers).toEqual([]);
    d.unmount();
  });
  it('the letters inside typed text do not answer ("/analyze" has an a and an n)', async () => {
    const d = mount(); await tick(SETTLE);
    for (const ch of '/analyze') await send(d.stdin, ch);
    expect(d.answers).toEqual([]);
    d.unmount();
  });
  it('y approves, n and Esc deny, a approves + auto-approve, a bare Return approves', async () => {
    for (const [key, want] of [['y', 'approve'], ['n', 'deny'], ['\x1b', 'deny'], ['a', 'yolo'], ['1', 'approve'], ['2', 'yolo'], ['3', 'deny'], ['\r', 'approve']] as const) {
      const d = mount(); await tick(SETTLE);
      await send(d.stdin, key);
      if (key === '\x1b') await tick(60); // Ink waits briefly to tell a lone Esc from an escape sequence
      expect(d.answers, `key ${JSON.stringify(key)}`).toEqual([want]);
      d.unmount();
    }
  });
  it('keys typed in the first 300 ms are dropped', async () => {
    const d = mount();
    await send(d.stdin, 'y');
    await send(d.stdin, '\r');
    expect(d.answers).toEqual([]);
    await tick(SETTLE);
    await send(d.stdin, 'y');
    expect(d.answers).toEqual(['approve']);
    d.unmount();
  });
  it('answers once, even if more keys arrive', async () => {
    const d = mount(); await tick(SETTLE);
    d.stdin.write('y'); d.stdin.write('n'); await tick(40);
    expect(d.answers).toEqual(['approve']);
    d.unmount();
  });
});

describe('ApprovalDialog key handling (four-way load_session list)', () => {
  it('arrow + Enter commits the highlighted choice; stray text + Return decides nothing', async () => {
    const d = mount(loadSession); await tick(SETTLE);
    await send(d.stdin, '/'); await send(d.stdin, 'x'); await send(d.stdin, '\r');
    expect(d.choices).toEqual([]);
    expect(d.lastFrame()).toContain('Not an answer');
    await send(d.stdin, '\u001b[A'); await send(d.stdin, '\r'); // a deliberate Up arrow re-arms Enter on the highlighted entry
    expect(d.choices).toEqual(['always']);
    d.unmount();
  });
  it('Esc refuses with the "no" choice even when an approving entry is highlighted', async () => {
    const d = mount(loadSession); await tick(SETTLE);
    await send(d.stdin, '\x1b'); await tick(60);
    expect(d.choices).toEqual(['no']);
    d.unmount();
  });
});
