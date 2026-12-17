---
name: ontology
description: How to drive the optional ontology package — plain-language questions over the user's databases (SQLite files and SpacetimeDB), answered read-only through reviewed definitions. Install, switch it on for the agent, the connect → review → approve flow, every command and agent tool with its output shape, statuses (ok, ambiguous, unanswerable, refused) and the partial / unreviewed labels, configuring it end to end (config files and precedence, sources, default, reviewed drafts, credentials by reference only, planner, audit), a team recipe, troubleshooting and what not to do. Since 0.2.0 every figure carries a trust level and a citation, and the agent can PROPOSE changes to the definitions (a person reviews them): load before connecting a database, before answering a question with figures from the user's data, when an answer is "unreviewed", "partial" or "draft", and before proposing a change to the definitions.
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
  - data_propose
  - data_proposals
  - ontology proposal
  - certify a definition
  - trust level
  - draft definitions
  - ontology revision
  - cortex ontology review
  - cortex ontology learn
  - replay a question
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

**A session that is already running does not get the tools: restart `cortex` (or start a new session) after `enable`.** A new or resumed session is told at its start that the tools exist and when to use each —
that note goes into the AGENT's context, it is not printed on the terminal, so a restarted screen showing nothing does not mean it failed. A person checks with `cortex ontology status`.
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

$ cortex ontology sources                           # run from inside the database's folder
From ~/projects/shop, a question uses "orders" (its folder contains this directory).
  * orders  sqlite  ~/projects/shop/orders.db  [default · UNREVIEWED draft · read-only · in scope here]
  config: ~/.cortex/ontology.json
Next: look at the draft (~/.cortex/ontology/orders.draft.json), then: nexus-ontology approve orders   (answers from "orders" say UNREVIEWED until then)
```

`in scope here` is printed only when you run it from inside the database's folder; from any other folder the first line says `a question uses the default source "orders"` and the flag is absent. `*` marks the default. The draft path printed by `connect` and `sources` is the one to open:
it is `<config dir>/ontology/<name>.draft.json`, and the config dir follows `CORTEX_HOME`, else `HOME` — on a machine where HOME differs (a container, another user) it is NOT `~/.cortex`, so use the path the command printed, not the one in this guide.

```
$ cortex ontology approve orders                    # after the user has looked at (and maybe edited) the draft
Approved "orders": 1 entities, 5 dimensions, 5 metrics, 0 joins from …. Answers from it are no longer marked unreviewed.
```

**Fixing a draft (worked, tested).** Two tables, `orders(id, cust, amount)` and `customers(id, name, region)`: the draft cannot guess that `orders.cust` points at `customers.id`, and it has no metric called "average order value". Open the draft file `connect` printed and add, inside `"metrics"` and at the top level:

```json
"metrics": {
  "order_value_avg": { "label": "average order value", "base": "order", "agg": "avg", "expr": "order.amount", "synonyms": ["average order value", "aov"] }
},
"joins": {
  "order_to_customer": { "from": "order", "to": "customer", "on": [ { "left": "cust", "right": "id" } ], "cardinality": "many_to_one" }
}
```

(ids are the draft's own: entity `order` is table `orders`, `customer` is `customers`; keep the existing keys and add yours beside them.) Then `cortex ontology approve shop` — it validates the file again and lists any problem — and `cortex data "average order value by region"` answers `east 30 / west 15`. A metric needs `base`, `agg` (`sum avg min max count count_distinct`), `expr` (`entity.column`, or `{ "mul": [ … ] }` etc.; none for `count`) and at least one synonym; a join needs `from`, `to` and `on` pairs. A draft made by 0.1.1 or later already has an average, a minimum and a maximum for every numeric column that is not a rate.

**Joins in a draft.** Two different cases. (1) A column named after another table (`orders.customer_id` or `orders.customer` beside a `customers` table) is linked to that table as an ordinary many-to-one join; its description starts with `guessed` and a review note names it — read it like any other definition, it carries no `unreviewed` mark. (2) When two tables share a column ending in `_id` (say `job_id`) and NO table is named after it, the draft proposes a join in both directions, each marked `"unreviewed": true`, and a review note says so. A column ending in `_id` (or named `id`) is a key: the draft keeps it as something to filter and join on and makes no total, average, minimum or maximum for it. An answer that uses one carries `unreviewedJoins` and an `UNREVIEWED JOIN` warning (the status stays `ok`) because a repeated key in the joined table can count rows more than once. Check that the column means the same thing in both tables, then delete the `"unreviewed": true` line from the join; `approve` lists the proposals still marked.

**After upgrading the package.** The draft file records the package version that wrote it (`draftedBy`). On the next question, an UNREVIEWED draft written by an older version (or one that records none — every 0.1.0 and 0.1.1 draft) is re-drafted automatically from the live database; one line says so, and the previous file is kept beside it as `<draft>.<version|unversioned>.bak`, so a hand edit is never lost. An APPROVED draft is never overwritten: each answer carries a warning `The definitions for "<name>" were drafted by <version>; this is <current>. To pick up the new defaults: nexus-ontology remove <name> --delete-draft, re-run nexus-ontology connect …, review and approve it again`, and `sources` / `status` print the same note. The answer's status does not change.

For SpacetimeDB: `cortex ontology connect --stdb <database> [--host https://…] [--tables a,b]` (default host `https://maincloud.spacetimedb.com`; access = the user's `spacetime login`, read each time a question runs).
Options: `--name x`, `--tables a,b` (a source of more than 200 tables must name the tables), `--project` (register in `<folder>/.cortex/ontology.json` instead of the global file), `--dry-run`, `--json`.
`remove <name> [--delete-draft]` disconnects a source; the database is never touched.

**What the draft contains.** A count per entity; a sum for quantity-like numeric columns; an average, a minimum and a maximum for every other numeric column ("average springback", "maximum wall"); text columns with 40 or fewer
distinct values (a code such as `M-TB1` or `J103` too) are value-linked, and a value word that is part of a stored value ("304 tube" for `304 tube 2.0x0.083`) selects every value containing those words. Secret-looking
columns (`token`, `secret`, `password`, `api_key`, `salt`, `hash`, `credential`, `private_key` …) are left out and never selected. If two tables share an `x_id` column that no entity is named after, the draft proposes an unreviewed join on it (below).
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
| `ok` with a `partial` label | `partial` is a LABEL on an `ok` answer, not a status: the CLI prints `[ok, partial — not used: stamped]` and the JSON has `partial: true` plus `ignored: ["stamped"]` and a `PARTIAL` warning. Some words of the question were used by no definition: the figure answers the question WITHOUT them. Plain filler (`done`, `made`, `did`, `have`, `there`, `any`, `all`, `please`, `show`, `give`, `list`, `tell` …) is never counted | say so; rephrase, or add the missing synonym/value to the draft |
| `ambiguous` | a word fits two or more definitions; nothing is guessed | ask the user which, then re-ask with `--choose "<mention>=<id>"` (tool: `choices`) |
| `unanswerable` | names what is missing (a metric, a time column, a table) | `describe` to see what exists; extend the draft |
| `refused` | a write request, an excluded term, too many rows (over 100,000), a query over 30 s, or a source that cannot be read | explain; never work around a refusal |

Time phrases are resolved by code: "Q1 2026", "January 2026", "last quarter", "in 2026", "between 2026-02-01 and 2026-03-31". `over` / `under` are strict, `at least` / `up to` / `between` inclusive; units convert.
One metric per question. **Statuses vs labels:** the four statuses are `ok`, `ambiguous`, `unanswerable`, `refused`; `partial` (label) and `unreviewed` (a boolean field: the draft was never approved, the figures are provisional) ride on an answer without changing its status. Figures in the text show two decimals with thousands separators (`1,234.5`, `7,199.56`), and a small value keeps enough decimals for three significant digits (`0.097 in`, never `0.1 in`); the JSON `rows` carry the full value.
**"How much" and "how many".** `how many orders` counts rows. `how much <thing> is in stock` sums the ONE quantity-like numeric column of that entity (`qty`, `quantity`, `on_hand`, `amount`, `stock`, `balance`), and `… and where` groups by the ONE location-like column (`location`, `bin`, `warehouse`, `site`, `rack`, `shelf`, `area`). With zero or several candidates the answer is `ambiguous` and lists them (answer with `--choose "how much=<metric id>"`, or `--choose "where=<dimension id>"`).

## 3b. Trust, citation and proposals (0.2.0)

Every `ok` answer says how far its definitions are vouched for and what it was derived from. **Read these fields and say them to the user:**

| field | meaning | what you do |
|---|---|---|
| `trust` | the LOWEST level among the definitions the answer used: `certified` (a person vouched for them by name), `reviewed` (a person looked at them), `draft` (nobody has) | `draft`: say the figure rests on definitions nobody has reviewed, and name them (`draftDefinitions`, e.g. `["join:scrap_part"]`). `reviewed`: no caveat needed. `certified`: you may say so |
| `sources` | the citation: `{tables, columns, joins, definitions:[{kind,id,trust}], ontologyRevision, ontologyHash}` | give it WITH the number: "3 orders in the west: from table `orders`, definition `order_count` (certified), revision 4". The columns are exactly what its queries read |
| `unreviewed: true` | the whole source is an unapproved auto-draft (as before) | the figures are provisional; point the user at `cortex ontology approve <name>` |

A tie between two definitions of different trust is settled for you (the more trusted wins; `interpretation` says so); equal trust is still `ambiguous`. You cannot raise a definition's level: **certifying (`cortex ontology certify <source> <kind>.<id>`) and accepting a proposal (`cortex ontology review <source> <id> --accept`) are the USER's acts and there is no tool for them.**

**When the definitions lack something, propose instead of guessing.** If a question comes back `unanswerable` (no metric matched), `partial` (`ignored` words) or `ambiguous` only because a synonym, a spelling of a value or a metric is missing, and you know what the user means:
1. `data_proposals` first: is it already waiting? (a rejected proposal is never raised again.)
2. `data_propose {kind, target, change, reason, evidence}`. Kinds: `add_synonym` (target `metric:<id>` | `dimension:<id>`; change `{synonym}`), `add_value_alias` (target `dimension:<id>`; change `{value, alias}`), `add_metric` / `add_dimension` / `add_join` (target `<kind>:<new id>`; change `{metric|dimension|join: {...}}`), `edit_description`. Give the exact change, a one-sentence reason and the user's question as evidence. It is validated first; an invalid one is refused with the problems.
3. Tell the user, in plain words: "I recorded proposal p-1a2b3c4d: add 'pieces ordered' as a synonym of order_qty_total. Nothing has changed. To apply it: `cortex ontology review <source> p-1a2b3c4d --accept` (or `--reject --note why`)." Do not tell them it is done, and do not answer the question as if it were.
4. Meanwhile answer with what the definitions support (the closest metric via `data_describe`, said to be an approximation), or say you cannot.
`cortex ontology proposals <source>` lists what waits; `cortex ontology learn <source>` turns the questions that went wrong (typos, a word people use for a metric) into proposals by deterministic rules and also reports "gaps": what people ask that the data cannot answer. `cortex ontology replay <source> last` re-runs a logged question and says whether the definitions or the result changed (the audit file is `<ontology>.audit.jsonl`, one line per question; `ONTOLOGY_NO_AUDIT=1` switches it off).

## 4. Agent tools (server `nexus-ontology`)

| Tool | Use it when | Notes |
|---|---|---|
| `data_query {question, source?, choices?}` | a figure from the user's database, asked in plain language | result as above (JSON: `status`, `rows`, `explain`, `definitionsUsed` (each with `trust`), `interpretation`, `warnings`, `unreviewed`, `partial`, `ignored`, and since 0.2.0 `trust`, `draftDefinitions`, `sources`) |
| `data_describe {source?}` | "what can be asked": entities, dimensions, metrics (and whether each is answerable) | call it first when unsure of names |
| `data_sql {semantic_query, source?}` | you know the exact metric/dimension ids: `{metric, filters:[{dimension,op,value}], groupBy, time:{from,to}, orderBy, limit}` (a semantic query in JSON, NOT SQL) | validated against the definitions |
| `data_propose {kind, target, change, reason, evidence?, source?}` | the definitions lack something the user plainly means (section 3b) | nothing changes until a person reviews it; not asked (it only appends a proposal); sub-agents do not get it |
| `data_proposals {status?, source?}` | before proposing; "what is waiting for review" | read-only (status pending by default) |
| `data_detect {dir?}` | "connect a database" / "what data is here": looks only | never returns a secret value |
| `data_connect {kind:"sqlite"\|"stdb", path\|database, host?, tables?, name?, dry_run?, project?}` | connect after the user says yes | ALWAYS `dry_run: true` first and show the result |
| `data_approve {name}` / `data_remove {name, delete_draft?}` | approve the reviewed draft / disconnect | ask first |

`data_connect`, `data_approve`, `data_remove` **ask the user for approval** when the agent calls them (the dry run included); commands the user types in a terminal do not ask. Sub-agents get the read tools only.

## 5. From a plain request

- *"Connect this database"* → `data_detect` (what is here) → `data_connect {…, dry_run:true}` → show tables, drafted counts, excluded columns, review notes → on yes `data_connect {…}` → tell the user the answers are unreviewed until they approve; point at the draft file → after their review `data_approve`.
- *"How many X by Y last quarter"* → `data_query`. If `ambiguous`, ask; if `partial`, say which words were not used; if `unreviewed`, say provisional.
- *"What can I ask?"* → `data_describe` (each entity, dimension, metric and join shows its `trust`).
- *"It does not know the word I use"* → `data_propose` (section 3b); the user accepts it with `cortex ontology review`.
- *"Which definitions can I rely on?" / "certify this"* → tell the user which are `draft` or `reviewed`; to certify one they run `cortex ontology certify <source> metric.<id>` (kinds metric, dimension, join, entity). You cannot.
- *"Is this number still the same?"* → `cortex ontology replay <source> last` (or a line number / id from the audit file); `--logged` runs it against the definitions it was logged with.
- *"The number looks too big"* → read `interpretation` and the `PARTIAL`/`ignored` words: a dropped filter word means the figure covers all rows.

## 6. Configuring it end to end

**Config file** `ontology.json`. The FIRST of these that exists is used (they are NOT merged): `$ONTOLOGY_CONFIG`, `<current folder>/.cortex/ontology.json`, `~/.cortex/ontology.json` (home = `CORTEX_HOME`, else `HOME`). `connect` writes the global one (`--project` the folder one, which then replaces the global one while you work in that folder). The draft ontology is `<config dir>/ontology/<name>.draft.json`.

| Field | Effect |
|---|---|
| `sources.<name>.source` | `{type:"sqlite", path}` or `{type:"stdb", database, host?, tables?}`. Two more types exist but are not for ordinary use: `fixture` (below) and `multi` (below) |
| `sources.<name>.ontology` | path of the definitions file (relative paths are relative to the config file) |
| `sources.<name>.reviewed` | `false` = unapproved draft (every answer says so); `true` after `approve`; absent = hand-written, no review state |
| `sources.<name>.root` | a SQLite file's folder: a question asked from inside it prefers this source |
| `sources.<name>.now` | pin "today" for time phrases (tests) |
| `default` | the source used when none is named and none covers the folder (the first connected one) |
| `planner` | `{type:"rules"}` (default, deterministic) or `{type:"model", baseUrl, model, apiKeyEnv}`: see the worked example below |
| `auditFile` | optional file; every question and the statements it ran are appended |

**Planner, worked.** A top-level key of `ontology.json` (not inside a source). The planner may only add grouping, ordering and a limit to a question the rules already resolved (it may never invent filters, dimensions or values); it sees the resolved definitions, never rows, and may not change the metric, the filters or the time range (if it tries, or fails, or takes over 30 s, the rules' plan is used and the answer is still given):

```json
{
  "planner": { "type": "model", "baseUrl": "http://localhost:11434/v1", "model": "llama3.1:8b", "apiKeyEnv": "MY_PLANNER_KEY" },
  "sources": { "orders": { "source": { "type": "sqlite", "path": "/data/orders.db" }, "ontology": "ontology/orders.draft.json", "reviewed": true } },
  "default": "orders"
}
```

`baseUrl` is the part before `/chat/completions` (so `/v1` is included for servers that serve `/v1/chat/completions`); `apiKeyEnv` is the NAME of an environment variable, read when a question runs and sent as a Bearer token; leave it out (or leave the variable unset) for a server without a key.

**`fixture` is test-only.** It is the built-in synthetic plant data the package's own tests use. Never use it for real work and never offer it: the harness always sets `ONTOLOGY_NO_DEMO=1`, which only removes the IMPLICIT demo (no config file at all = zero sources); an explicit `{ "type": "fixture" }` entry in a config would still open it.

**`multi` is advanced (hand-written config, no `connect` for it).** `{ "type": "multi", "parts": [ {sqlite…}, {stdb…} ] }` presents several databases as one: each table belongs to exactly one part (the same table name in two parts is an error), and joins between parts happen in code like any other join. It has no drafted ontology: write `"ontology"` yourself, or generate a first draft with `nexus-ontology introspect --source <name> --out <file>` and review it. `sources` shows it as `N parts`. See the package README, section "Multi source (several databases in one question)", for more.

**Which source answers (a question never spans sources).** A question is answered against ONE source: the one named (`--source`, tool argument `source`), else the source whose `root` folder contains the current directory (nearest first), else the config's `default`, else — when no default is set (a hand-written config; `connect` always sets one) — the FIRST source in the file, and `sources` says `(the first source; no default is set)`. To combine databases in one question use `multi`; otherwise ask each source separately with `--source`.

**Config precedence differs between the two optional packages.** The ontology uses the FIRST file that exists (`ONTOLOGY_CONFIG`, the folder's `.cortex/ontology.json`, the home one) and does not merge: a folder-level file hides every source in the home file while you work there. The librarian does the opposite: it MERGES `corpora.json` files by `id` (home, then the folder's, then `LIBRARIAN_CONFIG`; a later entry with the same id replaces the earlier one, different ids all stay). `sources` names the file the ontology read.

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
| `trust: draft` on a figure | a definition it used was never reviewed (the names are in `draftDefinitions`): say so; the user reviews it (`cortex ontology approve`, or `certify` one definition) |
| `data_propose` says it is already waiting / rejected | do not raise it again; tell the user the proposal id and the `review` command |
| `learn` / `replay` say no questions are recorded | nothing has been asked since 0.2.0, or `ONTOLOGY_NO_AUDIT=1` is set |
| a data question was answered from documents | the data side said `unanswerable`; use `cortex data` to see its reason, `cortex ask --library` for documents only |

## 9. Do not

- Do not ask the user to paste a password, token or connection string anywhere; none is accepted or stored.
- Do not connect without the user's yes, and never without `dry_run: true` first; do not approve a draft the user has not looked at.
- Do not present a figure without its query/explain lines and its `sources`, and never present an `unreviewed`, `partial` or `trust: draft` figure as final.
- Do not claim a proposal has changed anything, do not try to certify, accept or reject one, and do not edit the ontology or proposals files by hand to get the same effect; the user does that with `cortex ontology certify` / `review`.
- Do not propose a guess: propose only a change you can justify from the user's own words and the definitions (`data_describe`), and say what you could not verify.
- Do not hand-edit an approved draft's `draftedBy`; do not delete the `.bak` file a re-draft kept until you have compared it with the new draft.
- Do not guess a metric when the result is `ambiguous`, and do not work around `refused` (a write request is refused by design).
- Do not edit the database or its folder; do not point `--project` at a folder the user did not name.
- Do not answer a question about the user's figures from memory or from the demo data when `data_query` is available.
