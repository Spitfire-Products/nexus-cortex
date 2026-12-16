import { describe, it, expect } from 'vitest';
import {
  REFUSALS_BEFORE_ASKING, REFUSAL_MARKER, RefusalCounter, UserRefusalError, isUserRefusalError, isRefusalResultText,
  buildRefusalToolResult, refusalSynthesisReminder,
} from '../refusalPolicy.js';
import { classifyToolOutcome } from '../../training/toolOutcome.js';

describe('refusal tool result (what the model reads)', () => {
  it('says plainly that the person refused, that nothing was done, and forbids the same effect another way', () => {
    const t = buildRefusalToolResult('/tmp/x.txt is outside /work/proj', 1);
    expect(t.startsWith(REFUSAL_MARKER)).toBe(true);
    expect(t).toContain('/tmp/x.txt is outside /work/proj');
    expect(t).toMatch(/NOT done/);
    expect(t).toMatch(/not with a different tool, not through a shell command/);
    expect(t).toMatch(/not at another path/);
    expect(t).toMatch(/ask the person what they want to do instead/);
  });
  it('carries none of the old boundary instruction block that invited a retry', () => {
    const t = buildRefusalToolResult('x is outside y', 1);
    expect(t).not.toMatch(/Before retrying|--add-dir|--yolo|They will be asked to approve|EXPLAIN WHY/);
  });
  it('the second refusal tells the model to stop calling tools and ask one question', () => {
    const t = buildRefusalToolResult(undefined, REFUSALS_BEFORE_ASKING);
    expect(t).toMatch(/refusal number 2/);
    expect(t).toMatch(/call no more tools/);
    expect(t).toMatch(/one short question/);
    expect(buildRefusalToolResult(undefined, 1)).not.toMatch(/refusal number/);
  });
  it('a long or multi-line reason is flattened and capped', () => {
    const t = buildRefusalToolResult('a\nb'.repeat(200), 1);
    expect(t.split('\n').length).toBe(1);
    expect(t.length).toBeLessThan(900);
  });
  it('isRefusalResultText recognises it', () => {
    expect(isRefusalResultText(buildRefusalToolResult('r', 1))).toBe(true);
    expect(isRefusalResultText('Tool execution failed: x')).toBe(false);
    expect(isRefusalResultText(undefined)).toBe(false);
  });
  it('the closing instruction asks for one short question with tools off', () => {
    const t = refusalSynthesisReminder();
    expect(t).toMatch(/Call no tools/);
    expect(t).toMatch(/ONE short message/);
    expect(t).toMatch(/ask the person what they want to do instead/);
  });
});

describe('refusal counter', () => {
  it('counts per turn; the turn ends at the second refusal, not the first', () => {
    const c = new RefusalCounter();
    expect(c.endTurn).toBe(false);
    expect(c.note()).toEqual({ count: 1, endTurn: false });
    expect(c.note()).toEqual({ count: 2, endTurn: true });
    expect(c.note()).toEqual({ count: 3, endTurn: true });
    c.reset();
    expect(c.count).toBe(0);
    expect(c.endTurn).toBe(false);
  });
  it('UserRefusalError is recognised without instanceof', () => {
    expect(isUserRefusalError(new UserRefusalError('x', 1))).toBe(true);
    expect(isUserRefusalError(new Error('x'))).toBe(false);
    expect(isUserRefusalError(null)).toBe(false);
  });
});

describe('a refusal is not a tool failure', () => {
  it('classifies ok even though the wire result is_error', () => {
    const r = { tool_use_id: 't', tool_name: 'Write', content: buildRefusalToolResult('r', 1), is_error: true, metadata: { userRefusal: true } };
    expect(classifyToolOutcome('Write', { file_path: '/x', content: 'y' }, r).status).toBe('ok');
  });
  it('the same error WITHOUT the flag is still a failure (the failure detector is unchanged)', () => {
    const r = { tool_use_id: 't', tool_name: 'Write', content: 'Tool execution failed: boom', is_error: true };
    expect(classifyToolOutcome('Write', { file_path: '/x', content: 'y' }, r).status).toBe('error');
  });
});
