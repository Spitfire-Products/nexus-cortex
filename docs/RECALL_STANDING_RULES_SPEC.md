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
that already has history. This lever reminds it, mid-task, to check prior context first. NO model call anywhere. It has TWO parts that share one trigger:
the index reminder (no search process, no network) and, from 4.141.28, a reference search on the agent's own statement (below, "Part 2").
- Lever: `CORTEX_WORK_RECALL === 'true'` AND `CORTEX_RECALL === 'true'`. In no profile bundle. Off = every function returns the SAME object it
  was given, reads no file, starts nothing (request bodies byte-identical). Tunables: `_EVERY` (6, min 2), `_MIN_INTERVAL_S` (90), `_SESSION_MAX` (12).
- Trigger (`recall/workRecall.ts`, evaluated synchronously on each tool call): `noteToolCall` records a short snippet of the call in a ring of 12;
  `applyWorkRecall` (outermost lens in `processToolTraining`, outside the standing-rule lens) fires when ALL hold: tool calls since the task
  started or since the last fire >= `_EVERY`, time since the last fire >= `_MIN_INTERVAL_S`, injections < `_SESSION_MAX`. No exclusion by prompt kind:
  a routine poll prompt that takes fewer than `_EVERY` calls never fires, one that turns into real work does. A new, different user prompt starts a
  new task (`setWorkRecallPrompt`: ring, per-task counters and the first-fire flag reset; the shown-entry set and the session counters do not). The
  FIRST fire of a task always emits; a later fire emits only when a matching index entry NOT shown before in the session exists, otherwise nothing
  is injected and a numbers-only `no-new-entries` row is banked.
- Candidates (4.141.28; read at fire time, cached in memory by path + mtime + size; caps: 1,500 memory files, 256 KB per index file, the first
  1,200 bytes of a memory file) = what the agent does NOT already have in context. The hot index (`MEMORY.md` at `<cortex home>/.cortex` and
  `<project>/.cortex`, the state dir under `CORTEX_WORKSPACE_CLEAN`) is no longer a source of quoted entries; it is read only to learn which memory
  files it links (the LOADED SET). Sources, in order: (1) the list lines of the archive index next to each hot index, `MEMORY.archive.md` (the
  harness's own append-only spill file, see `system-messages/memoryArchive.ts`) then `ARCHIVE_INDEX.md` when present; (2) `memory/*.md` files no
  hot-index line links (frontmatter `name` + `description`). A candidate is dropped when its file is in the loaded set, when the per-prompt recall
  injected that file this session (`RecallSession.injectedPaths()`, a read-only accessor, handed to the lens as a getter read at fire time; matched
  by absolute path or basename), or when this lens showed it before. An archive line with no file link stays eligible, keyed by its text, and its
  path is the archive file. An archive line and the memory file it links are ONE entry (the line text wins). Archive indexes can dangle (field:
  14 of 16 `MEMORY.archive.md` lines on one machine link to moved files, 13 of 16 say HISTORY ONLY / SUPERSEDED): a line whose text matches
  `HISTORY ONLY|SUPERSEDED`, a `HISTORY ONLY` / `SUPERSEDED` file head, and every checkpoint (`session-resume-*`, `resume-<8 hex>-*`) that is not the
  newest are dropped, whether or not the file exists; a surviving line whose file is missing is quoted as text with the suffix
  `(file not found)` so the agent is not sent to a path that is not there. The NEWEST checkpoint is decided by the DATE parsed from the file name
  (`session-resume-2026-12-06m` = 2026-12-06 + suffix `m`; the first `YYYY-MM-DD` in the name; suffix order a < b < ... < z < aa), then mtime only for
  an identical date and suffix; `resume-<id>-*` and names without a parsable date never win. (mtime alone was fragile: editing an old checkpoint made
  it "newest"; a lexicographic sort is wrong too: `session-resume-battery-2026-11-14` sorts after `session-resume-2026-12-06m`.) The newest is
  chosen among existing files and the checkpoint names archive lines list. Normally it is in the loaded set and is not quoted: intended.
- Matching: task terms = tokens (`tokenizeIdentifier`, `stemTerm`, >= 4 chars, not numeric, minus stop words and tool/shell noise, now including
  check/checks/checked/restart/restarts) of the task prompt (<= 400 chars) + the ring. DOCUMENT-FREQUENCY CAP: a term counts (toward the "shared
  terms" rule and toward the score) only when it occurs in at most `max(2, ceil(0.2 * N))` of the N candidates (constants `DF_CAP_FRAC` = 0.2,
  `DF_CAP_MIN` = 2, uncalibrated), so a common word cannot carry a match. Each remaining term gets an idf weight over the candidates; a candidate
  matches when it shares >= 2 distinct counted task terms AND their summed idf >= 0.25 of the summed idf of the task's 8 rarest counted terms.
  Ranked by that score; top 3; shown candidates are skipped. Constants sit at the top of the file (start values, uncalibrated).
- Reminder (<= 900 chars INCLUDING the `<system-reminder>` wrapper, prepended once to the CURRENT string tool result as
  `<system-reminder>...</system-reminder>\n\n`): the head "PRIOR CONTEXT CHECK (automatic, after several tool calls on one task): your memory
  index is already in front of you — before you derive, diagnose or rebuild further, check what is NOT: the memory archive, memories outside the
  index, and past sessions. Search them for the subject at hand; open a memory before relying on it." (324 chars), then, when candidates matched,
  "Archived or unindexed memories that share terms with this task:" and one `- <entry text> → <path relative to the memory root>` line per entry.
  The entry text is the index line WITHOUT its markdown link target (`[name](memory/name.md) — description` is quoted as `name — description`; only
  `](...)` and the label's brackets are removed) and exactly one path is shown, as the suffix. Entries are never paraphrased, cut at 200 chars with an
  ellipsis; three entries are shown only when each keeps >= 120 chars of room for its text, else two, else one (>= 40), so every quoted entry is long
  enough to carry its meaning; the 900-char cap holds.
- Evidence: `steering_injected {kind:'work_recall_reminder', calls, entriesScanned, matched, shown:[basenames], chars, sha256 (16 hex of the
  reminder), ms, loaded (memory files of the loaded set excluded), sources {archive, unindexed} (candidates scanned per source), dangling (kept archive lines whose file is missing)}` per injection; `steering_injected {kind:'work_recall_pass', outcome:'no-new-entries', calls, entriesScanned, matched, ms}` for a
  later fire that emitted nothing, so "0 reminders" is distinguishable from "never ran". Numbers, file names and a hash only: never the quoted text.
- Failure modes: every fs read, the clock and the observers are wrapped; any error returns the result unchanged. A `loopToolBlock` or non-string
  result is never modified and the fire is not consumed. Sub-agents (`CORTEX_AGENT_DEPTH` > 0) never fire (the parent owns the reminder).
- Why the first design was dropped (field 2026-12-09): a helper model wrote search queries, sgrep searched memory + session history, a helper judged
  the candidates and a pointer was injected. Of 4 injections 3 were misleading, the judge answered "high" on every pass, and each pass cost 10-15 s
  of helper calls. The operator's reading: the point of a mid-turn recall is to remind the agent to check prior context so it does not re-derive
  something it forgot, which a "check the memory index or its archive" hook does without a model. Removed with it: `generateWorkRecallQueries` /
  `judgeWorkRecall`, the query/judge prompts and parsers, `CORTEX_WORK_RECALL_MIN_SCORE` and `CORTEX_WORK_RECALL_MAX`.
- Field trial of 4.141.27 (2026-12-09, one agent, 3 firings): 2-18 ms per firing; 8 entries shown, 3 relevant, and every relevant one was already in the
  agent's context (the hot index is injected every turn; two were memories written that session); the noise entries matched on a single common word
  ("recall", "check", "restart") plus one other; each quoted index line showed only ~80 characters of its description because the link target was
  printed twice. Operator decision (verbatim): "If the MEMORY.md is loaded into context, then searching it is moot. But the unloaded archive index is
  a far better target". 4.141.28 implements it: candidates = archive index lines + unindexed memories minus the loaded set and the per-prompt
  injections, the DF cap, link-free quoting. Unmeasured; the trial continues.
### Part 2 — reference search on the agent's own statement (4.141.28, `CORTEX_WORK_RECALL_SEARCH`, default true while the lever is on)
Why: the field trial showed the index reminder has nothing to quote on a small store (the hot index holds everything live, the archive holds only
retired checkpoints; 8 of 8 quoted entries were already in context). The operator's ORIGINAL idea (2026-12-09, verbatim): "when I first suggested the
mid loop work recall I was just envisioning something that would return sgrep references based on the interleaved statements you used to make or your
tool calls." Part 2 is exactly that, with NO helper model and NO judge (the first version used both and was removed; it must not come back).
- Query. The orchestrator hands the lens the VISIBLE text of the assistant step that issued the current tool call (`captureWorkRecallStatement` in
  `CortexOrchestrator.ts`, called right after `armTurnFormatReject` in the streaming and the non-streaming tool loop: the concatenated `type:'text'`
  blocks of `currentAssistantCanonicalMessage`; thinking / redacted-thinking blocks are never read; `<system-reminder>`-style machine wrappers are
  stripped, whitespace collapsed). `workRecallStepText` returns null (and the orchestrator stores nothing) when the lever or part 2 is off or
  `CORTEX_AGENT_DEPTH` > 0. The state keeps the latest NON-EMPTY statement (the last 600 chars; cleared by a new task). The query is that statement
  when it has >= 40 chars and >= 4 task terms (`taskTerms`), source `statement`; otherwise the task prompt's first 200 chars + the last 6 activity-ring
  snippets, source `fallback`. The query is <= 500 chars (a longer statement contributes its LAST 500; a fallback keeps the most recent snippets). A FALLBACK query with fewer than 4
  task terms (a content-free task prompt such as "ok go ahead" plus `ls` / `git status` snippets) starts no search: the real-data check showed such a
  query still scoring 0.72 / 0.68 against unrelated memories, above the per-prompt floor.
- Trigger. The same throttle as the index reminder (`workRecallDue`: every N calls, interval, session cap). At a due fire the lens (a) emits the
  index reminder exactly as before (the first fire of a task still always emits the head), and (b) starts ONE background search when none is in
  flight (a due fire that emitted no index reminder starts one too). Fire-and-forget: the tool result that started it is returned at once, errors are
  swallowed, no timer is started by the lens, and a search still unresolved after 5 minutes stops blocking a new one.
- Search. `recallQueryDetailed(query, { env, projectDir })` — the per-prompt engine unchanged (corpora, shards, time budget, lexical fallback,
  scoring, the history corpus). The injection rule is the SAME function the per-prompt session uses (`passInjectionFloor` in `promptRecall.ts`,
  extracted from `RecallSession.choose`): score >= `recallMinScore(env)` or the isolated curated top hit (>= 0.65 and >= 0.4 ahead of #2).
  Filters on what passes: files the per-prompt recall injected this session (`injectedFiles`, path or basename), files this lens showed
  (`state.shown`, shared with the index reminder), any file whose basename appears in the activity ring (being read / edited / grepped now), every
  checkpoint-named memory (`session-resume-*`, `resume-<8 hex>-*`; the newest one is the resume entry that the hot index already links), HISTORY ONLY /
  SUPERSEDED memories, `MEMORY.md` (the hot index), and a `history` doc of the CURRENT session (history docs are named
  `<date>-<harness>-<sid8>-seg<N>.md`, `sid8` = the first 8 chars of the session id, which the lens gets as a getter). At most 2 hits, best score
  first, one per file.
- Delivery. A search result is stored as `pendingRefs` only when the task did not change since it started (`generation`, bumped by a new prompt) and is
  delivered on the NEXT eligible tool result (any call; no throttle wait; a `loopToolBlock` or non-string result is skipped and the pending result
  waits), if it is <= 10 minutes old. It is prepended like the index reminder (tail-only `<system-reminder>…</system-reminder>\n\n` on the string
  content; nothing earlier, no system prompt, no tools array, no thinking channel):
  `PRIOR CONTEXT (automatic: a search of your memory and past sessions for what you just said you are doing found these passages; they are quoted
  verbatim — open the cited lines before relying on them, ignore them if they are not about this task):` then `- [<label>] <path>:<start>-<end> — <passage>`
  per hit. The passage is the hit's own text, whitespace-collapsed, VERBATIM, cut with an ellipsis; `focusPassage` is deliberately NOT used (it narrows
  a passage toward the query and dropped the condition of a conditional rule in the field). A leading frontmatter block is dropped when body text
  follows; a markdown table row is never cut (trailing rows are dropped whole; a row wider than the room is not quoted). The reminder is <= 900
  chars, the room shared by the hits. When an index reminder is due on the same result both go in ONE `<system-reminder>`, index part first, <= 1,400
  chars. One delivery (or one combined block) counts ONE injection against `CORTEX_WORK_RECALL_SESSION_MAX`; delivered hits are added to `shown`.
- Evidence (numbers, labels, basenames, a hash; never the query or a passage): `steering_injected {kind:'work_recall_search', outcome:
  queued|no-hits|below-floor|all-filtered|superseded|error, querySource, queryChars, mode (sgrep|lexical-fallback|warm, the per-prompt label, or
  'none' on error), hits (raw), kept, topScore, ms}` per search; `steering_injected {kind:'work_recall_refs', shown:[basenames], labels, scores, chars,
  sha256, waitedCalls (tool calls between the search start and the delivery), combined}` per delivery.
- Measured / not measured. Unit-tested with a fake search and a fake clock (no sgrep). A real-data check against a copy of the operator's memory store
  with the real engine was run once (see the commit report); it is NOT a measurement of lift. Whether the references change what the agent does is
  unmeasured (default hypothesis = NO LIFT); the labelled-set tuning of the floor for statement-length queries has not been done (an absolute score
  falls with query length, section 3).

- NOT done: no prevention and no blocking (advisory text only); no de-duplication against the per-prompt RECALL block beyond the injected-file exclusion and the shown set; the
  matching constants are unmeasured (Default hypothesis = NO LIFT; measure on interactive operator-correction rate in a field trial).
