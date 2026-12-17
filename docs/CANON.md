# Canon — the canonical agent history & memory store

**Canon** is Nexus Cortex's answer to a problem the field now calls *portable agent
memory* or *cross-harness handoff*: agent context locked inside one vendor's runtime
dies there. Canon stores every session in a provider-neutral, lossless, append-only
JSONL format and translates **at the edges** — so the same history serves any model,
any provider, and (by design) any harness.

Canon shipped inside this library before the problem had a name. It was built to solve
three production failures at once — context ballooning, prompt-cache misses, and the
inability to switch models mid-session — and all three turn out to be one failure:
*storing history in a provider's wire format.* Canon fixes the storage; everything
else follows.

## The contract

1. **Store once, in a superset.** Every message is written in the canonical format —
   never a provider wire format. Text, thinking/reasoning spans, tool calls with full
   arguments, tool results, system events, and compaction boundaries are all
   first-class records. Nothing is lost at write time.
2. **Translate at the edge, per consumer.** The Gateway Translation Layer + format
   adapters render canonical history into each provider's exact dialect at request
   time (and translate responses back). The store never bends toward any provider.
3. **Append-only, with structure.** One JSON object per line. History is never
   rewritten: compaction inserts a `CompactBoundary` record and threads
   `logicalParentUuid` past it, so the full pre-compaction history remains one seek
   away. Branches are first-class (`parentUuid` graphs, `branchPoint`/`resumePoint`).
4. **Provenance is recorded, not implied.** Each assistant message carries the model
   that produced it (`model.id`, `model.provider`, `model.apiPattern`) and its token
   usage/cache accounting. A session that switched models mid-way says so, per
   message.

## What this buys you

- **Mid-session model switching** — history is neutral; switching providers is
  choosing a different render function, not a migration.
- **Prompt-cache stability** — deterministic rendering of a stable canonical prefix
  yields byte-stable provider prefixes; cache hits survive session evolution.
- **Context control without destruction** — curation and budgeting are render-time
  policies over immutable history, not edits to it.
- **Cross-harness portability** — the same properties that let one orchestrator serve
  many providers let many harnesses share one history. Sessions from external
  harnesses (e.g. Claude Code's session format) are convertible to canon and back;
  format adapters are the only per-harness cost.
- **Training-grade fidelity** — because nothing is dropped at write time, canonical
  history doubles as a faithful substrate for downstream analysis or fine-tuning
  pipelines, with privacy transforms applied at *export* time, never at capture.

## The record format

Storage layout: `{baseDir}/{normalized-workspace-path}/{sessionUuid}.jsonl`, one
complete JSON message object per line, append-only (default `baseDir`:
`.cortex/sessions/`).

Message union (`packages/core/src/session/MessageTypes.ts`):

```
Message = UserMessage | AssistantMessage | SystemMessage
        | ToolUseMessage | ToolResultMessage | FileHistorySnapshotMessage
```

Every message extends `BaseMessage`:

| Field | Purpose |
|---|---|
| `uuid`, `timestamp` | identity; ISO 8601 |
| `parentUuid` | threading / branch graphs |
| `logicalParentUuid` | threads past compaction boundaries |
| `timeline.{sessionId, conversationId, turnNumber}` | position |
| `timeline.{checkpointId, branchPoint, resumePoint}` | branching & resume markers |
| `model.{id, provider, apiPattern}` | per-message provenance |
| `usage.{inputTokens, outputTokens, cache…, costUsd…}` | accounting |

`CompactBoundary` is a `SystemMessage` subtype (`subtype: 'compact_boundary'`)
carrying compaction metadata — compaction is an *event in* history, not an edit *of*
history.

Two optional extensions ride the record format:

- **`jspaceState?`** (assistant turns) — the agent's per-turn "state of mind" in
  canonical cluster space: `{ lensId, basisVersion, summary: number[],
  trajectoryRef?, agreement? }`. The inline summary keeps the store light; full
  per-token trajectories ride the blob tier (`trajectoryRef`), encrypted-at-rest for
  repo-backed canon. Optional and non-breaking by construction; state trails are
  partial model internals and are gated before any public exposure.
- **`ArtifactManifest`** — canon's *second* canonical record kind, for capability
  artifacts (skills, agents, MCP configs, plugins) and the intent layer (projects,
  plans): versioned document/config bundles that deliberately do **not** use the
  Message schema. A manifest records `{ kind, id, version, content[], provenance,
  harnessCompat?, projectionRules?, state? }` with blob-addressed content; artifacts
  are translated between harnesses by per-kind *layout* adapters, never by the
  message gateway. Derived, project-scoped knowledge graphs (`graph.json`, NetworkX
  node-link with per-edge confidence tagging) consume both record kinds.

The shared canonical message type lives in `@nexus-cortex/types`
(`packages/types/src/messages.ts`); the store implementation is
`packages/core/src/session/JSONLHistoryStore.ts`.

## The translation layer

`packages/core/src/adapters/`:

- `GatewayTranslationLayer.ts` — orchestrates bidirectional canonical⇄provider
  conversion for messages and tools.
- Format adapters per API family: `MessagesAPIAdapter` (Anthropic),
  `ChatCompletionsAPIAdapter` (OpenAI-compatible), `ResponsesAPIAdapter`
  (OpenAI/xAI Responses), `GenerateContentAPIAdapter` / `GoogleGenAPIAdapter`
  (Google), registered through `AdapterRegistry`.
- `ToolNamingHandler` — tool-name normalization across providers' naming rules.

Adapters own the *deliberate* lossy projections (e.g. a provider that cannot accept
another provider's signed reasoning blocks): what cannot be replayed is dropped or
transformed at render time, never at storage time.

## Using canon from the CLI

The pipeline ships as the `cortex canon` verb suite (run `cortex canon --help` for
options; every verb accepts `--store <dir>` and most accept `--dry-run` / `--json`):

```bash
cortex canon init my-canon --remote <private-repo-url>
                        # scaffold a store: directory taxonomy, .gitattributes
                        # (jsonl merge=union), verification workflow, README
cortex canon sync       # copy changed native harness sessions into the store,
                        # secret-scrubbed, one debounced commit + push
cortex canon translate  # maintain the canonical line: /native → /canon +
                        # /projections (deterministic, incremental)
cortex canon list [--project <id>] [--all]
                        # sessions with size, origin harness, recovered title
cortex canon pull <uuid> [--to <dir>] [--force] [--target <harness>] [--strip-signatures]
                        # materialize a session into a native session dir —
                        # a BRANCH of the canonical line, never a clobber.
                        # --strip-signatures: portability projection for shared
                        # stores — provider thinking signatures validate against
                        # the ORIGINATING account, so a teammate's pull can fail
                        # signature replay; the flag converts thinking blocks to
                        # <prior_reasoning> text and drops org-bound redacted
                        # thinking IN THE COPY ONLY (counted, explicit; the
                        # canonical line is never modified).
                        # Prints the tool-ontology compatibility report:
                        # which referenced tools are native / name-mapped /
                        # MCP / unmapped for the receiving harness, with
                        # rung-2 arg fidelity per mapped tool ([args observed],
                        # [args observed; drops: ...], [args unverified]).
                        # Also writes the rung-4 TOOL CAPSULE next to the
                        # pulled session (<uuid>.tools.md): the report + the
                        # original calls of every unmapped/MCP tool, so the
                        # receiving model can re-express intent against its
                        # LOCAL tool menu. Capsule = untrusted input.
cortex canon artifacts  # capture skills/agents/mcp/plugins/plans/projects as
                        # ArtifactManifest records + store taxonomy bytes
cortex canon tools [--json]
                        # observed tool inventory per harness (scanned from
                        # the canonical line) + the cross-harness concept map.
                        # Rung 2 (library API): `morphToolCall(call, source,
                        # target)` re-expresses one tool call in the target
                        # harness's arg dialect via ARG_MORPHISMS — renames
                        # applied, unsupported fields DROPPED (reported, never
                        # silent), evidence graded observed/spec/unverified.
                        # Morphisms are empirically seeded from the real
                        # four-harness corpus; consumers: the pull report
                        # today, the rung-3 relay next.
cortex canon graph [--project <id>] [--merge-graph <graph.json>] [--no-touched]
                        # derive project-scoped knowledge graphs (node-link,
                        # per-edge confidence). Two halves in one graph: the
                        # HISTORY half (sessions, artifacts, and session->file
                        # `touched` edges scanned from tool-call content —
                        # incremental, cached) and the CODE half (a graphify
                        # graph.json at <project-root>/graphify-out/ is folded
                        # in automatically; --merge-graph overrides). Cross-
                        # project touches route to the owning project's graph.
cortex canon watch [--debounce <ms>] [--dry-run]
                        # long-running watcher: fs-watch every declared harness
                        # session root and auto-run the full pipeline (sync →
                        # translate → graph; debounced, default 60s) whenever a
                        # session file changes — derived layers only recompute
                        # when the sync actually copied something, and the graph
                        # at most once per CANON_GRAPH_MIN_INTERVAL_MS (default
                        # 24 h; `canon graph` builds it on demand). Initial
                        # catch-up at startup; Ctrl-C to stop. Also on the
                        # standalone bin: `nexus-canon watch`.
cortex canon history-docs [--out <dir>] [--max-age-days N] [--budget-ms N]
                        # READ-ONLY on the store. Projects the operator's typed text
                        # and the agent's visible reply TEXT of every native session
                        # into small markdown docs (`<out>/<NN>/<date>-<harness>-<sid8>-
                        # seg<S>[p<K>].md`, NN = one of 16 shard directories; <= ~200
                        # turns / 40 KB per doc). Thinking blocks, signatures, tool
                        # calls, tool results and usage are never read out; unknown
                        # record shapes are skipped. Incremental (state keyed on each
                        # stream's part list + sizes), single-flight, bounded by
                        # --budget-ms. Default out: ~/.cache/nexus-canon/history.
                        # Feeds prompt-time recall (`CORTEX_RECALL_HISTORY`).
cortex canon find "<terms>" [--session <id>] [--harness <h>] [--any] [-n N]
                        # READ-ONLY ranked search of the native session text: newest
                        # first, records containing ALL terms (`*`) before partial
                        # ones, operator/agent excerpt (<= 200 chars), same field
                        # projection as history-docs. `rg` when on PATH, pure Node
                        # otherwise.
cortex canon who|related|timeline <path-substring> [-n N]
                        # READ-ONLY knowledge-graph queries over every
                        # projects/*/graph.json (working tree first, then
                        # `git show HEAD:...` for graphs absent from a sparse
                        # checkout): sessions that touched matching files, files
                        # co-touched in the same sessions (sessions touching > 400
                        # files excluded), first/last touch + sessions per month.
                        # Dates come from the transcript when this machine holds it.
                        # They never generate or write a graph (that is `graph`).
```

Typical loop: `init` once → `sync && translate` on a schedule (cron-friendly:
both are idempotent and incremental) → `pull` wherever you want to resume. The
same functions are exported from `@nexus-cortex/core`
(`canonSync`/`canonTranslate`/`canonPull`/`canonArtifacts`/`canonGraph`) for
embedding — the CLI and any scheduler run one implementation.

## Session storage: segments by compaction (2026-11-15)

A session file over the 50 MB single-file cap used to be cut by SIZE into
`<id>.jsonl.part-NNNN` (25 MB each). A size cut means nothing for retrieval, and the
growing last part was re-stored on every sync. New writes now cut by COMPACTION
WINDOW instead (`packages/canon/src/canonSegments.ts`):

```
<id>.jsonl.seg-SSSS.part-PPPP          segment SSSS, size-limited sub-chunk PPPP (same 25 MB cap)
<id>.events.jsonl.seg-SSSS.part-PPPP   canon layer: the events sidecar split along the same segments
<id>.segments.json                     the index
```

- **Segment** = one compaction window. Claude Code writes a parsed
  `{"type":"system","subtype":"compact_boundary","compactMetadata":{…}}` record at each
  compaction (the next record is the `isCompactSummary` summary). Segment 0 runs from the
  session start to the first boundary; every later segment starts AT a boundary. Lines
  are parsed — a line that only mentions the word is not a boundary. A harness with no
  marker (or a session not yet compacted) is one segment; a harness adds its marker with
  `registerSegmentDetector(label, fn)`.
- **Stable history**: a closed segment never changes, so its files are never rewritten,
  and inside the open segment a sealed part is never rewritten either (append-only parts,
  below). Concatenating every sub-chunk in name order (numeric order: part numbers widen
  past 9999) reproduces the stored bytes exactly (the index records each file's sha256 and
  the whole session's).
- **Index** (`<id>.segments.json`, format `canon-segments/1`): per segment — `n`,
  `closed`, `lineStart`/`lineEnd` and `byteStart`/`byteEnd` (0-based, end-exclusive),
  first/last record timestamp, record counts by type, the first real user prompt
  (200 chars; summaries, meta, tool results and `<…>` injections skipped), the boundary
  `{trigger, preTokens, postTokens, durationMs}`, the summary (600 chars), and its files.
- **Both layouts are read.** Old `.part-NNNN` sessions stay as they are (no migration;
  sync keeps writing them in the old layout). Where a session has both, the segmented
  files win. Segment lookups on an old-layout or small single-file session are computed
  from the bytes on the fly (nothing written). The native layer is written by `sync`; the
  canonical line follows the native layout at the next `translate`.

### Append-only parts (2026-11-17)

Until 2026-11-17 every sync re-stored whole files: the open segment's last sub-chunk (up to 25 MB), every session under
50 MB as one whole file, the canonical outputs the same way, and every project `graph.json`. Measured over 6 hours of syncs,
that was ~470 MB of native blobs, ~445 MB of canon blobs and ~260 MB of graph blobs, for a few MB of new records. The
writers in `canonSegments.ts` (`SegmentedWriter`, and `PlainPartWriter` for the old layout) now work like this:

- **Verify, then append.** Each run checks the bytes the store already holds against the source (the sha256 in the index,
  else a byte compare with the file) and writes only what comes after them. A stored part is never rewritten once it is
  sealed.
- **A small open tail.** The last part of the open segment is the open tail. It takes new lines while it stays at or under
  the seal size (`CANON_SEAL_BYTES`, option `sealBytes`, default 256 KB), so it is rewritten only while it is small. It is
  sealed, unchanged, as soon as the next line would make it bigger. New bytes go to new parts of up to 25 MB, so a first
  capture is a few large parts. A session that is still at or under the seal size is stored as one file.
- **Existing data is continued, never re-stored.** A big tail part from the old writer is sealed as it is. A single-file
  session is adopted by renaming it (to `seg-0000.part-0000` if it holds one compaction window, else to `.part-0000`), which
  keeps the same git blob. An old `.part-NNNN` session continues in that layout, append-only.
- **A changed source is handled safely.** If a sealed part no longer matches its source (the session was rewritten or
  truncated in the middle), the writer logs `[canon-parts] … sealed part … — the source changed in the middle` and rewrites
  from that part on. The previous bytes stay in git history. Nothing is duplicated and nothing is dropped silently. `sync`
  and `translate` return these cases in `diverged`.
- **Translate** writes the canonical line and its events sidecar with the same writers. It still runs over the whole
  session, but its output for an unchanged prefix is byte-identical, so only the new records are stored. Records that a
  later run can still change are never sealed: records taken from the native session's own open tail (its blob, and
  so `provenance.ref`, changes while it grows) and records flushed at end of file (an assistant message whose fragments are
  still arriving).
- **Index**: `<id>.segments.json` is written as compact JSON with one segment per line, and records `sealBytes`.

Growth per sync is about the new bytes, plus at most one open tail (up to the seal size), plus the small index. Before, it
was the whole open segment or the whole session.

CLI: `cortex canon list --segments <uuid>`, `cortex canon pull <uuid> --segment <n>`, `cortex canon rechunk <uuid>`
(the same flags as the standalone `nexus-canon` below). **Resume a pulled segment by its own id**:
`cortex --resume <uuid>.seg-NNNN` (the file name; the pull prints the exact command). `cortex canon pull` writes
by default into the sessions folder cortex RESUMES from (`resolveContext`: the workspace / project `.cortex/sessions`,
or `~/.cortex/sessions` for a folder with no `package.json` above it). The standalone `nexus-canon pull` cannot see
that resolver and keeps `<cwd>/.cortex/sessions` — pass `--to` when using it (2026-11-15: a segment pulled into a
folder with no `package.json` was "not found" by resume until the cortex wrapper took the resolver's folder).

Standalone CLI (`nexus-canon`):

```bash
nexus-canon list --segments <uuid> [--native] [--json]   # the windows: lines, MB, time span,
                                                         # pre→post tokens, first prompt, summary
nexus-canon pull <uuid> --segment <n> [--native] [--to <dir>]
                        # ONE window → <uuid>.seg-NNNN.jsonl (canonical line by default;
                        # --native = the byte-exact original window)
nexus-canon rechunk <uuid> [--dry-run]
                        # store an EXISTING native session by segment: writes the segmented
                        # files + index beside the old ones, verifies sha256, deletes nothing.
                        # Readers then prefer the segmented copy, the next sync continues it,
                        # the next translate re-derives its canonical line segmented. Remove
                        # the old parts after review with the printed `git rm` lines.
```

Library: `canonSegments`, `canonRechunk`, `SegmentedWriter`, `SegmentScanner`,
`segmentsOfFiles`, `segmentBytesOfFiles`, `readSegmentIndex`, `groupChunkFiles`. The graph
(`canon graph`) adds one `seg:<uuid>:<n>` node per segment of a session stored by
segment, labelled with its first prompt (else its summary), linked `has_segment` from the
session and `continues_as` from the previous window.

## Keeping the store current (reactive capture)

Manual `canon sync` still works, but the store can keep itself current. Two
reactive triggers ride the same `canonSync()` spine — both **opt-in** (a sync
commits and pushes to your canon remote, so nothing fires until you turn it on):

**1. The turn hook (your own cortex sessions).** After each completed cortex
turn, the orchestrator schedules a debounced run of the full pipeline — sync,
then translate, then graph, so the canonical line and the project knowledge
graphs stay current, not just the native copies (derivation is skipped when the
sync copied nothing). A burst of turns collapses into one commit. Best-effort
and fire-and-forget: a capture failure never affects the turn. Activate after
install:

```bash
cortex config set CANON_AUTO_SYNC true          # hot-applies, no restart
cortex config set CANON_AUTO_SYNC_DEBOUNCE_MS 60000   # optional (default 60s)
cortex config set CANON_STORE /tmp/canon-store  # optional (this is the default)
cortex config set CANON_REPO <your-store-remote-url>  # optional override
```

All four live in `cortex config category session` and persist to `~/.cortex/.env`.

**2. `cortex canon watch` (everything else on disk).** Sessions written by
*other* processes — Claude Code, grok, gemini, another machine syncing into a
shared root — never pass through your orchestrator's turn loop. The watcher
covers them: it fs-watches every declared harness root (the same built-in +
`HARNESSES.json`-driven list `sync` uses) and fires the same debounced pipeline
on any change. Run it as a background daemon:

```bash
cortex canon watch &          # or: nexus-canon watch (standalone install)
```

**3. Cron fallback (catch-up while nothing is running).** Both triggers only
fire while a process is alive. For gaps (reboots, idle machines), schedule the
classic catch-up — `sync` is idempotent and diffs against a persistent
mtime/size manifest, so an occasional run captures exactly what changed:

```bash
# crontab: every 6 hours
41 */6 * * * cortex canon sync && cortex canon translate
```

**4. Browser sessions (the browser-cortex harness).** A browser SPA can't write
to your disk, so its canon capture pushes to per-client `browser-cortex-<id>`
branches of the same store remote (an in-browser repo has unrelated history and
must never force main). `canon sync` integrates those branches automatically —
each branch's `/native/browser-cortex/` tree is folded into main before the
commit — and `translate` carries the sessions into the canonical line like any
other harness. Nothing to configure on the CLI side; any sync/watch/cron cycle
picks up whatever browsers have pushed.

A typical always-current setup after `npm i -g nexus-cortex`: `canon init` once,
`config set CANON_AUTO_SYNC true` once, `canon watch` in the background (or the
cron line), done — every harness's sessions flow into the store as they happen.

**Configuring the store:** `HARNESSES.json` (store root) declares what `sync`
captures — one entry per harness, config not code; `projects/ROOTS.json`
overrides the derived project↔session map (roots / claudeDirs / cortexLabels)
for dash-ambiguous paths or sessions from other machines. Both are scaffolded
by `canon init` with inline documentation.

**Onboarding a new harness:** capture is one `HARNESSES.json` entry; the
translation adapter is the one per-harness task — protocol, defect-class
catalog, and acceptance bar in **[HARNESS_ONBOARDING.md](HARNESS_ONBOARDING.md)**.

## Idle scheduled turns collapse into one record (2026-12-17)

A session with session crons stores hundreds of exchanges a day in which nothing happened. `canon translate` now replaces a RUN of such
exchanges in the canonical tier (`canon/…`) with one `canon-idle-span` record. The native tier is never touched: the raw exchange is still in
`native/…`, and the span names the native lines it stands for.

**Idle scheduled turn (mechanical, same for every harness, read off the canonical record).** A *scheduled turn* is a user turn that the harness
marks as scheduled (Claude Code: an `isMeta` user record with `turnOrigin: "scheduled"`, written after a `system/scheduled_task_fire` record) or
whose text starts with one of your *configured tags*. Tags are a lever, not a default: the built-in list is empty. Set `CANON_IDLE_TAGS`
(comma-separated prefixes, e.g. `"[nightly-check],[quiet-poll]"`) and/or put `{"tags": ["[nightly-check]", "[quiet-poll]"]}` in `canon/IDLE_TAGS.json`
in the store (read on every translate run). Tags are needed for harnesses that write no scheduled marker, and to recognise the notice a
prompt-blocking hook leaves ("UserPromptSubmit operation blocked by hook: <reason>"): only a notice whose reason starts with a configured tag
is treated as a scheduled-prompt notice. The *exchange* is the scheduled-task record, the turn, and everything up to the next user turn.
The exchange is *idle* when: every tool call is read-only
(Read / Grep / Glob / list / tool search / BashOutput / CronList, or a shell command whose every part is on the read-only allow-list: date, ls,
cat, head, tail, grep, df, ps, find without -exec, sed without -i, git status/log/diff, tmux ls, `job.sh ls|tail`, `mail.py read|peek`,
`vastai show`, …; any redirect to a file, background `&`, heredoc or command substitution is an effect); no MCP tool, no agent launch, no cron
change, no mail SEND, no background command; the final assistant reply is at most `CANON_IDLE_MAX_REPLY` characters (600); the exchange is at
most `CANON_IDLE_MAX_BYTES` (96 KB) and is settled (not still being answered at the end of the file). Anything else is kept whole.

**Span record.** `{type: "system", subtype: "canon_idle_span", kind: "canon-idle-span", uuid: "idle-span-<first collapsed uuid>", content:
"Nothing new between 2026-12-10 08:07:00 PST and 2026-12-10 11:47:12 PST (America/Los_Angeles): 8 \"nightly-check\" turns, 3 \"quiet-poll\"
turns; 5 of them were stopped by the gate before the model saw them.", idleSpan: {firstTs, lastTs (UTC ISO-8601 "Z", the store convention),
tz, counts per tag, exchanges, blockedNotices, native: {file, lineStart, lineEnd} (1-based lines of the concatenated native parts),
firstUuid, lastUuid, recordsCollapsed, bytesCollapsed, eventsCollapsed: {n, bytes}}, provenance}`. The record after a span has its `parentUuid`
re-pointed at the span (chain integrity). Events-sidecar lines inside a collapsed span are not written to `<id>.events.jsonl` (counted in the span).

**Append-only.** Translate re-derives the whole session each run; records stamped before the epoch in `canon/IDLE_COLLAPSE.json`
(`{"from": ISO}`, written by the first run as now + 10 min; `CANON_IDLE_COLLAPSE_FROM` overrides) are never collapsed, so no part already
stored changes (forward-only). A span that is still growing at the end of the native session is written as unstable output: it stays in the
open tail part (≤ 256 KB), is rewritten there on the next sync while it grows (same uuid, same prefix), and seals only after a later record
closes it. Sealed parts are never rewritten. Changing the thresholds above between runs makes a later run differ from what is stored: the
writer then logs a divergence and rewrites from the first differing part, as for any translate change. Switch off: `CANON_IDLE_COLLAPSE=0`
(or `canonTranslate({ idleCollapse: false })`). To re-translate history with it, delete `canon/IDLE_COLLAPSE.json` and set
`CANON_IDLE_COLLAPSE_FROM=1970-01-01` — a deliberate, large rewrite; see the dry-run numbers before doing so.

## Scope, honestly

Canon fully solves the **transcript** layer of cross-harness portability. Three
adjacent layers are explicitly out of scope of the store itself and are addressed (or
tracked) separately:

- **Tool namespace** — a transcript referencing tools the receiving harness lacks is
  faithfully carried but not automatically executable there; mapping tool ontologies
  is its own layer.
- **Distilled memory** — derived memory files ride alongside history and are portable
  as plain markdown, but distillation policy is harness-specific.
- **Harness contract** — system prompts, permissions, and skills are not part of
  history; handoffs that depend on them need explicit context capsules.

## Direction

The roadmap extends canon from a per-harness store to a **user-owned, cross-harness
hub**: a git repository as the portable canon backend (agents push their native
session formats; CI runs the gateway to maintain the canonical line and
per-harness projections), with real-time database backends as an alternative tier
for live multi-agent workloads. The design keeps one rule fixed: the gateway and
adapters live in this library and execute wherever canon lives — the format never
forks.

## Future adapters — Pi / Codex / OpenCode / DSH (operator-ratified roadmap, 2026-08-17)

Goal: canon compatible with most major harnesses, not just the five current dialects
(`HARNESSES` in canonTools.ts: claude-code, nexus-cortex, grok-build, gemini-cli,
browser-cortex). Each new adapter is the same five-part checklist the existing ones
followed:
1. **Discovery roots** — where the harness writes native sessions (canonSync roots).
2. **Translate leg** — native ↔ canon JSONL (lossless; keep the native copy under
   `native/<harness>/…` so same-harness resume needs placement, not translation).
3. **Rung 1** — a `TOOL_CONCEPTS` column (tool names → canonical concepts).
4. **Rung 2** — `ARG_MORPHISMS` entries, evidence-graded (observed > spec > unverified)
   from a real captured corpus, never guessed.
5. **Native pull default** — a safe `--to` target so the harness's own resume picker
   sees materialized sessions (only claude-code has this today; others require --to).

Per-harness notes (all UNVERIFIED until a real session corpus is captured — the
standing rule is empirical seeding, so step one for each is: run it, capture, scan):
- **Codex (OpenAI CLI)**: native rollouts are JSONL under `~/.codex/sessions/` —
  closest analog to claude-code; likely the easiest add. Subscription-auth compliance
  posture per AGENT_SDK_TRANSPORT_STRATEGY.md applies to any transport work, but
  canon capture of local files has no such constraint.
- **Pi (Zechner)**: minimal 4-tool surface (read/write/edit/bash) — rung 1 is
  trivially small; doubles as ground truth for the bash-plus program (see below).
- **OpenCode**: storage layout unverified; capture-first.
- **DSH (deepseek-harness)**: Cordis plugin kernel, "everything is a plugin",
  developer preview (breaking changes expected — pin a version before seeding
  morphisms). Two integration shapes: (a) classic file adapter over its session
  store; (b) **a `dsh-plugin` that emits canon JSONL from inside the harness** —
  the plugin architecture makes canon-as-plugin the natural fit and would be our
  first push-model adapter (no watcher/scrape). Rung 1 seed from its Minimal preset:
  `bash` + `str_replace_editor` → shell / edit_file.

**Synergy with the bash-plus program (training/BASH_PLUS_SPEC.md)**: Pi and DSH
adapters are not just compatibility — captured trajectories from real minimal
harnesses are exactly the corpus distribution the S5 executor trains toward, and
canon's morphism layer is how those trajectories re-dialect into our pinned
interface-v1 for training. Adapter order when commissioned: Codex (easiest,
biggest user base) → DSH (plugin-model pilot + bash-plus synergy) → Pi → OpenCode.
Not yet commissioned — roadmap only.
