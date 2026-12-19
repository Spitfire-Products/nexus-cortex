# @nexus-cortex/librarian — cited answers over a corpus (SPEC, 2026-12-06)

Operator direction 12-06: an optional package, installed like `@nexus-cortex/browser` / `@nexus-cortex/desktop`, that gives the agent AND the user a cited
semantic answer over a corpus — first the nexus-cortex library docs themselves (the way a company points an Inkeep-style docs bot at its documentation),
then any user-specified corpus: e.g. install on a company server, point it at their SOP database, put a search box in front of it on the intranet.
Name: **`@nexus-cortex/librarian`** (binary `nexus-librarian`, user verb `/ask`, `cortex ask`). License: **AGPL-3.0-only OR LicenseRef-Spitfire-Commercial**,
same as browser/desktop (the commercial licence covers per-customer installs). It is a SEPARATE package/repo (`nexus-cortex-librarian`): excluded from
the main export (`deploy-nexus-cortex.sh` --exclude), ignored by changesets, released like desktop (a private release channel + npm).

## Surfaces (one core, thin faces — the TUIs hold no logic)
1. **MCP server** (stdio; the `nexus-librarian-mcp` command. Since 0.8.0 `nexus-librarian serve` is the separate HTTP endpoint, see the package README "Serve it over HTTP"): tools `corpus_list`, `corpus_search {query, corpus?, k?}`, `corpus_answer {query, corpus?, k?}`.
   MCP first: the harness already injects MCP tools (`serverName__tool`), so no registry/dispatch/inclusion work (skill `cortex-tool-development`)
   and any other MCP host (Claude Code) can use it. A native harness tool is a later decision.
2. **CLI**: `nexus-librarian list | index [corpus] | search <q> | ask <q> | eval <cases.tsv> | serve`. `cortex ask <q>` and the TUI `/ask <q>` are thin wrappers
   that call the package (lazy import, like `cortex desktop`), printing the answer + numbered sources.
3. **HTTP** (phase 4): `GET /v1/search?q=&k=&corpus=&answer=1` with a response shaped like the SPA's `/corpus/v2/search` (`results[]`, `answer{text,sources}`),
   bearer keys per corpus, plus a small static search-box widget for an intranet page. Lets the SPA LIB window and an on-prem install speak one contract.

## Corpora (config, no code)
`~/.cortex/corpora.json` (user) and `<project>/.cortex/corpora.json` (project, wins by id), or `$LIBRARIAN_CONFIG`:
```json
{ "corpora": [ { "id": "shop-sops", "title": "Shop SOPs", "paths": ["/srv/sops"], "extensions": [".md", ".txt", ".html"], "exclude": ["archive"] } ],
  "answer": { "provider": "extractive" | "openai-compatible", "baseUrl": "http://localhost:11434/v1", "model": "llama3.1:8b", "apiKeyEnv": "OPENAI_API_KEY" } }
```
Built-in corpus `cortex-docs` (later): the public docs/user guide snapshot bundled in the package (public text only; leak gate like the scaffold).

## Pipeline
- **Chunk**: heading-aware (a section is a chunk; long sections split on paragraphs, ≤ ~1200 chars); each chunk keeps file, heading path, line range.
- **Index**: incremental by (mtime,size); store `~/.cortex/librarian/<id>/index.json`; nothing leaves the machine.
- **Retrieve**: BM25 (pure TS, no native deps, works everywhere) + optional semantic leg through `sgrep` when `~/.cortex/bin/sgrep` exists (the harness already installs it;
  static embeddings, no model server), fused by reciprocal-rank fusion. Reranker and bigger embedding models are options, not defaults.
- **Answer**: `extractive` (default, no model, no network): the best sentences of the top passages with `[n]` citations. `openai-compatible`: any /chat/completions endpoint —
  Ollama, vLLM, llama.cpp server, or a hosted provider — given only the numbered passages and told to cite only them; on any failure it falls back to extractive.
  We support a user-hosted small model by endpoint; we do not bundle one. (Harness model registry as a provider = later, keeps the package independent of core.)
- **Graph** (phase 4): entity/relation extraction into `graph.json`, `corpus_entity` tool; the SPA's LIB window already renders the contract.

## Measurement (skill `harness-lever-development`)
`nexus-librarian eval cases.tsv` — query<TAB>expected file basenames (or `-` for "should surface nothing"): target-in-top-K, negatives that fire, precision. Same method as
the team's recall tuning script (labelled prompts, never tail precision). A retrieval change ships only with its eval numbers.

## Privacy / security
Local-only by default, no telemetry. HTTP binds 127.0.0.1 unless told otherwise and requires a key; corpus paths are read-only; answers cite files, never invent them
(sources are always the retrieved chunks).

## Phases
1. This spec. 2. Prototype (local, unpublished): config, chunk, BM25, incremental index, sgrep fusion, extractive + openai-compatible answer, MCP stdio server, CLI, eval, tests.
3. `cortex ask` + TUI `/ask` wrappers; built-in `cortex-docs` corpus; PDF/docx extractors (optional deps). 4. HTTP + widget + keys; entity graph. 5. Release (operator go).

## Open
Hosted-contract parity with LIB v2 (shape only); whether the harness gets a native `CorpusSearch` tool; local model recommendation list; PDF extraction library choice (licence check).
