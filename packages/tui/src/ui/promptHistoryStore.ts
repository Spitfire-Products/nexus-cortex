/**
 * The prompts a person sent, as fuzzycortex holds them: one list for the whole process, filled once from the history file (core promptHistory,
 * newest last; CORTEX_TUI_HISTORY=off keeps it in memory only) and grown by `recordSent`. The idle prompt (RawInput: Up / Down, Ctrl+R) and the
 * mid-turn composer (PersistentInput: a message queued during a turn) share it, so a queued message is in the history too.
 */
import { loadPromptHistory, recordPrompt } from '@nexus-cortex/core';

export const inputHistory: string[] = [];
let loaded = false;

export function ensureHistoryLoaded(): void {
  if (loaded) return;
  loaded = true;
  inputHistory.splice(0, inputHistory.length, ...loadPromptHistory());
}

/** A PERSON sent this text (full text, pastes expanded): added to the list (an adjacent duplicate is not) and, when new, written to the file. */
export function recordSent(text: string): void {
  ensureHistoryLoaded();
  inputHistory.splice(0, inputHistory.length, ...recordPrompt(inputHistory, text));
}
