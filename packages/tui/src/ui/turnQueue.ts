/**
 * What the chalk REPL does with input that was typed while a turn ran, once the turn has ended: queued lines run in typed order, a slash
 * command goes to the command path and is never sent to the model as chat. (Policy: core commands/midTurnInput.ts.)
 */
import { drainQueuedInput } from '@nexus-cortex/core';

export interface QueuedInputSource {
  hasQueuedMessages(): boolean;
  getQueuedMessages(): string[];
}

export interface TurnQueueDeps {
  /** Run one turn with ordinary text (the model path). */
  processMessage: (text: string) => Promise<void>;
  /** Run one slash command through the idle command handler. */
  runCommand: (line: string) => Promise<void> | void;
}

export async function drainAfterTurn(source: QueuedInputSource, deps: TurnQueueDeps): Promise<void> {
  while (source.hasQueuedMessages()) {
    await drainQueuedInput(source.getQueuedMessages(), {
      sendChat: deps.processMessage,
      runCommand: (line) => deps.runCommand(line),
    });
  }
}
