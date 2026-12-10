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

## 5. Mid-loop work recall (`CORTEX_WORK_RECALL`, dark) — a deterministic prior-context reminder
Prompt-time recall (section 3) sees only the user's words. During a long task the agent can still re-derive, re-diagnose or rebuild something
that already has history. This lever reminds it, mid-task, to check prior context first. NO model call, no search process, no network.
- Lever: `CORTEX_WORK_RECALL === 'true'` AND `CORTEX_RECALL === 'true'`. In no profile bundle. Off = every function returns the SAME object it
  was given, reads no file, starts nothing (request bodies byte-identical). Tunables: `_EVERY` (6, min 2), `_MIN_INTERVAL_S` (90), `_SESSION_MAX` (12).
- Trigger (`recall/workRecall.ts`, evaluated synchronously on each tool call): `noteToolCall` records a short snippet of the call in a ring of 12;
  `applyWorkRecall` (outermost lens in `processToolTraining`, outside the standing-rule lens) fires when ALL hold: tool calls since the task
  started or since the last fire >= `_EVERY`, time since the last fire >= `_MIN_INTERVAL_S`, injections < `_SESSION_MAX`. No exclusion by prompt kind:
  a routine poll prompt that takes fewer than `_EVERY` calls never fires, one that turns into real work does. A new, different user prompt starts a
  new task (`setWorkRecallPrompt`: ring, per-task counters and the first-fire flag reset; the shown-entry set and the session counters do not). The
  FIRST fire of a task always emits; a later fire emits only when a matching index entry NOT shown before in the session exists, otherwise nothing
  is injected and a numbers-only `no-new-entries` row is banked.
- Entries (read at fire time, cached in memory by path + mtime + size; caps: 1,500 memory files, 256 KB per index file, the first 1,200 bytes of a
  memory file): every list line of `<cortex home>/.cortex/MEMORY.md` and `<project>/.cortex/MEMORY.md` (the state dir under
  `CORTEX_WORKSPACE_CLEAN`) plus a sibling `ARCHIVE_INDEX.md` when present, and, for every `memory/*.md`, an entry from its frontmatter `name` +
  `description` (so a memory without an index line is still found). An index line and the memory file it links are ONE entry (the index text wins).
  Retired checkpoints (`session-resume-*`, `resume-<8 hex>-*`, `HISTORY ONLY` / `SUPERSEDED` headers) are dropped; the newest checkpoint may stay.
- Matching: task terms = tokens (`tokenizeIdentifier`, `stemTerm`, >= 4 chars, not numeric, minus stop words and tool/shell noise) of the task prompt
  (<= 400 chars) + the ring. Each term gets an idf weight over the entries; an entry matches when it shares >= 2 distinct task terms AND its summed
  idf of the shared terms >= 0.25 of the summed idf of the task's 8 rarest terms present in any entry. Ranked by that score; top 3; entries already
  shown this session are skipped. Constants sit at the top of the file (start values, uncalibrated).
- Reminder (<= 900 chars INCLUDING the `<system-reminder>` wrapper, prepended once to the CURRENT string tool result as
  `<system-reminder>…</system-reminder>\n\n`): the head "PRIOR CONTEXT CHECK (automatic, after several tool calls on one task): before you derive,
  diagnose or rebuild further, check whether this topic already has history — your memory index (MEMORY.md), its archive, and your recent
  checkpoints. Search them for the subject at hand; open a memory before relying on it.", then, when entries matched, "Index entries that share terms
  with this task:" and one `- <entry text> → <path relative to the memory root>` line per entry, quoted verbatim (cut at 200 chars, shrunk to fit
  the 900), never paraphrased, no "why".
- Evidence: `steering_injected {kind:'work_recall_reminder', calls, entriesScanned, matched, shown:[basenames], chars, sha256 (16 hex of the
  reminder), ms}` per injection; `steering_injected {kind:'work_recall_pass', outcome:'no-new-entries', calls, entriesScanned, matched, ms}` for a
  later fire that emitted nothing, so "0 reminders" is distinguishable from "never ran". Numbers, file names and a hash only: never the quoted text.
- Failure modes: every fs read, the clock and the observers are wrapped; any error returns the result unchanged. A `loopToolBlock` or non-string
  result is never modified and the fire is not consumed. Sub-agents (`CORTEX_AGENT_DEPTH` > 0) never fire (the parent owns the reminder).
- Why the first design was dropped (field 2026-12-09): a helper model wrote search queries, sgrep searched memory + session history, a helper judged
  the candidates and a pointer was injected. Of 4 injections 3 were misleading, the judge answered "high" on every pass, and each pass cost 10-15 s
  of helper calls. The operator's reading: the point of a mid-turn recall is to remind the agent to check prior context so it does not re-derive
  something it forgot, which a "check the memory index or its archive" hook does without a model. Removed with it: `generateWorkRecallQueries` /
  `judgeWorkRecall`, the query/judge prompts and parsers, `CORTEX_WORK_RECALL_MIN_SCORE` and `CORTEX_WORK_RECALL_MAX`.
- NOT done: no prevention and no blocking (advisory text only); no de-duplication against the per-prompt RECALL block beyond the shown set; the
  matching constants are unmeasured (Default hypothesis = NO LIFT; measure on interactive operator-correction rate in a field trial).
