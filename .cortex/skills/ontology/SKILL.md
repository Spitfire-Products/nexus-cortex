---
name: ontology
description: How to drive the optional ontology package — plain-language questions over the user's databases (SQLite files and SpacetimeDB), answered read-only through reviewed definitions. Install, switch it on for the agent, the connect → review → approve flow, every command and agent tool with its output shape, statuses (ok, partial, ambiguous, unanswerable, refused), configuring it end to end (config files and precedence, sources, default, reviewed drafts, credentials by reference only, planner, audit), a team recipe, troubleshooting and what not to do. Load before connecting a database, before answering a question with figures from the user's data, and when an answer is "unreviewed" or "partial".
triggers:
  - ontology
  - database
  - connect a database
  - data question
  - how many
  - total amount
  - data_query
  - data_describe
  - sqlite
  - semantic layer
  - cortex data
---

# The ontology (`@nexus-cortex/ontology`)

It answers questions about a database in plain language ("how many orders for the west region", "total amount by region last quarter") and returns a **structured, explainable result**: the figure, the exact
`SELECT`s sent to the source, the steps done in code, the definitions used and how time words were read. It is a **semantic layer**, not "a model writes SQL": a human-readable file of definitions (entities,
dimensions, metrics, time rules) sits between the question and the number, and everything in between is deterministic code. **Access is read-only. No password, token or connection string is ever accepted or stored.**
Separate, optional package (AGPL-3.0-only or commercial licence). Only **SQLite files** (Node 22.5+) and **SpacetimeDB databases** can be connected; Postgres/MySQL are reported by `detect` but not supported.

## 1. Install and switch on

| Goal | Command |
|---|---|
| install | `cortex ontology install` (then `cortex ontology status`) |
| user questions | nothing to switch on: `cortex data "<question>"`, `/data <question>`, and `cortex ask` / `/ask` (routes a data-looking question to the data side first) |
| agent tools | `cortex ontology enable` → `NEXUS_ONTOLOGY=on` in `~/.cortex/.env` |
| off | `cortex ontology disable` |

**A session that is already running does not get the tools: restart `cortex` (or start a new session) after `enable`.** A new or resumed session is told at its start that the tools exist and when to use each.
Without a connected source the agent tools answer `unanswerable` (`no_data_source`) and offer to connect one; the built-in synthetic demo is never used through the harness.

## 2. Connect → review → approve (the flow, with real output)

```
$ cortex ontology detect ~/projects/shop            # only looks: SQLite files by header, SpacetimeDB modules, the NAMES of connection variables
Found 1 candidate in …/shop (1 can be connected). Nothing was connected or changed.
  [CAN CONNECT] sqlite orders.db (8 KB)

$ cortex ontology connect --sqlite ~/projects/shop/orders.db --dry-run     # writes NOTHING
Preview (nothing written): "orders" would connect sqlite …/orders.db
  1 table: orders (6 columns)
  drafted ontology: 1 entities, 5 dimensions, 5 metrics, 0 joins
  0 secret-looking columns excluded (their values are never read)
  access: read-only. opened read-only (SQLITE_OPEN_READONLY) with PRAGMA query_only. verified: the database file … identical before and after reading
  review notes:
    - order.region: 4 distinct values seen — value words (e.g. "west") are matched against this column
  Next: run it again without --dry-run to connect for real.

$ cortex ontology connect --sqlite ~/projects/shop/orders.db               # draft written, source registered as the default
  Next: 1. look at the draft (~/.cortex/ontology/orders.draft.json)  2. nexus-ontology approve orders  3. ask: nexus-ontology ask "<question>"   (from the harness: cortex data "<question>")

$ cortex ontology sources
  * orders  sqlite  …/orders.db  [default · UNREVIEWED draft · read-only · in scope here]
Next: look at the draft (…), then: nexus-ontology approve orders   (answers from "orders" say UNREVIEWED until then)

$ cortex ontology approve orders                    # after the user has looked at (and maybe edited) the draft
Approved "orders": 1 entities, 5 dimensions, 5 metrics, 0 joins from …. Answers from it are no longer marked unreviewed.
```

For SpacetimeDB: `cortex ontology connect --stdb <database> [--host https://…] [--tables a,b]` (default host `https://maincloud.spacetimedb.com`; access = the user's `spacetime login`, read each time a question runs).
Options: `--name x`, `--tables a,b` (a source of more than 200 tables must name the tables), `--project` (register in `<folder>/.cortex/ontology.json` instead of the global file), `--dry-run`, `--json`.
`remove <name> [--delete-draft]` disconnects a source; the database is never touched.

**What the draft contains.** A count per entity; a sum for quantity-like numeric columns; an average, a minimum and a maximum for every other numeric column ("average springback", "maximum wall"); text columns with 40 or fewer
distinct values (a code such as `M-TB1` or `J103` too) are value-linked, and a value word that is part of a stored value ("304 tube" for `304 tube 2.0x0.083`) selects every value containing those words. Secret-looking
columns (`token`, `secret`, `password`, `api_key`, `salt`, `hash`, `credential`, `private_key` …) are left out and never selected. If two tables share an `x_id` column that no entity is named after, a review note says no join was drafted.
**Review the draft before approving**: open `~/.cortex/ontology/<name>.draft.json`; fix `synonyms` on metrics and dimensions (that is how "revenue" can mean `order_amount_total`), add a `values.canonical` map for spellings, add a `joins` entry when tables are related. `approve` re-validates the file and refuses an invalid one with the problems listed.

## 3. Asking, and reading the answer

```
$ cortex data "how many orders for the west region"
[ok] number of orders where order.region = "west" = 10 (from 10 row(s)).
!! UNREVIEWED: These definitions were drafted automatically …            ← until approved
interpretation:
  - "west" -> order.region = west
how it was computed:
  1. [pushed down] SELECT id, region FROM orders WHERE region = 'west' LIMIT 100001
  2. [in code] COUNT(*)
definitions used:
  metric order_count: COUNT(*) over order
```

| Status | Meaning | What to do |
|---|---|---|
| `ok` | a figure with its queries and definitions | quote the figure WITH the query line |
| `ok, partial` | some words of the question were used by no definition (`ignored`, named in a `PARTIAL` warning): the figure answers the question WITHOUT them | say so; rephrase, or add the missing synonym/value to the draft |
| `ambiguous` | a word fits two or more definitions; nothing is guessed | ask the user which, then re-ask with `--choose "<mention>=<id>"` (tool: `choices`) |
| `unanswerable` | names what is missing (a metric, a time column, a table) | `describe` to see what exists; extend the draft |
| `refused` | a write request, an excluded term, too many rows (over 100,000), a query over 30 s, or a source that cannot be read | explain; never work around a refusal |

Time phrases are resolved by code: "Q1 2026", "January 2026", "last quarter", "in 2026", "between 2026-02-01 and 2026-03-31". `over` / `under` are strict, `at least` / `up to` / `between` inclusive; units convert.
One metric per question. `unreviewed: true` on any answer means: tell the user the figures are provisional.

## 4. Agent tools (server `nexus-ontology`)

| Tool | Use it when | Notes |
|---|---|---|
| `data_query {question, source?, choices?}` | a figure from the user's database, asked in plain language | result as above (JSON: `status`, `rows`, `explain`, `definitionsUsed`, `interpretation`, `warnings`, `unreviewed`, `partial`, `ignored`) |
| `data_describe {source?}` | "what can be asked": entities, dimensions, metrics (and whether each is answerable) | call it first when unsure of names |
| `data_sql {semantic_query, source?}` | you know the exact metric/dimension ids: `{metric, filters:[{dimension,op,value}], groupBy, time:{from,to}, orderBy, limit}` (a semantic query in JSON, NOT SQL) | validated against the definitions |
| `data_detect {dir?}` | "connect a database" / "what data is here": looks only | never returns a secret value |
| `data_connect {kind:"sqlite"\|"stdb", path\|database, host?, tables?, name?, dry_run?, project?}` | connect after the user says yes | ALWAYS `dry_run: true` first and show the result |
| `data_approve {name}` / `data_remove {name, delete_draft?}` | approve the reviewed draft / disconnect | ask first |

`data_connect`, `data_approve`, `data_remove` **ask the user for approval** when the agent calls them (the dry run included); commands the user types in a terminal do not ask. Sub-agents get the read tools only.

## 5. From a plain request

- *"Connect this database"* → `data_detect` (what is here) → `data_connect {…, dry_run:true}` → show tables, drafted counts, excluded columns, review notes → on yes `data_connect {…}` → tell the user the answers are unreviewed until they approve; point at the draft file → after their review `data_approve`.
- *"How many X by Y last quarter"* → `data_query`. If `ambiguous`, ask; if `partial`, say which words were not used; if `unreviewed`, say provisional.
- *"What can I ask?"* → `data_describe`.
- *"The number looks too big"* → read `interpretation` and the `PARTIAL`/`ignored` words: a dropped filter word means the figure covers all rows.

## 6. Configuring it end to end

**Config file** `ontology.json`. The FIRST of these that exists is used (they are NOT merged): `$ONTOLOGY_CONFIG`, `<current folder>/.cortex/ontology.json`, `~/.cortex/ontology.json` (home = `CORTEX_HOME`, else `HOME`). `connect` writes the global one (`--project` the folder one, which then replaces the global one while you work in that folder). The draft ontology is `<config dir>/ontology/<name>.draft.json`.

| Field | Effect |
|---|---|
| `sources.<name>.source` | `{type:"sqlite", path}` or `{type:"stdb", database, host?, tables?}` (also `fixture` = the built-in synthetic demo, `multi` = several parts in one question) |
| `sources.<name>.ontology` | path of the definitions file (relative paths are relative to the config file) |
| `sources.<name>.reviewed` | `false` = unapproved draft (every answer says so); `true` after `approve`; absent = hand-written, no review state |
| `sources.<name>.root` | a SQLite file's folder: a question asked from inside it prefers this source |
| `sources.<name>.now` | pin "today" for time phrases (tests) |
| `default` | the source used when none is named and none covers the folder (the first connected one) |
| `planner` | `{type:"rules"}` (default, deterministic) or `{type:"model", baseUrl, model, apiKeyEnv}`: an OpenAI-compatible planner that sees only the resolved definitions, never rows; the key is read from the NAMED environment variable |
| `auditFile` | optional file; every question and the statements it ran are appended |

**Credentials: by reference only.** SpacetimeDB access is the user's `spacetime login`; a planner key is an environment-variable NAME; the config holds no secret. `--password`, `--token`, `--url`, a connection string given as a path are all refused.
**Read-only, enforced in the package's own code:** SQLite opened `SQLITE_OPEN_READONLY` + `PRAGMA query_only` (a WAL database without creating `-wal`/`-shm` files); `connect` compares the file and its neighbours before and after reading; SpacetimeDB gets single parameterised `SELECT`s only. For a guarantee from outside, connect a copy or an account that cannot write.
**Limits.** 200 tables unless named, 100,000 rows read per table, 30 s per query; joins, grouping and sums run in code on the fetched rows, so filter large tables. Only text columns with 40 or fewer distinct values (in the first 2,000 rows) are value-matched; add `"values": {"sample": true}` to a dimension for another column, `values.canonical` for spellings.
**Switches.** `NEXUS_ONTOLOGY=on` (agent tools), `ONTOLOGY_READONLY=1` (connect/approve/remove refuse; set for sub-agents), `ONTOLOGY_NO_DEMO=1` (no config = zero sources; the harness always sets it), `ONTOLOGY_CONFIG`, `CORTEX_HOME`.
**Effective state:** `cortex ontology status` (on/off and why, the program, every source with default · reviewed · read-only · in scope here), `cortex ontology sources` (which source a question from here uses and why), `nexus-ontology describe` (what is answerable on THIS source).

## 7. A team recipe: a read-only reporting database

1. Connect a copy or a read-only account: `cortex ontology connect --sqlite /srv/reports/plant.db --name plant --dry-run`, then for real. It is read-only by construction; nothing in the file or its folder changes.
2. Review the draft with the people who own the numbers (metric names, synonyms, units, which tables join); add `joins` and `synonyms`; then `cortex ontology approve plant`.
3. Put a project-specific source next to the code with `--project` (it replaces the global source inside that folder); keep the shared one global.
4. Give the agent the tools: `cortex ontology enable`, restart. Everyone's questions go through the same approved definitions, so the same question gives the same number.
5. Optional audit trail: set `auditFile` in `ontology.json`.

## 8. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "The ontology package is not installed." | `cortex ontology install`, then `cortex ontology status` |
| "No data source is connected yet." | `cortex ontology detect [dir]`, then `connect …` (or ask the agent) |
| every answer says UNREVIEWED | the draft was never approved: look at it, then `cortex ontology approve <name>` |
| `[ok, partial]` / "ignored words" | words with no definition: rephrase, or add a synonym / value to the draft |
| "missing a metric definition for …" | the draft has no such metric: `describe`, then add a metric or synonym |
| a value word does not filter | the column has more than 40 distinct values or was not value-matched: set `values.sample`, or map spellings in `values.canonical` |
| "This Node.js has no built-in SQLite" | SQLite needs Node 22.5+ |
| "…is read-only here (ONTOLOGY_READONLY is set)" | sub-agent or headless run: run it from your own terminal |
| tools missing in the session | `enable` was run after the session started: restart `cortex` |
| a data question was answered from documents | the data side said `unanswerable`; use `cortex data` to see its reason, `cortex ask --library` for documents only |

## 9. Do not

- Do not ask the user to paste a password, token or connection string anywhere; none is accepted or stored.
- Do not connect without the user's yes, and never without `dry_run: true` first; do not approve a draft the user has not looked at.
- Do not present a figure without its query/explain lines, and never present an `unreviewed` or `partial` figure as final.
- Do not guess a metric when the result is `ambiguous`, and do not work around `refused` (a write request is refused by design).
- Do not edit the database or its folder; do not point `--project` at a folder the user did not name.
- Do not answer a question about the user's figures from memory or from the demo data when `data_query` is available.
