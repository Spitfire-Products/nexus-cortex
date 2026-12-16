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
