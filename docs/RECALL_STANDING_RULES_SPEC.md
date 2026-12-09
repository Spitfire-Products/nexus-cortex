# Standing rules + prompt-time recall — spec (2026-12-05)

Status: phase 1 (tool-time STANDING RULES lens) being built; phase 2 (prompt-time RECALL) specified, built after phase 1 ships.
Operator brief 12-05: fold memory recall into the harness core carefully — narrow-door/bench byte-identity, append-only caching on every
adapter, the steering stack (mentor/helper) and the decisions store; TUIs stay thin wrappers.

## 1. Constraints (each verified against code; citations are packages/core/src)
1. **Dark by default, bench byte-identical.** Every lever defaults off in every profile (`standard`, `bench-tb4`, `off`, `tools-only`,
   `user-*`); a profile may enable one only after an interactive A/B. With the lever off the new code returns the SAME result object it was
   given (no env side effects beyond one string compare, no file reads, no store reads, no events).
2. **Default hypothesis = no lift** (`feedback`/memory 09-23: mini-swe-agent scored 26.8 with none of our machinery). The prior reminders
   themselves have NO measured lift (ledger search 12-05: no verdict for CORTEX_LOOKUP_PRIOR_DECISIONS / family / approach lenses; the
   three lenses bank no engagement event). So this lens must (a) bank engagement evidence, (b) be measured on interactive misstep rate, not TB4.
3. **Tail-only injection.** The only channels used: text PREPENDED to the current tool result before it becomes history (same channel as
   `formatPriorReminder`, `orchestrator/CortexOrchestrator.ts` processToolTraining) and (phase 2) a new user-turn attachment. Never touch
   the system prompt, the tools array, earlier messages, or thinking blocks (foreign-thinking doctrine, THINKING_GLOSSARY).
4. **Do not pollute the decision store.** `store.record` persists `String(result.content).slice(0,200)` as errorSnippet and later re-injects
   it; the rule text must be added AFTER the record step (outermost), never to the result the store sees.
5. **No double injection.** Skip when the result is a loop/slice block (`metadata.loopToolBlock`) and keep the total added text capped.
6. **Pre-call prevention is NOT this lens.** A post-call reminder arrives after the call ran. Destructive actions are guarded by
   PermissionsMiddleware / `PreToolUse` hooks (hooks.md); this lens is advisory only.

## 2. Phase 1 — `CORTEX_STANDING_RULES` (tool-time lens)
- Rules file: `CORTEX_STANDING_RULES_FILE`, else `<CORTEX_HOME|~>/.cortex/standing-rules.tsv`. Lines `regex<TAB>id<TAB>rule[<TAB>tools]`;
  `#` comments and bad regexes are skipped (fail-open, never throws). `tools` = comma list of tool names, default `Bash,Shell`.
  A team keeps ONE rules file and points every machine at it (a symlink to the path above, or `CORTEX_STANDING_RULES_FILE`).
- Match key = the tool call's command text (`input.command` | `input.cmd`), heredoc bodies stripped (text written into a file is not a command).
- Delivery = `<system-reminder>STANDING RULE (<id>): <rule></system-reminder>` prepended after every other lens; max 2 rules / result,
  ≤ 600 chars; the same rule is not repeated within `CORTEX_STANDING_RULES_COOLDOWN` tool calls of the session (default 25).
- Engagement evidence: `steering_injected` event `{kind:'standing_rule', ruleId, tool}` through the DecisionStore (when the store exists).
- Gate: string `'true'` only. Not part of any profile bundle. Registered in SettingsSchema, master `.env` (+LEDGER), effectiveConfig GROUPS.

## 3. Phase 2 — `CORTEX_RECALL` (prompt-time, interactive only) — design, not yet built
- Retrieval: sgrep from `~/.cortex/bin` over THIS harness's memory (`~/.cortex/memory`, project `.cortex/memory`) + skills + extra
  knowledge / skills directories (`CORTEX_RECALL_EXTRA_DIRS`), own store first (the peer Claude Code store lower), same-subject dedupe by frontmatter `name`, harness-specific score floor;
  TS lexical fallback; no Python.
- Delivery: ONE ephemeral-budgeted attachment on the NEW user turn (tail), per-session token cap, per-file cooldown, dropped on
  compaction, never on scheduled/poll prompts, never in headless one-shot or any bench profile. Exact channel decided after the
  adapter cache analysis (see section 4) — hook route (`hooks.json`) is rejected because hook context stays attached for the whole session.
- Mentorship link: when MentorshipMiddleware / AUTO-CONSULT fires on an error pattern it may fold the matching rule into ITS single
  attributed message; the lens skips a rule the mentor just surfaced. Helper model: optional condensing of >N hits, cheap model only, off.

## 4. Verification plan
Unit (explicit file paths, oom-boxed, never the full suite): `training/__tests__/standingRules.test.ts` (parse/match/cooldown/cap/heredoc/
fail-open/off ⇒ same reference). Engagement + off-identity: orchestrator-level wiring test + `tsc --noEmit`. Config gates:
`node scripts/check-env-docs.mjs`, effectiveConfig GROUPS test. Release: changeset + root bump + deploy-nexus-cortex.sh --release;
hosted: ship-cortex-sandbox.sh. Measurement: lever ledger entry with engagement counts; interactive A/B on operator-correction rate.

## 5. Mid-loop work recall (`CORTEX_WORK_RECALL`, dark)
Prompt-time recall (section 3) sees only the user's words. Mid-task the useful query is the WORK: the files, errors and decisions the agent is
in the middle of. This lever closes that gap without touching the request path.
- Lever: `CORTEX_WORK_RECALL === 'true'` AND `CORTEX_RECALL === 'true'` (it reuses `recallQuery` and its corpora). In no profile bundle. Off =
  every function returns the SAME object it was given, reads nothing, starts nothing. Tunables: `_EVERY` (6, min 2), `_MIN_INTERVAL_S` (90),
  `_MIN_SCORE` (0.7), `_MAX` (2, max 3), `_SESSION_MAX` (12).
- Flow (`recall/workRecall.ts`): `noteToolCall` records a short snippet of each call (description / command / file / pattern / query) in a bounded
  ring; when due (every N calls, min interval, none in flight, none pending, session cap not reached) it STARTS `runPass` without awaiting it:
  digest (prompt <= 400 chars + recent activity, <= ~3000) -> helper `generateWorkRecallQueries` (`TASK:` + <= 2 `QUERY:` lines; an empty `TASK:` =
  routine work, stop) -> `recallQuery` per query -> keep score >= floor, drop already-shown `file:start`, retired checkpoints, same-file repeats
  (cap 8) -> helper `judgeWorkRecall` (`PICK: n | high|medium | why`; topical similarity alone does not qualify) -> only `high` picks become the
  pending reminder. `applyWorkRecall` (outermost lens in `processToolTraining`, outside the standing-rule lens) prepends the already-computed
  reminder to the NEXT string tool result, once, then marks the keys shown. Engagement: `steering_injected {kind:'work_recall', files}`.
- Cost: two short helper calls per pass; a pass is at most one per N tool calls and per interval. The reminder is <= 900 chars and rides the tail of
  one tool result, so the cached prefix is untouched.
- Failure modes: helper/search/judge errors, a missing helper, no hits, a medium-only verdict -> nothing is queued (fail open, `inflight` cleared).
  A pass that finishes after a new user prompt is dropped (generation counter). A `loopToolBlock` or non-string result is never modified and the
  pointer waits for the next call. The pointer can be one result late by design.
- NOT done: no prevention and no blocking (advisory text only; destructive-action control stays in permissions / PreToolUse hooks); no
  de-duplication against the per-prompt RECALL block beyond the shown set (`alreadyInContext` is supported by the engine but not wired, because
  `RecallSession` does not expose what it injected); no per-hit sub-agent coverage.
