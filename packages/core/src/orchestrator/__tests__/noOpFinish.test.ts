import { describe, it, expect } from 'vitest';
import { detectNoOpFinish, isNoOpFinish, noOpEvidence, resolveNoOpFinish } from '../noOpFinish.js';
import { detectAnnounceStop } from '../announceStopGuard.js';

describe('resolveNoOpFinish', () => {
  it('on / true / 1 only; unset, blank and anything else = off', () => {
    expect(resolveNoOpFinish({ CORTEX_NOOP_FINISH: 'on' } as any)).toBe(true);
    expect(resolveNoOpFinish({ CORTEX_NOOP_FINISH: 'TRUE' } as any)).toBe(true);
    expect(resolveNoOpFinish({ CORTEX_NOOP_FINISH: '1' } as any)).toBe(true);
    expect(resolveNoOpFinish({} as any)).toBe(false);
    expect(resolveNoOpFinish({ CORTEX_NOOP_FINISH: '' } as any)).toBe(false);
    expect(resolveNoOpFinish({ CORTEX_NOOP_FINISH: 'off' } as any)).toBe(false);
    expect(resolveNoOpFinish({ CORTEX_NOOP_FINISH: 'maybe' } as any)).toBe(false);
  });
});

// The exact phrases from the field plus variants. Every one is a quiet no-op finish.
const NOOP: string[] = [
  'Same state - no mail, ending the turn',
  'Same state - no mail, ending the turn.',
  'Nothing actionable.',
  'Nothing actionable this poll. Ending the turn.',
  'No new mail.',
  'No new mail. Nothing to do.',
  'No mail since the last check; same state. Ending the turn.',
  'Nothing to report.',
  'Nothing new - idle.',
  'All quiet. No action needed.',
  'Inbox is empty, nothing further to do.',
  'No unread messages. Ending this turn.',
  'No pending requests, nothing to do.',
  'Same state as the last poll. Nothing changed.',
  '**No new mail** — nothing actionable, ending the turn.',
];
// Messages that must NOT be treated as a no-op: they report real work, a problem, or are too long to be a quiet poll.
const NOT_NOOP: string[] = [
  'I fixed the bug in parser.ts and the tests pass.',
  'Done. All checks pass; ending the turn.', // completion, but not a no-op statement: keeps its guards
  'No new mail, but the mail poll failed with an error: connection refused.',
  'Nothing actionable because the server is unreachable.',
  'Cannot read the mailbox - nothing to report.',
  'Ending the turn.',                         // "ending the turn" alone is not a no-op statement
  'The deploy is running. I will check again when it finishes.',
  'No new mail. ' + 'Here is a long report of everything I looked at and why. '.repeat(8),
  '',
  '   ',
];

describe('detectNoOpFinish: field phrases', () => {
  for (const t of NOOP) it(`no-op: ${JSON.stringify(t)}`, () => { expect(detectNoOpFinish({ text: t }).noOp).toBe(true); });
  for (const t of NOT_NOOP) it(`not a no-op: ${JSON.stringify(t.slice(0, 60))}`, () => { expect(detectNoOpFinish({ text: t }).noOp).toBe(false); });

  it('a turn that edited a file is never a no-op, nor an investigation (read / search / web)', () => {
    expect(detectNoOpFinish({ text: 'No new mail.', usedFileEditTool: true }).noOp).toBe(false);
    expect(detectNoOpFinish({ text: 'No new mail.', usedInvestigativeTool: true }).noOp).toBe(false);
  });
  it('a sub-agent report is never a no-op finish', () => {
    expect(detectNoOpFinish({ text: 'Nothing actionable.', subAgent: true }).noOp).toBe(false);
  });
  it('quoted and code text does not count', () => {
    expect(detectNoOpFinish({ text: 'The log says "no new mail" and `nothing actionable`; I changed the config.' }).noOp).toBe(false);
  });
});

describe('isNoOpFinish: the lever gates everything', () => {
  it('off = never, on = the detector', () => {
    expect(isNoOpFinish({ env: {} as any, text: 'No new mail.' })).toBe(false);
    expect(isNoOpFinish({ env: { CORTEX_NOOP_FINISH: 'on' } as any, text: 'No new mail.' })).toBe(true);
  });
  it('noOpEvidence maps TurnEvidence flags', () => {
    const base = { usedFileEditTool: false, usedReadishTool: false, webQueries: [], webFetchUrls: [], browseTasks: [] };
    expect(noOpEvidence(base)).toEqual({ usedFileEditTool: false, usedInvestigativeTool: false });
    expect(noOpEvidence({ ...base, usedReadishTool: true }).usedInvestigativeTool).toBe(true);
    expect(noOpEvidence({ ...base, webQueries: ['x'] }).usedInvestigativeTool).toBe(true);
    expect(noOpEvidence({ ...base, usedFileEditTool: true }).usedFileEditTool).toBe(true);
  });
});

describe('the announce detector would have fired on these closing lines (why the no-op stand-aside exists)', () => {
  it('"No new mail. I will check again." announces; the no-op check runs before it in the orchestrator', () => {
    expect(detectAnnounceStop({ text: 'No new mail. I will check again.', toolsRan: true }).announces).toBe(true);
    expect(detectNoOpFinish({ text: 'No new mail. I will check again.' }).noOp).toBe(true);
  });
});
