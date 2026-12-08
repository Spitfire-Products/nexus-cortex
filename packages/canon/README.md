# nexus-canon

**Portable agent memory in a git repo you own.**

Canon stores agent sessions in a provider-neutral, lossless, append-only canonical
format and translates at the edges — so the same history serves any model, any
provider, and any harness. This package is the standalone pipeline: scaffold a
store, sync native harness session files into it, maintain the canonical line,
and pull sessions back out wherever you want to resume. Capability artifacts
(skills, agents, MCP configs) and project-scoped knowledge graphs ride the same
store — graphs join the history and code halves in one NetworkX node-link file:
session→file `touched` edges scanned from tool-call content, plus an
auto-detected [graphify](https://github.com/Graphify-Labs/graphify) code graph
when present, every edge confidence-tagged.

```bash
npm i -g nexus-canon
nexus-canon init my-canon --remote <private-repo-url>
nexus-canon sync && nexus-canon translate
nexus-canon list
nexus-canon pull <session-uuid> --to .cortex/sessions
nexus-canon pull <session-uuid> --strip-signatures   # shared-store portability:
                           # thinking signatures validate against the ORIGINATING
                           # account; the flag converts thinking to <prior_reasoning>
                           # text in the materialized COPY only (canon line untouched)
nexus-canon watch          # daemon: full pipeline (sync→translate→graph) on change

# Read-only: search and mine the store (never writes the store or a graph)
nexus-canon find "retry budget" [--session <id>] [--harness <h>] [--any] [--json] [-n 12]
                           # ranked, field-projected search of the session text: newest
                           # first, operator/agent excerpt only (never thinking, tool
                           # calls or tool output); uses `rg` when on PATH
nexus-canon who|related|timeline <path-substring> [--json] [-n 15]
                           # knowledge-graph queries: which sessions touched a file, what
                           # is touched with it, when (reads projects/*/graph.json from
                           # the working tree, else from git objects; generating graphs
                           # stays `graph`)
nexus-canon history-docs [--out <dir>] [--max-age-days N] [--budget-ms N]
                           # small searchable markdown (operator + agent text, split into
                           # ~200-turn / 40 KB docs in 16 shard directories) for any
                           # search index; incremental, bounded by --budget-ms
```

With nexus-cortex, `CORTEX_RECALL=true` uses this automatically: when a canon store
exists on the machine, a background `history-docs` run feeds prompt-time recall
(see `CORTEX_RECALL_HISTORY*` in the harness `.env`).

**Keep the store current automatically.** `watch` fs-watches every declared
harness session root (Claude Code, grok, gemini, cortex — built-in defaults
plus `HARNESSES.json` overrides) and runs the full pipeline debounced — sync,
then translate, then graph, so the canonical line and the project knowledge
graphs stay current, not just the native copies (derivation is skipped when the
sync copied nothing); an initial catch-up fires at startup. Browser sessions
join automatically: a browser SPA pushes its capture to per-client
`browser-cortex-<id>` branches of the same remote, and every `sync` folds those
branches into main before committing. Run the watcher in the background
(`nexus-canon watch &`), and/or add a cron catch-up for gaps when
nothing is running (`41 */6 * * * nexus-canon sync && nexus-canon translate` —
sync is idempotent and manifest-diffed, so runs are cheap). Inside the
nexus-cortex harness there is additionally a per-turn hook: `cortex config set
CANON_AUTO_SYNC true` schedules the same debounced pipeline after every completed
turn.

**Big sessions are stored by compaction window.** A session over 50 MB is kept as
`<id>.jsonl.seg-SSSS.part-PPPP` sub-chunks plus a `<id>.segments.json` index (per window:
line/byte range, time span, token counts at the compaction, first prompt, summary), so
closed windows never change and only the open tail grows. `nexus-canon list --segments
<uuid>` shows the windows, `nexus-canon pull <uuid> --segment <n>` materializes one, and
`nexus-canon rechunk <uuid> [--dry-run]` stores an existing size-chunked session that way
(old files kept). Old `.part-NNNN` sessions stay readable. Layout details: docs/CANON.md.

Dependency-free (Node built-ins; canonical record types from
`@nexus-cortex/types`). The [nexus-cortex](https://www.npmjs.com/package/nexus-cortex)
harness embeds this same package as `cortex canon <verb>` — one implementation
everywhere.

**Spec:** [docs/CANON.md](https://github.com/Spitfire-Products/nexus-cortex/blob/main/docs/CANON.md)
— the record format, the contract (store once / translate at the edge /
append-only / provenance recorded), the artifact dimension, and honest scope.

License: Apache-2.0.
