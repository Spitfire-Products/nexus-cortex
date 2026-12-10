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
the index reminder (no search process, no network) and, from 4.141.28, a reference search keyed on the work, its tool calls first (below, "Part 2").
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
### Part 2 — reference search on the work: tool calls first, statement and prompt only when they name the subject (4.141.28; reworked 4.141.29; `CORTEX_WORK_RECALL_SEARCH`, default true while the lever is on)
Why: the field trial showed the index reminder has nothing to quote on a small store (the hot index holds everything live, the archive holds only
retired checkpoints; 8 of 8 quoted entries were already in context). The operator's ORIGINAL idea (2026-12-09, verbatim): "when I first suggested the
mid loop work recall I was just envisioning something that would return sgrep references based on the interleaved statements you used to make or your
tool calls." Part 2 is exactly that, with NO helper model and NO judge (the first version used both and was removed; it must not come back).
- Why it was reworked (4.141.29; field evidence from 4 searches by 2 agents on 4.141.28, plus 2 more searches, all unmeasured as to lift):
  **E1** a tool-first agent writes no visible text (6 of 6 steps had 0 text chars), so every query was the FALLBACK, and on scheduler-started turns that
  began with the scheduled `[mail poll] ...` prompt, so a mail-poll memory came back first (1.32, irrelevant); its one useful hit (backticks inside
  shell-quoted mail bodies, while composing mail bodies with backticks through the shell) matched the TOOL-CALL content, not prose. **E2** a 106-char
  concession paragraph ("your explanation is better than mine ...") describes the agent's stance, not the subject; it cleared the floor (0.75, 0.74) with
  two history passages whose only similarity was rhetorical. **E3** a fair task statement (76 chars) scored 0.59 < 0.65 and returned nothing while the
  material that recorded that work sat in the agent's CURRENT checkpoint, which the engine and the lens both excluded. Later: a history passage that shared
  the genuine terms "macbook", "memory", "work" with the query was useless (those words occur all over the store); all 6 quoted passages on one machine came
  from another agent's session history; two history hits tied at 0.74 were only a document HEADER; and one search had `kept: 2` but one quoted passage.
- Query = THE WORK (`buildSearchQuery`, <= 500 chars), from three sources in this order: (a) TOOL CALLS: the last 6 activity-ring snippets (each already
  holds the call's description / command / file path / pattern / query; the most recent win the room, <= 260 chars), included whenever the ring holds >= 2
  snippets; (b) the agent's VISIBLE statement of the step (`captureWorkRecallStatement` in `CortexOrchestrator.ts`, text blocks only, thinking /
  redacted-thinking never read, machine wrappers stripped; the state keeps the latest non-empty one, its last 600 chars; <= 120 chars of it, from the end,
  go into the query), included only when it has >= 20 chars AND names >= 2 SUBJECT terms (a stance names none and is dropped; the brief's "not in (a)'s
  term set, or also in (a)" covers every term, so it reduces to "names >= 2 subject terms"); (c) the TASK PROMPT's first 200 chars (what room is left),
  included only when it is a real typed request: the SAME detector as the per-prompt recall (`shouldRecallPrompt`) says a scheduled / poll / machine
  prompt is not one and then contributes nothing. `querySource` = the sources used joined with `+` (`tools`, `tools+statement`, `tools+prompt`,
  `tools+statement+prompt`, `statement+prompt`, `statement`, `prompt`). No search and no event when nothing qualifies (ring < 2 snippets, no qualifying
  statement, no typed prompt) or the query holds fewer than `WORK_RECALL_MIN_QUERY_TERMS` = 4 subject terms (the old thin-fallback guard: a 34-char
  `job.sh ls` / `mail.py read` query still scored 0.82 / 0.78 against unrelated memory).
- SUBJECT TERMS (`subjectTerms`): the stemmed tokens (`tokenizeIdentifier` + `stemTerm`) that are >= 4 chars, not numeric, not in NOISE (grammar, tool and
  shell words) and not in the generic RECORD words (session, segment, operator, agent, workspace, utc, turn, harness) or the STANCE / PROCESS list
  (agree, concede, fair, right, wrong, better, worse, explanation, hypothesis, point, reply, answer, question, thanks, sorry, understood, noted, think,
  believe, seems, look, going, doing, done, next, first, then, now, will, want, need, start, continue, finish, step, work, thing, something, anything and
  their inflections, plus the pronouns mine / yours / ours and take / taking / challenge from the E2 paragraph), checked on the token and on its stem;
  interpreter / encoding names (`python3`, `utf8`, `sha256`) are excluded. PLUS every IDENTIFIER-SHAPED token of the ORIGINAL text, whole and
  lowercased: a token (split on whitespace, quotes, brackets and shell punctuation; leading `-` / `~` and trailing punctuation trimmed; a path
  contributes its last segment) that contains `_`, an interior `.` or `-`, camelCase, a leading dot, a digit next to a letter, or is a dotted number: file
  names (`workRecall.ts`), lever names (`CORTEX_OUTPUT_CAP_TOKENS`), commands (`job.sh`), dotfiles (`.env`), versions (`4.141.28`) always count, whatever
  their parts look like. One text, one set, the same function for the query, the passages and the statement test.
- Trigger. The same throttle as the index reminder (`workRecallDue`: every N calls, interval, session cap). At a due fire the lens (a) emits the
  index reminder exactly as before (the first fire of a task still always emits the head), and (b) starts ONE background search when none is in
  flight (a due fire that emitted no index reminder starts one too). Fire-and-forget: the tool result that started it is returned at once, errors are
  swallowed, no timer is started by the lens, and a search still unresolved after 5 minutes stops blocking a new one.
- Search. `recallQueryDetailed(query, { env, projectDir, includeCheckpoints: true })` — the per-prompt engine (corpora, shards, time budget, lexical
  fallback, scoring, the history corpus). `includeCheckpoints` (4.141.29) is an explicit option of the engine: the staged checkpoint corpus (`ckpt` shard)
  is searched and `session-resume-*` hits are let through without the query containing the word "resume" (nothing fakes the word). The per-prompt recall
  never sets it: its behaviour is unchanged (tested: without the option the checkpoint directory is not searched and a `session-resume-*` hit is not
  returned). The injection rule is the SAME function the per-prompt session uses (`passInjectionFloor` in `promptRecall.ts`,
  extracted from `RecallSession.choose`): score >= `recallMinScore(env)` or the isolated curated top hit (>= 0.65 and >= 0.4 ahead of #2).
  Filters on what passes: files the per-prompt recall injected this session (`injectedFiles`, path or basename), files this lens showed
  (`state.shown`, shared with the index reminder), any file whose basename appears in the activity ring (being read / edited / grepped now), HISTORY ONLY /
  SUPERSEDED memories, `MEMORY.md` (the hot index), and a `history` doc of the CURRENT session (history docs are named
  `<date>-<harness>-<sid8>-seg<N>.md`, `sid8` = the first 8 chars of the session id, which the lens gets as a getter). CHECKPOINTS (E3): a checkpoint-named
  memory is kept ONLY when it is the NEWEST by the date parsed from its file name (`checkpointStamp`: the first `YYYY-MM-DD` of `session-resume-...`,
  then the suffix order a < b < ... < z < aa, then mtime for an identical date and suffix; `newestCheckpointResolver`: the own stores `<cortex
  home>/.cortex/memory` and the project's are compared together, a peer store on its own, nothing is read until a checkpoint-named hit asks) AND its head
  does not say HISTORY ONLY / SUPERSEDED; every older checkpoint, every `resume-<8 hex>-*` and every undated name stays dropped, and when the newest by
  date is itself history-only nothing falls back to an older one. A kept checkpoint still passes every other filter and the gate below.
  BOILERPLATE: before the gate and before quoting, the passage is stripped (`stripRecordBoilerplate`, every label) of (a) a leading YAML frontmatter
  block, (b) every markdown heading line (`^#{1,6}( .*)?$`) and (c) role / time marker lines that are not headings (`20:37 UTC operator`,
  `**[20:39 UTC] agent:**`; the history docs of `packages/canon/src/canonHistory.ts` write theirs as `## hh:mm UTC operator|agent` headings, which (b)
  covers; no other variant was found there). Subject terms and the quoted passage come from what REMAINS; fewer than `WORK_RECALL_MIN_BODY_CHARS` = 60
  chars left (an empty passage included) drops the hit, counted as `boilerplate` (a session-history doc starts with such a header: a title line with the
  harness name, "session", "segment", the date, and a role marker, which matches almost any query through generic words). Commit-message docs are the
  exception: their `## <hash> <date> <subject>` heading IS the commit and is kept (the marker is not counted as body).
  AGREEMENT GATE (every label, after the floor and the filters; a lexical confirmation of the semantic match, the idea of "both rankers agree"): a hit
  is kept only when its passage shares >= `WORK_RECALL_MIN_SHARED` = 2 DISTINCT subject terms with the QUERY (history / commits: >= 3) AND at least one
  of the shared terms is RARE. RARE is judged against the STORE: the document frequency of a term is counted over ALL raw hits the engine returned for
  this search (typically ~250-300 passages, boilerplate stripped), and a shared term is rare when it occurs in the hit itself and in at most
  `WORK_RECALL_RARE_FRAC` = 10% of the raw hits (with fewer than 20 raw hits: at most half, and at least one hit, so a lone raw hit makes every term rare:
  nothing to contrast with). Field case: a history passage shared "macbook", "memory", "work" with the query and was useless; those words occur all
  over the store, so they cannot carry a match. Hits that fail are counted as `disagreed`. Curated hits (memory, skill, knowledge) fill the two slots
  first, in score order; of the two quoted passages at most `WORK_RECALL_MAX_RAW` = 1 may be a raw record (history, commits), listed after the curated
  ones (field: all 6 quoted passages on one machine were another agent's session history, 0.74-0.78, none useful; its own memory never surfaced).
  LESSONS FIRST (operator 2026-12-09, verbatim: "you seem to be closing in on something the decisions store and prior decisions injection already does.
  In the past we learned that injecting what perviously did not work was a better signal than injecting decisions that suceeded."): the decision-prior
  lens (`training/DecisionPriorInjector.ts`) is keyed on the tool call and emits only when a prior FAILED; the field agrees: of 17 passages quoted on
  4.141.28 the only useful ones were cautionary lessons, every descriptive / topical / other-session passage was noise. Every candidate is a LESSON
  (a memory whose frontmatter `type` or `metadata.type` is `feedback`, or whose file name starts `feedback-`, `trap-`, `lesson-`, `never-`, `dont-`; or any
  passage, boilerplate stripped, with a caution marker: never, do not, don't, must not, avoid, instead of, failed, fails, failure, broke, broken, wrong,
  mistake, trap, gotcha, caution, warning, regression, rejected, refused, lost, corrupt, wiped, did not / does not / doesn't work, not supported, or the
  red-circle marker; word-bounded, case-insensitive; `CAUTION_WORDS`) or OTHER. Lessons take the gate above, best score first, curated before the one
  raw-record slot. An OTHER passage is quoted only when no lesson qualified in the search, at most one, and only with >= `WORK_RECALL_OTHER_MIN_SHARED` = 3
  shared subject terms of which >= `WORK_RECALL_OTHER_MIN_RARE` = 2 are rare. A block with a lesson opens `PRIOR LESSON (automatic: a search keyed on your
  recent tool calls found an earlier lesson or failure on this subject — quoted verbatim; ...)`, a block with only an other passage keeps the `PRIOR
  CONTEXT` head. The classifier is broad (in the real-data check 39 of 161 floor-passing hits for one query were lessons): it is a start value.
  HISTORY HEADERS: the 60-char rule was not enough (after stripping a header, a canned prompt of 74 chars survived and read like a live instruction), so
  for `history` hits it is replaced: a hit whose start line is <= the line of its document's first `## hh:mm UTC operator|agent` heading + 1, or whose
  passage opens with the doc's title line (`# ... session ... segment N`) or its frontmatter, is dropped as `boilerplate`; other labels keep the strip +
  60-char rule. A quoted raw record (history, commits) keeps its `[history <date> <harness>]` / `[commit <hash> <date>]` tag AND its text is prefixed
  `(from a past session) ` so an imperative inside it cannot read as a live instruction.
  SCORES: the engine's scores exceed 1.0 (field 1.14, 1.32); nothing in the lens assumes 0-1 (no normalisation, no percentage; a test uses 1.3).
  A query with ZERO rare subject terms keeps nothing (outcome `no-rare-terms`); if every hit that cleared the floor and the filters was boilerplate the
  outcome is `all-boilerplate`.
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
  queued|no-hits|below-floor|all-boilerplate|no-rare-terms|all-filtered|superseded|error, querySource (tools|statement|prompt joined with +),
  queryChars, subjectTerms (in the query), rareTerms (how many of them are rare by the store rule), mode (sgrep|lexical-fallback|warm, the per-prompt
  label, or 'none' on error), hits (raw), kept, disagreed (dropped by the agreement gate), boilerplate (header-only passages), lessons / others (hits that
  passed their gate), topScore, ms}` per
  search; `steering_injected {kind:'work_recall_refs', shown:[basenames], labels, scores, chars, sha256, waitedCalls (tool calls between the search
  start and the delivery), combined, dropped, kinds (`lesson`|`other` per shown passage)}` per delivery. `dropped` = hits the search KEPT that this delivery did not quote: `formatWorkRecallRefs`
  gives each hit an equal share of what is left of 900 chars (1,400 minus the index reminder in a combined block) after the head and every hit's
  `[label] path:start-end — ` prefix, drops the last hit when a share is under 60 chars (long absolute paths, or an index reminder in the same block,
  shrink it) and drops a hit whose passage cannot be quoted whole (a table row wider than the room). That is the cause of a `kept: 2` search followed by
  a one-passage delivery; it is not a lost result. A delivery in which nothing could be quoted emits no `work_recall_refs` row.
- Measured / not measured. Unit-tested with a fake search and a fake clock (no sgrep). A real-data check against a copy of the operator's memory store
  with the real engine was run once (see the commit report); it is NOT a measurement of lift. Whether the references change what the agent does is
  unmeasured (default hypothesis = NO LIFT); the labelled-set tuning of the floor for statement-length queries has not been done (an absolute score
  falls with query length, section 3).

- NOT done: no prevention and no blocking (advisory text only); no de-duplication against the per-prompt RECALL block beyond the injected-file exclusion and the shown set; the
  matching constants are unmeasured (Default hypothesis = NO LIFT; measure on interactive operator-correction rate in a field trial).

## 6. Commit-message corpus (`CORTEX_RECALL_COMMITS`, dark) — the project's git history as a recall source

Commit messages are a dense record of what was changed and why. With `CORTEX_RECALL=true` and `CORTEX_RECALL_COMMITS=true` the commit messages of the git repository that contains the project directory (the `projectDir` recall already receives) become a fourth searched corpus beside memory, skills/knowledge and session history. Off (the default, in no profile) ⇒ no git process is spawned, no file is read or written for it, the corpora and the request bodies are byte-identical to before.

- **Docs** (`recall/commitDocs.ts`): one markdown file per ISO week, `<yyyy>-W<ww>.md`, newest commit first. Frontmatter `name: commits-<yyyy>-W<ww>` and `description: git commits <first date>..<last date> (<n> commits)`; each commit is `## <10-char hash> <yyyy-mm-dd> <subject>`, its body (scrubbed, indented, capped at 1,200 chars) and `files: <up to 12 paths>[, +N more]`. They live under `<CORTEX_HOME|HOME>/.cache/nexus-canon/commit-docs/<sha1(repo root)[:10]>/`, in shards `00`..`03` chosen by a hash of the week (a new commit dirties one shard, so sgrep's per-directory index stays incremental), next to the history docs. Weekly files keep the heading-aware chunks small, and an old week is never rewritten.
- **Build** (background only, never on a prompt's path): the first build is `git log --no-merges --date=short --since=<N days> -n <max> --name-only` (record-separated format); later builds ask for `<last>..HEAD` only and rewrite just the affected weeks, merging them with the blocks already in the file. `state.json` holds the repository root, the last indexed hash, the window and the per-week counts; nothing runs when HEAD equals the last hash. A vanished last commit (rebase) falls back to a full rebuild. Weeks older than the window are pruned. The build is kicked at session start (with the other corpus warms) and by the prompt path at most once every 10 minutes per process (`kickCommitsBuild` / `maybeKickCommitsBuild`), single-flight across processes through the same warm lock the history build uses, hard-capped at 60 s (a hung git is abandoned, nothing is written after the cap, the state is not advanced so the next kick retries), and every failure is swallowed. `git` is spawned with an argument array and only `rev-parse` / `log` (the runner refuses any other subcommand), `--no-pager`, `GIT_OPTIONAL_LOCKS=0`, a 30 s timeout per call. No model call.
- **Privacy**: every subject, body line and path goes through the canon package's secret scrub plus a mirrored minimal set (`sk-…`, `ghp_…`/`github_pat_…`, `xox…`, `AKIA…`, bearer/basic values, URLs with embedded credentials, hex runs of 32+ chars, base64-looking runs of 32+ chars with letters and digits) and becomes `[redacted]`. The build event carries numbers only: `recall_commits_build {commits, weeks, ms, incremental, added}`; the per-prompt recall rows' `mix` counts `commits`.
- **Ranking**: corpus weight 0.55 (below memory 1.0 and skills 0.8). A commit hit is scored like a history hit (`0.5 + 0.3·coverage + 0.1·sgrep part` over the stemmed content words of the question, coverage ≥ 0.55, at least two content words) but over its best SINGLE commit block (a chunk can hold several commits, and coverage spread over them is not a match), capped at 0.80 (history 0.90), and the hit is narrowed to that block (text and line range). It is a raw record: never curated for the isolated-top-hit rule (`passInjectionFloor` treats it like history), shares the one raw-record slot of the three with history (`RAW_MAX_SLOTS`), is listed after curated memory, never ranked by the lexical fallback, never a "retired checkpoint". Rendered as `[commit <hash> <date>] <doc>:<lines> (score …)` with the subject and body as the excerpt; an excerpt that is not exactly one commit block is tagged plain `[commit]` and cited by doc file and lines. The mid-loop reference search (`CORTEX_WORK_RECALL_SEARCH`) calls the same engine, so it picks the corpus up with the same tag.
- **Not done / unmeasured**: default hypothesis NO LIFT; no labelled set for the coverage floor of commit text; merge commits are skipped; squash/rebase rewrites rebuild from scratch; non-git projects (no `.git` above the project directory) simply have no commit corpus.
