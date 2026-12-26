# Embedded use

Embedded use means the library runs inside your own program, as a helper with a few tools of yours and nothing else: one orchestrator object
per conversation, in its own worker process, with its own folder. A worked example is in [`examples/embedded/`](../examples/embedded/).
(This document and the example are in the repository; they are not part of the npm packages.)

Two settings are for this use. Both are **off by default**, and with them off nothing changes.

| Setting | Factory option | What it does |
|---|---|---|
| `CORTEX_CLOSED_TOOLS` | `closedTools: string[]` | the model gets exactly these tools, and no other tool runs |
| `CORTEX_RESPONSES_STATELESS=openai` | `responsesStateless: 'openai'` | OpenAI Responses without stored state at the provider |

The factory option wins over the environment variable. Both are read when the orchestrator is created.

## The shape

```js
import { createOrchestrator } from '@nexus-cortex/core';

const orch = await createOrchestrator(
  { defaultModelId: 'gpt-6-luna', projectPath: dir, workingDirectory: dir, storageDir: `${dir}/sessions`,
    closedTools: ['site-help__get_order'], responsesStateless: 'openai' },
  { permissionMode: 'interactive' },          // no terminal: anything that would need an approval is refused
);
if (savedId) await orch.resumeSession(savedId, dir);
else await orch.createSession(dir, 'gpt-6-luna');
const answer = await orch.sendMessage(text, { turnDeadlineMs: 60_000, parameters: { maxTokens: 2000 } });
```

- **One process per conversation.** Environment variables are per process, and they carry the per-conversation token.
- **One folder per conversation.** Session files, `MCP_CONFIG.md` and the `.cortex/` folder live there. Session files hold the whole
  conversation, tool results included, in plain text; protect the folder and delete it when you are done. The library also creates some
  empty working folders in it (`.cortex/`, `.addon-tools/`).
- **Save the session id after the first answer.** `resumeSession` refuses a session that has no messages.
- **stdout.** The library logs with `console.log`. If stdout carries your protocol, send `console.log` to stderr before you import it (the
  example does this in one line).

## The closed tool list

Entries are exact tool names. An MCP tool is `<server>__<tool>`; `<server>__*` (every tool of that server) is the only wildcard, and any
other use of `*` stops the start with an error. In the environment the list is comma-separated; unset, empty or `off` means no restriction.
An empty array in the factory option means no tools at all.

With a list set:

- the request's `tools` holds exactly the listed tools that exist: no `SearchTools`, no `EndTurn`, no MCP management tools, no provider-hosted
  tools (whatever `ENABLE_SERVER_SIDE_TOOLS` says), and nothing is deferred;
- a call to any other name is answered with `<name> is not available in this session` and does nothing;
- only the MCP servers named in the list are connected. An entry in `MCP_CONFIG.md` must be enabled; `Auto-start`, `MCP_AUTO_INJECT` and
  `CORTEX_MCP_AUTOCONNECT` are not needed. A listed server that does not connect is reported on stderr and its tools are not offered. (A
  listed server that has no entry but is one of the library's built-in servers is connected from its built-in definition.)
- a plain text answer ends the turn.

**What the model is sent.** The system text, the user's messages, the model's own earlier items and what your tools returned. The system text
is the file named by `CORTEX_SYSTEM_PROMPT_FILE`, byte for byte (no template variables), or one neutral sentence when no file is set. The
library adds two sentences of its own and no others:

- the answer to a call that was not run: `<name> is not available in this session`;
- the request for a last answer, sent as a user message when the loop is stopped or a turn ended without text:
  `Give your final answer now in plain text. Do not call any tools.`

No reminder, note, nudge, guidance, summary, project file (`CLAUDE.md`, `AGENTS.md`, `CORTEX.md`, ...) or repository note is sent, and hook
output is not sent either. This is enforced where each request is built: only what was recorded as yours, the model's or a tool's goes out.
(The session-title request to the helper model is separate and has its own instruction.) A call that never ran because the turn was ended
first has an empty result.

**How a listed tool runs.** As its executor or MCP server runs it, and the result is the text it returns, with secret values from the vault
masked. The loop and re-read blocks, the first-turn tool frame, tool profiles, the EndTurn, surrender, budget, announce-and-stop and inaction
checks, the mentor, the lift plan and the decision ledger are off, and `Read` returns the file without the reminder it normally puts first.
The permission rules and `PreToolUse` hooks still apply: a call they stop gets the refusal sentence, not their reason.

Use a hyphen in the MCP server name (`site-help`), so that tool names reach the server unchanged.

The list is only as closed as what you put in it. A listed `Bash` can do anything your process can. Some names cannot be listed, and the
start stops with an error that says which: `AskForAdvice`, `Task`, `Browse`, `WebSearch`, `SearchTools`, `InitCortexContext` and the MCP
management tools (they call other models, start sub-agents without the list, or name or connect tools that are not listed). Note that a listed
built-in tool keeps its own description, which may mention other tools.

When a turn keeps calling tools that fail or are refused, or reaches `MAX_TOOL_ITERATIONS` or its `turnDeadlineMs`, the library ends the
loop: the last request still names the listed tools, sets `tool_choice` to `none`, and asks for the answer with the sentence above. (On API
forms without `tool_choice: none` that one request sends no tools.)

**The conversation is sent whole.** Nothing is summarized, pruned or replaced, so a conversation that outgrows the model's context window
fails at the provider: end it before that. A session must be started with a closed list to be resumed with one.

**The deadline.** `turnDeadlineMs` is checked between steps. It does not cut off a request that is already waiting for the provider: with a
provider that never answers, the turn does not return at the deadline.
Measured with `turnDeadlineMs: 5000` (published 4.141.64 behaves the same): against a server that accepts the request and never answers, and
against a port that refuses the connection, the turn had not returned after 45 seconds. A refused connection is retried with growing waits for
up to `CORTEX_API_NETWORK_RETRY_MS` (default 600000, ten minutes; `0` leaves three attempts). A request held open is ended only by the HTTP
client's own timeout (600 seconds, retried by the client; `CORTEX_HTTP_TIMEOUT_MS` does not apply to non-streaming OpenAI Responses). **Give
your worker its own timeout and end the process**; set `CORTEX_API_NETWORK_RETRY_MS` low (for example `15000`) so that a refused connection
fails soon.

## The stateless form (OpenAI)

For provider `openai` on the Responses API, with `CORTEX_RESPONSES_STATELESS=openai`:

- `previous_response_id` is never sent and every request carries `store: false`, the session title and other helper requests included;
- every request carries the whole conversation, and no response chain is saved with the session;
- on a reasoning model the request asks for `reasoning.encrypted_content`, and earlier output items are sent back as received. A reasoning
  item without encrypted content is never made up: it is left out.

It does not apply to other providers. A value other than `openai` or `off` stops the start with an error.

## A token per conversation

Give your MCP server a way to know who the conversation belongs to, without the model being able to change it:

```
### site-help
**Status**: [OK] Enabled
**Transport**: http
**URL**: `http://127.0.0.1:8787/mcp`
**Headers**: `Authorization=Bearer ${SITE_MCP_TOKEN}`
**Auto-start**: true
```

Start each worker with its own random `SITE_MCP_TOKEN` and map the token to the signed-in person in your server. The token is not in the
prompt and not in any tool argument, and the file on disk holds only the placeholder. With a closed list, no tool in the session can write the
file, run a command or reconfigure a server. Your server must ignore any person id that arrives in tool arguments. (Placeholders are expanded
in `Headers` and `Env` values only; pairs are split on commas. A stdio MCP server would inherit the worker's whole environment, API key
included, so prefer HTTP.)

## The environment

Start the worker from an empty environment, so that no other provider key is present, and give it:

```
PATH=/usr/bin:/bin
HOME=<data>/cortex-home
CORTEX_HOME=<data>/cortex-home
OPENAI_API_KEY=<your key>
CORTEX_PROFILE=off
DEFAULT_MODEL_ID=gpt-6-luna
HELPER_MODEL_ID=gpt-6-luna
MENTORSHIP_ENABLED=false
VISION_HELPER_MODEL=off
ENABLE_SERVER_SIDE_TOOLS=false
ENABLE_WEBTOOLS=false
CORTEX_BROWSE_TOOL=off
CORTEX_LIFT_PLAN=false
CORTEX_RECORD_DECISIONS=false
CORTEX_LOOKUP_PRIOR_DECISIONS=false
CORTEX_UPDATE_POLICY=off
CORTEX_TOOLS_AUTO_INSTALL=off
MAX_TOOL_ITERATIONS=8
CORTEX_SYSTEM_PROMPT_FILE=<data>/help-prompt.md
SITE_MCP_TOKEN=<random, one per conversation>
```

With this block and a closed list, the worker connects to OpenAI (or to your proxy) and to your MCP server, and to nothing else.

Set `HOME` as well as `CORTEX_HOME`. Run the worker from a directory that holds no `.env` or `.env.local` file: the library reads those from
the current directory, and `.env.local` overrides the real environment.

## Trying it without a model

```sh
cd examples/embedded
node stand-in.mjs 8799 requests.jsonl &
echo '{"text":"Where is my order?"}' | env -i PATH="$PATH" HOME="$PWD/home" CORTEX_HOME="$PWD/home" \
  CORTEX_PROFILE=off HELPER_MODEL_ID=gpt-6-luna VISION_HELPER_MODEL=off CORTEX_LIFT_PLAN=false ENABLE_WEBTOOLS=false \
  CORTEX_UPDATE_POLICY=off CORTEX_TOOLS_AUTO_INSTALL=off OPENAI_API_KEY=not-a-key \
  CORTEX_PROXY_BASE_URL=http://127.0.0.1:8799/proxy SITE_MCP_URL=http://127.0.0.1:8799/mcp SITE_MCP_TOKEN=token-of-this-conversation \
  node worker.mjs conversation
```

`requests.jsonl` then holds every request the worker made. The stand-in is a script, not a model: it calls the one tool and then answers.

## Limits

- The stateless form has been tested against a scripted stand-in and in one real conversation on `gpt-6-luna` (a tool round, a restart and
  resume, replayed encrypted reasoning). Try it with your model before you rely on it.
- With a closed list on OpenAI, switch the stateless form on as well. Without it a later turn sends the previous response id together with
  the whole history (nothing is added or dropped; not tried against the provider).
- A listed `MemoryRecall` answers `No executor found` under a closed list (it works without one). Do not list it.
- An image returned by an MCP tool reaches the model only as the text `[Image: image/png]`.
- On the chat-completions form an error result, the refusal of an unlisted call included, is sent with the prefix `ERROR: `.
- On the Responses form an answer that holds reasoning and no text raises an error instead of the closing request.
- A response recorded before the setting was on, made by another model, or holding a provider-hosted tool call is sent back without its
  reasoning.
- The first turn of a conversation makes one extra request, to the helper model, for the session title.
- Nothing here redacts personal data: whatever your tools return is sent to the model and written to the session file.
- With `streamMessage`, the events carry tool arguments and full tool results; forward only the text to your user.
- The server (`cortex-server`) holds one session per process. For several conversations use the library, one process each.
