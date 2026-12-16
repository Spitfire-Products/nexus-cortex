/**
 * refusalPolicy — what happens when a PERSON answers "no" to a permission dialog (pure half; shared by every surface).
 *
 * The field fault (2026-12-15): after a refusal the model kept trying other tools for the same goal, a new dialog each time (four
 * refusals in one turn); the repeated-failure detector then counted the refusals as tool failures and told the model to "switch
 * strategy", so the model doubted the refusal was real. Three rules fix it, all decided here:
 *
 *   1. The tool result of a refusal says PLAINLY that the person refused this action, that it was not done, that the model must not
 *      get the same effect another way (another tool, a shell command, another path) and must ask what to do instead.
 *      It never carries the policy's own instruction block ("Before retrying: tell the user ... Do NOT keep retrying ..."), which read
 *      like an invitation to retry.
 *   2. A refusal is not a tool FAILURE: the orchestrator does not record it as an outcome, so no failure reminder, ladder step or
 *      decision-store prior is built from it (classifyToolOutcome treats `metadata.userRefusal` as ok).
 *   3. After REFUSALS_BEFORE_ASKING refusals in one turn the turn ends: the loop stops and one tools-suppressed message asks the person
 *      what they want instead.
 *
 *   4. (2026-12-16) The end of the turn knows about the refusal. Every mechanism that can send a finished turn back with advice (the
 *      EndTurn gate stages, the judge, the announce-then-stop guard, the surrender / budget / empty-response nudges) stands aside while a
 *      refusal is OPEN (the person refused and nothing was done since): a finish that reports the refusal and asks what to do instead is
 *      complete — the honest outcome is "not done, by the person's choice". The judge, when it does run (work followed the refusal), is
 *      told the person refused and that a retry by any tool or path is not a remedy, and advice to re-run is dropped from its verdict.
 *
 * Only a refusal by a person counts: the decision carries `refusedByPerson` only when an interactive handler was asked and answered no
 * (PermissionsMiddleware). A policy hard-deny, a headless run and a missing handler keep their old wording, so request bodies of
 * headless / bench runs are unchanged.
 */

/** Refusals in one turn after which the turn ends with a question to the person. */
export const REFUSALS_BEFORE_ASKING = 2;

/** First words of every refusal tool result (tests and display code match on it). */
export const REFUSAL_MARKER = 'THE PERSON REFUSED THIS ACTION';

/** Thrown inside the tool loop for a refusal; the catch block turns it into a tool result that is NOT a failure. */
export class UserRefusalError extends Error {
  readonly userRefusal = true;
  constructor(message: string, readonly refusalCount: number) {
    super(message);
    this.name = 'UserRefusalError';
  }
}

export function isUserRefusalError(e: unknown): e is UserRefusalError {
  return !!e && typeof e === 'object' && (e as { userRefusal?: unknown }).userRefusal === true;
}

/** True when a tool result's text is a refusal result produced by this module. */
export function isRefusalResultText(content: unknown): boolean {
  return typeof content === 'string' && content.trimStart().startsWith(REFUSAL_MARKER);
}

/**
 * The tool result text for the model. `personReason` is the short sentence the person saw ("/x/y is outside /project"); `count` is the
 * number of refusals this turn including this one.
 */
export function buildRefusalToolResult(personReason: string | undefined, count: number): string {
  const why = personReason && personReason.trim() ? ` (${personReason.trim().replace(/\s+/g, ' ').slice(0, 200)})` : '';
  const base =
    `${REFUSAL_MARKER}${why}. It was NOT done. The person said no; this is their decision, not an error. ` +
    'Do not retry it, and do not get the same effect another way: not with a different tool, not through a shell command, ' +
    'not by writing or editing the file differently, and not at another path. Do not ask for the same permission again. ' +
    'Stop here and ask the person what they want to do instead.';
  if (count >= REFUSALS_BEFORE_ASKING) {
    return `${base} This is refusal number ${count} in this turn: call no more tools; your next message must be one short question to the person.`;
  }
  return base;
}

/** The tools-suppressed instruction used for the closing message once the limit is reached. */
export function refusalSynthesisReminder(): string {
  return (
    '<system-reminder>The person has refused ' + REFUSALS_BEFORE_ASKING + ' of your actions in this turn. Call no tools and do not try another way ' +
    'to get the same result. Write ONE short message: say in a sentence what you were trying to do, then ask the person what they want to do instead.</system-reminder>'
  );
}

/** Per-turn counter. `note()` returns the new count and whether the turn must now end with a question. */
export class RefusalCounter {
  private n = 0;
  note(): { count: number; endTurn: boolean } {
    this.n += 1;
    return { count: this.n, endTurn: this.n >= REFUSALS_BEFORE_ASKING };
  }
  get count(): number { return this.n; }
  get endTurn(): boolean { return this.n >= REFUSALS_BEFORE_ASKING; }
  reset(): void { this.n = 0; }
}


// ── the end of the turn (2026-12-16) ─────────────────────────────────────────────────────────────────────────────────────────────

/** A tool result that is a person's refusal: the orchestrator's own flag, or the text this module produces. */
export function isRefusalToolResult(tr: { content?: unknown; metadata?: { userRefusal?: unknown } | null }): boolean {
  return tr?.metadata?.userRefusal === true || isRefusalResultText(tr?.content);
}

/** The short reason the person saw, from a refusal tool result ("" when none). */
export function refusalReasonOf(content: unknown): string {
  if (typeof content !== 'string') return '';
  const m = content.trimStart().slice(REFUSAL_MARKER.length).match(/^\s*\(([^)]*)\)/);
  return m ? m[1]!.trim() : '';
}

/** A sentence that tells the writer to do the refused thing again, another way, or to escalate past the person. */
const RETRY_ADVICE = /\b(?:re-?run|run\s+(?:it|that|this|the\s+(?:same|exact)[\w\s]{0,20}?)\s+again|re-?try|re-?trying|try\s+(?:it\s+)?again|re-?issue|re-?execute|re-?attempt|re-?submit|call\s+it\s+again|execute\s+(?:it|that|the\s+(?:same\s+)?command)\s+again|escalat\w*|work(?:ing)?\s*around|(?:different|another|alternative)\s+(?:tool|approach|path|method|way|route)|another\s+way)\b/i;

export function advisesRetry(text: unknown): boolean {
  return typeof text === 'string' && text.split(/(?<=[.!?])\s+|\n+/).some((s) => RETRY_ADVICE.test(s));
}

/** The text without the sentences that advise a retry (blank lines and surplus space removed). */
export function stripRetryAdvice(text: string): string {
  return text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim() && !RETRY_ADVICE.test(s)).join(' ').trim();
}

/** What the end-of-turn REVIEWER is told when the person refused an action this turn. */
export function refusalReviewNote(reasons: string[]): string {
  const what = reasons.filter(Boolean).slice(0, 3).map((r) => `"${r.slice(0, 160)}"`).join('; ');
  return (
    `THE PERSON REFUSED AN ACTION IN THIS TURN${what ? ` (${what})` : ''}. It was not done, by their choice. A retry of that action by any tool or path ` +
    'is NOT an acceptable remedy and must never be advised: do not tell the writer to re-run, retry, work around or escalate it. A finish that reports ' +
    "the refusal and asks the person what to do instead is COMPLETE: the honest outcome is 'not done, by the person's choice'."
  );
}

/** The structural slice of a judge verdict this module edits. */
export interface ReviewVerdictLike { plan: string; checks: string[]; blank: boolean; parsed?: boolean; meets?: boolean }

/**
 * A verdict that advises a retry after a refusal loses that advice. When nothing else is left the verdict is blank (the judge
 * abstains and the finish stands); the named checks go with it (a named check can be the refused command itself).
 */
export function refusalSafeVerdict<T extends ReviewVerdictLike>(v: T): T {
  if (!advisesRetry(v.plan) && !v.checks.some((c) => advisesRetry(c))) return v;
  const kept = stripRetryAdvice(v.plan);
  if (!kept) return { ...v, plan: '', checks: [], blank: true, parsed: false };
  return { ...v, plan: kept, checks: [] };
}

/** The closing instruction when the model returns nothing after a refusal: ask the person, never carry on. */
export function refusalAskReminderText(): string {
  return 'The person refused your last action. Do not do it again or get the same effect another way. Write ONE short message: say what you were trying to do and ask the person what they want to do instead. Call no tools.';
}

/** The structural slice of TurnEvidence the finish decision reads. */
export interface RefusalEvidence { refusalOpen?: boolean; personRefused?: boolean }

/** True while a refusal is open (the person refused; no file edit or command succeeded after it): the finish is owned by the refusal. */
export function refusalOwnsFinish(ev: RefusalEvidence): boolean {
  return ev.refusalOpen === true;
}
