import { describe, it, expect } from 'vitest';
import { describeApproval, COMMAND_LINE_CAP } from '../approvalPresentation.js';
import { decideApprovalKey, initialApprovalInputState } from '../approvalInput.js';

const FIELD = "pwd && printf 'hello' > probe42.txt && ls -l probe42.txt && cat probe42.txt";

describe('describeApproval', () => {
  it('the field case: the question covers the whole command and the write is flagged, not hidden', () => {
    const p = describeApproval({ toolName: 'Bash', toolInput: { command: FIELD }, reason: 'Bash command requires approval' });
    expect(p.question).toBe('Do you want to run a shell command (4 parts; writes files)?');
    expect(p.question).not.toBe('Do you want to run pwd?');
    expect(p.flagLine).toBe('Flags: writes probe42.txt');
    expect(p.commandLines.join('\n')).toBe(FIELD);       // shown in full, not cut at 80 characters with "..."
    expect(p.hiddenLines).toBe(0);
    expect(p.reason).toBe('Bash command requires approval');
  });
  it('a long command wraps over lines, is capped at 12 and reports how many lines are left out', () => {
    const cmd = Array.from({ length: 30 }, (_, i) => `echo line-${i}`).join('\n');
    const p = describeApproval({ toolName: 'Bash', toolInput: { command: cmd } });
    expect(COMMAND_LINE_CAP).toBe(12);
    expect(p.commandLines).toHaveLength(12);
    expect(p.hiddenLines).toBe(18);
    const e = describeApproval({ toolName: 'Bash', toolInput: { command: cmd } }, { expanded: true });
    expect(e.commandLines).toHaveLength(30);
    expect(e.hiddenLines).toBe(0);
  });
  it('a one-line command longer than the width wraps instead of being cut', () => {
    const cmd = 'echo ' + 'x'.repeat(200);
    const p = describeApproval({ toolName: 'Bash', toolInput: { command: cmd } }, { width: 60 });
    expect(p.commandLines.join('')).toBe(cmd);
    expect(p.commandLines.length).toBeGreaterThan(3);
  });
  it('a harmless single command is titled by itself', () => {
    expect(describeApproval({ toolName: 'Bash', toolInput: { command: 'ls -la' } }).question).toBe('Do you want to run ls -la?');
  });
  it('file tools keep the file name question and the full path', () => {
    const p = describeApproval({ toolName: 'Write', toolInput: { file_path: '/a/b/probe42f.txt', content: 'x' }, personReason: '/a/b/probe42f.txt is outside /a/c', reason: 'PERMISSION REQUIRED: long\nBefore retrying ...' });
    expect(p.question).toBe('Do you want to create probe42f.txt?');
    expect(p.path).toBe('/a/b/probe42f.txt');
    expect(p.reason).toBe('/a/b/probe42f.txt is outside /a/c');
    expect(p.commandLines).toEqual([]);
  });
  it('an unknown tool without input does not throw', () => {
    expect(describeApproval({ toolName: 'Mystery' }).question).toBe('Do you want to execute operation?');
  });
});

describe('describeApproval: a many-file command (round 6, item 3)', () => {
  const cmd = Array.from({ length: 30 }, (_, i) => `echo x > f${i + 1}.txt`).join(' && ');
  it('shows three names and "+27 more" with the count in the question; e shows all thirty', () => {
    const p = describeApproval({ toolName: 'Bash', toolInput: { command: cmd } });
    expect(p.question).toBe('Do you want to run a shell command (30 parts; writes 30 files)?');
    expect(p.flagLine).toBe('Flags: writes f1.txt · writes f2.txt · writes f3.txt · +27 more');
    expect(p.hiddenFlags).toBe(27);
    const all = describeApproval({ toolName: 'Bash', toolInput: { command: cmd } }, { expanded: true });
    expect(all.hiddenFlags).toBe(0);
    expect(all.flagLine.split(' · ').length).toBe(30);
    expect(all.flagLine).toContain('writes f30.txt');
  });
  it('a file tool has no flags', () => {
    expect(describeApproval({ toolName: 'Write', toolInput: { file_path: '/x/y.txt' } }).hiddenFlags).toBe(0);
  });
});


describe('describeApproval: one command, many targets', () => {
  const cmd = `touch ${Array.from({ length: 30 }, (_, i) => `g${String(i + 1).padStart(2, '0')}.txt`).join(' ')}`;
  it('says how many, shows "+27 more" and reports what is hidden (so the dialog offers e)', () => {
    const p = describeApproval({ toolName: 'Bash', toolInput: { command: cmd } });
    expect(p.question).toBe('Do you want to run a shell command (writes 30 files)?');
    expect(p.flagLine).toContain('+27 more');
    expect(p.hiddenFlags).toBe(27);
  });
  it('expanded: every name, nothing hidden', () => {
    const p = describeApproval({ toolName: 'Bash', toolInput: { command: cmd } }, { expanded: true });
    expect(p.hiddenFlags).toBe(0); expect(p.flagLine).toContain('g30.txt'); expect(p.flagLine).not.toContain('more');
  });
});

describe('the e key follows what is hidden', () => {
  const key = {};
  const run = (cmd: string, expanded = false) => {
    const p = describeApproval({ toolName: 'Bash', toolInput: { command: cmd } }, { expanded });
    const expandable = !expanded && (p.hiddenLines > 0 || p.hiddenFlags > 0);
    return decideApprovalKey(initialApprovalInputState(0), 'e', key, 1000, { expandable });
  };
  const many = `touch ${Array.from({ length: 30 }, (_, i) => `f${i}`).join(' ')}`;
  it('names hidden: e expands (never stray text)', () => { const r = run(many); expect(r.decision).toBe('expand'); expect(r.state.strayed).toBe(false); });
  it('command lines hidden: e expands', () => expect(run(Array.from({ length: 40 }, (_, i) => `echo ${i}`).join('\n')).decision).toBe('expand'));
  it('nothing hidden: e is stray text, as before', () => { const r = run('touch a b'); expect(r.decision).toBe('ignore'); expect(r.state.strayed).toBe(true); });
  it('after expanding nothing is hidden any more', () => expect(run(many, true).decision).toBe('ignore'));
});
