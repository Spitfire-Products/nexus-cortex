# Ask the library, ask your data (`/ask`, `/data`)

Two optional features let you ask questions in plain language and get answers you can check.

- **Ask the library** answers from your own documents (Markdown, text, HTML, Word, Excel, CSV and PDF files that carry a text layer) and quotes the passages it used, with the file and its heading, line, page or sheet range.
  It also answers questions about nexus-cortex itself from the manual that ships with it.
- **Ask your data** answers questions about a database you connect, for example "total amount of orders by region". It shows the figure,
  the exact rows it read, the definitions it used and how it understood words such as "last month". It only reads.

You use them yourself with `/ask` and `/data` in the terminal UIs, or with `cortex ask` and `cortex data` in a shell. You can also let the agent use
them while it works on a task. None of this needs a model, and nothing is uploaded (see [Privacy and limits](#privacy-and-limits)).

## Quick start

Install the two optional packages (each is separate; install only the one you need):

```bash
cortex librarian install        # for documents
cortex ontology install         # for databases
```

**Documents.** Point the library at a folder, then ask. A library is searched by default only from inside its folder; from anywhere else add `--all` (every library), `--corpus <id>` (one), or add it with `--everywhere`. `add` prints this when it finishes, and every answer ends with the libraries it searched:

```bash
cortex librarian add ~/projects/handbook
cd ~/projects/handbook
cortex ask "how many vacation days carry over?"
```
```
## Carry-over Unused vacation days carry over into the next calendar year, up to a maximum of 10 days. Days above the limit expire on March 31. [1]

Sources
[1] vacation.md › Vacation policy › Carry-over:7-9
```

**A database.** Connect a SQLite file, then ask:

```bash
cortex ontology connect --sqlite ~/projects/shop/shop.db
cortex data "total amount of orders by region"
```

The figures from a freshly connected database are marked **unreviewed**. Open the drafted definitions, fix them, and run `cortex ontology approve shop`.
Some questions (those that name a value such as "west" or "shipped") need one edit to the draft first; see [Connecting a data source](#connecting-a-data-source).
Read that section before you rely on a number.

You can also skip the commands and say it in the conversation ("set up a library from ~/projects/handbook"). That needs the agent to have the tools;
see [Letting the agent use them](#letting-the-agent-use-them).

## Installing the two packages

| Package | Gives you | Command |
|---|---|---|
| `@nexus-cortex/librarian` | `nexus-librarian`, `/ask`, `cortex ask`, the library tools | `cortex librarian install` |
| `@nexus-cortex/ontology` | `nexus-ontology`, `/data`, `cortex data`, the data tools | `cortex ontology install` |

`cortex … install` runs `npm install -g <package>@latest` beside nexus-cortex. That placement matters: the agent tools are loaded from the package
that sits next to nexus-cortex, while `/ask` and `/data` start the `nexus-librarian` and `nexus-ontology` programs found on your `PATH`.
`cortex librarian status` and `cortex ontology status` show both, and say so when one is missing.

Both need Node.js 20 or newer. Connecting a SQLite file needs Node.js 22.5 or newer (it uses Node's built-in SQLite).

**Licence.** Each package is licensed `AGPL-3.0-only` **or** under a commercial licence from Spitfire Products (the same terms as `@nexus-cortex/browser`
and `@nexus-cortex/desktop`). Running the unmodified package on your own machines, including inside your own company, is allowed under the AGPL at no cost.
If you modify it and let other people use it over a network, the AGPL requires you to offer them your modified source. A commercial licence is for
embedding it in a closed-source product or offering a modified version as a service without publishing the source. The full texts are `LICENSE` and
`LICENSE-COMMERCIAL.md` in each package; this paragraph is a summary, not legal advice.
The packages bundle no third-party code. They need `zod` and `@modelcontextprotocol/sdk` (both MIT) as peer dependencies, and use `sgrep` (MIT) for search by meaning when it is on the machine.

## Asking

| You type | What runs |
|---|---|
| `/ask <question>` in neoncortex or fuzzycortex | documents, or your data when it is set up (see the routing below) |
| `/data <question>` | your database only |
| `cortex ask <question>` | the same as `/ask`, from a shell |
| `cortex data <question>` | the same as `/data`, from a shell |

`/ask` and `/data` are handled by the terminal UI itself. The question is not sent to the model and neither the question nor the answer enters the
conversation, so the model does not see them. To let the model use the library or the data, turn on the agent tools (below).

**Flags.** In the UI, flags must come first on the line; everything after the first word that is not a flag is the question.

| Flag | `/ask` | `cortex ask` | Meaning |
|---|---|---|---|
| `--search` | yes | yes | Show the matching passages only, no answer |
| `--corpus <id>` | yes | yes | Search one library only, from any folder (a *corpus* is one library) |
| `-k <n>` | yes | yes | How many passages to use or show (default 6, at most 20) |
| `--library` | no | yes | Documents only: skip the data source |
| `--json` | no | yes | Machine-readable output |

| Flag | `/data` | `cortex data` | Meaning |
|---|---|---|---|
| `--source <name>` | yes | yes | Which connected source to ask (default: see [which source answers](#connecting-a-data-source)) |
| `--choose key=value` | yes | yes | Answer an earlier "ambiguous" result; repeat it for several |
| `--json` | no | yes | Print the raw JSON answer instead of the rendered text |
| `--allow-partial` | no | yes | Answer even when some words of the question are not used by any definition (ontology 0.2.1 and later otherwise give no figure) |

`cortex ask --help` and `cortex data --help` list these flags. They show no example; the examples are on this page.

**How `/ask` chooses between data and documents.** The data side is tried first only when all of these hold: the `nexus-ontology` program is on your `PATH`,
a data configuration file exists (`~/.cortex/ontology.json` or `<folder>/.cortex/ontology.json`) or `ONTOLOGY_CONFIG` is set, and you gave none of
`--search`, `--corpus`, `-k`, `--json`, `--library`. The data attempt is limited to 20 seconds. Then:

- the data side answered, or found the question ambiguous, or refused it: you see that answer under a `[data]` line;
- the data side said it could not answer, was not reachable, or failed in any other way: the library answers, under a `[library]` line. That line says why when
  words of the question were not used, and when `ONTOLOGY_CONFIG` is set and the data source could not be read (for example the file it names is missing);
- the data side is not set up: the library answers with no label, exactly as if the data feature did not exist.

**Forcing the library.** In a shell use `cortex ask --library "<question>"`. In the UI use `--corpus <id>` (an answer), `-k <n>` or `--search` (passages),
for example `/ask --corpus handbook what is the carry-over limit`. **Forcing data:** use `/data` or `cortex data`, which never fall back to documents.

**Limits of one question.** In the UI a question stops after 60 seconds and shows at most 200 KB; in a shell `cortex ask` and `cortex data` allow 5 minutes and 5 MB.
Exit codes: `cortex data` returns 0 when it answered, 1 when the result was ambiguous, unanswerable or refused, 2 when the package is missing or the usage is wrong.
`cortex ask` returns the librarian's exit code, or 2 when the librarian is not installed; a question with no match is still exit 0 ("No passage in the library matches that question."). An id after `--corpus` that does not exist is an error (exit 3) that lists the known libraries.

**Reading a library answer.** The answer quotes the best sentences of the best passages. `[1]` points to the numbered source below it: file, then the
heading path, then the line range (`vacation.md › Vacation policy › Carry-over:7-9`). The answer is extracted from your text, not written by a model (unless you configured an answer model, see below).
`--search` shows the passages with their scores and how each was found (`bm25` = by words, `semantic` = by meaning):

```
[1] vacation.md › Vacation policy › Accrual:3-5  (0.04918, bm25+semantic)
    ## Accrual Full-time employees accrue 1.5 vacation days per month of service. ...
```

**The nexus-cortex manual.** The librarian package carries a snapshot of the nexus-cortex user documentation as a built-in library called `cortex-docs`.
With no library of your own it answers every question, so `cortex ask "how do I add a hook?"` works on a fresh install. Once a library of yours covers the
folder you are in, questions go to your library and not to the manual; ask the manual explicitly with `--corpus cortex-docs`.

## Setting up a library

You can do this two ways: tell the agent ("set up a library from ~/projects/handbook"), or run `cortex librarian add <folder>`. Both call the same code.
With the agent, it first previews the folder and shows you the counts, and you are asked to approve the change (see [Letting the agent use them](#letting-the-agent-use-them)).

Preview first. `--dry-run` reads and counts and writes nothing:

```
$ cortex librarian add ~/projects/handbook --dry-run
Preview (nothing written): /home/you/projects/handbook would become corpus "handbook"
  3 files, 5 passages, 1 KB   (types .md .mdx .txt .rst .adoc .html .htm; git ignore rules applied)
  skipped: 4 ignored, 3 secret-looking, 1 over 2 MB
  would register in /home/you/.cortex/corpora.json (global)
  would be searched from: only from inside /home/you/projects/handbook (a question asked from another directory skips it)
  from elsewhere: --everywhere at add time (or later: nexus-librarian scope handbook --everywhere), --corpus handbook for one question, or --all
```

Then add it for real, which builds the index:

```
$ cortex librarian add ~/projects/handbook
Added corpus "handbook" from /home/you/projects/handbook
  3 files, 5 passages, 1 KB   (types .md .mdx .txt .rst .adoc .html .htm; git ignore rules applied)
  skipped: 4 ignored, 3 secret-looking, 1 over 2 MB
  registered in /home/you/.cortex/corpora.json (global) in 13 ms
  searched from: only from inside /home/you/projects/handbook (a question asked from another directory skips it) — from /home/you a question still searches: canon-history
  from elsewhere: --everywhere at add time (or later: nexus-librarian scope handbook --everywhere), --corpus handbook for one question, or --all
```

A *passage* is the text under one heading; a long section is split at paragraph breaks into pieces of up to about 1,200 characters.
The line `git ignore rules applied` appears when the folder is inside a git work tree.

**Options of `add`.**

| Option | Effect |
|---|---|
| `--id x` | The library's id (default: the folder name in kebab-case, made unique). Letters, digits, `.` `_` `-`, at most 63 characters |
| `--title "…"` | A display name |
| `--ext .md,.txt` | Which file types to read (default `.md .mdx .txt .rst .adoc .html .htm .docx .xlsx .pdf .csv .tsv`) |
| `--exclude a,b` | Names, relative paths or `*` / `?` patterns to skip, on top of the built-in skips |
| `--project` | Register in `<folder>/.cortex/corpora.json` instead of `~/.cortex/corpora.json`; it applies when you work from that folder. This is the one case that writes a file inside your folder |
| `--everywhere` | Answer from every folder, not only from inside this one (for a company-wide library such as SOPs) |
| `--dry-run` | Preview only |
| `--force` | Allow a folder over the size limit |
| `--json` | Print the summary as JSON |

**What is read.** Markdown, text, reStructuredText, AsciiDoc and HTML files (HTML tags are stripped, headings kept), Word files (`.docx`, also `.docm`, `.dotx`, `.dotm`; macros are never read or run), Excel files (`.xlsx`, also `.xlsm`), CSV and TSV files, and PDF files that carry a text layer. The folder is only read; nothing in it is changed.

Word, Excel, CSV and PDF files are read once, when you `add` the folder (and on `refresh`), never while you ask. A citation names the place in the original: `Quality Manual.pdf, p.7`, `Work Instruction 14.docx › 4 Calibration › 4.2 Gauges`, `Parts List.xlsx › Parts!A12:F18`. If files were added or changed and not read yet, an answer says so and names the command (`nexus-librarian index <id>`).
Reading a PDF needs Node.js 22 or newer. There is no OCR: a scanned PDF page has no text layer, is not indexed, and is counted as unindexed in `status` and `doctor`, which then say the coverage is not complete. Password-protected and corrupt files are reported by name and never stop the run.
Page numbers for Word files are an option: with LibreOffice installed and the `pdfCopy` setting on in `corpora.json`, each Word file is also rendered to a PDF copy and its passages are cited with the page of that copy (`Control of Documents.docx, p.3 (PDF copy)`); the Word file stays the document of record. See the package README for the setting.
For controlled documents, the `metadata` setting reads each document's header (document number, revision, dates, approver, status) so that a search can filter on them. `cortex librarian documents [<id>]` lists a library's documents with those values (`--meta key=value`, `--sort field`, `--csv`, `--json`).

**File types it does not read.** Old binary Office files (`.doc`, `.xls`, `.ppt`), PowerPoint (`.pptx`), OpenDocument files and other formats are not read; save them as `.docx`, `.xlsx` or `.pdf`. `add` (dry run and real), `refresh`, `status`, `doctor` and the `corpus_add` result count what was left out by extension
(`not indexed — unsupported type: 14 .doc, 3 .pptx; this version reads .md .mdx .txt .rst .adoc .html .htm .docx .xlsx .pdf .csv .tsv (legacy Office, PowerPoint and OpenDocument files are not read: save them as .docx, .xlsx or .pdf)`) so you can see it. A folder with NONE of the readable types prints `NOTHING TO INDEX …` on a dry run and exits 3; a real `add` is refused with the same list and **no empty library is registered** (`--force` registers it anyway). Office lock files (`~$report.docx`) are skipped silently as junk.

**What is skipped.** The summary counts each kind:

- folders whose name starts with a dot, and `node_modules`, `.git`, `dist`, `build`, `.venv`, `venv`, `__pycache__`, `.cortex`;
- anything your `--exclude` names;
- everything git ignores, when the folder is in a git work tree. The `.gitignore` files from the top of the work tree down to your folder and `.git/info/exclude`
  are read directly (git itself is never run). A global ignore file is not read, and a `!` rule cannot bring back a file inside an ignored folder;
- symbolic links (never followed);
- files over 2,000,000 bytes (2 MB);
- files with a secret-looking **name**, whatever the file type: `.env*` and `*.env`, `*.pem`, `*.key`, `id_rsa*` and the other SSH key names, `credentials*`,
  `secrets*`, `secret.*` / `secret-*` / `secret_*`, `*.secret` / `*.secrets`, `*.p12 *.pfx *.jks *.keystore *.kdbx *.ppk *.gpg`, `.netrc .npmrc .pypirc .pgpass .htpasswd`.
  Only the name is checked. A password written inside a file with an ordinary name is indexed.

**Folders it refuses** (exit code 3, nothing written): a path that does not exist, a file, the filesystem root, your home directory itself (or a folder that contains it),
`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.docker`, `~/.azure`, `~/.password-store`, `~/.config/gcloud`, `~/.cortex`, and system folders such as `/etc`, `/usr/bin`, `/var/lib`,
or the bare `/usr`, `/var`, `/opt`, `/tmp`, `/mnt`, `/srv`, `/home`. Add a folder inside your home instead.

**Size limit.** More than 5,000 matching files, or more than 200 MB of text, or folders nested deeper than 40 levels, or more than 250,000 directory entries is refused:

```
$ cortex librarian add ~/projects/bigdocs
/home/you/projects/bigdocs holds more than 5,000 files — over the limit of 5,000 files or 200 MB of text. Nothing was added. Narrow it (a sub-folder, or --exclude), or confirm with force.
```

Narrow it, or repeat the command with `--force`. A folder with no readable files of the chosen types is refused too.

**Where things are kept.**

| What | Where |
|---|---|
| The list of libraries | `~/.cortex/corpora.json` (or `<folder>/.cortex/corpora.json` with `--project`). Written atomically; a file that is not valid JSON is never overwritten |
| The index (a copy of the passage text) | `~/.cortex/librarian/<id>/index.json` |
| The search-by-meaning cache | `~/.cortex/librarian/.sgrep-cache` |
| What automatic mode remembers | `~/.cortex/project-library.json` |

**Which library answers.** A library made by `add` remembers its folder. A question without `--corpus` searches the libraries whose folder contains the folder you are in
(the deepest first), plus any library added with `--everywhere`, plus any hand-written entry in `corpora.json` that has no folder (those are searched from every directory, which is why an older library can appear in a folder it does not live in). From a folder none of your libraries covers, only the built-in
manual answers. `--corpus <id>` ignores all of this and searches that one library from anywhere; `--all` (`cortex ask --all`, `/ask --all`) searches every library of yours.
**Every answer says which libraries it searched** (`Searched: handbook.`) and names the registered ones it did not (`Not searched from here (out of scope): sops. Include them with --all …`). When the passages found are weak and a library that was not searched (the built-in manual included) matches the question clearly better, it adds `A better match for this question may be in cortex-docs (hooks.md): ask it with --corpus cortex-docs.`

```
$ cd ~/projects/handbook && cortex librarian scope
From /home/you/projects/handbook, a question searches: handbook.
  * handbook  /home/you/projects/handbook
    cortex-docs (built-in)

$ cd ~ && cortex librarian scope
None of your corpora covers /home/you, so a question searches only the built-in docs (use --all to search all of your corpora).
    handbook  /home/you/projects/handbook
  * cortex-docs (built-in)
```

An `--everywhere` library answers from both places (and a library already added can be switched either way without removing it: `cortex librarian scope sops --everywhere` / `--local`):

```
$ cortex librarian add ~/projects/sops --everywhere --id sops --title "Company SOPs"
$ cd ~ && cortex librarian scope
From /home/you, a question searches: sops.
    handbook  /home/you/projects/handbook
  * sops  /home/you/projects/sops
    cortex-docs (built-in)
```

**Other commands.**

```bash
cortex librarian refresh [id]                  # re-check one library, or all of them; --force ignores the size limit
cortex librarian remove <id> [--delete-index]  # forget a library; your documents are never touched
cortex librarian scope                         # what a question from here would search
cortex librarian scope <id> --everywhere       # searched from every directory;  --local = only from inside its own folder
cortex librarian status                        # every library: root, in scope here, everywhere, files, last indexed, file types left out, and its level (1 = word matching, plus semantic ranking when it answers; 2 = the neural leg answers too) when the installed librarian reports it
cortex librarian documents [<id>]              # the register of a library's documents: id, title, revision, dates; --meta key=value, --sort field, --csv | --json, --per-document / --dedupe are the librarian's own (nexus-librarian documents --help)
cortex librarian list                          # the same as status
nexus-librarian doctor [--all]                 # is search by meaning answering? lists every registered library; --all checks the ones out of scope too
```

The built-in `cortex-docs` library cannot be removed. To switch it off, put `"builtin": false` at the top level of `~/.cortex/corpora.json`.
To replace it, define a library with the id `cortex-docs` yourself.

Optionally a model can write the answer instead of the extractor. In `~/.cortex/corpora.json` add
`"answer": { "provider": "openai-compatible", "baseUrl": "http://localhost:11434/v1", "model": "llama3.1:8b", "apiKeyEnv": "MY_KEY_VARIABLE" }`.
The question and the retrieved passages are then sent to that address; if it fails, you get the extracted answer with a note. `apiKeyEnv` names an
environment variable; the key itself is never written to the file.

## Connecting a data source

Connecting is four steps: **detect → connect → review the draft → approve.** You never write the configuration by hand.

**Which sources work today:** a **SQLite file**, and a **SpacetimeDB database**. Nothing else can be connected. Postgres and MySQL connection strings are found by `detect`
but reported as "adapter not available".

```
$ cortex ontology detect ~/projects/shop
Found 2 candidates in /home/you/projects/shop (1 can be connected). Nothing was connected or changed.
  [CAN CONNECT] sqlite shop.db (12 KB)
      SQLite database with 2 tables/views; can be connected read-only
  [NOT SUPPORTED] connection-variables .env
      found, adapter not available: only SQLite files and SpacetimeDB databases can be connected (the values were not read into this report): DATABASE_URL
```

`detect` looks three levels deep, never follows links, skips dot-folders and `node_modules`, and refuses the same folders as the library. It recognises SQLite files by their
first bytes, not their extension; SpacetimeDB module folders; and the **names** of connection variables in `.env`-style files. It never reads a secret value and connects to nothing.

Preview the connection, then connect:

```
$ cortex ontology connect --sqlite ~/projects/shop/shop.db --dry-run
Preview (nothing written): "shop" would connect sqlite /home/you/projects/shop/shop.db
  2 tables: customers (4 columns), orders (6 columns)
  drafted ontology: 2 entities, 6 dimensions, 3 metrics, 1 joins
  1 secret-looking column excluded: customers.api_key (their values are never read)
  access: read-only. opened read-only (SQLITE_OPEN_READONLY) with PRAGMA query_only. verified: the database file (size, modification time) and the files beside it are identical before and after reading
  would write the draft ontology /home/you/.cortex/ontology/shop.draft.json
  would register in /home/you/.cortex/ontology.json (global) as the default source
  The draft is usable at once, but every answer from it says its definitions are UNREVIEWED until you approve it (nexus-ontology approve shop).
  Next: run it again without --dry-run to connect for real.

$ cortex ontology connect --sqlite ~/projects/shop/shop.db
Connected "shop" (sqlite) /home/you/projects/shop/shop.db
  ...
  wrote the draft ontology /home/you/.cortex/ontology/shop.draft.json
  registered in /home/you/.cortex/ontology.json (global) as the default source
  Answers from "shop" are marked UNREVIEWED until you approve the draft (edit /home/you/.cortex/ontology/shop.draft.json first if you like, then: nexus-ontology approve shop).
  Next: 1. look at the draft (/home/you/.cortex/ontology/shop.draft.json)  2. nexus-ontology approve shop  3. ask: nexus-ontology ask "<question>"   (from the harness: cortex data "<question>")
```

The draft gets a count, a sum for quantity-like columns, and **an average, a minimum and a maximum for every numeric column** ("average springback", "maximum wall"). Text columns with a small set of values are matched by value even when their name ends in `_id` (a code such as `M-TB1` or `J103`); a value word that is only PART of a stored value ("304 tube" for `304 tube 2.0x0.083`) selects every value that contains those words. When two tables share an `x_id` column and no entity is called `x`, a review note says why no join was drafted and how to add one.

For SpacetimeDB: `cortex ontology connect --stdb <database> [--host https://…]`. The default host is `https://maincloud.spacetimedb.com`. Access comes from your SpacetimeDB
command-line login (`spacetime login`), which is read each time a question runs.

**Options of `connect`:** `--name x` (default: the file or database name), `--tables a,b` (describe only these tables; without it a source of more than 200 tables is refused),
`--project` (register in `<current folder>/.cortex/ontology.json`; that file then replaces the global one while you work in that folder), `--dry-run`, `--json`.

**Read-only.** The tool reads data only. A SQLite file is opened read-only with `PRAGMA query_only` (a database in WAL mode is opened so that no `-wal` or `-shm` file is created, and one
that was not closed cleanly is refused). Connect compares the file and its neighbours before and after reading and fails if anything changed. For SpacetimeDB the tool sends only single `SELECT`
statements and refuses anything else before sending it. This is enforced by the tool's own code, not by the database; if you need a guarantee from outside, connect a copy of the file or use an account that cannot write.

**Credentials are never accepted, never stored.** `--password`, `--token`, `--url` and similar flags are refused, as is a connection URL given as a path, and the configuration file holds none.
SpacetimeDB access is the CLI login, by reference. A planner model's key (optional) is given by the *name* of an environment variable.
Columns that look secret (`token`, `secret`, `password`, `api_key`, `salt`, `hash`, `credential`, `private_key` and similar) are left out of the draft and their values are never selected.

**Where it is kept.** The source is registered in `~/.cortex/ontology.json`. The draft ontology (the plain-language definitions of your tables) is `~/.cortex/ontology/<name>.draft.json`. Both are ordinary
files you can open. The first source you connect becomes the default. Without `--source`, a source whose folder contains your current folder wins, then the default, then the first.
`cortex ontology sources` shows this:

```
$ cortex ontology sources
From /home/you/projects/shop, a question uses "shop" (its folder contains this directory).
  * shop  sqlite  /home/you/projects/shop/shop.db  [default · UNREVIEWED draft · read-only · in scope here]
  config: /home/you/.cortex/ontology.json
Next: look at the draft (/home/you/.cortex/ontology/shop.draft.json), then: nexus-ontology approve shop   (answers from "shop" say UNREVIEWED until then)
```

### Review the draft, then approve

A connected source works at once, but until you approve it every answer carries this line, and the figures are provisional:

```
$ cortex data "total amount of orders by region"
[ok] total amount of order, by customer.region: 2 group(s); highest east = 510.

!! UNREVIEWED: These definitions were drafted automatically and have not been reviewed; treat the figures as provisional (approve with: cortex ontology approve shop2).

customer.region  order_amount_total
---------------  ------------------
east             510
west             255.75
...
```

Open the draft file and check it. When a source is connected, text columns that hold a small set of values (40 or fewer distinct values in the
first 2,000 rows — regions, statuses, product or customer names) are marked so that a value word in a question filters the rows. The connect
report lists them (`customer.region: 2 distinct values seen …`):

```
$ cortex data "how many orders for the west region"
[ok] number of orders where customer.region = "west" = 3 (from 3 row(s)).
interpretation:
  - "west" -> customer.region = west
```

When the file is right, approve it. The file is checked again and an invalid one is refused, with the problems listed:

```
$ cortex ontology approve shop
Approved "shop": 2 entities, 6 dimensions, 3 metrics, 1 joins from /home/you/.cortex/ontology/shop.draft.json. Answers from it are no longer marked unreviewed. Ask with: nexus-ontology ask "<question>"   (from the harness: cortex data "<question>").
```

`cortex ontology remove <name> [--delete-draft]` disconnects a source. The database is never touched.

### Reading a data answer

Every answer has one of four statuses.

| Status | Meaning |
|---|---|
| `ok` | A figure (`[ok, partial]` when words of the question were not used by any definition: the figure then answers the question WITHOUT them, `ignored` lists the words and a `PARTIAL` warning says so), plus *how it was computed* (the `SELECT` statements sent and the steps done in code), the *definitions used*, how time words were read, and every rule applied |
| `ambiguous` | A word fits two or more definitions. Nothing is guessed: you get each choice and the flag to add |
| `unanswerable` | Names what is missing: no metric matches, no time column, or a table or column the source lacks. With ontology 0.2.1 also a question with words that no definition uses, shown as `[NOT ANSWERED]` with those words and no figure (`cortex data --allow-partial` answers without them) |
| `refused` | A write request, an excluded term, too many rows (more than 100,000), a query that ran longer than 30 seconds, or a source that could not be read (database down, login expired) |

An ambiguous answer, with the flag that resolves it (this one comes from the package's built-in demo data; the harness never answers from it):

```
[ambiguous] "waste" can mean more than one thing here. Which do you want? [waste_qty] Waste pieces | [remnant_waste_ft] Scrapped remnant length
   [waste_qty] Waste pieces  = SUM(scrap_event.qty) over scrap_event where scrap_event.reason IN [...] [pieces]
   [remnant_waste_ft] Scrapped remnant length  = SUM((remnant.length_in / 12)) over remnant where remnant.status = "scrapped" [ft]
   re-ask with --choose "waste=<id>"
```

Ask the question again with the choice added: `cortex data --choose "waste=waste_qty" "<your question>"`. An unanswerable one:

```
[unanswerable] Cannot answer: missing a metric definition for "average" "salary". Known metrics: customer_count (number of customer); order_amount_total (total amount); order_count (number of order)
```

Words like "last month" are turned into dates by code, from today's date, and the answer prints the range it used. One metric is answered per question. Every figure is
computed from the rows read; a model is never needed (an optional planner model, if you configure one in `ontology.json`, sees only the resolved definitions and never rows).

### Trust, proposals and replay

Every figure now says how far its definitions are vouched for, and what it came from. Under the headline you see `trust: certified | reviewed | draft` (the lowest level among the
definitions the answer used; `draft` lists them) and a last line `from: tables orders; definitions entity order (reviewed), metric order_count (reviewed); revision 5 (hash 5ef689008438)`.
`reviewed` is what an approved draft (or a hand-written file) gives every definition; `draft` is a definition nobody has looked at; `certified` is one a person vouched for by name:

```
$ cortex ontology certify shop metric.order_count --by Sam       # kinds: metric, dimension, join, entity (dimension ids have a dot: dimension.order.region)
$ cortex ontology uncertify shop metric.order_count
```

When two definitions fit the same words, the more trusted one is used and the answer says so; equal trust stays `ambiguous`. Certifying is only something you do: the agent has no tool for it.

**Changes the agent or your usage suggest.** When the agent cannot answer because the definitions lack a word you plainly mean, it does not guess: it calls `data_propose` and tells you the
proposal id. Nothing changes until you review it:

```
$ cortex ontology proposals shop                                  # what is waiting (--status accepted|rejected|all)
$ cortex ontology review shop p-85cd442e --accept --note "pieces are order quantity"
$ cortex ontology review shop p-1a2b3c4d --reject --note "that is the invoice"        # recorded; not raised again
$ cortex ontology review shop --accept-all --kind add_synonym                        # scripts: one kind at a time
$ cortex ontology learn shop [--min-count 2] [--dry-run]          # proposals from the questions that went wrong; it never edits the ontology
```

Accepting applies the change to the ontology file (validated first, written atomically), keeps the replaced revision, bumps the revision and records who and when in
`<ontology>.changelog.jsonl`. Beside each ontology file the package keeps `<name>.proposals.jsonl`, `<name>.changelog.jsonl`, `<name>.audit.jsonl` (one line per question; switch off with
`ONTOLOGY_NO_AUDIT=1`) and `<name>.revisions/`. To check that an old figure still holds: `cortex ontology replay shop last` (or a line number or id from the audit file; `--logged` runs it
against the definitions it was logged with). The exact rules of `learn` are in the package README.

## Letting the agent use them

`/ask` and `/data` work with no setting. To let the **agent** call the library and your data while it works on a task, turn the tools on. They are loaded into new sessions:

```bash
cortex librarian enable            # NEXUS_LIBRARIAN=on     tools: corpus_list, corpus_search, corpus_answer (+ corpus_add, corpus_scope, corpus_refresh, corpus_remove)
cortex librarian enable --auto     # NEXUS_LIBRARIAN=auto   everything above, plus the automatic project library
cortex ontology enable             # NEXUS_ONTOLOGY=on      tools: data_describe, data_query, data_sql, data_propose, data_proposals, data_detect (+ data_connect, data_approve, data_remove)
cortex librarian disable           # or: cortex ontology disable
cortex librarian status            # what is on, what covers this folder, whether the package and program are found
```

**A session that is already running does not get the tools: restart `cortex` (or start a new session) after `enable`.** A new or resumed session is told at its start, in one short note, that the tools exist and when to use each (`corpus_answer` for a question about your documents, `corpus_search` for the passages, `corpus_list` for which libraries exist and which are searched from here; `data_query` for a figure from your database, `data_describe` for what can be asked); you do not have to name a tool.

The switches are saved to `~/.cortex/.env` as `NEXUS_LIBRARIAN` and `NEXUS_ONTOLOGY`. `NEXUS_LIBRARIAN` accepts `on` or `auto`; `NEXUS_ONTOLOGY` accepts only `on`
(`cortex ontology enable --auto` is accepted but does nothing different). Anything else, or empty, is off, and while off no tool, prompt text or startup work exists.
If `enable` says the surface is saved but not active, the package is not installed beside nexus-cortex: run `cortex librarian install` or `cortex ontology install`.

**The agent can set things up in conversation.** Ask it to "find a database in this folder" or "set up a library from ~/projects/handbook". It uses `data_detect` (which only looks)
and a preview call (`dry_run`) first, shows you the counts, and acts only after you say yes. Without a connected source it offers to look for one; it never answers from demo data.

**You are asked before anything changes.** `corpus_add`, `corpus_remove`, `corpus_refresh`, `corpus_scope`, `data_connect`, `data_approve` and `data_remove` ask for approval when the **agent** calls them, the way `Write` and `Edit` do,
including the preview call, unless the session auto-approves; the commands you type yourself in a terminal (`cortex librarian add`, `cortex ontology connect`) do not ask, because you are the one acting. Auto-approve or YOLO mode skips the prompt (see [Auto-approve in the TUIs](user-guide.md#auto-approve-in-the-tuis-cortexconfigjson)); a permission profile cannot turn them into a silent allow.
The read tools (`corpus_list`, `corpus_search`, `corpus_answer`, `data_describe`, `data_query`, `data_sql`, `data_detect`, `data_proposals`) never ask. `data_propose` does not ask either: it only records a proposal that changes nothing until you run `cortex ontology review`.

**Sub-agents and headless runs are read-only.** They can search a library and query a source, but the change tools do not exist for them. The same holds when you set `LIBRARIAN_READONLY=1` or `ONTOLOGY_READONLY=1` yourself.

**What `auto` does.** With `NEXUS_LIBRARIAN=auto`, in a terminal session you are sitting at (neoncortex or fuzzycortex, never a sub-agent, a scheduled run, `cortex agent` or the server), the first time you
work in a folder with **at least three** indexable documents, a library for that folder is built in the background. You get one line:
`Library ready for this folder: 12 documents indexed (docs only, nothing written here). Ask with /ask; remove with: cortex librarian remove <id>`. It uses the same safe rules as `add` (never your home
directory or a system folder, never over the size limit) and never writes a file inside the folder. A folder over the limit gets one line saying how to add a sub-folder. If a library already covers the folder,
it is refreshed instead. The outcome for each folder is remembered in `~/.cortex/project-library.json`: a folder you removed is not added again, a folder with too few documents is looked at again after a week,
and `cortex librarian forget <folder>` makes automatic mode try that folder again. Also in `auto`: the `CORTEX.md` that `/init` generates gets a short `## Library` pointer when a library covers the folder, and, with
prompt recall on (`CORTEX_RECALL=true`), a prompt can get at most one cited passage from that library. Databases are only looked for, never connected without your yes.

## How changes are detected

You do not have to refresh a library. **Every question re-checks the folder**: it lists the files, compares each file's size and modification time with the index, and re-reads only files that changed.
A new file is found, an edited one is re-read, a deleted one disappears from the results. The index file is rewritten only when something changed. `cortex librarian refresh` runs the same check on
demand and prints the counts, and it also re-applies the size limit, which a question does not:

```
$ cortex librarian refresh handbook
handbook: 6 passages in 4 files (0 re-read, 4 unchanged, 0 gone) in 7 ms
```

(`0 re-read` here because a question had already picked up the new file.) The index of the built-in manual is rebuilt when the librarian package version changes.
A change that keeps both the size and the modification time the same is not noticed.

**Search by words, and optionally by meaning.** Every question is matched by words (BM25, built in). If the `sgrep` program is available it also searches by meaning and the two rankings are combined.
nexus-cortex installs `sgrep` into `~/.cortex/bin` the first time it runs (`cortex tools status` shows it, `cortex tools install` installs it by hand). The librarian looks for it at the path in `SGREP`,
then `~/.cortex/bin/sgrep`, `~/.local/bin/sgrep`, `/usr/local/bin/sgrep`.

**Without sgrep only the words of your question count.** For a library made by `add`, simple word endings are folded (`signs` matches `sign`, `deadlines` matches `deadline`) and a passage needs to cover at least 35% of the question's weight; a hand-written library in `corpora.json` keeps exact words and 50% unless its entry says `"stem": true` / `"minMass": 0.35`. Otherwise the question must use words that are in the document:

```
$ nexus-librarian ask "when must an expense report be submitted?"          # the document says "Submit"
No passage in the library matches that question.
$ nexus-librarian ask "when must an expense report be submitted?"          # same question, sgrep installed
## Deadlines Submit every expense report within 30 days of the purchase. [1]
```

Search by meaning has floors, so an unrelated question returns "No passage" rather than a stray hit. A passage found only by meaning needs a high score. The first search of a new folder builds sgrep's own
cache and is slower; a search by meaning that takes more than 8 seconds is dropped for that question, and the answer then uses words only.

Know that `sgrep` reads the **whole folder** to build its cache, not only the files the librarian indexed. It skips dot-files, but it does read, for example, a `credentials.txt` or a file over 2 MB.
Hits in files the librarian did not index are thrown away, so nothing secret-looking is ever shown or returned, but the text is read by `sgrep` and its embeddings are cached under `~/.cortex/librarian/.sgrep-cache`.
To keep sgrep away from a library, set `"semantic": false` on it in `corpora.json`.

## Configuration reference

Everything `add` and `connect` do can also be written by hand. Read the effective state with `cortex librarian status | scope`, `nexus-librarian doctor`, `cortex ontology sources`.

**Libraries: `corpora.json`.** Read from `~/.cortex/corpora.json` (the home is `CORTEX_HOME`, else `HOME`), then `<current folder>/.cortex/corpora.json` (only when you work from that exact folder), then the file named by `LIBRARIAN_CONFIG`. A later file wins by `id`. Relative paths are relative to the file.

| Field | Default | Effect |
|---|---|---|
| `id`, `title` | | The name you use with `--corpus`, and a display name |
| `paths` | | The folders searched |
| `root` | | Written by `add`: the folder it was made from. A library with a `root` is searched by default only from inside it and is read by the safe scanner. Without a `root` (a hand-written entry) it is searched from every directory |
| `everywhere` | `false` | `true` = searched from every directory (`add --everywhere`, `scope <id> --everywhere`) |
| `extensions` | `.md .mdx .txt .rst .adoc .html .htm .docx .xlsx .pdf .csv .tsv` (hand-written: `.md .mdx .txt .rst .html .htm`) | File types read. For a library already registered, add `.docx .xlsx .pdf .csv` here, then run `nexus-librarian index <id>` |
| `exclude` | none | Names, paths or `*` `?` patterns to skip |
| `semantic` | on | `false` = never use `sgrep` for this library (words only) |
| `stem` | `true` when it has a `root`, else `false` | Fold simple word endings (`signs` = `sign`) |
| `minMass` | `0.35` when it has a `root`, else `0.5` | Share of the question's weight a passage's words must cover |
| `lexWeight`, `semanticMin`, `semanticOnlyMin`, `weights`, `demoteHeader` | see the package README | Ranking knobs; measure with `nexus-librarian eval` before changing them |
| top level `builtin` | `true` | `false` removes the built-in `cortex-docs` library |
| top level `answer` | extractive | An optional model that writes the answer (see above) |
| top level `storeDir` | `~/.cortex/librarian` | Where indexes are kept |

Limits when adding: 5,000 files, 200 MB of text, 2 MB per file, 40 directory levels (`--force` lifts the first three).

**Data sources: `ontology.json`.** The FIRST of these that exists is used (they are not merged): the file named by `ONTOLOGY_CONFIG`, `<current folder>/.cortex/ontology.json`, `~/.cortex/ontology.json`. With ontology 0.2.1 and later, when `ONTOLOGY_CONFIG` is set only that file is read, and a missing one is an error.

| Field | Effect |
|---|---|
| `sources.<name>.source` | `{ "type": "sqlite", "path": … }` or `{ "type": "stdb", "database": …, "host"?: …, "tables"?: [...] }`; nothing else can be connected. No password, token or connection string is ever stored: SpacetimeDB access is your CLI login |
| `sources.<name>.ontology` | The definitions file (the draft `connect` wrote, which you can edit) |
| `sources.<name>.reviewed` | `false` = an unapproved draft (every answer says so); `true` after `approve`; absent = written by hand, no review state |
| `sources.<name>.root` | For a SQLite file: its folder; a question asked from inside it prefers this source |
| `default` | The source used when none is named and none covers the folder |
| `planner` | Optional `{ "type": "model", "baseUrl", "model", "apiKeyEnv" }` (the key is read from the NAMED environment variable); `{ "type": "rules" }` is the default |
| `auditFile` | Optional file that every question and the statements it ran are appended to |

**Switches.** `NEXUS_LIBRARIAN=on|auto` and `NEXUS_ONTOLOGY=on` (in `~/.cortex/.env`, written by `cortex librarian|ontology enable`) give the **agent** its tools; a running session needs a restart. `/ask`, `/data`, `cortex ask|data` need no switch. `LIBRARIAN_READONLY=1` / `ONTOLOGY_READONLY=1` remove every tool that changes something.

**A team recipe.** A shared folder of procedures everyone should be able to ask from any directory: `cortex librarian add /srv/sops --everywhere --id sops --title "Company SOPs"` (preview with `--dry-run` first). A reporting database the agent may read but never change: `cortex ontology connect --sqlite /srv/reports/plant.db --name plant`, read the draft, `cortex ontology approve plant`; the connection is read-only by construction, and for a copy that cannot change under you point it at a snapshot.

## Package settings

These are read by the packages themselves, from the environment of the process that runs them. For the agent tools that is the nexus-cortex process, so export them before starting `cortex`.

| Variable | Meaning |
|---|---|
| `LIBRARIAN_NO_WORKER` | `1` or `true`: run searches in the calling thread. By default the agent tools search in a worker thread so a slow search cannot freeze the terminal UI. `nexus-librarian` on the command line always runs in its own thread |
| `LIBRARIAN_WORKER_TIMEOUT_MS` | How long a search in the worker may take before the tool returns an error and the worker is restarted. Default `30000` |
| `LIBRARIAN_READONLY` | `1` or `true`: no tool or command that changes a library. Set automatically for sub-agents |
| `LIBRARIAN_CONFIG` | An extra `corpora.json`, read after the global and project files (a later file wins by id) |
| `SGREP` | Path of the `sgrep` program |
| `ONTOLOGY_READONLY` | `1` or `true`: `connect`, `approve` and `remove` refuse, even as a dry run |
| `ONTOLOGY_NO_DEMO` | `1` or `true`: with no configuration there are zero sources instead of the built-in demo. The harness always sets it |
| `ONTOLOGY_CONFIG` | A data configuration file, read before `<folder>/.cortex/ontology.json` and `~/.cortex/ontology.json` (ontology 0.2.1 and later read no other file when it is set) |

If the agent's library search fails with `The library search did not finish within 30s (LIBRARIAN_WORKER_TIMEOUT_MS).`, raise `LIBRARIAN_WORKER_TIMEOUT_MS` (a very large library on a slow disk, or a cold
`sgrep` cache). If a worker cannot start on your system, the search runs in the calling thread by itself; `LIBRARIAN_NO_WORKER=1` forces that.

## Troubleshooting

**"The librarian package is not installed."** (or "The ontology package is not installed.") The program is not on your `PATH`. Run `cortex librarian install` / `cortex ontology install`, then
`cortex librarian status` to see which part is missing: the package beside nexus-cortex (the agent tools) or the program on `PATH` (`/ask`, `/data`).

**"No passage in <libraries> matches that question."** The command exits 0, so this is not an error; the line names the libraries that were searched. In order of likelihood:
1. The question uses different words from the document (see above). Rephrase with the document's words, or run `cortex tools status` to check that `sgrep` is installed.
2. Your library does not cover the folder you are in. The `Not searched from here` line under the answer names it: add `--all`, `--corpus <id>`, or `cortex librarian scope <id> --everywhere`. `cortex librarian status` lists every library and whether it is searched from here.
3. A library you expected is switched to word matching only: run `nexus-librarian doctor` to see whether search by meaning is answering.
4. The question is long and chatty. Ask with the key words of the topic; `--search` shows what was found.

**"These definitions were drafted automatically and have not been reviewed."** The source was connected by `connect` and not yet approved. Open the draft, fix it, then `cortex ontology approve <name>`.

**A figure looks too big, and a word of the question is missing from the explanation.** An answer that ignored words is labelled `[ok, partial]` with a `PARTIAL` warning naming them (and an `ignored words` line). A word that is not in the definitions is ignored, and the answer is for all rows.
Only text columns with 40 or fewer distinct values are matched automatically; for a larger column, or one whose name looks like an id or free text, add `"values": { "sample": true }` to its dimension in the draft. A spelling that differs from what the column stores can be mapped under `"values": { "canonical": … }`;
`examples/ontology.json` in the ontology package shows the format.

**A data question was answered from your documents.** The data side said `unanswerable`, so `/ask` fell back to the library (`[library]` label). Use `/data` to see the data side's own reason.
**A documents question was answered from data.** A word of the question matched your data definitions. Use `cortex ask --library`, or in the UI `/ask --corpus <id>` or `/ask --search`.
If `/ask` never tries data, check `cortex ontology status`: the program must be on `PATH` and a config file must exist.

**"No data source is connected yet."** Nothing is connected. Run `cortex ontology detect [dir]` then `cortex ontology connect …`, or ask the agent to. After `cortex ontology remove` the configuration file stays, so `/ask`
still tries the data side and falls back to documents.

**"This Node.js has no built-in SQLite".** Connecting a SQLite file needs Node.js 22.5 or newer.

**"Refusing <folder>: …".** The folder is on the refused list above. Pick a sub-folder.

**"The librarian is read-only here (LIBRARIAN_READONLY is set)".** You are in a sub-agent, a headless run, or have set the variable. Run the command from your own terminal.

**`cortex ontology approve` says "no review state".** The source was written by hand rather than by `connect`, so there is nothing to approve.

## Privacy and limits

- **Nothing leaves the machine by default.** There is no telemetry. Library indexes, data drafts and configuration are files under `~/.cortex`. `/ask` and `/data` never contact the model provider of your chat session.
- **What does go out, and only when you set it up:** (1) an `answer` model in `corpora.json` receives your question and the retrieved passages; (2) a `planner` model in `ontology.json` receives the question and the
  resolved definitions, never rows; (3) a SpacetimeDB source is contacted over HTTPS at its host, with your CLI login; (4) **when the agent uses the tools, what a tool returns, passages or result rows, becomes part
  of the conversation and goes to your model provider** like any other tool output. Turn the tools off (`cortex librarian disable`) for documents you do not want a provider to see.
- **The index is a readable copy of your passages** under `~/.cortex/librarian`. Anyone who can read your home directory can read it. `cortex librarian remove <id> --delete-index` deletes it.
- **Secret filtering is by name** (files) and by column name (databases), not by content.
- **Limits.** A library: 5,000 files or 200 MB of text, 2,000,000 bytes per file (a Word, Excel or PDF file is read up to 100 MB, its text is cut at 2,000 KB), the listed file types only. A data source: 200 tables unless you name them, 100,000 rows per table read and 30 seconds per query; joins, grouping and sums
  are done in code on the rows fetched, so very large tables need filters. One metric per question. Only SQLite files and SpacetimeDB databases. No OCR (a scanned page is not read), and a library answer is an extract of your text, not a new sentence.
- **Status.** Both are separate, optional packages. `cortex update` keeps an installed one current; `cortex librarian status` and `cortex ontology status` show what is installed.
