# Secrets vault

nexus-cortex keeps API keys, tokens and passwords in an encrypted vault, `~/.cortex/secrets.enc`, instead of a plaintext `.env`
file. The harness uses the keys without the model ever seeing them, and an agent or script driving the harness never has to type a
passphrase.

```bash
cortex setup                       # keys you enter go to the vault (created on first use)
cortex secrets set GITHUB_TOKEN    # add one (masked prompt; or pipe it in / --from-env VAR)
cortex secrets list                # names + masked previews
/secrets                           # the interactive manager inside neoncortex / fuzzycortex
```

## How it works

- **Format.** The same encryption as the Nexus Terminal SECRETS window: PBKDF2-SHA256 (100,000 rounds) → AES-256-GCM, one
  ciphertext per secret. The file never holds a plaintext value. It is written owner-only (`0600`).
- **Unlocking, without prompts.** At startup the harness tries, in order: `CORTEX_SECRETS_KEY` (the key itself, in the environment) →
  `CORTEX_SECRETS_KEY_FILE` (a file holding it) → the OS keychain (`security` on macOS, `secret-tool` on Linux) →
  `~/.cortex/vault.key` (an owner-only key file, used on machines with no keychain such as servers and containers). If none works the
  vault stays locked and the harness runs without it; it never waits for input.
- **Precedence.** A real environment variable always wins, then the vault, then the `.env` files. A key set by your shell, a CI
  secret or a platform secrets store (Replit, Codespaces, …) is never overridden.

## Commands

| Command | What it does |
|---|---|
| `cortex secrets init [--passphrase]` | Create the vault. Default: a random key kept in the OS keychain, or in `~/.cortex/vault.key` without one. `--passphrase` makes your passphrase the key. |
| `cortex secrets status` | Whether a vault exists, whether it unlocked and how. |
| `cortex secrets set NAME [--provider p] [--stdin \| --from-env VAR]` | Store a value. Never on the command line: a masked prompt, a pipe, or the named variable. |
| `cortex secrets set NAME … [--expires <YYYY-MM-DD \| never>] [--remind <days \| off>]` | The same, with an expiry date and a reminder (below). |
| `cortex secrets expire NAME <YYYY-MM-DD \| never> [--remind <days \| off>]` | Change only the expiry date and reminder; the value is not asked for. |
| `cortex secrets get NAME [--reveal]` | Masked preview; `--reveal` prints the value. |
| `cortex secrets list [--json]` | Names, providers, masked previews, bindings. |
| `cortex secrets delete NAME` | Remove a secret and its bindings. |
| `cortex secrets bind NAME ENV_VAR [--tool T]` / `unbind ENV_VAR` | Let the agent's tools see a secret (below). |
| `cortex secrets import-env [--strip]` | Move keys from `~/.cortex/.env` into the vault; `--strip` blanks them in the file. |
| `cortex secrets exec [--only A,B] -- <command>` | Run any program with the vault's keys in its environment. |

`cortex setup` stores the keys you type in the vault and blanks any old plaintext copy in `~/.cortex/.env`. `--secrets-to env` keeps
the old behaviour (plaintext `.env`).

## Expiry and reminders

A secret can carry an expiry date (a calendar day in your time zone) and a reminder.

```bash
cortex secrets set GITHUB_TOKEN --expires 2027-12-27 --remind 14    # with the value (new or existing secret)
cortex secrets expire GITHUB_TOKEN 2027-12-27 --remind 14           # the date and reminder only; the value is not read or rewritten
cortex secrets expire GITHUB_TOKEN --remind off                     # keep the date, no reminder
cortex secrets expire GITHUB_TOKEN never                            # remove both
```

- The reminder is off unless you turn it on. Days before: 30, 14, 7, 3 or 1. It needs a date.
- A date belongs to a value. A `set` with a **different** value and no `--expires` removes the stored date and reminder and says
  so (`--json`: `expiryRemoved`, the old date in Unix milliseconds); set the new one with `cortex secrets expire`. The same value
  set again keeps both. `--remind` alone does not carry the old date over to a new value: no reminder is stored and the answer
  says that it needs a date. When editing in `/secrets` the stored date is in the form (the `Expires` field after the value), so it
  stays unless you change or empty it. `cortex setup` and the agent's `SecretsSet` tool say it too when a value they store
  removes a date.
- A `set` without `--provider`, `--type`, `--category` or `--note` keeps the stored ones.
- A date that has passed is accepted with a warning; one that cannot be read is refused and nothing is written.
- `cortex secrets list` shows the date and `expires in n days` / `expired n days ago`. In `/secrets`, adding or editing a secret
  asks for `Expires` and `Set reminder` after the value; on an edit, Enter on an empty value keeps the value.
- **Where the reminder shows.** One line per due secret, for example `GITHUB_TOKEN expires in 14 days (2027-12-27).`:
  - `cortex` commands: on stderr when the command ends, only when stderr is a terminal, and never with `--json` or `--quiet`.
  - `neoncortex` and `fuzzycortex`: a line at start.
  - the server: a line in its own log at start.
- **Each step once** per machine user: at the days you chose, then at 7, 3 and 1 day and when it has expired. A server running in
  the background writes its own log line without using up the step, so you are still told in the CLI or a TUI.
- The reminder is never part of a model request, a system message, a tool result or a session file, and a command started by the
  agent's own tools prints none.
- A locked vault gives no reminder.
- **An expired secret is still loaded** into the environment as before: the harness does not refuse your own keys because of a date
  you typed. It is only named as expired.
- What was shown is kept in `~/.cortex/secrets-reminders.json` (owner-only). It holds secret names, dates and reminder steps,
  never a value.
- The two fields are stored in the vault file as clear text beside the encrypted value. An older harness version opens the vault and
  ignores them, but its `set` on such a secret drops them.

## What the agent sees

The harness itself uses provider keys from the vault for its model calls. The agent's tools are stricter:

- **Tool processes get only bound secrets.** Commands the agent runs (shell, code execution, tmux, git/gh, artifacts) do not
  receive vault keys unless you bind them: `cortex secrets bind GITHUB_TOKEN GH_TOKEN` exposes `GITHUB_TOKEN` as `$GH_TOKEN` to every
  tool process; add `--tool Bash` to limit it to one tool. Environment variables you set yourself are passed through as before.
- **Every tool result is masked.** Any stored value that shows up in tool output, in plain, base64 or URL-encoded form, reaches
  the model and the screen as `«secret:NAME»`. The same masking applies to the harness's own logs of tool results.
- **`SecretsList`** lets the agent see names, providers and bindings (never values), so it can tell you which secret to bind
  instead of asking you to paste a key into the chat.
- **`SecretsSet`** (4.137.11+) is the agent's write path: when it obtains a key (a CLI printed it, a sign-up page showed it, you pasted
  it), it stores it encrypted, bound as `$NAME` for its shell by default, and masked from then on. Sources: `from_file` (a file a
  command wrote; `delete_file: true` removes the plaintext — the value never enters the conversation), `from_env`, or `value`. It
  creates the vault on first use, refuses to replace an existing secret without `overwrite: true`, and refuses to bind reserved
  names (`PATH`, `HOME`, `LD_*`, `NODE_OPTIONS`, `CORTEX_*`). The result reports the name, length and binding — never the value.
  The "keys never go in files" guard now points the agent at it.

**Limits.** This keeps values out of the model's context and out of processes you did not give them to. It is not a sandbox: tools
run as your OS user, so a deliberately hostile command could read `~/.cortex/vault.key` or query the keychain directly. Anything it
printed would still be masked, but a value it sent over the network would not. For stronger separation use a passphrase vault and
supply the key only to the harness (`CORTEX_SECRETS_KEY`), which tool processes never receive, or run tools in a sandbox.

## Headless and orchestrated use

- A container or VM with no keychain: `cortex secrets init` writes `~/.cortex/vault.key`; nothing else to do.
- Keeping the key off the disk: `CORTEX_SECRETS_KEY=… cortex secrets init`, then give the orchestrated harness the same variable.
- Mounting the key: `CORTEX_SECRETS_KEY_FILE=/run/secrets/cortex-vault-key`.
- Every subcommand works without a terminal and has `--json`.

## The browser library (`@nexus-cortex/browser`)

When nexus-cortex is installed alongside it, the local browser library reads from the same vault:

- **Helper keys** for captcha decisions and vision: `TYPESAFE_API_KEY` (Jev), `INCEPTION_API_KEY` (Mercury), `GOOGLE_API_KEY`
  (Gemma; `GEMINI_API_KEY` also accepted), from explicit options, then the environment, then the vault. No other secret is passed.
- **Proxy credentials by reference.** In `set_proxy` rules the model writes `«secret:NAME»` (or `{{secret:NAME}}`) for a username or
  password; the library substitutes the value before the browser uses the rule and masks it in the reply. Only secrets you opt in
  for the browser resolve: `cortex secrets bind PROXY_PASS PROXY_PASS --tool nexus-browser`. Opt-in exists because the model chooses
  the proxy server: an unrestricted reference would let a malicious page ask it to send any secret to an attacker's host.
- **External proxies are allowed by default** on your own machine (the hosted service's default-deny protects a shared, metered
  pool that does not exist locally). Set `NEXUS_BROWSER_PROXY=deny` to turn them off.
