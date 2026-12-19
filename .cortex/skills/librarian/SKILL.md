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

It answers questions from the user's own document folders (Markdown, text, reStructuredText, AsciiDoc, HTML, Word, Excel, CSV, and PDF files with a text layer) with numbered citations (file › heading : lines). It runs on the user's machine, needs no model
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

**A session that is already running does not get the tools: after `enable`, restart `cortex` (or start a new session).** A new or resumed session is told at its start that the tools exist and when to use each —
that note goes into the AGENT's context, it is not printed on the terminal, so a restarted screen showing nothing does not mean it failed. A person checks with `cortex librarian status`, which shows: on/off and why, the package and the program (`nexus-librarian` on PATH), and every registered library.

## 2. The one thing that surprises people: scope

A library added with `add` remembers its folder (its `root`). **A question searches by default only the libraries whose folder contains the directory you are working in**, plus libraries added with
`--everywhere`, plus hand-written entries that have no folder. From anywhere else the library is silently skipped — unless you know the flags. Every answer therefore ends with two lines:

```
Searched: notes.
Not searched from here (out of scope): handbook. Include them with --all, or name one with --corpus <id>; to search one from every directory: nexus-librarian scope <id> --everywhere.
```

Ways to reach a library from elsewhere: `--all` (every registered library, one question — since 0.1.2 that includes the built-in manual), `--corpus <id>` (one library, one question), `add --everywhere` / `scope <id> --everywhere` (permanently). In the agent tools: `all: true`, `corpus: "<id>"`, `corpus_scope`.
With none of the user's libraries in scope only the built-in nexus-cortex manual (`cortex-docs`) answers. With one in scope the manual is NOT searched, but it is no longer invisible: the `Not searched` line lists it marked `(built-in)`, and when the passages found are weak and an unsearched library
(the manual included) matches the question clearly better, a line says `A better match for this question may be in <id> (<file>): ask it with --corpus <id>.` When the manual matches the question as strongly as what was searched (for example "how do I add a hook?" answered from a user's equipment manual),
the line is `The built-in nexus-cortex docs also match this question (<file>): ask them with --corpus cortex-docs.` These lines never change the answer; they say where else to look. A scope change (`scope <id> --everywhere|--local`, `corpus_scope`) takes effect on the next question: no restart, because the tools and the commands re-read the registry every time.

## 3. User commands (all verified; `nexus-librarian` is the same program; `--help` lists everything, `--version` prints the version)

| Command | What it does |
|---|---|
| `cortex librarian add <folder> [--dry-run]` | register + index a folder. ALWAYS preview with `--dry-run` first |
| `… add <folder> --everywhere --id sops --title "Company SOPs"` | searched from every directory |
| `cortex librarian scope` | what a question from HERE searches, and what it does not |
| `cortex librarian scope <id> --everywhere` / `--local` | change an existing library's reach, no remove + add |
| `cortex librarian status` (alias `list`) | every library: root, in scope here, everywhere, files, passages, last indexed, file types left out. `nexus-librarian status --json` is the same as JSON (`libraries[]`, `registered`, `searchedHere`) |
| `cortex librarian documents [<id>] [--meta key=value] [--sort field] [--csv\|--json]` | one row per document of a library (id, title, revision, dates; librarian 0.5+, needs a `metadata` block for those columns); passed through to `nexus-librarian documents` |
| `cortex librarian refresh [id]` | re-check files (a question already does this; refresh also re-applies the size limit) |
| `cortex librarian remove <id> [--delete-index]` | forget a library; the user's documents are never touched |
| `cortex ask "<question>"` | cited answer; `--all`, `--corpus <id>`, `--search` (passages only), `-k N`, `--json`, `--library` (skip the data side). `--json` prints ONE object: `ask` → `{answer:{text,mode,sources,note?}, sources, hits, searched, notSearched, better?}`; `--search` → `{hits, searched, notSearched, better?}` (0.1.2; before it printed plain text through `cortex`, and a bare array of hits through `nexus-librarian search`) |
| `nexus-librarian doctor [--all] [--corpus id]` | is search-by-meaning answering? lists EVERY registered library; exit 1 = word matching only |

**`add` with something that already exists never overwrites it.** The same folder again → refused: `<folder> is already set up as "<id>". Use refresh to re-index it, or remove it first.` An `--id` that is taken → refused: `The id "<id>" is already used by another corpus; choose another id.` (the built-in id `cortex-docs` is never handed out). Without `--id` a taken name gets a number: `handbook`, `handbook-2`. Both refusals exit 3 and write nothing.

`add` output (dry run shown), the lines to read:

```
Preview (nothing written): /work/handbook would become corpus "handbook"
  1 files, 2 passages, 1 KB   (types .md .mdx .txt .rst .adoc .html .htm .docx .xlsx .pdf .csv .tsv)
  skipped: 0 ignored, 0 secret-looking, 0 over 2 MB
  would register in ~/.cortex/corpora.json (global)
  not indexed — unsupported type: 1 .doc, 1 .pptx; this version reads .md .mdx .txt .rst .adoc .html .htm .docx .xlsx .pdf .csv .tsv (legacy Office, PowerPoint and OpenDocument files are not read: save them as .docx, .xlsx or .pdf)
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

**Files.** `~/.cortex/corpora.json` (home = `CORTEX_HOME`, else `HOME`), then `<current folder>/.cortex/corpora.json` (read only when working from that exact folder), then the file named by `LIBRARIAN_CONFIG`. Later wins by `id`; relative paths are relative to the file. `add` writes the first (or the project file with `--project`, the one case that writes inside the user's folder). The index lives under `~/.cortex/librarian/<id>/` (a readable copy of the passages). **Deleting that folder is safe**: it is a cache, rebuilt from the user's documents on the next question (verified: the folder reappears and the same passages come back); only the time to re-read the files is lost. Do not hand-edit it.

**Fields of a library entry** (written by `add`, editable by hand; `nexus-librarian --help` and `docs/library-and-data.md` carry the same table):

| Field | Default | Effect |
|---|---|---|
| `id`, `title`, `paths` | | name for `--corpus`, display name, the folders searched |
| `root` | set by `add` | with a root the library is searched only from inside it; without one it is searched everywhere |
| `everywhere` | false | searched from every directory |
| `extensions` | `.md .mdx .txt .rst .adoc .html .htm` | file types read |
| `exclude` | the built-in skips | names / paths / `*` `?` patterns left out |
| `semantic` | on | `false` = never use sgrep for this library |
| `stem` | `true` with a root (made by `add`), else `false` | folds word endings ("signs", "signing" find "sign"); on for libraries `add` made, off for hand-written entries unless you set it |
| `minMass` | `0.35` with a root, else `0.5` | the share (0 to 1) of the question's rare-word weight a passage's words must cover to be returned at all. Lower = more passages, more noise; higher = fewer, stricter |
| top level `builtin` | true | `false` drops the built-in manual |
| top level `answer` | extractive | a model writes the answer instead of the best sentences: see the worked example below |
| top level `storeDir` | `~/.cortex/librarian` | where indexes live |

**Worked example: raise `minMass` to cut noise.** Two passages, "Crane inspection: the overhead crane is inspected every shift … hook latch" and "Fire equipment: fire extinguishers get a daily inspection". The question `daily crane hook inspection` covers 0.71 of the first and 0.43 of the second (the `cover` of each hit in `search --json`). With the default `0.35` both come back; the second is noise. Edit the library's entry in `corpora.json`:

```json
{ "corpora": [ { "id": "mm", "title": "Plant notes", "paths": ["/work/mm"], "root": "/work/mm", "minMass": 0.5 } ] }
```

`0.5` drops the second passage (measured: both at 0.35; only the crane passage at 0.5, 0.6 and 0.7; none at 0.8, where even the right passage is cut). Raise it in steps of 0.1 and watch `search --json`; if a question that used to work now answers `No passage`, you went too far. Run `nexus-librarian eval <cases.tsv>` to measure a set of questions at once.

**Worked example: a model writes the answer.** The `answer` block sits at the TOP LEVEL of any configuration file (next to `corpora`, not inside a library). The package calls `<baseUrl>/chat/completions`, so `baseUrl` must end where that path starts: for an OpenAI-compatible server that serves `/v1/chat/completions` (Ollama, vLLM, llama.cpp, hosted ones) it includes `/v1`:

```json
{
  "answer": { "provider": "openai-compatible", "baseUrl": "http://localhost:11434/v1", "model": "llama3.1:8b", "apiKeyEnv": "MY_ANSWER_KEY" },
  "corpora": [ { "id": "sops", "paths": ["/srv/sops"] } ]
}
```

`provider`, `baseUrl` and `model` must all be present, else the answer stays extractive (no message). `apiKeyEnv` is the NAME of an environment variable, never the key: it is read when a question runs and sent as `Authorization: Bearer …`. If `apiKeyEnv` is left out, or names a variable that is not set, no Authorization header is sent (right for a local server; a hosted one answers 401). The model sees only the numbered passages (at most `maxContextChars`, default 9000) and is told to cite `[n]`. Any failure (unreachable, HTTP error, empty reply, 60 s timeout) falls back to the extracted sentences with a `(note)` line saying why; it never fails the question. Answers made this way come back with `answer.mode: "model"`.

**Formats.** A folder with none of the readable types is never a silent "0 files": the dry run prints `NOTHING TO INDEX` plus the unsupported types and exits 3, a real `add` is refused (exit 3) and registers nothing unless `--force`. Office lock files (`~$…`) are skipped silently. Read: text, Markdown, reStructuredText, AsciiDoc and HTML (tags stripped), Word (`.docx`), Excel (`.xlsx`), CSV / TSV, and PDF files that carry a text layer. Word, Excel, CSV and PDF files are read once, at `add` / `refresh` / `nexus-librarian index <id>`, never during a question; if files are new or changed and not read yet, the answer says how many and names that command. Citations name the place in the original (`Quality Manual.pdf, p.7`, `Work Instruction 14.docx › 4 Calibration › 4.2 Gauges`, `Parts List.xlsx › Parts!A12:F18`). Reading a PDF needs Node.js 22 or newer. **No OCR:** a scanned page or handwriting has no text layer, is not indexed, and `status` / `doctor` count it as unindexed and say coverage is not complete — tell the user, do not claim the library says nothing about it. Old binary Office files (`.doc`, `.xls`, `.ppt`), `.pptx` and OpenDocument files are not read: they are listed under "not indexed"; have the user save them as `.docx`, `.xlsx` or `.pdf`. A library registered earlier keeps its own type list: add `.docx .xlsx .pdf .csv` to its `extensions`, then run `nexus-librarian index <id>`. Optional: Word page numbers from a PDF copy (needs LibreOffice) and per-document metadata for `documents`; both are set in `corpora.json` (see the package README). Skipped always: dot-folders, `node_modules`, `dist`, `build`, git-ignored files, symlinks, files over 2 MB, secret-looking names (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`, `secrets*` …; name only: a password inside an ordinarily named file is indexed).
**Refused folders:** the filesystem root, the home folder itself, `~/.ssh ~/.gnupg ~/.aws ~/.kube ~/.docker ~/.azure ~/.password-store ~/.config/gcloud ~/.cortex` (the first are credentials and keys; `~/.cortex` is the harness's own data — the registry `corpora.json` lives there, and so do the secrets vault, the sessions and the librarian's own indexes, so a library over it would index its own state and the harness's secrets), system folders (`/etc /usr/bin /var/lib …` and bare `/usr /var /opt /tmp /mnt /srv /home`). Pick a folder inside the home.
**Sizing.** 5,000 files, 200 MB of text, 2 MB per file, 40 directory levels; over it `add` stops (exit 3) unless `--force`. Every question re-checks the folder (changed files only are re-read), so there is no routine refresh.
**Search.** Words (BM25) always; plus meaning when the `sgrep` program is installed (`cortex tools status`, `cortex tools install`; `SGREP` names a path); a meaning search slower than 8 s (`LIBRARIAN_SGREP_TIMEOUT_MS`) is dropped for that question. `nexus-librarian doctor` says which libraries use words only. Agent searches run in a worker thread (`LIBRARIAN_NO_WORKER=1` turns that off; `LIBRARIAN_WORKER_TIMEOUT_MS`, default 30000).
**Switches.** `NEXUS_LIBRARIAN=on|auto` (agent tools), `LIBRARIAN_READONLY=1` (no tool or command may change anything; set for sub-agents), `LIBRARIAN_CONFIG`, `CORTEX_HOME`.

**Effective state, in order:** `cortex librarian status` (what exists, what is searched here) → `cortex librarian scope` (the sentence for this folder) → `nexus-librarian doctor` (is meaning search working; prints the config files it read, each real file once) → `nexus-librarian status --json` / `ask --json` / `search --json` (machine-readable: `searched`, `notSearched` — the built-in manual appears there with `builtin: true` — and `better`).

**Config precedence differs between the two optional packages.** The librarian MERGES its files: home, then the folder's, then `LIBRARIAN_CONFIG`, and a later file replaces an earlier entry with the same `id` (entries with different ids from every file are all kept). The ontology (`ontology.json`) does NOT merge: it uses the FIRST file that exists, in the order `ONTOLOGY_CONFIG`, the folder's, the home one — so a folder-level `ontology.json` hides every source in the home file while you work there. Check each with its own `doctor` / `sources` output, which names the file read.

**A second library next to one that exists.** You already have `handbook` for `~/work/handbook`, and want vendor notes searched together with it when you work in that folder, and also reachable from elsewhere:

```
$ cortex librarian add ~/work/handbook/vendor --id vendors --dry-run     # preview first; the folder is INSIDE the handbook folder
$ cortex librarian add ~/work/handbook/vendor --id vendors
  searched from: only from inside ~/work/handbook/vendor (a question asked from another directory skips it) — from ~/work/handbook a question still searches: handbook
$ cd ~/work/handbook/vendor && cortex librarian scope
From ~/work/handbook/vendor, a question searches: vendors, handbook. Not searched from here: cortex-docs (built-in) (out of scope: --all, --corpus <id>).
```

Libraries whose folder contains where you are are all searched, the deepest first. A folder that sits inside another library's folder is ALSO read by the outer one (its files appear in both): give the outer library an `exclude` entry for the inner folder if the duplicate passages bother you. Adding the same folder twice, or reusing an id, is refused (see `add` above). From a third folder, `--corpus vendors` or `--all` reaches it, or `cortex librarian scope vendors --everywhere` makes it permanent.

**After upgrading the package** (`cortex librarian install` again, or a new nexus-cortex release): nothing to redo. Registered libraries stay in `corpora.json`; the built-in manual re-indexes by itself when the package version changes; a library's own index is re-read when its files change; the defaults a library made by `add` gets (`stem`, `minMass 0.35`) are applied each time the registry is read, so an older registration benefits at once. Then restart any running `cortex` session so the agent gets the current tools, and check with `cortex librarian status` and `nexus-librarian doctor`.

## 7. A team recipe

1. One shared folder of procedures: `cortex librarian add /srv/sops --everywhere --id sops --title "Company SOPs" --dry-run`, then without `--dry-run`. Everyone's `cortex ask` finds it from any directory.
2. Project documents stay folder-scoped: `cortex librarian add ./docs` from inside the project; they answer only there.
3. Give the agent the tools: `cortex librarian enable`, restart. Sub-agents and scheduled runs are read-only automatically.
4. After a big reorganisation: `cortex librarian refresh`, then `nexus-librarian doctor --all`.
5. Check coverage once: `cortex librarian status` — the "not indexed" lines show which file types were left out and how many PDF pages had no text layer.

## 8. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "The librarian package is not installed." | `cortex librarian install`; then `cortex librarian status` (package beside nexus-cortex = agent tools; program on PATH = `/ask`) |
| "The librarian package is installed, but its command (nexus-librarian) is not on your PATH" | add npm's global bin directory to PATH (the `bin` folder under `npm prefix -g`), or run `cortex librarian install` |
| a library you added is never cited | it is out of scope here: read the `Not searched from here` line; `--all`, `--corpus <id>`, or `scope <id> --everywhere` |
| `No passage in <libs> matches` | rephrase with the document's words; check `Searched:` names the right library; `nexus-librarian doctor` |
| answers include unrelated manuals | a hand-written library with no root is searched from every directory (`scope` marks it); or a better library was not searched — read the `A better match` line |
| tools missing in the session | `enable` was run after the session started: restart `cortex` |
| `Refusing <folder>` / `over the limit` | see refused folders / sizing above; pick a sub-folder |
| "read-only here (LIBRARIAN_READONLY is set)" | sub-agent or headless run: run it from your own terminal |
| semantic search degraded | `cortex tools install` (incremental sgrep), or `"semantic": false` on that library |

## 9. Do not

- Do not claim every page of every file is searchable: a scanned PDF page (no text layer) and the legacy formats (`.doc`, `.xls`, `.ppt`, `.pptx`) are not indexed; `status` counts them.
- Do not add the home folder, `~`, `/`, or a system folder; do not use `--force` without the user's agreement; do not call `corpus_add` without `dry_run: true` first.
- Do not edit `~/.cortex/librarian/*/index.json`; do not hand-write `root`/`addedAt` — use `add` / `scope`.
- Do not answer a question about the user's documents from memory when `corpus_answer` is available; do not conclude "the documents do not say" before checking `corpus_list` and `all: true`.
- Do not put secrets in a library folder expecting the name filter to protect them (it checks names, not contents).
- Do not remove or disable the approval prompts; do not delete the user's documents (`remove` never does).
