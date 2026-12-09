/**
 * HB-COMPACTION-RESUME v2 (4.108.2, 2026-09-12) — the resume-memory PROTOCOL, ported from the operator's own
 * `resume-session` skill (the routine used in Claude Code sessions for months: checkpoint BEFORE compaction,
 * rebuild from the checkpoint AFTER). Three pieces:
 *   1. `RESUME_MEMORY_PROMPT` — what the helper model writes at the pressure rung / at compaction (the skill's §2 template).
 *   2. `buildRebuildInstructions` — the post-compaction wake protocol injected with the memory (the skill's §4).
 *   3. `resolveCheckpointBand` — the pressure rung: checkpoint at N% of the compaction threshold, refreshed per band.
 */

/** The skill's §2 template, addressed to the helper model. `{{CONVERSATION}}` is replaced with the history text. */
export const RESUME_MEMORY_PROMPT = `You are writing a RESUME MEMORY for an autonomous coding agent whose conversation context is about to be
compacted (older messages removed). The agent that continues will have ONLY this memory, the original task, and the
most recent few messages. Write it so that agent can continue with NO loss of useful work. Be concrete: real paths,
real commands, real values, verbatim error text. Never paraphrase a constraint. Target ~{{TARGET_TOKENS}} tokens.

Use EXACTLY these sections:

## 0. WORK ORDER — the task, VERBATIM
Quote the user's task/instructions word for word (every constraint, every literal). If the task evolved, quote each user message in order.

## 1. STATE — DONE (with evidence)
Bullet list of what is COMPLETE: files created/edited (absolute paths + what changed), commands run and their results,
tests/verifications that passed, sub-goals satisfied. Mark anything only partially done as PARTIAL with what remains.

## 2. STATE — OUTSTANDING, in order, with the exact next commands
Ordered list of what remains. For each: the concrete next action (a command line, a file to edit and how, a check to run).
The first item is what the agent should do immediately after reading this.

## 3. DECISIONS, REJECTED APPROACHES, ERRORS and FIXES
Choices made and why; approaches tried that FAILED, with the error text, so they are not repeated. Every error hit and
exactly how it was fixed (the command/edit that fixed it). Any instruction the user gave to do something differently, verbatim.

## 4. ARTIFACTS and POINTERS
Every path that matters (source files, outputs, logs, temp dirs), key line numbers, environment facts (installed tools,
versions, ports, credentials locations — never the secret values), and any external state (services started, containers).
For files examined, created or edited: the function signatures and the exact code snippets that matter (the lines changed,
the interface being implemented) — the agent cannot re-read what was dropped without spending tool calls.

## 5. TRAPS
Gotchas discovered (environment quirks, flaky commands, wrong assumptions corrected). One line each.

## 6. CURRENT WORK — the last few actions
What was happening right before this memory was written (last tool calls and their results), so the agent can pick up mid-step.

CONVERSATION HISTORY:
{{CONVERSATION}}

Write the resume memory now (sections 0–6, nothing else):`;

/** The skill's §4 wake protocol, spoken to the resumed agent. */
export function buildRebuildInstructions(opts?: { sessionPath?: string }): string {
  // 4.108.4: name the in-session recall rail — the memory is the INDEX, the session record is the STORE (every dropped
  // turn is still on disk, append-only), mirroring the operator's resume-session §5 "retrieve before reconstruct".
  const recall =
    '(6) Detail this memory lacks is recoverable VERBATIM: ' +
    (opts?.sessionPath ? `the session record at ${opts.sessionPath} (append-only JSONL — grep it with Bash for a command, path or error text), and ` : '') +
    'the tools SearchConversationHistory / GetConversationSegment / RequestHistoricalContext / ListCompactionBoundaries ' +
    '(reach them via SearchTools if they are not in your current tool list). Retrieve before you reconstruct.';
  return (
    'REBUILD PROTOCOL — do these in order before new work: ' +
    '(1) Re-read the WORK ORDER above; that is still the goal. ' +
    '(2) Trust the files on disk over this memory: verify the state of every artifact in §4 (ls / cat / git status / the check commands in §2) before acting on it. ' +
    '(3) Do NOT redo anything listed as DONE in §1; do NOT retry anything listed as REJECTED in §3. ' +
    '(4) Start with §2 item 1. ' +
    '(5) If something in this memory contradicts what you observe, the observation wins — note the discrepancy and continue. ' +
    recall
  );
}

/**
 * Pressure rung: the checkpoint band. `pct` = fraction of the compaction threshold at which the FIRST checkpoint is
 * written (default 0.75, env CORTEX_COMPACTION_CHECKPOINT_PCT); after that a refresh happens every `stepPct` of the
 * threshold (default 0.10). Returns the band index the current token count is in (0 = below the first rung), so the
 * caller checkpoints exactly once per band.
 */
export function resolveCheckpointBand(
  currentTokens: number,
  threshold: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!(threshold > 0) || !(currentTokens > 0)) return 0;
  const explicit = resolvePressureBands(env);
  if (explicit) { const r = currentTokens / threshold; let b = 0; for (const x of explicit) if (r >= x - 1e-9) b++; return b; }
  const pct = clampPct(env.CORTEX_COMPACTION_CHECKPOINT_PCT, 0.75);
  const step = clampPct(env.CORTEX_COMPACTION_CHECKPOINT_STEP, 0.10, 0.02, 0.5);
  const ratio = currentTokens / threshold;
  if (ratio < pct) return 0;
  return 1 + Math.floor((ratio - pct) / step + 1e-9); // epsilon: 0.85-0.75 is 0.0999… in binary
}

/**
 * CORTEX_PRESSURE_BANDS (2026-12-09, operator: "I want the same context pressure hooks firing at the same percentages as you are using here"):
 * an explicit ascending list of rungs, each a fraction of the compaction threshold (e.g. `0.35,0.65,0.85,0.95`). When set it REPLACES the
 * CHECKPOINT_PCT/_STEP arithmetic for both the helper checkpoint rung and the agent-facing pressure notice. Unset or unparsable = null (old behaviour).
 */
export function resolvePressureBands(env: NodeJS.ProcessEnv = process.env): number[] | null {
  const raw = String(env.CORTEX_PRESSURE_BANDS ?? '').trim();
  if (!raw) return null;
  const xs = [...new Set(raw.split(',').map((x) => Number(x.trim())).filter((n) => Number.isFinite(n) && n > 0 && n < 1))].sort((a, b) => a - b).slice(0, 8);
  return xs.length ? xs : null;
}

/**
 * CORTEX_COMPACTION_PCT (2026-12-09, operator: "Autocompaction shouldnt happen until late. not at 70%"): the compaction threshold as a fraction of the
 * history budget (context window minus the output reserve, tools and system), replacing the model card's own percentage. Clamped to 0.5–0.98;
 * unset or invalid = undefined (the card decides).
 */
export function resolveCompactionPct(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const n = Number(String(env.CORTEX_COMPACTION_PCT ?? '').trim());
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(0.98, Math.max(0.5, n));
}

/** The agent-facing notice re-arms at the post-compaction level when the rungs are explicit, so EVERY rung above it fires again in each cycle
 *  (the helper checkpoint keeps its cheaper last-rung re-arm: resolveRearmBand). */
export function resolveNoticeRearmBand(tokensAfter: number, threshold: number, env: NodeJS.ProcessEnv = process.env): number {
  return resolvePressureBands(env) ? resolveCheckpointBand(tokensAfter, threshold, env) : resolveRearmBand(tokensAfter, threshold, env);
}

function clampPct(raw: string | undefined, dflt: number, lo = 0.3, hi = 0.99): number {
  const n = Number(String(raw ?? '').trim());
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(hi, Math.max(lo, n));
}

/** Fill the prompt template. */
export function renderResumeMemoryPrompt(conversationText: string, targetTokens: number): string {
  return RESUME_MEMORY_PROMPT.replace('{{TARGET_TOKENS}}', String(targetTokens)).replace('{{CONVERSATION}}', conversationText);
}

/**
 * v3 (4.108.3): the band to re-arm the rung at AFTER a compaction. The memory is fresh at that moment, so later cycles need only
 * the LAST rung before the threshold (one whole-conversation helper call per cycle, not one per band — each call summarizes the
 * whole history, which at a 747K threshold is a ~$0.1 helper call). Returns max(band at the post-compaction level, lastBand − 1).
 */
export function resolveRearmBand(
  tokensAfter: number,
  threshold: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!(threshold > 0)) return 0;
  const lastBand = resolveCheckpointBand(threshold * 0.999999, threshold, env);
  return Math.max(resolveCheckpointBand(tokensAfter, threshold, env), Math.max(0, lastBand - 1));
}

/**
 * CONTEXT-PRESSURE notice (CORTEX_PRESSURE_NOTICE, dark; operator 2026-12-08): the AGENT-facing counterpart of the helper-model checkpoint. Queued
 * once per checkpoint band so the agent itself writes its resume checkpoint AND one memory per lesson/decision before a compaction can lose them.
 * Pure: the orchestrator supplies the numbers and the memory directory the recall corpus reads first.
 */
export function renderPressureNotice(o: { band: number; pct: number; tokens: number; threshold: number; memoryDir: string }): string {
  return (
    `CONTEXT PRESSURE (band ${o.band}, ~${o.pct}% of the compaction threshold). Before more work: ` +
    `(1) write or refresh your resume checkpoint in ${o.memoryDir} — state, what is done (with commit/version/path), what is outstanding with the exact next command, the operator's instructions VERBATIM, decisions pending; ` +
    '(2) for every lesson, correction or operator decision of this session that is not yet in memory, write ONE small memory file each (frontmatter name/description/type; type feedback|project|reference) so recall can find it later — a decision that lives only in this context will be lost and re-derived; ' +
    '(3) then continue. If a resume-session skill is installed, load it and follow it.'
  );
}
