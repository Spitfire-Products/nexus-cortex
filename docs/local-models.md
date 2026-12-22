# Using your own local model server

Nexus Cortex can talk to any server that offers an OpenAI-compatible `/v1/chat/completions` endpoint: llama-server (from llama.cpp), LM Studio, vLLM, Ollama and similar. This page shows how to point the harness at one, and, for llama-server, which start options matter and how to check that the server is reusing work between turns.

The numbers on this page come from one small model. Read them as an example of the effect, not as what you will get.

## 1. Point the harness at your server

The harness has a model called `local`. It is configured from environment variables (set them in your shell or in `~/.cortex/.env`):

| Variable | Default | Meaning |
|----------|---------|---------|
| `LOCAL_MODEL_ENDPOINT` | `http://localhost:1234/v1/chat/completions` | The full URL of the chat completions endpoint, including the path. The default is LM Studio's. |
| `LOCAL_MODEL_CONTEXT_WINDOW` | `32768` | The context size (in tokens) your server is running with. The harness decides when to compact the conversation from this number (80% with a 4,000-token safety margin), so it must not be larger than what the server really has. |
| `LOCAL_MODEL_MAX_OUTPUT` | `4096` | The most tokens one reply may use. |
| `LOCAL_MODEL_SUPPORTS_TOOLS` | on | Set to `false` to send no tools. Anything else leaves tools on. |
| `LOCAL_MODEL_REASONING` | off | Set to `true` for a reasoning model whose server returns the thinking in a separate `reasoning_content` field. |
| `LOCAL_MODEL_API_KEY` | none | Only needed if your server demands a key. |

Then choose the model:

```bash
export LOCAL_MODEL_ENDPOINT=http://127.0.0.1:8080/v1/chat/completions
export LOCAL_MODEL_CONTEXT_WINDOW=32768
export DEFAULT_MODEL_ID=local        # the main model
export HELPER_MODEL_ID=local         # optional: also use it as the helper model
```

Tool calling needs the server to turn the model's tool calls into the standard `tool_calls` field. In llama-server that is the `--jinja` option; vLLM needs `--enable-auto-tool-choice`; LM Studio has a tool-support setting. Without it the model may write a tool call as plain text and nothing will run.

## 2. Starting llama-server

The options below are the ones that matter with this harness. They were checked against the `--help` text of llama.cpp build b13559; older or newer builds can differ, so run `llama-server --help` on yours.

```bash
llama-server -m model.gguf \
  -c 32768 \
  -np 1 \
  --jinja \
  --cache-ram 1024 \
  --port 8080
```

| Option | Why |
|--------|-----|
| `-c 32768` (`--ctx-size`) | The context size. Make it equal to `LOCAL_MODEL_CONTEXT_WINDOW`. The default is `0`, which means "whatever the model file says", and that may be far larger or smaller than what you set in the harness. |
| `-np 1` (`--parallel`) | The number of slots (a slot holds one conversation's context). The default is automatic. One slot suits one harness session at a time and keeps the previous prompt in a known place. Raise it only if several sessions share the server. |
| `--jinja` | Uses the model's own chat template, which is how tool calls are read and written. This build turns it on by default; passing it is harmless and makes older builds behave the same. |
| `--cache-ram 1024` | A limit, in MiB, on the memory the server may use to keep old prompts (see below). The default is `8192`; `0` disables the cache; `-1` removes the limit. |
| `--port 8080` | The default port in this build is `9931`. The server listens on `127.0.0.1` unless you pass `--host`. |

### Put a limit on the prompt cache in RAM

When a new prompt replaces the one in a slot, llama-server saves the old one in a memory cache so that it can come back cheaply. With no limit set, the default is 8,192 MiB, and every distinct prompt you send adds an entry. We saw one small-model server reach about 2 GiB of resident memory during a batch of unrelated prompts. For the small model we measured, one saved prompt of about 3,400 tokens took about 100 MiB, so the size of an entry depends on the model and the prompt length. Pick a limit that holds the few prompt shapes you really use and that fits your machine. `--cache-ram 1024` is a reasonable starting point for a model of under one billion parameters.

### Prompt reuse between turns

On each request the server compares the new prompt with the one it already holds and only reads the new part at the end, as long as the new prompt starts with exactly the same text (it compares tokens, not meaning). This is on by default (`--cache-prompt`). The harness only has to keep the beginning of the prompt the same from one request to the next, and mostly it does:

- **The system text is fixed for a running conversation.** The harness builds it once on the first turn and sends the same bytes on every later turn (`packages/core/src/orchestrator/staticSystemPromptPin.ts`). Things that change from turn to turn (the periodic reminder, notes about the repository state) are put into the newest user message instead of the system text (`packages/core/src/middleware/SystemMessageMiddleware.ts`).
- **The default system text is long.** About 32 KB of text in total, which is on the order of 8,000 tokens (our estimate from 4 characters per token; we did not run a tokenizer on it). That is the part worth reusing, and it is also a large share of a small context window.

What can still change the beginning, so that the server has to read more again:

- **The working directory and the date.** Both are written into the system text, close to its start (see `SYSTEM_PROMPT.md`, `ENVIRONMENT_INFO.md` and `WORK_QUALITY.md` in `packages/core/src/system-messages/messages/`). A new day, a different project folder, or a restarted or resumed session builds the text again, and everything after about the first thousand characters of the system text is then different. Expect one full read of the system text at the first request of such a session.
- **The list of tools.** It is part of the prompt, and the tool names are also listed in the tool guide inside the system text. The harness can begin a session with a smaller tool set and widen it after the first tool result, and with deferred tool loading, tools are added as they are enabled. Where this hurts depends on where your model's chat template puts the tool list; if it is placed first, a change makes the server read almost everything again.
- **Notes added to the newest user message.** The repository note and similar notes go into the newest user message of a request. By default the copy of that message that is sent with later requests does not carry them, so the shared start of two successive requests ends at that message. Everything before it (system text, tools, earlier turns) is still shared.
- **The project memory index and project files.** If you have them, they are part of the system text, so changing a memory or a project instruction file changes the text from that point on in the next new conversation.
- **Compaction.** When the harness compacts a long conversation it replaces the older turns with a summary, so the next request reads from where the history changed.

In short: within one conversation, the system text and the tools are mostly stable, and each turn only adds to the end. Across conversations, the start is stable only when the day, the folder and the tool set are the same.

Some models mix recurrent layers with attention layers (several recent small models do). For these, llama-server cannot go back to an arbitrary earlier point in a prompt; it can only resume from checkpoints it saved while reading the earlier prompt, and its log shows lines such as `created context checkpoint` and `restored context checkpoint`. In our measurements this made reuse smaller than the length of the shared start: with a shared start of 1,122 tokens, roughly 60% of it was reused. Models that use attention only do not have this limit. If you see less reuse than you expect, warm-up (next section) is the first thing to try.

## 3. Optional: warm-up and a prompt cache on disk

### Warm the server before the first real turn

The first request after the server starts has to read the whole system text and tool list. If you send one request that begins with the same system text and tools as your real ones, with a very small output limit, the server holds that start before you type your task. For this harness the simplest way is to send a short first message from the harness itself (for example, `hello`) and then go on with your task in the same session. We did not measure the harness's chat endpoint; our warm-up numbers below were taken with a prompt that was exactly the shared start, sent to the server's raw `/completion` endpoint with an output limit of 0 (the server still produced one token). Do not confuse this with llama-server's own `--warmup`, which is on by default and only runs one empty pass to get the compute kernels ready; it does not read your prompt.

### Keep prompts across restarts (experimental)

llama-server can write the prompts it drops from the memory cache into a directory and load them back after a restart. The `--help` text marks it as experimental, so its behaviour, options and file format may change between builds:

```bash
llama-server -m model.gguf -c 32768 -np 1 --jinja \
  --cache-ram 1024 \
  --cache-disk /path/to/prompt-cache \
  --cache-disk-max-size 2048
```

| Option | Default | Meaning |
|--------|---------|---------|
| `--cache-disk PATH` | disabled | The directory for the cache. It needs `--cache-ram` to be on. |
| `--cache-disk-max-size N` | `-1` (no limit) | The most MiB the directory may hold; the oldest files are removed first. Set one. |
| `--cache-disk-min-tokens N` | `1024` | Prompts with fewer tokens than this are not saved, because reading them again is faster than loading them. |

The files contain your prompts, which include your project's text. Keep the directory private to your user and delete it when you no longer need it. Use a separate directory for each model file.

## 4. Check that reuse works

Each response from llama-server carries a `timings` object. The fields to read are:

- `cache_n`: how many prompt tokens were taken from the cache;
- `prompt_n`: how many prompt tokens had to be read;
- `prompt_ms`: how long reading them took.

Send the same long request twice with a different last line and `"max_tokens": 1`, then look at the second response: `cache_n` should be most of the prompt and `prompt_ms` small. The server log also prints a line `prompt eval time = ... ms / N tokens` for every request; `N` is the number of tokens it had to read, not the number it reused. The lines `created context checkpoint` and `restored context checkpoint` show up for models that need checkpoints (see above). If a line is missing from your log, raise the log level (`-lv`, see `--help`). The harness does not read or show these fields today, so use `curl` or the server log.

## 5. What we measured (one small model, so do not generalise)

These are from a single model of 0.8 billion parameters, in a 4-bit file, served by llama-server b13559 on one Apple-silicon laptop that was short of memory at the time (so the times are upper bounds). They show the size of the effect, not what your model and machine will do.

| Situation | Time to read the prompt |
|-----------|-------------------------|
| A shared start of 1,122 tokens, after one warm-up request with that start | about 70 ms |
| The same request without warm-up | about 480 ms |
| First request after a server restart, with the disk cache on | about 70 ms (118 ms in total; the minimum prompt size was set to 256 tokens) |
| The same, cold (no disk cache) | about 1.2 s |

All of these used a raw prompt sent to the server's `/completion` endpoint, not the chat endpoint the harness uses. The saved prompt for the 1,122-token start took 71 MiB on disk; most of that was the state of the recurrent layers, not the tokens.

## 6. A caution about 4-bit files

A smaller file is faster and lighter, but 4-bit files of small models can lose much of what a fine-tune learned. In one test of a fine-tuned 0.8-billion-parameter model on tasks it had not seen, the 8-bit file scored 21 of 40, the same as before quantisation, while the 4-bit file scored 9 of 40. This is one model and one task, and nothing says your model will behave the same, but test a quantised file on your own task before you rely on it. If it falls short, try a 5-bit or 6-bit file, or the 8-bit one; in that test the in-between sizes lost less, but a small loss could not be ruled out.
