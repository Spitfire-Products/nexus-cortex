# Configuration reference

Every Nexus Cortex setting is an environment variable, read from the layered `.env` files (or the process environment) at startup. First-time setup: `cortex setup`.

> **Canonical sources:** the dev repo's `.env` (the MASTER, annotated with per-lever `[LEDGER]` notes) is generated into the shipped `.env.defaults` (read live as the default layer), and `packages/core/src/config/SettingsSchema.ts` is the schema (types + the hardcoded floor). This page mirrors them for browsing — if anything here disagrees, those win.
>
> **How config resolves (highest → lowest):** a `.env.local` beside any base file → the process environment → the secrets vault (`~/.cortex/secrets.enc`, API keys; [secrets.md](secrets.md)) → `./.env` (current directory) → the package's own `.env` (source checkouts) → `~/.cortex/.env` (your overrides; `cortex setup` writes settings here and keys to the vault, `cortex config set` writes here) → feature-payload rules → the lever profile (`CORTEX_PROFILE`, shipped `user-hybrid`; see Profiles below) → the shipped `.env.defaults` → the hardcoded floor. Every lever reports its resolved value and source (`env`, `profile`, `feature`, `code-default`) in `cortex config get` and `GET /health/config`.

Per-launch overrides win — e.g. `DEFAULT_MODEL_ID=grok-4.3 PORT=4100 node packages/server/dist/index.js`. Booleans are the literal strings `true`/`false`. Only API keys are required; every other variable has a proven-optimal default.

#### Profiles (`CORTEX_PROFILE`)

A profile is a named bundle of settings. Settings you set yourself in the environment win over a profile; the three `user-*` profiles are
LOCKED, so they also win over values that came from `.env` files.

| Profile | What it is for |
|---|---|
| `user-hybrid` | **Default since 4.133.1.** Guards against loops and stalls, MCP + web tools on, browser tools in the main session, a planner, and a finish judge (thinking off) that may abstain. |
| `user-fast` | Guards + MCP/web tools, no planner, no judge, no mentor: fastest turns. |
| `user-careful` | Like `user-hybrid`, with the judge reviewing every finish (web finishes too). |
| `standard` | The measured baseline the benchmarks pin. |
| `bench-tb4` | `standard` plus the Terminal-Bench 4.0 cell bundle, for reproducing those runs. |
| `tools-only` | Model + tools only: every reviewer off, minimal prompt. |
| `off` | No profile: only the shipped defaults. |

All three `user-*` profiles run the main (action) model at `CORTEX_ACTION_EFFORT=high` (4.137.16+); `standard` leaves the effort to the model
card. The TUIs send an effort only when you ask for HIGH with Tab (4.137.15+). `cortex config get` shows each setting's value and whether it came
from your environment, a profile, a feature payload or the code default.

#### API keys & authentication

Set the keys for the providers you use; leave the rest blank. A model is only available if its provider key is present.

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `ANTHROPIC_API_KEY` | — | Claude (Fable/Opus/Sonnet/Haiku) models. |
| `OPENAI_API_KEY` | — | GPT / o-series models. |
| `GOOGLE_API_KEY` | — | Gemini models (legacy key; `GEMINI_API_KEY` takes priority). |
| `GEMINI_API_KEY` | — | Preferred Gemini key; falls back to `GOOGLE_API_KEY`. |
| `XAI_API_KEY` | — | xAI Grok models. |
| `DEEPSEEK_API_KEY` | — | DeepSeek models (the default model's provider). |
| `NVIDIA_API_KEY` | — | Reserved for NVIDIA-hosted models (no standalone NVIDIA cards are registered yet; NVIDIA models are currently reached via Cloudflare). |
| `INCEPTION_API_KEY` | — | Inception Labs Mercury diffusion models (`mercury-2`). |
| `CLOUDFLARE_API_TOKEN` | — | Cloudflare Workers AI (`@cf/*` models). Requires `CLOUDFLARE_ACCOUNT_ID`. |
| `CLOUDFLARE_ACCOUNT_ID` | — | Cloudflare account ID (paired with the token above). |
| `DASHSCOPE_API_KEY` | — | Alibaba Qwen (DashScope) — `qwen-*` models. |
| `MINIMAX_API_KEY` | — | MiniMax — `minimax-*` models. |
| `MOONSHOT_API_KEY` | — | Moonshot AI (Kimi) — `moonshot-*` / `kimi-*` models. |
| `ZHIPU_API_KEY` | — | Zhipu AI (GLM) — `glm-*` models. |
| `HUGGINGFACE_API_KEY` | — | Reserved for Hugging Face Inference (`HUGGINGFACE_TOKEN` also accepted; cards exist but are not registered in the default build yet). |
| `ANTHROPIC_AUTH_METHOD` | `auto` | `auto` (oauth→key) \| `oauth` \| `api-key`. the shipped default is `api-key`; use `oauth` with a Claude.ai Max subscription. |
| `CLAUDE_CODE_OAUTH_TOKEN` | — | OAuth token override (alternative to `~/.claude/.credentials.json`). |

#### Model selection

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `DEFAULT_MODEL_ID` | `deepseek-v4-pro` | Primary model — any registry ID or alias (`cortex models list`). |
| `HELPER_MODEL_ID` | `deepseek-flash` | Cheaper model for compaction & mentorship. |
| `WEB_TOOLS_MODEL` | `gemini-2.5-flash` | Model backing `WebSearch`/`WebFetch`; provider auto-detected from the ID prefix. `local-browser` = no provider: DuckDuckGo search + local-browser fetch ([browser.md](browser.md)). |

To run the main or helper model on your own OpenAI-compatible server (`DEFAULT_MODEL_ID=local`, `LOCAL_MODEL_ENDPOINT`, `LOCAL_MODEL_CONTEXT_WINDOW` and the other `LOCAL_MODEL_*` variables), see [local-models.md](local-models.md).

#### System

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `DEBUG` | `false` | Verbose logging (system-message assembly, routes). Toggle at runtime via `/debug`. |
| `USE_EMOJI` | `false` | Allow emoji in CLI output. |
| `PROJECT_PATH` | cwd | Project root the tools operate on. |
| `PROJECT_ROOT` | `PROJECT_PATH`/cwd | Explicit override of the project root (set by the server at startup). |

#### Reactive mentorship (AI-to-AI self-improvement)

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `MENTORSHIP_ENABLED` | `false` | Master switch for the mentorship system. |
| `MENTORSHIP_TRIGGER_ON_ERROR` | `true` | Trigger helper-model review on tool errors (only applies when mentorship is enabled). |
| `MENTORSHIP_ERROR_THRESHOLD` | `medium` | Minimum severity to trigger: `low` \| `medium` \| `high`. |
| `MENTORSHIP_KEYWORDS_ENABLED` | `false` | React to `@ultrathink` / `@analyze` / `@rethink`. |
| `MENTORSHIP_CUSTOM_KEYWORDS` | — | Comma-separated extra trigger keywords. |
| `MENTORSHIP_HELPER_MODEL` | `deepseek-flash` | Model used for mentorship, overriding `HELPER_MODEL_ID`. |
| `MENTORSHIP_TURN_BASED_ENABLED` | `false` | Periodic review every N turns. |
| `MENTORSHIP_TURN_INTERVAL` | `10` | Turns between periodic reviews (1–50). |
| `MENTORSHIP_INTERLEAVED_THINKING` | `false` | Inject thinking for non-reasoning models. |
| `MENTORSHIP_PATTERN_DETECTION` | `false` | Detect repeated failure patterns. |
| `MENTORSHIP_PATTERN_THRESHOLD` | `3` | Similar errors needed to flag a pattern (2–10). |
| `MENTORSHIP_ACTIVE_DISCOVERY` | `false` | Proactive mentorship discovery (runtime flag). |
| `TURN_SUMMARY_PREDICTION` | `false` | Post-turn summary + next-action prediction via the helper model. |

#### Context management

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `ANTHROPIC_PROMPT_CACHING` | `true` | Enable Anthropic prompt caching (up to ~90% input-token savings). |
| `THINKING_AS_TEXT_FALLBACK` | `false` | Render prior thinking as `<prior_reasoning>` text on chat/completions — recall for resumed reasoning-heavy sessions. (Context selection strategy is model-card derived, not configurable.) |

#### Session

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `SESSION_STORAGE_DIR` | `.cortex/sessions` | Where JSONL session files are written. |
| `MCP_AUTO_INJECT` | `false` | Auto-inject connected MCP servers' tools into every turn. |
| `SYSTEM_MESSAGE_DOC_MAX_BYTES` | `0` | Per-doc byte cap for injected project docs (CORTEX.md, CLAUDE.md, AGENTS.md). `0` = unlimited. MEMORY.md is EXEMPT — it is governed by the lossless archive-prune below, never head-truncated. |
| `MEMORY_ARCHIVE_MAX_BYTES` | `10000` | Hot-memory byte budget (default ON). When `.cortex/MEMORY.md` exceeds it, the overflow MOVES to `MEMORY.archive.md` (lossless) and the hot file keeps a pointer. `0` disables. |

#### Loop control

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `MAX_TOOL_ITERATIONS` | `50` | Max tool executions per turn. |
| `MAX_CONSECUTIVE_ERRORS` | `3` | Stop the turn after this many consecutive all-error iterations. |
| `TOOL_BUDGET_SOFT` | `15` | Soft per-turn tool-call budget (decisiveness brake). |
| `TOOL_TIMEOUT_MS` | `120000` | Per-tool execution timeout (ms). |
| `MAX_LOOP_REPETITIONS` | `5` | Identical tool calls before loop detection breaks the turn. |

#### Provider tooling

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `ENABLE_SERVER_SIDE_TOOLS` | `true` | xAI/OpenAI hosted server-side tools (hybrid is ~20–26% faster). |
| `XAI_API_MODE` | `messages` | xAI request surface: `messages` (CC-style) or `responses` (server-side tools). |
| `OPENAI_API_MODE` | `chat/completions` | OpenAI request surface: `chat/completions` or `responses` (opt into hosted server-side tools). |
| `ENABLE_DEFERRED_TOOL_LOADING` | `true` | Load only essential tools up front; discover the rest via `SearchTools` (~77% first-turn input-token cut). |
| `ENABLE_WEBTOOLS` | `auto` | Web surface mode. `auto`: WebFetch on; WebSearch / Browse / browser-MCP / hosted search on only when a search-capable key is present (Gemini grounding, XAI, OpenAI). `auto` also turns Browse + the browser tools on when the LOCAL browser is installed and chosen. `true`: all on. `false`: all off — stripped from every tool surface and refused at dispatch. Bench arms pin `true`/`false` explicitly. |
| `NEXUS_BROWSER_MODE` | `hosted` | Browser backend: `hosted` (the hosted nexus-browser MCP) or `local` (the `@nexus-cortex/browser` package — set by `cortex setup --browser local` / `cortex browser install`; falls back to hosted until the install is ready). With `local` and `ENABLE_WEBTOOLS=auto`, Browse + the browser tools are on without a search key. [browser.md](browser.md) |
| `NEXUS_BROWSER_PROXY_URL` | — | Your own (residential) proxy for bot-walled pages in local mode: `http(s)://[user[:password]@]host:port`; the password may be a vault reference `«secret:NAME»`. Used only for the walled site. |
| `NEXUS_BROWSER_HOME` | `~/.nexus-cortex/browser` | Where the local browser's tools (Chrome download, Python env, extensions, `install.json`) live. |
| `CORTEX_MAX_AGENT_DEPTH` | `1` | How deep sub-agents nest. 1 = sub-agents never start sub-agents (not offered Task/Browse/WebSearch; spawns refused). The Browse sub-agent never spawns at any depth. |
| `ENABLE_PTC` | `false` | Programmatic tool calling (compose tool calls in a script). |
| `ENABLE_LOCAL_CODE_EXECUTION` | `false` | Allow local code-execution tooling. |

#### Model router (auto model selection)

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `MODEL_ROUTER_ENABLED` | `false` | Auto-route `model="auto"` requests from benchmark history. |
| `MODEL_ROUTER_STRATEGY` | `auto` | `auto` (classify the prompt) or `matrix-only` (require an explicit task type). |
| `MODEL_ROUTER_RECORD` | `true` | Record turn metrics to `.cortex/router-matrix.jsonl` (independent of routing being on). |
| `MODEL_ROUTER_EXCLUDE` | `grok*` | Comma list of model IDs the router must never pick; trailing `*` = prefix wildcard. |
| `MODEL_ROUTER_EXPLORATION` | `false` | Posterior-sampling explore/exploit instead of a greedy pick. |
| `ROUTER_MIN_CONFIDENCE` | `0.3` | Min task-classification confidence (0–1) before `auto` routes; below it, inherit the parent model. |
| `ROUTER_MIN_SAMPLES` | `3` | Min benchmark samples a task type needs before `auto` trusts its recommendation. |

#### End-of-turn audit / training substrate (opt-in)

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `CORTEX_ENDTURN_GATE` | `false` | `true` = mandatory `EndTurn` self-audit + graded training records. Off = the tool is hidden. |
| `CORTEX_ANNOUNCE_STOP_GUARD` | `off` (`on` in the `user-*` profiles and in scheduled runs) | `on` = a final message that ends by promising the agent's own future work ("I will start X") with no stated blocker (waiting for your answer, another agent, a scheduled time, a running job) is bounced once per turn: one short correction is appended and the turn continues. Never in a sub-agent. Logged as the `announce_stop_guard` decision event. |
| `CORTEX_NOOP_FINISH` | `off` (`on` in the `user-*` profiles and in scheduled runs) | `on` = a SHORT final message that says nothing was actionable ("Same state - no mail, ending the turn", "Nothing actionable", "No new mail") ends the turn once: no EndTurn nudge, no citation / requirements / judge review of its EndTurn, no announce-then-stop correction, no surrender / budget nudge. Never after a file edit, a read / search / web turn, a message that reports an error, or in a sub-agent. Logged as the `noop_finish` decision event. |
| `CORTEX_TUI_TITLE` | `on` (interactive TUIs, real terminals only) | The TUI sets a stable terminal title `neoncortex <session8>` / `fuzzycortex <session8>` (xterm OSC 0) at start and when the session changes, and restores the previous title on exit. `off` / `false` / `0` / `no` = no title sequence. Display only. `cortex sessions tui` lists the running TUIs (version, session, folder) from a small state file each TUI keeps under `<CORTEX_HOME or ~>/.cortex/tui/`. |

#### Decision store (prior recall)

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `CORTEX_RECORD_DECISIONS` | `true` | Append each tool decision to `.cortex/decisions.jsonl`. |
| `CORTEX_LOOKUP_PRIOR_DECISIONS` | `true` | Inject prior decisions as a `<system-reminder>` before tool use. |
| `CORTEX_DECISIONS_MAX_BYTES` | `2097152` | Rotation cap (bytes) for `decisions.jsonl` (default 2 MB). |
| `CORTEX_GIT_CONTEXT` | `true` | Per-turn "Repository State" note (branch/status/recent commits + cross-agent staleness warnings). |

#### Library and data surfaces (optional packages)

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `NEXUS_LIBRARIAN` | off | `on` = the agent gets the document-library tools (`corpus_list`, `corpus_search`, `corpus_answer` and the setup tools `corpus_add`, `corpus_scope`, `corpus_refresh`, `corpus_remove`; a session that is already running needs a restart to get them) from the optional `@nexus-cortex/librarian` package. `auto` = `on` plus the automatic project library: a terminal session builds, refreshes and points to a library for the folder you work in (docs only, nothing written there; never in sub-agents or headless runs). Anything else = off. Set with `cortex librarian enable [--auto]`. |
| `NEXUS_ONTOLOGY` | off | `on` = the agent gets the database tools (`data_describe`, `data_query`, `data_sql`, `data_detect` and the setup tools) from the optional `@nexus-cortex/ontology` package; a database is connected only on your yes. Set with `cortex ontology enable`. |
| `CORTEX_RECALL_LIBRARY_TIMEOUT_MS` | `800` | With `NEXUS_LIBRARIAN=auto` and `CORTEX_RECALL=true`: the time box for the one library passage added to a prompt's recall block; on timeout nothing is added. |

#### Orchestrator mode

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `CORTEX_MODE` | `persistent` | `persistent` \| `stateless` (clean per request) \| `server` (HTTP client). |
| `CORTEX_SERVER_URL` | `http://127.0.0.1:4000` | Server endpoint when `CORTEX_MODE=server`. |

#### Agent workspace

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `AGENT_TMUX_MONITOR` | `false` | tmux visual monitoring for parallel agent teams (one live pane per agent). |

#### Git / PR access control

Governs the `PRAgent` & `WorkspaceManager` tools and the `/v1/pr/*` routes. Input-format validation (which blocks shell/argument injection) is **always** on; the allow-lists are opt-in defense-in-depth.

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `GIT_ALLOWED_REPOS` | — (all) | Comma list of `owner/repo` (supports `owner/*`, `*`). Unset = all repos allowed + a startup warning. Restrict for shared deployments, e.g. `me/app,me/*`. |
| `GIT_ALLOWED_ACTIONS` | — (all) | Comma list of allowed actions: `review,list,create,post-review,clone,worktree,diff,cleanup,status`. |
| `GIT_AUTH_TOKEN` | — | Token for gh/git. Injected into the subprocess env (`GH_TOKEN`/`GITHUB_TOKEN`) only — never on argv or in a URL. Unset = use `gh`'s own auth. |
| `GIT_HOST` | `github.com` | GitHub Enterprise host for the git/PR tools. |
| `GITHUB_WEBHOOK_SECRET` | — | HMAC secret for `/v1/pr/webhook` (`X-Hub-Signature-256`). Unset = the webhook is disabled (401). |

#### Server lifecycle

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `PORT` | `4000` | HTTP server port (falls back to the next free port if taken). |
| `AUTO_RESUME` | `false` | `true` = resume the most recent session on boot. |
| `RESUME_SESSION_ID` | — | Resume a specific session UUID (overrides `AUTO_RESUME`). |
| `SERVER_IDLE_TIMEOUT` | `0` | Seconds of inactivity before auto-shutdown. `0` = never (always-on daemon). |
| `SHUTDOWN_GRACE_MS` | `10000` | Max ms to drain in-flight connections on shutdown (`0` = wait indefinitely). |
| `ENABLE_DASHBOARD` | `false` | Eagerly start the sandbox+tmux dashboard (binds an extra port). Tools still start it lazily when needed. |
| `DASHBOARD_PORT` | `4001` | Dashboard port (whether started eagerly or lazily). |
| `CORTEX_SERVER_HOST` | `127.0.0.1` (was `0.0.0.0` up to 4.141.60) | The address the HTTP server listens on. Set `0.0.0.0` (or an interface address) to reach it from another machine or a container; that needs a token and prints a warning in the banner. The dashboard and the terminal window's websocket read it too. |
| `CORTEX_SERVER_AUTH` | `token` (was `loopback` up to 4.141.60) | `token` = every route needs `Authorization: Bearer <token>` (except `GET /health`, which answers only status and version, and the signed PR webhook). `loopback` = also let in a plain request from this machine (the earlier default) (loopback peer, no `Origin`, a loopback `Host` with the server's port). `off` = no token check; refused unless the bind is loopback. `/shutdown` and anything that changes permissions or the approval mode need the token in every mode but `off`. |
| `CORTEX_SERVER_TOKEN` | a random token kept in `~/.cortex/server-<port>.token` (mode 0600) | The bearer token. Set it (16+ characters) when another machine or a container reaches the server on purpose. |
| `CORTEX_SERVER_CORS_ORIGINS` | — (none) | Comma list of exact browser origins allowed to call the server. Unset = no CORS headers, and any request with an `Origin` header is refused (403). |

#### Runtime flags & debug

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `YOLO` | `false` | Auto-approve **all** tool executions (bypasses the permission system). |
| `DEBUG_PAYLOAD` | `false` | Log raw API request/response payloads. |
| `DEBUG_SYSTEM_MESSAGES` | `false` | Verbose system-message assembly logging (also on with `DEBUG=true`). |
| `DEBUG_THINKING` | `false` | Show thinking/reasoning in the CLI. On Anthropic adaptive-thinking models, `true` requests summarized reasoning and **bills extra output tokens**; `false` keeps it omitted ($0). |
| `ENABLE_SMOKE_TESTS` | `false` | Run real-API smoke tests instead of mocked ones. |

#### Tool & path overrides

| Variable | Default | What it does / how to use it |
|----------|---------|------------------------------|
| `CHROMIUM_BIN` | auto | Override the Chromium binary for web/browse tools. |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | auto | Alternate Chromium path honored by Playwright. |
| `TMUX_BIN` | auto | Override the tmux binary for visual agent monitoring. |
| `GOOGLE_CLOUD_PROJECT` | — | Vertex AI project (only when using Vertex instead of the Gemini API). |
