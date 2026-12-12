---
name: librarian
description: How to drive the optional librarian package — cited answers over the user's own document folders (SOPs, notes, project docs, the nexus-cortex manual). Install, switch it on for the agent, the SCOPE model (a library is searched only from inside its folder unless told otherwise), every command and agent tool with its output shape, configuring it end to end (files, precedence, fields, formats, limits), a team recipe, troubleshooting and what not to do. Load before setting up or querying a document library, before answering "what do our documents say about X", and when a library "does not answer".
triggers:
  - library
  - librarian
  - document library
  - ask the library
  - corpus
  - corpus_answer
  - corpus_search
  - SOP
  - search my documents
  - set up a library
---

# The librarian (`@nexus-cortex/librarian`)

It answers questions from the user's own document folders (Markdown, text, reStructuredText, AsciiDoc, HTML) with numbered citations (file › heading : lines). It runs on the user's machine, needs no model
(the answer is the best sentences of the best passages), and changes nothing in the user's folders. It is a separate, optional package (AGPL-3.0-only or commercial licence).
It has two faces: the user's commands (`cortex ask`, `/ask`, `cortex librarian …`) and the agent's tools (`corpus_*`).

## 1. Install and switch on

| Goal | Command | Notes |
|---|---|---|
| install | `cortex librarian install` | installs `@nexus-cortex/librarian` beside nexus-cortex; check with `cortex librarian status` |
| user questions | nothing to switch on | `cortex ask "…"` and `/ask …` work as soon as the package is installed |
| agent tools | `cortex librarian enable` | writes `NEXUS_LIBRARIAN=on` to `~/.cortex/.env` |
| agent tools + automatic project library | `cortex librarian enable --auto` | `NEXUS_LIBRARIAN=auto`: terminal sessions build a library for a folder with 3+ documents, in the background |
| off | `cortex librarian disable` | clears the switch |

**A session that is already running does not get the tools: after `enable`, restart `cortex` (or start a new session).** A new or resumed session is told at its start that the tools exist and when to use each.
`cortex librarian status` shows: on/off and why, the package and the program (`nexus-librarian` on PATH), and every registered library.

## 2. The one thing that surprises people: scope

A library added with `add` remembers its folder (its `root`). **A question searches by default only the libraries whose folder contains the directory you are working in**, plus libraries added with
`--everywhere`, plus hand-written entries that have no folder. From anywhere else the library is silently skipped — unless you know the flags. Every answer therefore ends with two lines:

```
Searched: notes.
Not searched from here (out of scope): handbook. Include them with --all, or name one with --corpus <id>; to search one from every directory: nexus-librarian scope <id> --everywhere.
```

Ways to reach a library from elsewhere: `--all` (every library, one question), `--corpus <id>` (one library, one question), `add --everywhere` / `scope <id> --everywhere` (permanently). In the agent tools: `all: true`, `corpus: "<id>"`, `corpus_scope`.
With none of the user's libraries in scope only the built-in nexus-cortex manual (`cortex-docs`) answers. When the passages found are weak and an unsearched library matches the question clearly better, a line says
`A better match for this question may be in <id> (<file>): ask it with --corpus <id>.`

## 3. User commands (all verified; `nexus-librarian` is the same program; `--help` lists everything, `--version` prints the version)

| Command | What it does |
|---|---|
| `cortex librarian add <folder> [--dry-run]` | register + index a folder. ALWAYS preview with `--dry-run` first |
| `… add <folder> --everywhere --id sops --title "Company SOPs"` | searched from every directory |
| `cortex librarian scope` | what a question from HERE searches, and what it does not |
| `cortex librarian scope <id> --everywhere` / `--local` | change an existing library's reach, no remove + add |
| `cortex librarian status` (alias `list`) | every library: root, in scope here, everywhere, files, passages, last indexed, file types left out |
| `cortex librarian refresh [id]` | re-check files (a question already does this; refresh also re-applies the size limit) |
| `cortex librarian remove <id> [--delete-index]` | forget a library; the user's documents are never touched |
| `cortex ask "<question>"` | cited answer; `--all`, `--corpus <id>`, `--search` (passages only), `-k N`, `--json`, `--library` (skip the data side) |
| `nexus-librarian doctor [--all] [--corpus id]` | is search-by-meaning answering? lists EVERY registered library; exit 1 = word matching only |

`add` output (dry run shown), the lines to read:

```
Preview (nothing written): /work/handbook would become corpus "handbook"
  1 files, 2 passages, 1 KB   (types .md .mdx .txt .rst .adoc .html .htm)
  skipped: 0 ignored, 0 secret-looking, 0 over 2 MB
  would register in ~/.cortex/corpora.json (global)
  not indexed — unsupported type: 1 .docx, 1 .pdf; this version reads .md .mdx .txt .rst .adoc .html .htm (PDF, Word and Excel text is not extracted yet: export those to .md or .txt to include them)
  would be searched from: only from inside /work/handbook (a question asked from another directory skips it) — from /elsewhere a question still searches: cortex-docs
  from elsewhere: --everywhere at add time (or later: nexus-librarian scope handbook --everywhere), --corpus handbook for one question, or --all
```

`ask` output: the answer text with `[n]` markers, a `Sources` list (`[1] vacation.md › Vacation policy › Carry-over:3-5`), then the `Searched:` / `Not searched` lines. No match prints `No passage in <libraries> matches that question…` and exits 0 (not an error).
`status`:

```
3 libraries registered; a question from /elsewhere searches 1 of them.
  handbook     in scope here: no   everywhere: no   1 files, 2 passages, indexed 2026-12-12T07:28:56Z  (root /work/handbook)
  notes        in scope here: yes  everywhere: yes  1 files, 1 passages, indexed …  (root /work/notes)
  cortex-docs  in scope here: no   everywhere: no   not indexed yet (built on the first search)  (built-in docs)
Not searched from here: handbook. Include them with --all, name one with --corpus <id>, or make one searched from every directory: nexus-librarian scope <id> --everywhere.
```

## 4. Agent tools (server `nexus-librarian`; names are `nexus-librarian__<tool>` in the request)

| Tool | Use it when | Result shape |
|---|---|---|
| `corpus_answer {query, corpus?, all?, k?, cwd?}` | the user asks anything about THEIR documents — use it FIRST, before grepping | cited text + `Sources` + `Searched:` / `Not searched` lines |
| `corpus_search {query, corpus?, all?, k?, lexical?, cwd?}` | find which files/passages cover a topic, or read raw passages | `{ searched: [ids], notSearched: [{id, root}], note?, better?, hits: [{n, corpus, file, heading, lines, score, passage}] }` |
| `corpus_list {cwd?}` | which libraries exist, which are searched from here | array of `{id, title, paths, root?, inScope, everywhere, reach?}` — `reach` says how to include an out-of-scope one |
| `corpus_add {path, dry_run?, id?, title?, everywhere?, project?, force?}` | the user asks to set a library up | summary + `scopeNote` (two lines) + `next` |
| `corpus_scope {id, everywhere}` | change where an existing library is searched from | `{id, everywhere, changed, message}` |
| `corpus_refresh {id?}` / `corpus_remove {id, delete_index?}` | re-index / unregister | summaries |

Rules for the agent: quote the file and lines you rely on; when a search finds nothing, say which libraries were searched (it is in the result) and check `corpus_list` before concluding the documents do not cover it; relay `scopeNote` after an add.
**The setup tools ask the user for approval** (like a file write), the dry run included; always call `corpus_add` with `dry_run: true` first and show the counts. Sub-agents and headless runs get the read tools only.

## 5. Setting it up from a plain request

- *"Set up a library on ~/docs/handbook"* → `corpus_add {path, dry_run:true}` → show counts, skipped, file types left out, the scope lines → on yes `corpus_add {path}` → tell the user where it is searched from; offer `everywhere` if they want it from any folder → test with one `corpus_answer`.
- *"Make the SOPs searchable from anywhere"* → `corpus_scope {id:"sops", everywhere:true}` (or `cortex librarian scope sops --everywhere`).
- *"It does not find my document"* → `corpus_list` (is the library in scope? the right id?) → `corpus_search … all:true` → `nexus-librarian status` (is the file type indexed at all? files count) → `refresh`.
- *"Forget that library"* → `corpus_remove {id}` (ask first).

## 6. Configuring it end to end

**Files.** `~/.cortex/corpora.json` (home = `CORTEX_HOME`, else `HOME`), then `<current folder>/.cortex/corpora.json` (read only when working from that exact folder), then the file named by `LIBRARIAN_CONFIG`. Later wins by `id`; relative paths are relative to the file. `add` writes the first (or the project file with `--project`, the one case that writes inside the user's folder). The index lives under `~/.cortex/librarian/<id>/` (a readable copy of the passages).

**Fields of a library entry** (written by `add`, editable by hand; `nexus-librarian --help` and `docs/library-and-data.md` carry the same table):

| Field | Default | Effect |
|---|---|---|
| `id`, `title`, `paths` | | name for `--corpus`, display name, the folders searched |
| `root` | set by `add` | with a root the library is searched only from inside it; without one it is searched everywhere |
| `everywhere` | false | searched from every directory |
| `extensions` | `.md .mdx .txt .rst .adoc .html .htm` | file types read |
| `exclude` | the built-in skips | names / paths / `*` `?` patterns left out |
| `semantic` | on | `false` = never use sgrep for this library |
| `stem` / `minMass` | `true` / `0.35` with a root, else `false` / `0.5` | word-ending folding; share of the question's weight a passage must cover |
| top level `builtin` | true | `false` drops the built-in manual |
| top level `answer` | extractive | `{provider:"openai-compatible", baseUrl, model, apiKeyEnv}` lets a model write the answer (the key is read from the NAMED variable, never stored) |
| top level `storeDir` | `~/.cortex/librarian` | where indexes live |

**Formats.** A folder with none of these types (only PDFs / Word / Excel) is never a silent "0 files": the dry run prints `NOTHING TO INDEX` plus the unsupported types and exits 3, a real `add` is refused (exit 3) and registers nothing unless `--force`. Office lock files (`~$…`) are skipped silently. Read: `.md .mdx .txt .rst .adoc .html .htm` (HTML tags stripped). **PDF, Word (.doc/.docx), Excel and every other type are NOT extracted in 0.1.x** — `add`, `refresh` and `status` count them by extension ("not indexed …"); tell the user to export them to `.md`/`.txt`. Skipped always: dot-folders, `node_modules`, `dist`, `build`, git-ignored files, symlinks, files over 2 MB, secret-looking names (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`, `secrets*` …; name only: a password inside an ordinarily named file is indexed).
**Refused folders:** the filesystem root, the home folder itself, `~/.ssh ~/.gnupg ~/.aws ~/.kube ~/.docker ~/.azure ~/.password-store ~/.config/gcloud ~/.cortex`, system folders (`/etc /usr/bin /var/lib …` and bare `/usr /var /opt /tmp /mnt /srv /home`). Pick a folder inside the home.
**Sizing.** 5,000 files, 200 MB of text, 2 MB per file, 40 directory levels; over it `add` stops (exit 3) unless `--force`. Every question re-checks the folder (changed files only are re-read), so there is no routine refresh.
**Search.** Words (BM25) always; plus meaning when the `sgrep` program is installed (`cortex tools status`, `cortex tools install`; `SGREP` names a path); a meaning search slower than 8 s (`LIBRARIAN_SGREP_TIMEOUT_MS`) is dropped for that question. `nexus-librarian doctor` says which libraries use words only. Agent searches run in a worker thread (`LIBRARIAN_NO_WORKER=1` turns that off; `LIBRARIAN_WORKER_TIMEOUT_MS`, default 30000).
**Switches.** `NEXUS_LIBRARIAN=on|auto` (agent tools), `LIBRARIAN_READONLY=1` (no tool or command may change anything; set for sub-agents), `LIBRARIAN_CONFIG`, `CORTEX_HOME`.

**Effective state, in order:** `cortex librarian status` (what exists, what is searched here) → `cortex librarian scope` (the sentence for this folder) → `nexus-librarian doctor` (is meaning search working; prints the config files it read) → `nexus-librarian status --json` / `ask --json` (machine-readable: `searched`, `notSearched`, `better`).

## 7. A team recipe

1. One shared folder of procedures: `cortex librarian add /srv/sops --everywhere --id sops --title "Company SOPs" --dry-run`, then without `--dry-run`. Everyone's `cortex ask` finds it from any directory.
2. Project documents stay folder-scoped: `cortex librarian add ./docs` from inside the project; they answer only there.
3. Give the agent the tools: `cortex librarian enable`, restart. Sub-agents and scheduled runs are read-only automatically.
4. After a big reorganisation: `cortex librarian refresh`, then `nexus-librarian doctor --all`.
5. Check coverage once: `cortex librarian status` — the "not indexed (file types …)" line shows what PDFs and Word files were left out.

## 8. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "The librarian package is not installed." | `cortex librarian install`; then `cortex librarian status` (package beside nexus-cortex = agent tools; program on PATH = `/ask`) |
| a library you added is never cited | it is out of scope here: read the `Not searched from here` line; `--all`, `--corpus <id>`, or `scope <id> --everywhere` |
| `No passage in <libs> matches` | rephrase with the document's words; check `Searched:` names the right library; `nexus-librarian doctor` |
| answers include unrelated manuals | a hand-written library with no root is searched from every directory (`scope` marks it); or a better library was not searched — read the `A better match` line |
| tools missing in the session | `enable` was run after the session started: restart `cortex` |
| `Refusing <folder>` / `over the limit` | see refused folders / sizing above; pick a sub-folder |
| "read-only here (LIBRARIAN_READONLY is set)" | sub-agent or headless run: run it from your own terminal |
| semantic search degraded | `cortex tools install` (incremental sgrep), or `"semantic": false` on that library |

## 9. Do not

- Do not claim a PDF or Word file is searchable: it is not indexed in 0.1.x (look at `status` for the count).
- Do not add the home folder, `~`, `/`, or a system folder; do not use `--force` without the user's agreement; do not call `corpus_add` without `dry_run: true` first.
- Do not edit `~/.cortex/librarian/*/index.json`; do not hand-write `root`/`addedAt` — use `add` / `scope`.
- Do not answer a question about the user's documents from memory when `corpus_answer` is available; do not conclude "the documents do not say" before checking `corpus_list` and `all: true`.
- Do not put secrets in a library folder expecting the name filter to protect them (it checks names, not contents).
- Do not remove or disable the approval prompts; do not delete the user's documents (`remove` never does).
