/**
 * toolDisplay — which tool calls a surface should NOT print in full (operator 2026-11-14: "it isnt cohesive to read in the tui").
 *
 * `EndTurn` is the harness's finish gate: its INPUT is the model's attestation (citations / verification / self-review) and its RESULT
 * is an instruction written TO THE MODEL ("Now act on your own self-review … produce your final answer"). Both belong in the transcript
 * and the session file, never in the reader's view — printed, they put a wall of scaffolding between the last tool and the answer.
 * Surfaces show one short line for such a call instead. Decided here so every surface (fuzzycortex, neoncortex, anything on the
 * library) hides the same calls; the name arrives in whatever form the provider's naming handler used (EndTurn, end_turn, end-turn …).
 */
const MODEL_FACING = new Set(['endturn']);

const norm = (name: string): string => String(name || '').replace(/^.*__/, '').replace(/[_\-\s]/g, '').toLowerCase();

/** True for a tool whose call and result are written for the model, not the reader (EndTurn in any naming form). */
export function isModelFacingTool(name: string | undefined | null): boolean {
  return !!name && MODEL_FACING.has(norm(name));
}

/**
 * The one muted line a surface prints for a model-facing call (undefined = print the call normally):
 *   turn check: accepted   — the result came back fine
 *   turn check: sent back  — the result was an error (the gate or the judge returned the finish)
 *   turn check             — no result known yet (a replayed call without its result)
 * "accepted with a gap" / "sent back (1 of 2)" come from the library's own log lines (orchestrator/turnCheckLog.ts).
 */
export function modelFacingToolLine(name: string | undefined | null, isError?: boolean): string | undefined {
  if (!isModelFacingTool(name)) return undefined;
  if (isError === undefined) return 'turn check';
  return isError ? 'turn check: sent back' : 'turn check: accepted';
}

/**
 * The ids of the model-facing tool calls in a message's content blocks (`tool_use` blocks, direct or nested under `toolUse`), so a replay
 * of a saved session can recognise their `tool_result` blocks, which carry only the id.
 */
export function modelFacingToolUseIds(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return [];
  const ids: string[] = [];
  for (const b of blocks as Array<any>) {
    if (!b || b.type !== 'tool_use') continue;
    const name = b.toolUse?.name ?? b.name;
    const id = b.toolUse?.id ?? b.id;
    if (isModelFacingTool(name) && typeof id === 'string' && id) ids.push(id);
  }
  return ids;
}
