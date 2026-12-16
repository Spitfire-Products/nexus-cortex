/**
 * noOpFinish — a turn that says it has NOTHING TO DO ends once (pure half).
 *
 * The field fault (2026-12-15, a scheduled mail-poll turn): the poll looked, found nothing, and said "Same state - no mail, ending the
 * turn". Every end-of-turn guard then treated that as an unfinished task: the EndTurn gate wanted an attestation (two nudges, then the
 * attestation itself with citations, rejects, a judge review), the announce-then-stop guard could bounce a closing "I'll check again".
 * About six minutes of back-to-back turns for a poll with nothing in it.
 *
 * `detectNoOpFinish` recognises, deterministically and conservatively, a SHORT final message whose own words say nothing was actionable.
 * When it holds (and the turn changed no file) the gate stages, the judge and the announce guard stand aside. It never approves work:
 * a message that mentions an error / a failure, a long report, or a turn that edited files is never a no-op finish (those keep every guard).
 *
 *   CORTEX_NOOP_FINISH = off | on   (off / unset = the guards behave exactly as before: dark control, byte-identical requests)
 *   ON in the user-* profiles and for the runs the OS schedule ticker starts.
 */

import { closingWindow, stripNonVoice } from './announceStopGuard.js';

export function resolveNoOpFinish(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.CORTEX_NOOP_FINISH ?? '').trim().toLowerCase();
  return v === 'on' || v === 'true' || v === '1';
}

/** A no-op statement. `alone: false` = only counts together with another matching sentence ("ending the turn" also closes real work). */
export const NOOP_PATTERNS: ReadonlyArray<{ id: string; re: RegExp; alone: boolean }> = [
  { id: 'same-state', re: /\bsame\s+state\b/i, alone: true },
  { id: 'nothing-actionable', re: /\bnothing\s+(?:is\s+|was\s+)?(?:actionable|to\s+(?:do|report|act\s+on|process|handle|review|reply(?:\s+to)?|answer|send|action|follow\s+up)|new|further|more|pending|outstanding|left\s+to\s+do|needs?\s+(?:doing|attention|action|a\s+reply))\b/i, alone: true },
  { id: 'nothing-changed', re: /\bnothing\s+(?:has\s+)?changed\b/i, alone: true },
  { id: 'no-new-x', re: /\bno\s+(?:new\s+|unread\s+|pending\s+|outstanding\s+|further\s+)?(?:mail|mails|messages?|emails?|requests?|updates?|changes?|work|tasks?|jobs?|items?|alerts?|notifications?|replies|reply|events?|activity|instructions?)\b/i, alone: true },
  { id: 'no-action', re: /\bno\s+(?:further\s+)?action\s+(?:is\s+)?(?:needed|required|necessary|to\s+take)\b/i, alone: true },
  { id: 'all-quiet', re: /\b(?:all\s+quiet|idle|inbox\s+(?:is\s+)?empty)\b/i, alone: true },
  { id: 'ending-turn', re: /\b(?:ending|end|finishing|closing)\s+(?:the|this)\s+(?:turn|poll|cycle|run|check)\b/i, alone: false },
];

/** Words that mean the message reports a PROBLEM or real work: never a quiet no-op. */
const PROBLEM = /\b(?:error|errors|fail(?:s|ed|ure|ures|ing)?|cannot|can(?:'|’)?t|couldn(?:'|’)?t|unable|exception|timed?\s*out|timeout|denied|refused|crash(?:ed|es)?|traceback|broken|corrupt(?:ed)?|unreachable|missing|stale)\b/i;

const MAX_VOICED_CHARS = 280;
const MAX_SENTENCES = 4;

export interface NoOpFinishInput {
  /** The final assistant text of the turn, or an EndTurn summary. */
  text: string;
  /** A file-editing tool (Edit / Write / NotebookEdit) ran this turn: real work, never a no-op. */
  usedFileEditTool?: boolean;
  /** Files were read / searched, or the web was used: an investigation's answer is a finding, never a no-op (keeps its citation gate). */
  usedInvestigativeTool?: boolean;
  /** Sub-agent turns end as a report to the parent: never a no-op finish. */
  subAgent?: boolean;
}

export interface NoOpFinishResult {
  noOp: boolean;
  /** The matching pattern ids ('' list when none). */
  matched: string[];
}

/** The detector. Pure; no model call. */
export function detectNoOpFinish(input: NoOpFinishInput): NoOpFinishResult {
  const none: NoOpFinishResult = { noOp: false, matched: [] };
  if (input.subAgent || input.usedFileEditTool || input.usedInvestigativeTool) return none;
  const voiced = stripNonVoice(input.text ?? '').replace(/\s+/g, ' ').trim();
  if (voiced.length < 6 || voiced.length > MAX_VOICED_CHARS) return none;
  if (PROBLEM.test(voiced)) return none;
  const sentences = closingWindow(input.text ?? '');
  if (sentences.length === 0 || sentences.length > MAX_SENTENCES) return none;
  const matched = new Set<string>();
  for (const s of sentences) for (const p of NOOP_PATTERNS) if (p.re.test(s)) matched.add(p.id);
  const alone = NOOP_PATTERNS.filter((p) => p.alone && matched.has(p.id));
  if (alone.length === 0) return { noOp: false, matched: [...matched] };
  return { noOp: true, matched: [...matched] };
}

/** One call for every guard: lever + detector. */
export function isNoOpFinish(opts: { env?: NodeJS.ProcessEnv; text: string; usedFileEditTool?: boolean; usedInvestigativeTool?: boolean; subAgent?: boolean }): boolean {
  if (!resolveNoOpFinish(opts.env ?? process.env)) return false;
  return detectNoOpFinish({ text: opts.text, usedFileEditTool: opts.usedFileEditTool, usedInvestigativeTool: opts.usedInvestigativeTool, subAgent: opts.subAgent }).noOp;
}

/** The evidence flags `detectNoOpFinish` needs, from a turn's TurnEvidence (structural: no import cycle with endTurnGates). */
export function noOpEvidence(ev: { usedFileEditTool: boolean; usedReadishTool: boolean; webQueries: string[]; webFetchUrls: string[]; browseTasks: string[] }): { usedFileEditTool: boolean; usedInvestigativeTool: boolean } {
  return { usedFileEditTool: ev.usedFileEditTool, usedInvestigativeTool: ev.usedReadishTool || ev.webQueries.length > 0 || ev.webFetchUrls.length > 0 || ev.browseTasks.length > 0 };
}
