/**
 * The approval dialog is answered only by its own keys. Text typed into it, and a Return after that text, decide nothing.
 */
import { describe, it, expect } from 'vitest';
import {
  decideApprovalKey,
  initialApprovalInputState,
  approvalHighlight,
  approvalStrayHint,
  APPROVAL_TYPEAHEAD_MS,
  type ApprovalInputState,
  type ApprovalKeyFlags,
} from '../approvalInput.js';

const OPEN = 10_000;
const LATE = OPEN + APPROVAL_TYPEAHEAD_MS + 50;
const fresh = (): ApprovalInputState => initialApprovalInputState(OPEN);

/** Feed a sequence of keys [input, flags, atMs] and return the last result plus every decision. */
function run(seq: Array<[string, ApprovalKeyFlags?, number?]>, mode: { listCount?: number } = {}) {
  let state = fresh();
  const decisions: string[] = [];
  let last = decideApprovalKey(state, '', {}, LATE, mode);
  for (const [input, flags = {}, at = LATE] of seq) {
    last = decideApprovalKey(state, input, flags, at, mode);
    state = last.state;
    decisions.push(last.decision + (last.index !== undefined ? `:${last.index}` : ''));
  }
  return { last, decisions, state };
}

describe('decideApprovalKey: three-button dialog, table of inputs', () => {
  const rows: Array<[string, Array<[string, ApprovalKeyFlags?, number?]>, string]> = [
    ['y approves', [['y']], 'approve'],
    ['Y approves', [['Y']], 'approve'],
    ['1 approves', [['1']], 'approve'],
    ['a approves and enables auto-approve', [['a']], 'yolo'],
    ['2 approves and enables auto-approve', [['2']], 'yolo'],
    ['shift+tab approves and enables auto-approve', [['', { tab: true, shift: true }]], 'yolo'],
    ['n denies', [['n']], 'deny'],
    ['3 denies', [['3']], 'deny'],
    ['Esc denies', [['', { escape: true }]], 'deny'],
    ['Ctrl+C denies', [['c', { ctrl: true }]], 'deny'],
    ['a bare Return (nothing typed) approves the highlighted Yes', [['', { return: true }]], 'approve'],
    ['"/help" then Return decides NOTHING', [['/'], ['h'], ['e'], ['l'], ['p'], ['', { return: true }]], 'ignore'],
    ['"/help" pasted in one chunk then Return decides NOTHING', [['/help'], ['', { return: true }]], 'ignore'],
    ['"hello" then Return decides nothing', [['h'], ['e'], ['l'], ['l'], ['o'], ['', { return: true }]], 'ignore'],
    ['"/analyze" does not trigger the "a" answer', [['/'], ['a'], ['n'], ['a']], 'ignore'],
    ['stray text then Return then Return again still decides nothing', [['x'], ['', { return: true }], ['', { return: true }]], 'ignore'],
    ['stray text, Return, then an explicit y approves', [['x'], ['', { return: true }], ['y']], 'approve'],
    ['stray text, Backspace, then y approves', [['x'], ['', { backspace: true }], ['y']], 'approve'],
    ['stray text, then Esc denies', [['x'], ['', { escape: true }]], 'deny'],
    ['"yes" pasted in one chunk is text, not y', [['yes']], 'ignore'],
    ['Ctrl+Y is not y', [['y', { ctrl: true }]], 'ignore'],
    ['Meta+N is not n', [['n', { meta: true }]], 'ignore'],
    ['plain Tab does nothing', [['', { tab: true }]], 'ignore'],
    ['shift+tab after stray text does not approve', [['x'], ['', { tab: true, shift: true }]], 'ignore'],
    ['an arrow key does nothing in the three-button dialog', [['', { downArrow: true }]], 'ignore'],
  ];
  for (const [name, seq, want] of rows) {
    it(name, () => {
      const { last } = run(seq);
      expect(last.decision).toBe(want);
    });
  }

  it('type-ahead: every answer key within the first 300 ms is dropped', () => {
    for (const [input, flags] of [['y', {}], ['1', {}], ['a', {}], ['n', {}], ['', { return: true }], ['', { tab: true, shift: true }]] as Array<[string, ApprovalKeyFlags]>) {
      const r = decideApprovalKey(fresh(), input, flags, OPEN + APPROVAL_TYPEAHEAD_MS - 1, {});
      expect(r.decision).toBe('ignore');
      expect(r.state).toEqual(fresh()); // dropped: not counted as stray text either
    }
  });

  it('type-ahead: the 300 ms boundary itself is already live', () => {
    expect(decideApprovalKey(fresh(), 'y', {}, OPEN + APPROVAL_TYPEAHEAD_MS, {}).decision).toBe('approve');
  });

  it('Esc and Ctrl+C deny even inside the type-ahead window', () => {
    expect(decideApprovalKey(fresh(), '', { escape: true }, OPEN + 1, {}).decision).toBe('deny');
    expect(decideApprovalKey(fresh(), 'c', { ctrl: true }, OPEN + 1, {}).decision).toBe('deny');
  });

  it('type-ahead text followed by Return after the window still approves nothing it should not', () => {
    // typed "/help" + Return in the window: dropped. A later bare Return is a fresh, deliberate key.
    const a = decideApprovalKey(fresh(), '/help', {}, OPEN + 10, {});
    const b = decideApprovalKey(a.state, '', { return: true }, OPEN + 20, {});
    expect(b.decision).toBe('ignore');
    expect(decideApprovalKey(b.state, '', { return: true }, LATE, {}).decision).toBe('approve');
  });

  it('the highlight moves to the refusing choice once stray text was typed, and stays there', () => {
    const a = run([['/']]);
    expect(approvalHighlight(fresh())).toBe('yes');
    expect(approvalHighlight(a.state)).toBe('no');
    const b = run([['/'], ['', { return: true }]]);
    expect(approvalHighlight(b.state)).toBe('no');
  });

  it('a hint is returned once stray text exists, and not before', () => {
    expect(run([['y']]).last.hint).toBe('');
    expect(run([['/']]).last.hint).toContain('Not an answer');
    expect(run([['/'], ['', { return: true }]]).last.hint).toBe(approvalStrayHint({}, false));
    expect(run([['/']]).last.hint).toBe(approvalStrayHint({}, true));
  });

  it('a Return after stray text clears the text (so the next explicit answer key works) but is not an answer', () => {
    const r = run([['/'], ['h'], ['', { return: true }]]);
    expect(r.decisions).toEqual(['ignore', 'ignore', 'ignore']);
    expect(r.state.typed).toBe('');
    expect(r.state.strayed).toBe(true);
  });
});

describe('decideApprovalKey: list dialog', () => {
  const mode = { listCount: 4 };
  it('arrows move, Enter commits the highlighted entry', () => {
    const r = run([['', { downArrow: true }], ['', { downArrow: true }], ['', { return: true }]], mode);
    expect(r.decisions).toEqual(['ignore', 'ignore', 'choose:2']);
  });
  it('Enter on the untouched first entry commits entry 0', () => {
    expect(run([['', { return: true }]], mode).decisions).toEqual(['choose:0']);
  });
  it('digits pick, y = first, n = last, out-of-range digit is text', () => {
    expect(run([['2']], mode).decisions).toEqual(['choose:1']);
    expect(run([['y']], mode).decisions).toEqual(['choose:0']);
    expect(run([['n']], mode).decisions).toEqual(['choose:3']);
    expect(run([['7']], mode).last.decision).toBe('ignore');
  });
  it('stray text moves the highlight to the last (refusing) entry; Return then decides nothing', () => {
    const r = run([['/'], ['h'], ['', { return: true }], ['', { return: true }]], mode);
    expect(r.decisions).toEqual(['ignore', 'ignore', 'ignore', 'ignore']);
    expect(r.state.index).toBe(3);
  });
  it('after stray text a deliberate arrow key re-arms Enter on the highlighted entry', () => {
    const r = run([['/'], ['', { upArrow: true }], ['', { return: true }]], mode);
    expect(r.decisions).toEqual(['ignore', 'ignore', 'choose:2']);
  });
  it('Esc denies; type-ahead is dropped', () => {
    expect(run([['', { escape: true }]], mode).last.decision).toBe('deny');
    expect(decideApprovalKey(fresh(), '1', {}, OPEN + 5, mode).decision).toBe('ignore');
  });
});

describe('expand key (command text cut at the line cap)', () => {
  const t0 = 1_000_000;
  const open = initialApprovalInputState(t0);
  const flags = {} as any;
  it('e expands only when the dialog is expandable, only after the type-ahead window, never as an answer', () => {
    expect(decideApprovalKey(open, 'e', flags, t0 + 1000, { expandable: true }).decision).toBe('expand');
    expect(decideApprovalKey(open, 'E', flags, t0 + 1000, { expandable: true }).decision).toBe('expand');
    expect(decideApprovalKey(open, 'e', flags, t0 + 1000, {}).decision).toBe('ignore');
    expect(decideApprovalKey(open, 'e', flags, t0 + 10, { expandable: true }).decision).toBe('ignore');
  });
  it('e inside stray text is text', () => {
    const typed = { ...open, typed: '/', strayed: true };
    expect(decideApprovalKey(typed, 'e', flags, t0 + 1000, { expandable: true }).decision).toBe('ignore');
  });
  it('the answer keys still answer in an expandable dialog', () => {
    expect(decideApprovalKey(open, 'y', flags, t0 + 1000, { expandable: true }).decision).toBe('approve');
    expect(decideApprovalKey(open, 'n', flags, t0 + 1000, { expandable: true }).decision).toBe('deny');
  });
});
