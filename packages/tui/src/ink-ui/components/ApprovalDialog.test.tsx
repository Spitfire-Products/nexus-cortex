import React from 'react';
import { describe, it, expect } from 'vitest';
import { render } from 'ink-testing-library';
import { ApprovalDialog } from './ApprovalDialog.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FIELD = "pwd && printf 'hello' > probe42.txt && ls -l probe42.txt && cat probe42.txt";
const noop = () => {};
const pending = (request: any) => ({ request: { timestamp: new Date(), reason: '', ...request }, resolve: noop }) as any;

function show(request: any, calls: { approve?: () => void; deny?: () => void } = {}) {
  return render(<ApprovalDialog pendingApproval={pending(request)} onApprove={calls.approve ?? noop} onDeny={calls.deny ?? noop} onApproveAndYolo={noop} />);
}

describe('ApprovalDialog: what the person reads', () => {
  it('a compound shell command is titled as a whole, shown in full, and its file write is flagged', async () => {
    const r = show({ toolName: 'Bash', toolInput: { command: FIELD }, reason: 'Bash command requires approval' });
    await wait(60);
    const f = r.lastFrame() ?? '';
    expect(f).toContain('Do you want to run a shell command (4 parts; writes files)?');
    expect(f).not.toContain('Do you want to run pwd?');
    expect(f).toContain('Flags: writes probe42.txt');
    expect(f).toContain('cat probe42.txt');           // the end of the command is on screen, not cut with "..."
    expect(f).not.toContain('...');
    expect(f).toContain('Reason: Bash command requires approval');
    r.unmount();
  });

  it('the Reason is the short person sentence, never the model-facing instruction block', async () => {
    const block = 'PERMISSION REQUIRED: "/work/p.txt" is OUTSIDE the project directory (/work/proj).\nBefore retrying: tell the user the exact path you need ... --add-dir ... --yolo ... Do NOT keep retrying';
    const r = show({ toolName: 'Write', toolInput: { file_path: '/work/p.txt', content: 'x' }, reason: block, personReason: '/work/p.txt is outside /work/proj' });
    await wait(60);
    const f = r.lastFrame() ?? '';
    expect(f).toContain('Reason: /work/p.txt is outside /work/proj');
    expect(f).not.toMatch(/Before retrying|--add-dir|--yolo|Do NOT keep/);
    expect(f).toContain('Do you want to create p.txt?');
    expect(f).toContain('Path: /work/p.txt');
    r.unmount();
  });

  it('a request that only carries the long block still shows one line of it', async () => {
    const block = 'PERMISSION REQUIRED: "/x" is OUTSIDE the project.\nBefore retrying: tell the user ... --yolo ... Do NOT keep retrying';
    const r = show({ toolName: 'Write', toolInput: { file_path: '/x', content: 'x' }, reason: block });
    await wait(60);
    const f = r.lastFrame() ?? '';
    expect(f).toContain('Reason: "/x" is OUTSIDE the project.');
    expect(f).not.toMatch(/Before retrying|--yolo/);
    r.unmount();
  });

  it('a long command is capped with the number of lines left out; e shows all of it and decides nothing', async () => {
    const cmd = Array.from({ length: 30 }, (_, i) => `echo line-${i}`).join('\n');
    let approved = 0, denied = 0;
    const r = show({ toolName: 'Bash', toolInput: { command: cmd } }, { approve: () => { approved++; }, deny: () => { denied++; } });
    await wait(60);
    let f = r.lastFrame() ?? '';
    expect(f).toMatch(/… \d+ more lines \(press e to show all\)/);
    expect(f).not.toContain('echo line-29');
    await wait(350); // past the type-ahead window
    r.stdin.write('e');
    await wait(120);
    f = r.lastFrame() ?? '';
    expect(f).toContain('echo line-29');
    expect(f).not.toMatch(/more lines \(press e/);
    expect(approved + denied).toBe(0);
    r.unmount();
  });

  it('a harmless single command keeps a plain question and shows no flag line', async () => {
    const r = show({ toolName: 'Bash', toolInput: { command: 'ls -la' } });
    await wait(60);
    const f = r.lastFrame() ?? '';
    expect(f).toContain('Do you want to run ls -la?');
    expect(f).not.toContain('Flags:');
    r.unmount();
  });

  it('keys still answer: n refuses', async () => {
    let denied = 0;
    const r = show({ toolName: 'Bash', toolInput: { command: 'rm -rf build' } }, { deny: () => { denied++; } });
    await wait(400);
    expect(r.lastFrame() ?? '').toContain('Flags: deletes (rm build)');
    r.stdin.write('n');
    await wait(120);
    expect(denied).toBe(1);
    r.unmount();
  });
});
