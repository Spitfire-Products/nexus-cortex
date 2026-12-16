import { describe, it, expect } from 'vitest';
import {
  REFUSALS_BEFORE_ASKING, REFUSAL_MARKER, RefusalCounter, UserRefusalError, isUserRefusalError, isRefusalResultText,
  buildRefusalToolResult, refusalSynthesisReminder, isRefusalToolResult, refusalReasonOf, advisesRetry, stripRetryAdvice,
  refusalReviewNote, refusalSafeVerdict, refusalAskReminderText, refusalOwnsFinish,
} from '../refusalPolicy.js';
import { classifyToolOutcome } from '../../training/toolOutcome.js';
import { TurnEvidence } from '../endTurnGates.js';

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

describe('the end of the turn knows about a refusal (evidence)', () => {
  const refusal = { tool_use_id: 'r', tool_name: 'Bash', content: buildRefusalToolResult('a shell command that writes 30 files', 1), is_error: true, metadata: { userRefusal: true } };
  const ok = (name: string) => ({ tool_use_id: 'o', tool_name: name, content: 'fine', is_error: false });
  it('a refusal result opens the refusal and keeps its reason; it is not a quotable observation', () => {
    const ev = new TurnEvidence();
    ev.noteToolResults([refusal]);
    expect(ev.personRefused).toBe(true);
    expect(ev.refusalOpen).toBe(true);
    expect(ev.refusalReasons).toEqual(['a shell command that writes 30 files']);
    expect(ev.outputs).toEqual([]);
    expect(refusalOwnsFinish(ev)).toBe(true);
  });
  it('the text alone is recognised (a resumed or replayed result without metadata)', () => {
    expect(isRefusalToolResult({ content: buildRefusalToolResult('r', 1) })).toBe(true);
    expect(isRefusalToolResult({ content: 'Permission denied: x', metadata: {} })).toBe(false);
    expect(refusalReasonOf(buildRefusalToolResult('/x is outside /y', 1))).toBe('/x is outside /y');
    expect(refusalReasonOf('nothing')).toBe('');
  });
  it('a read does not close it; a successful edit or command does (the finish is judged as before, the reviewer still told)', () => {
    const ev = new TurnEvidence();
    ev.noteToolResults([refusal, ok('Read')]);
    expect(ev.refusalOpen).toBe(true);
    ev.noteToolResults([ok('Write')]);
    expect(ev.refusalOpen).toBe(false);
    expect(ev.personRefused).toBe(true);
    expect(refusalOwnsFinish(ev)).toBe(false);
  });
  it('a failed command after the refusal does not close it', () => {
    const ev = new TurnEvidence();
    ev.noteToolResults([refusal, { tool_use_id: 'f', tool_name: 'Bash', content: 'boom', is_error: true }]);
    expect(ev.refusalOpen).toBe(true);
  });
  it('a turn with no refusal is untouched (dark control)', () => {
    const ev = new TurnEvidence();
    ev.noteToolResults([ok('Bash')]);
    expect(ev.personRefused).toBe(false);
    expect(refusalOwnsFinish(ev)).toBe(false);
    expect(ev.outputs).toEqual(['fine']);
  });
});

describe('the reviewer after a refusal', () => {
  const FIELD = 'Re-run the exact command in bash. If the approval refusal persists, the task cannot be completed and should be escalated.';
  it('its input says the person refused and that no retry by any tool or path is a remedy', () => {
    const n = refusalReviewNote(['a shell command that writes 30 files']);
    expect(n).toMatch(/THE PERSON REFUSED AN ACTION IN THIS TURN/);
    expect(n).toContain('a shell command that writes 30 files');
    expect(n).toMatch(/retry of that action by any tool or path is NOT an acceptable remedy/);
    expect(n).toMatch(/asks the person what to do instead is COMPLETE/);
  });
  const table: Array<[string, boolean]> = [
    [FIELD, true], ['Re-run the failing test.', true], ['Try again with a different tool.', true], ['Work around it by writing the file elsewhere.', true],
    ['This should be escalated.', true], ['Use another approach.', true],
    ['The report is complete and asks what to do next.', false], ['The file lists three entries.', false], ['', false],
  ];
  for (const [t, want] of table) it(`advisesRetry(${JSON.stringify(t.slice(0, 50))}) = ${want}`, () => expect(advisesRetry(t)).toBe(want));
  it('stripRetryAdvice keeps the sentences that do not advise a retry', () => {
    expect(stripRetryAdvice(`The summary lacks the file count. ${FIELD}`)).toBe('The summary lacks the file count.');
    expect(stripRetryAdvice(FIELD)).toBe('');
  });
  const v = (plan: string, checks: string[] = []) => ({ plan, checks, blank: false, parsed: true, meets: false });
  it('a verdict made only of retry advice becomes blank (the finish stands) and loses its checks', () => {
    const r = refusalSafeVerdict(v(FIELD, ['bash -c "run it"']));
    expect(r.blank).toBe(true); expect(r.plan).toBe(''); expect(r.checks).toEqual([]);
  });
  it('a verdict with other content keeps it without the advice', () => {
    const r = refusalSafeVerdict(v(`The summary lacks the file count. ${FIELD}`));
    expect(r.blank).toBe(false); expect(r.plan).toBe('The summary lacks the file count.');
  });
  it('a clean verdict is returned as it is', () => {
    const x = v('The summary lacks the file count.');
    expect(refusalSafeVerdict(x)).toBe(x);
  });
  it('the empty-response reminder after a refusal asks the person and calls no tools', () => {
    const t = refusalAskReminderText();
    expect(t).toMatch(/ask the person what they want to do instead/);
    expect(t).toMatch(/Call no tools/);
    expect(t).not.toMatch(/continue|retry|again\.? Then/i);
  });
});
