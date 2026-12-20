# Nexus Cortex — User Guide

The full headless workflow: the `cortex` CLI, the HTTP agent server, the REST API, sessions,
PR review, deployment, and troubleshooting. For setup see the [README](../README.md); for
internals see [Architecture](architecture.md).

## Install

The simplest install is the `nexus-cortex` meta-package — it pulls in the `cortex` CLI and the
HTTP server together:

```bash
npm install -g nexus-cortex
```

Prefer to install the components yourself? They're published individually:

```bash
npm install -g @nexus-cortex/cli @nexus-cortex/server
```

From source (`npm run build` auto-links the global commands):

```bash
npm install && npm run build     # multi-pass build, then links `cortex`
npm run link                     # re-link any time (self-healing)
```

### Embed the library

To drive the orchestrator in your own code instead of through the CLI:

```bash
npm install @nexus-cortex/core @nexus-cortex/executors
```
```typescript
import { CortexOrchestrator } from '@nexus-cortex/core';

const cortex = new CortexOrchestrator({
  modelId: 'deepseek-flash',
  projectPath: process.cwd(),
});
const res = await cortex.processMessage({ role: 'user', content: 'Analyze this codebase' });
```

## First-run setup & lifecycle

After installing, give cortex **one** provider key, then run it — the server auto-starts and
headless runs auto-approve tools, so it's a true one-shot:

```bash
cortex config set DEEPSEEK_API_KEY sk-...   # or edit ~/.cortex/.env, or export the key / use a secrets store
cortex "What is this project?"
```

Keys resolve from the **environment first**, then `~/.cortex/.env` (which ships blank, so a
secret in the environment always wins — see [Authentication](authentication.md)). With no key
found anywhere, cortex creates `~/.cortex/.env`, prints what to add, and stops — nothing to clean up.

| Task | Command |
|------|---------|
| Set a key | `cortex config set KEY value` (or edit `~/.cortex/.env`) |
| Create the config file now | `cortex config init` (keys-only; `--force` adds missing provider-key slots) |
| Generate project `CORTEX.md` | `cortex init` |
| Add an MCP server | `cortex mcp init` → `cortex mcp enable <name>` (the browser is zero-config) |
| Stop the background server | `cortex --shutdown` |
| Update | `cortex update` |
| Uninstall | `cortex uninstall` (or `npm uninstall -g nexus-cortex`) |

The auto-started server self-stops after 60s idle. Run `cortex-server` yourself for a long-lived,
interactive server (it prompts for tool approval in that terminal). Add your own agents/skills/
commands in `~/.cortex/{agents,skills,commands,system-messages}/` (created on first run; the bundled
set is mirrored read-only to `~/.cortex/builtin/` as examples).

### Auto-approve in the TUIs (`~/.cortex/config.json`)

A terminal session (fuzzycortex, neoncortex, an interactive `cortex`) starts with auto-approve **OFF** unless your own
`~/.cortex/config.json` (the file that holds the theme and default model; `CORTEX_HOME` relocates it) says otherwise:

```json
{ "autoApprove": true }                                  // every terminal surface
{ "fuzzycortex": { "theme": "palenight", "autoApprove": true } }   // one surface: fuzzycortex | neoncortex | cli
```

The surface's own key wins over the top-level one. `cortex permissions auto-approve --enable|--disable` (outside a session)
writes the same key. The setting is decided once in the core library, so every surface and both the streaming and
non-streaming turn routes start from it; the TUI status line shows `[Auto-Approve]`. Headless runs (`cortex "<task>"`, the
server, sandboxes) are always auto-approve — nobody can answer a prompt there. A project's `.cortex/config.json` (a tracked
file that comes with a cloned repo) is **never** honoured for this key; cortex prints a warning instead. Auto-approve never
lifts the safety floors (screen/app automation, keys written into files, saved browser sign-ins): those are refused at once
when nobody is asked.

### Keys and terminal setup

`/help` in either TUI lists the keys. **`Ctrl+J` is the new-line key** (works everywhere; `Shift+Enter` only where the terminal sends it,
which Terminal.app and a default iTerm2 profile do not). `Alt+B` / `Alt+F` need Option sent as Escape (Terminal.app "Use Option as Meta
key", iTerm2 Left Option key = "Esc+"). `Home` / `End` are never sent by Terminal.app: use `Ctrl+A` / `Ctrl+E`. `Ctrl+O` expands a
collapsed long paste in the box (again: collapses it), and otherwise toggles the document previews. **`Ctrl+Z` undoes the last edit** in the box (typing goes
back a word at a time; a paste, a delete or kill, a history recall, a clear are one step each) and **`Alt+Z` redoes it** (`Ctrl+Shift+Z` too, in a terminal that
sends it apart from `Ctrl+Z`; on a Mac without the Option-as-Escape setting, Option+Z types `Ω`, which the box takes as redo while there is something to redo);
`Ctrl+Z` never suspends the program. Details:
[packages/tui/README.md](../packages/tui/README.md#keys-and-terminal-setup).

### Source document to procedure (`cortex genie`, optional)

`cortex genie <arguments>` turns a source document into a checked, step-by-step procedure with revisions. It is a separately licensed private package that is
not on the public package registry, so nexus-cortex does not depend on it and never fetches it. If you are entitled to it, install it from the source your vendor
gave you (for example `npm i -g <tarball or git URL>`, into the same prefix as nexus-cortex). When it is installed, everything you type after `cortex genie` goes to
it unchanged, and its output and exit code come back as they are (`cortex genie --help` shows its own help). When it is not installed, `cortex genie` prints one
paragraph saying so and exits with 2; `cortex genie --help` prints the paragraph and exits 0. Nothing about it is added to a model request.

### Saved browser sign-ins

`cortex browser-secrets import` saves your session for chosen sites from Chrome, Brave, Edge, Arc or Chromium into an encrypted vault; the
agent's browser gets one only after you approve it (`/signins` manages them); the agent then releases an approved session into its own
browser with the **`load_session`** tool (CDP cookie injection — the cookie values never reach the model). When a site rolls your session, press `r` on it in
`/signins` (or `cortex browser-secrets refresh <site>`) to re-read it from your browser and keep its approval. See [saved-signins.md](saved-signins.md).

### Scheduled jobs

`cortex schedule` runs prompts on a period, surviving restarts; `--when "<command>"` fires a job only when there is work. See
[schedule.md](schedule.md) for who runs the jobs (the open window or the OS ticker) and how to check the ticker after an update.

### Hooks

`~/.cortex/hooks.json` (or `<project>/.cortex/hooks.json`) runs your commands at session start, before each prompt, around tool calls and
compactions, at turn end and at session end — the same format as Claude Code's hooks. A hook can add context for the model or block a tool
call or a prompt. See [hooks.md](hooks.md).

### Updating an MCP server without restarting (`ReconnectMcpServer`)

After `npm i -g` of an MCP package (for example `@nexus-cortex/desktop`), the running session still has the old version loaded. The agent can
call the `ReconnectMcpServer` tool (`{ "server_name": "nexus-desktop" }`) to restart that server inside the session: the server process — or the
in-process module, re-imported fresh — is loaded again and its tools rediscovered, with no TUI restart (4.137.12+).

### Ask the library (`/ask`, `/data`)

`/ask <question>` (and `cortex ask`) answers from your own documents with numbered citations (file, heading, lines): the nexus-cortex manual, which ships
with the librarian package, or a folder you point it at with `cortex librarian add <folder>`. `/data <question>` (and `cortex data`) asks a database you
connected, in plain language, read-only (`cortex ontology connect --sqlite <file>`; SQLite files and SpacetimeDB databases today). Both need an optional,
separately licensed package (`cortex librarian install`, `cortex ontology install`; AGPL-3.0-only or commercial) and nothing else. They are handled by the
terminal UI itself: no model is involved and the question and answer stay out of the conversation.

A library answers by default only from inside its own folder (`cortex ask --all` searches every library, `--corpus <id>` one, `cortex librarian add <folder> --everywhere` or `cortex librarian scope <id> --everywhere` makes one answer from anywhere); `add` and every answer say which libraries were searched and which were not. Word (.docx), Excel (.xlsx), PDF files that carry a text layer, and CSV are read (librarian 0.2 and later; reading a PDF needs Node.js 22 or newer). There is no OCR: a scanned PDF page has no text to read, so it is not indexed and is counted as "not indexed" when you add a folder. A folder is skipped or refused in the cases you would expect: secret-looking file names, symlinks, git-ignored files and files over 2 MB are not read; your home
directory, system folders and `~/.cortex` are refused; more than 5,000 files or 200 MB stops the add. Nothing is written in the folder (the registry is
`~/.cortex/corpora.json`, the index is under `~/.cortex/librarian/`). Every question re-checks the folder, so edits are picked up without a refresh. A freshly
connected database is marked **unreviewed** in every answer until you check the drafted definitions and run `cortex ontology approve <name>`.

To let the agent use them while it works, run `cortex librarian enable` and `cortex ontology enable`, then restart `cortex` (a session that is already running does not get the tools; a new or resumed one is told they exist and when to use each) (`cortex librarian enable --auto` also builds a library
for a folder you work in, in the background, in a terminal session only). The tools that change a library or a data connection ask for approval like a file
write, and sub-agents get a read-only view. `cortex librarian status` lists every library (root, searched from here, everywhere, files, last indexed) and `cortex ontology status` every data source (default, reviewed, read-only).

The full guide, with examples, scoping rules, what is skipped and why, troubleshooting and privacy, is [library-and-data.md](library-and-data.md).

## The `cortex` CLI

`cortex` is a headless command — one-shot or multi-turn natural-language queries, plus a
full structured command set. The first query **auto-starts a local server**; it persists in
the background and subsequent calls share one stateful session.

```bash
# Simple query
cortex "What is this project?"

# Specific model
cortex --model deepseek-flash "Explain TypeScript generics"

# Multi-turn (session persists automatically)
cortex "Remember the launch code is FALCON-42"
cortex "What was the launch code?"

# JSON output for scripting and agent workflows
cortex --json "List the npm scripts" | jq '.content[0].text'

# Session management
cortex --sessions                          # List all sessions
cortex --stats                             # Current session stats
cortex --new "Start a fresh conversation"  # New session
cortex --resume SESSION_ID "Continue here" # Resume a specific session
cortex --quiet "Just the answer"           # Response only, no metadata
```

### Autonomous agent (one-shot)

`cortex agent` (alias `cortex run`) runs one task to completion and exits — fresh session,
auto-approves tools (headless has no interactive approver), self-stops the server on idle.
Point it at a throwaway/worktree/sandbox dir on a real repo.

```bash
cortex agent "summarize the test gaps in this repo"
cortex agent --cwd ./feature-branch "add a --version flag and run the tests"
cortex run --json "fix the failing lint" | jq '.toolUses[].name'
```

### Command groups

Run `cortex --help`, or `cortex <group> --help` for any group:

| Group | What it does |
|-------|--------------|
| `cortex "<prompt>"` | One-shot query (`-m/--model`, `--system`, `--max-tokens`, `--json`) |
| `cortex agent` / `run` | Autonomous one-shot agent (`--cwd`, `--json`) |
| `models` | `list` / `info` / `search` / `compare` / `cost` / `providers` / `switch` |
| `sessions` | `list` / `view` / `export` / `resume` / `checkpoints` / `stats` / `search` / `compact` |
| `config` | `get` / `set` / `categories` / `category` / `reset` |
| `mcp` | `list` / `status` / `tools` / `enable` / `disable` / `init` / `validate` / `edit` |
| `permissions` | `mode` / `set` / `grant` / `revoke` / `policies` / `tools` / `auto-approve` |
| `autoresearch` | `bench` / `experiment` / `evaluate` / `fix` / `list` |
| `canon` | `init` / `sync` / `translate` / `list` / `pull` / `artifacts` / `graph` — portable agent memory in a git repo you own ([Canon guide](CANON.md#using-canon-from-the-cli)) |
| `context` | `status` / `compact` / `boundaries` / `strategy` / `savings` |
| `middleware` | `list` / `status` / `enable` / `disable` / `config` |
| `artifact` | `list` / `status` / `restart` / `stop` |
| `tmux` | `list` |
| `tools` | `list` / `info` |
| `cache` | `metrics` |
| `system-messages` | `list` / `view` / `reload` |
| `server` | `status` / `start` |

### Agent team usage

The session ID enables multi-turn agent workflows:

```bash
SESSION=$(cortex --quiet --json "Analyze test gaps" | jq -r '.sessionId')
cortex --resume $SESSION "Now fix the top priority gap"
cortex --resume $SESSION "Run the tests to verify"
```

> **Interactive terminal UIs — Release 2.** A React/Ink chat UI (`neoncortex`), a Chalk UI
> (`fuzzycortex`), the slash-command set, and a color-theme system ship in `@nexus-cortex/tui`
> in the next release. Release 1 is headless-only.

## Running the HTTP server

The server is a **stateful agent** — sequential requests share one persistent session with
full conversation history, tool execution, and context management. No terminal UI required.

```bash
# Production (uses DEFAULT_MODEL_ID from .env)
cortex-server &
# or, from source:
node packages/server/dist/index.js &

# Override model at launch
DEFAULT_MODEL_ID=grok-4-1-fast-reasoning cortex-server &

# Dev mode (auto-restart on code changes, auto-resumes session)
cd packages/server && npm run dev
```

Port 4000 = API server. The HTML dashboard (sandbox/tmux viewer, port 4001) is opt-in: set
`ENABLE_DASHBOARD=true` — a master switch, so when off no second port is ever bound.

### Direct HTTP (curl)

```bash
# Send a message (the server's token is in the file it wrote when it started; see "Who can reach the server")
curl -s http://127.0.0.1:4000/v1/messages \
  -H "Authorization: Bearer $(cat ~/.cortex/server-4000.token)" \
  -H "Content-Type: application/json" \
  -d '{"model":"grok-4-1-fast-reasoning","messages":[{"role":"user","content":"Read package.json and tell me the version"}]}'

# Multi-turn: the next request continues the same conversation
curl -s http://127.0.0.1:4000/v1/messages \
  -H "Authorization: Bearer $(cat ~/.cortex/server-4000.token)" \
  -H "Content-Type: application/json" \
  -d '{"model":"grok-4-1-fast-reasoning","messages":[{"role":"user","content":"What dependencies does it have?"}]}'
```

### Response fields

| Field | Description |
|-------|-------------|
| `content[]` | Model text response |
| `toolUses[]` | Tools called (name, input, result) |
| `usage.inputTokens` | Total input tokens (reveals system message overhead) |
| `usage.outputTokens` | Response size |
| `usage.cache` | Cache hit rate and cost savings |
| `metadata.toolCallIterations` | Tool round-trips |

### Session management API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/sessions` | GET | List all sessions |
| `/sessions/new` | POST | Start fresh session (old one saved) |
| `/sessions/:id/stats` | GET | Token usage, turns, tool calls |
| `/sessions/:id/messages` | GET | Full message history |
| `/sessions/:id/model` | POST | Switch model mid-session |
| `/sessions/:id/compaction` | POST | Trigger context compaction |
| `/sessions/:id/cache/metrics` | GET | Cache hit rate and savings |
| `/health` | GET | Server status and available models |

Additional REST surfaces (run the server and `curl` them): `/tools`, `/permissions/*`,
`/middleware/*`, `/config/*`, `/mcp/*`, `/system-messages/*`, and `/v1/approval-mode`.
Session routes also include `export`, `DELETE`, `checkpoints`, `load`, `resume`, `context`,
and `compaction/boundaries`.

### PR review API

When the git/PR tools are configured (see [Architecture → Permission System](architecture.md)):

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/pr/review` | POST | Run a PR review pipeline (`{repo, prNumber, options?}`) |
| `/v1/pr/create` | POST | Drive PR creation in an isolated worktree (`{repo, branch?, description?}`) |
| `/v1/pr/list` | GET | List open PRs (`?repo=owner/repo`) |
| `/v1/pr/webhook` | POST | GitHub webhook — requires `GITHUB_WEBHOOK_SECRET` + a valid `X-Hub-Signature-256` (returns 401 if no secret is set) |

### Server lifecycle

The server does **not** auto-shutdown after responses (unless `--idle-timeout` is set). Stop it explicitly:

```bash
pkill -f "packages/server/dist/index.js"   # or Ctrl+C if foreground
```

**Session resume**: by default the server starts a **fresh** session on boot. Opt into resuming:

| Variable | Default | Behavior |
|----------|---------|----------|
| `AUTO_RESUME` | `false` | `true` → resume the most recent session on startup |
| `RESUME_SESSION_ID` | — | Resume a specific session by UUID (overrides `AUTO_RESUME`) |

With `AUTO_RESUME=true`, `tsx watch` restarts (dev mode) seamlessly continue your conversation —
code changes take effect without losing session state. Pair it with `SERVER_IDLE_TIMEOUT` for a
"sleep when idle, resume on wake" daemon.

### Common launch variables

| Variable | Default | Description |
|----------|---------|-------------|
| `DEFAULT_MODEL_ID` | `deepseek-v4-pro` | Model to use (any registry ID or alias) |
| `PORT` | `4000` | Server port (falls back to the next free port if taken) |
| `DEBUG` | `false` | Verbose logging (system messages, routes) |
| `YOLO` | `false` | Auto-approve all tool executions (bypasses permissions) |
| `CORTEX_MODE` | `persistent` | `stateless` for clean per-request sessions; `server` for HTTP-client mode |
| `ENABLE_DASHBOARD` | `false` | Master switch for the sandbox/tmux web dashboard (binds `DASHBOARD_PORT`, default 4001) |

Every variable is documented in [Configuration](configuration.md); `cortex config get` shows the live set with your effective values. Run
`cortex-server --help` for the server's own summary.

## Development

```bash
npm run clean        # Clean build artifacts
npm run build        # Build all packages (multi-pass; see Architecture)
npm run typecheck    # Type checking
npm test             # Run tests
npm run test:ci      # Tests with coverage
npm run lint         # Lint
```

### Dev workflow (stateful iteration)

The recommended loop uses the server in dev mode with auto-resume:

```bash
# Terminal 1: server with hot reload
cd packages/server && npm run dev

# Terminal 2: send messages (each builds on the last)
cortex "Read the orchestrator and explain the tool loop"
cortex "Now add logging before each tool call"
cortex "Run the tests to verify"
```

### Who can reach the server

The server can run tools as you, so it checks who is calling. By default it listens on `127.0.0.1` only (this machine) and every request
needs its token (`CORTEX_SERVER_HOST=127.0.0.1`, `CORTEX_SERVER_AUTH=token`).

- **From this machine** (the `cortex` command, the terminal UIs, the benchmark adapter, the scripts in `scripts/`): nothing to set. The
  server keeps a random token in `~/.cortex/server-<port>.token` (mode 0600), written before it starts listening, and the harness's own
  clients send it. Clients that are not told a URL use `http://127.0.0.1:<port>` (not `localhost`, which can resolve to `::1` first);
  a URL you set yourself (`CORTEX_URL`, `--server`) is used exactly as given, and `localhost`, `127.0.0.1` and `[::1]` are all accepted
  as the server's own name. Your own `curl` sends the token like this:

  ```bash
  curl -H "Authorization: Bearer $(cat ~/.cortex/server-4000.token)" http://127.0.0.1:4000/health/config
  ```

  Set `CORTEX_SERVER_AUTH=loopback` to get the behaviour of earlier releases back: a plain local request (no `Origin` header, a
  `localhost` / `127.0.0.1` / `[::1]` `Host` with the server's port) is then also accepted without the token. A web page cannot make such a
  request in any mode: a request with an `Origin` header is refused (403) unless the origin is listed in `CORTEX_SERVER_CORS_ORIGINS`, and a
  `Host` that is not a loopback name is refused (421) when the server listens on loopback only.
- **From another machine or a container, on purpose**: set a token and listen on the interface (the server refuses to start on a wider
  address without a usable token, and refuses `CORTEX_SERVER_AUTH=off` there):

  ```bash
  CORTEX_SERVER_HOST=0.0.0.0 CORTEX_SERVER_TOKEN="$(openssl rand -base64 32)" cortex-server
  curl -H "Authorization: Bearer <that token>" http://<server-address>:4000/health
  ```

  The banner prints a warning whenever the server listens on more than loopback. Behind a reverse proxy on the same machine, the
  default bind is enough if the proxy sends `Host: 127.0.0.1:<port>` (or `localhost:<port>`); otherwise bind the interface it uses.
- A server with no terminal (the one `cortex "..."` starts) approves every tool automatically, so the token is what protects it.
- `GET /health` without a credential answers only `status` and the server `name` and `version`; the detail (project path, models, key flags),
  `/health/config`, `/shutdown` and every other route need the credential. The signed PR webhook is checked by its own signature.
- **Changed from 4.141.60 and earlier:** the default bind was `0.0.0.0` and the default auth mode `loopback`. To keep the old behaviour:
  `CORTEX_SERVER_HOST=0.0.0.0` (with a token) and/or `CORTEX_SERVER_AUTH=loopback`.

What survives restarts: **system-message edits** (read fresh each turn), **code changes**
(tsx watch restarts + auto-resumes from JSONL), and **session state** (history, cache metrics,
turn count restored from disk).

## Production deployment

```bash
# Production server
NODE_ENV=production PORT=4000 cortex-server

# With PM2
pm2 start packages/server/dist/index.js --name nexus-cortex
```

## Troubleshooting

**Build errors** — clean and rebuild:
```bash
npm run clean && npm run build
```

**TypeScript errors** — `npm run typecheck`; ensure array accesses guard for `undefined`.

**MCP server issues** — test the server manually and check config:
```bash
npx -y @modelcontextprotocol/server-filesystem /path/to/dir
cat .cortex/mcp_config.json
```

**Missing API keys** — confirm the keys for the providers you use are set:
```bash
echo $ANTHROPIC_API_KEY
```

> `CORTEX.md` (project context) is generated on demand in your own project — run `/init` or
> the `InitCortexContext` tool; it is not shipped with the package.
