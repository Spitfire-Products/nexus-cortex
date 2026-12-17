# @nexus-cortex/tui

Nexus Cortex interactive terminal UI (React/Ink) — the polished cockpit + launchers over @nexus-cortex/cli

Part of **[Nexus Cortex](https://github.com/Spitfire-Products/nexus-cortex)** — a multi-provider AI agent harness (direct library, optional HTTP server, terminal UIs).

```bash
npm install @nexus-cortex/tui
```

## Keys and terminal setup

`/help` lists every key. Four facts depend on your terminal, not on Cortex:

1. **New line: use `Ctrl+J`** (also `Alt+Enter`, or a backslash before Enter). It works in every terminal. `Shift+Enter` only works where
   the terminal sends something other than a plain Return for it; **Terminal.app and a default iTerm2 profile send a plain Return**, so
   `Shift+Enter` sends the line there.
2. **Word moves with `Alt+B` / `Alt+F` and `Alt+Backspace` need Option to be sent as Escape.** Terminal.app: Settings > Profiles > Keyboard >
   "Use Option as Meta key". iTerm2: Settings > Profiles > Keys > "Left Option key" = "Esc+". Without it Option types a character
   (`Ctrl+Left` / `Ctrl+Right` work with no setting).
3. **`Home` / `End` never reach the program in Terminal.app** (it keeps them for its own scrolling). Use `Ctrl+A` / `Ctrl+E`; they work
   everywhere.
4. **Terminal.app draws `[` and `]` marks in the margins of the rows where you pressed Return.** That is its own "Marks" feature, not Cortex
   (nothing like it is written to the terminal): hide them with View > Hide Marks (or Edit > Marks > turn off "Automatically Mark Prompt Lines").

`Ctrl+O` acts on a long paste first: more than 10 lines are shown as `[Pasted text #1 +199 lines]` (and sent in full); `Ctrl+O` swaps that
placeholder for the text and, pressed again, back. With no pasted block in the box it expands / collapses the document previews. The
footer says which one it will do. Keys typed while the terminal UI is still starting are kept and appear in the box.

`Ctrl+Z` undoes the last edit in the box, in both terminal UIs and in the line you type while a turn is running; **`Alt+Z` redoes it** (also `Ctrl+Shift+Z`, but only in
a terminal that sends it apart from `Ctrl+Z`: Terminal.app and most others send the same byte for both, so there it is undo only; `Alt+Z` needs the Option
setting from point 2, and without it a Mac terminal types the character `Ω` for Option+Z, which the box takes as redo while there is something to redo
and types as an ordinary `Ω` when there is not). Typing goes back a word at a time (a pause, a cursor move or a space ends a step); a paste (a collapsed block is one step), a delete or kill
(`Ctrl+W` / `Ctrl+U` / `Ctrl+K`), a `Ctrl+Y`, a history recall (Up / Down, `Ctrl+R` accept), `Esc Esc` or `Ctrl+C` clearing the box and Tab completion are each one step,
so you can walk back to what you had typed. 200 steps are kept; sending the message starts a new history. `Ctrl+Z` never suspends the program (`Ctrl+Y` stays "put
back what was deleted").

`Ctrl+R` searches the prompts you sent: type to narrow (`(reverse-i-search)`term': match`), `Ctrl+R` again for the next older match, `Enter` puts the
match in the box without sending it, `Esc` puts back what you had typed. Up / Down and `Ctrl+R` reach back across restarts: what you sent is kept in
`prompt-history.jsonl` under the Cortex home (`~/.cortex` or `$CORTEX_HOME/.cortex`): the newest 1000 prompts, readable by you only, a secret-looking
prompt stored masked, nothing longer than 4,000 characters (a pasted file) and nothing a schedule sent for you. `CORTEX_TUI_HISTORY=off` turns the file off.
In `/config`, start typing (or press `/`) to filter the settings by name or description.

A scheduled job (`cortex schedule`, see docs/schedule.md) starts in an open window once you have been quiet for a minute. Text left in the box does not
block it for good: with a draft in the box the job waits until you have typed nothing for `CORTEX_SCHEDULE_DRAFT_GRACE_MIN` minutes (default 10; `0` = never
run over a draft), runs, and the draft is back in the box with its cursor when the scheduled turn has ended (one muted line says so). Same in both terminal UIs.

See the [main README](https://github.com/Spitfire-Products/nexus-cortex#readme) for usage, architecture, and the full package list.

Apache-2.0 © Spitfire-Products
