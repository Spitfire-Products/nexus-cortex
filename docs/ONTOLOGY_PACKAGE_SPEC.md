# @nexus-cortex/ontology — ask your databases in plain language (SPEC, 2026-12-06)

Operator direction 12-06: a package (sibling of `@nexus-cortex/librarian`) that points the harness at a database, builds a relational ONTOLOGY over it (the idea behind
NVIDIA's Auto-Ontology: a semantic layer between business words and tables), and answers structured questions in natural language. Worked example (a tube/steel shop):
*"what was the total cost of 4130 waste over 2" diameter and below 4" diameter tubes processed in the last quarter?"* → one number (or a small table), the exact query that
produced it, and the definitions it relied on. Same licence/packaging as librarian and desktop: AGPL-3.0-only OR commercial, separate package + repo, excluded from the main export.

## Why a semantic layer, not "LLM writes SQL against the raw schema"
Raw-schema text-to-SQL fails where business words do not match column names: "waste" (a status? a ledger row type? a cost category?), "4130" (a value in a material column, spelled
`4130`, `AISI 4130`, `4130 CrMo`), "over 2 inch and below 4" (a numeric column with units, maybe stored in mm, boundaries inclusive?), "processed" (a step in a routing table), "last quarter"
(calendar or fiscal?), "total cost" (material only? burdened? allocated?). The ontology makes each of those an explicit, reviewable definition, so the same question gives the same
answer every time and a wrong answer can be traced to a wrong definition and fixed once.

## The ontology (a file a human can read and edit — `ontology.yaml` per database)
- **entities** (tube, heat/lot, operation, scrap_record, customer…) bound to tables/views, with primary keys and join paths (declared + introspected foreign keys);
- **dimensions** (material grade, diameter, wall, status, date) with units, allowed values and synonyms (`4130 = AISI 4130 = 4130 CrMo`), and value-linking sources (distinct values sampled from the column);
- **measures/metrics** with one definition each: `waste_cost = SUM(scrap.qty_lb * cost.per_lb)` + filters (`scrap.reason IN (...)`), unit, and which table grain it lives at;
- **time**: calendar + fiscal definitions, "last quarter" resolved by code, never by the model;
- **governance**: tables/columns excluded (PII, credentials), row-level scope, owner, description. Auto-draft by introspection + model suggestions; an admin REVIEWS and commits it.

## Query path (every step is code except the two model calls)
1. **Resolve**: split the question into mentions; link them to entities/dimensions/metrics/values (the librarian's retrieval engine over the ontology's own descriptions + synonyms + sampled values). Ambiguity is
   a result, not a guess: "waste" matching two definitions returns both with a one-line question, and the answer can carry the chosen interpretation.
2. **Plan**: the model receives ONLY the resolved semantic objects (their definitions, join paths, units) and writes a query against the SEMANTIC layer; it never sees raw sample rows beyond the linked values.
3. **Compile + validate**: semantic query → SQL by code; parse it (SELECT only, allow-listed tables/columns, no functions off a list, parameterised literals), run `EXPLAIN`, enforce row limit + statement timeout, run on a READ-ONLY role/replica.
4. **Answer**: a structured result (columns, rows, units), the SQL, the definitions used with their ids, the interpretation of "last quarter" as dates, and a one-sentence natural-language summary. Nothing is returned that the query did not produce.

## Surfaces
MCP tools `data_describe`, `data_query {question, source?}`, `data_sql {semantic_query}`; CLI `nexus-ontology init|introspect|draft|validate|ask|eval`; `/data <question>` in the TUI and `/ask` routing (a question
that resolves to a configured data source goes to ontology, otherwise to the librarian); later an HTTP endpoint + widget for an intranet page (same pattern as librarian).

## Databases
SQLite (prototype, tests), PostgreSQL, MySQL/MariaDB, SQL Server (ODBC); adapters behind one interface (introspect, sample, explain, execute). Credentials only via env/secret refs, never in the ontology file.

## Measurement (skill `harness-lever-development`)
`nexus-ontology eval golden.yaml`: question → gold SQL/result; EXECUTION accuracy (result sets equal), not SQL string match; plus ambiguity-handling cases (must ask, not guess) and refusal cases (write attempts,
excluded columns). The sample question is the first golden case. A synthetic manufacturing database (tubes, heats, operations, scrap ledger, costs, fiscal calendar) is the test fixture: NEVER real customer data in the repo.

## Safety
Read-only role mandatory (the package refuses a connection that can write); SQL allow-list parser; no DDL/DML ever; statement timeout; row cap; audit log of every question → SQL → rowcount; excluded columns never selected or sampled;
the model never receives credentials or unlinked rows. On-prem by default; the answer model is the user's choice (same provider interface as librarian, local models supported).

## Relation to librarian
Same corpora/config conventions, same retrieval engine, same eval method, same MCP/CLI/TUI surfaces. A DATABASE is a corpus type whose "documents" are the ontology's entities, metrics, synonyms and value samples — so
"where is X?" (docs) and "how much X?" (data) share one `/ask` entry point.

## Phases
1. Spec (this). 2. Prototype on a synthetic SQLite fixture: ontology loader, introspection, value linking, semantic→SQL compiler, validator, mock-model tests + one live run (synthetic data only). 3. PostgreSQL adapter,
draft-from-schema command, ambiguity UX, eval harness. 4. `/data` + `/ask` routing, MCP tools, HTTP/widget. 5. Release (operator go).

## Open
Fiscal-calendar and unit-conversion conventions per customer; how much of the draft can be automated before human review; whether a native harness tool beats MCP; licence check of any SQL-parser dependency.

## 0.2.0 additions (trust, proposals, lineage)
Three ideas common to governed semantic layers (certified vs learned definitions with an authority order; agents only DRAFT changes and a person publishes; answers cite what they were derived from), built deterministically:
per-definition **trust** (`certified` > `reviewed` > `draft`, the lowest level reported on every answer, the more trusted definition wins a tie), **proposals with human review** (`data_propose` writes a line, `nexus-ontology review` applies it; `learn` mines the audit file for proposals), and **lineage**
(`revision` + content hash on the ontology, `sources` on every answer, an audit line per question, `replay`). MCP tools `data_propose` / `data_proposals`; certifying and accepting are CLI-only. Details: packages/ontology/README.md; agent guidance: .cortex/skills/ontology/SKILL.md; user guide: docs/library-and-data.md.
