/**
 * A scheduled job and an abandoned draft (2026-12-17, field ledger row 114).
 *
 * The in-session scheduler (schedule.ts) used to start a due job only while the input box was EMPTY. Two stray characters left in the box by
 * accident then kept every scheduled job (a team agent's mail poll, its loops) from starting for hours: nobody was typing, but the box was
 * never empty. The rule now, decided here once and used by both TUIs:
 *
 *   - empty box:  a due job starts once the person has been quiet for the idle grace (60 s), as before;
 *   - a draft:    the box holds text. The job waits until the person has been quiet for the long DRAFT grace (default 10 minutes of no
 *                 keystrokes), then runs anyway; the draft is kept and is back in the box, text and cursor, when the scheduled turn has ended;
 *   - grace 0:    never run over a draft (the job waits for the box to empty).
 *
 * Pure functions only; the TUIs hold the text and the cursor. Lever: CORTEX_SCHEDULE_DRAFT_GRACE_MIN (minutes; fractions allowed).
 */

/** Env lever: minutes of NO keystrokes after which a due job runs although the input box holds a draft. 0 = never run over a draft. */
export const DRAFT_GRACE_ENV = 'CORTEX_SCHEDULE_DRAFT_GRACE_MIN';
export const DEFAULT_DRAFT_GRACE_MIN = 10;

/** The one muted line a job that ran over a draft leaves in the transcript, once its turn has ended. */
export const DRAFT_BACK_LINE = 'scheduled job ran while a draft was waiting; the draft is back in the box';

/** The long grace in ms. Unset / blank / not a number / negative = the default (10 min); 0 = never run over a draft. */
export function draftGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env[DRAFT_GRACE_ENV] ?? '').trim();
  const n = raw === '' ? NaN : Number(raw);
  const min = Number.isFinite(n) && n >= 0 ? n : DEFAULT_DRAFT_GRACE_MIN;
  return Math.round(min * 60_000);
}

export type ScheduleRunDecision = 'run' | 'run-over-draft' | 'busy';

/**
 * May a due job start now (everything else - a turn running, a dialog open, the start-up grace - is checked by the caller)?
 *   quiet < idle grace                         -> busy (someone is typing, draft or not)
 *   no draft                                   -> run
 *   draft, long grace 0                        -> busy, always
 *   draft, quiet < long grace                  -> busy
 *   draft, quiet >= long grace                 -> run-over-draft
 */
export function scheduleRunDecision(i: { draftPresent: boolean; quietMs: number; idleGraceMs: number; draftGraceMs: number }): ScheduleRunDecision {
  if (i.quietMs < i.idleGraceMs) return 'busy';
  if (!i.draftPresent) return 'run';
  if (!(i.draftGraceMs > 0)) return 'busy';
  return i.quietMs >= i.draftGraceMs ? 'run-over-draft' : 'busy';
}

/** What the input box held: the text and where the cursor stood (a character offset into the text). */
export interface ComposerDraft { text: string; cursor: number }

const clampCursor = (text: string, cursor: number): number => Math.max(0, Math.min(text.length, Math.trunc(Number.isFinite(cursor) ? cursor : text.length)));

/**
 * The text the next input box opens with after a scheduled turn that ran over a draft. The draft comes back exactly (text and cursor). When
 * the person typed something in the mid-turn composer meanwhile, that text follows the draft (one space between unless the draft already ends
 * in white space) and the cursor sits at its end; with no draft it is just that text.
 */
export function restoreDraftAfterTurn(draft: ComposerDraft | null, typedDuringTurn: string): ComposerDraft {
  const typed = typedDuringTurn ?? '';
  if (!draft || !draft.text) return { text: typed, cursor: typed.length };
  if (!typed) return { text: draft.text, cursor: clampCursor(draft.text, draft.cursor) };
  const sep = /\s$/.test(draft.text) ? '' : ' ';
  const text = draft.text + sep + typed;
  return { text, cursor: text.length };
}
