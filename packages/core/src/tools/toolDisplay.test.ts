import { describe, it, expect } from 'vitest';
import { isModelFacingTool, modelFacingToolLine, modelFacingToolUseIds } from './toolDisplay.js';

describe('toolDisplay — model-facing tools are not printed in full (operator 2026-11-14)', () => {
  it('EndTurn in every naming form a provider naming handler produces', () => {
    for (const n of ['EndTurn', 'end_turn', 'end-turn', 'endTurn', 'ENDTURN', 'cortex__end_turn']) expect(isModelFacingTool(n), n).toBe(true);
  });
  it('ordinary tools and empty names are printed normally', () => {
    for (const n of ['Bash', 'bash', 'Read', 'nexus-browser__browse', 'end_turn_report', 'turn', '', undefined, null]) expect(isModelFacingTool(n as any), String(n)).toBe(false);
    expect(modelFacingToolLine('Bash')).toBeUndefined();
  });
  it('one short line instead of the attestation', () => {
    expect(modelFacingToolLine('end_turn', false)).toBe('turn check: accepted');
    expect(modelFacingToolLine('end_turn')).toBe('turn check');
    expect(modelFacingToolLine('EndTurn', true)).toBe('turn check: sent back');
  });
  it('a replay finds the ids of the model-facing calls (direct and nested blocks) and ignores the rest', () => {
    const blocks = [
      { type: 'text', text: 'x' },
      { type: 'tool_use', id: 'a1', name: 'EndTurn', input: {} },
      { type: 'tool_use', toolUse: { id: 'b2', name: 'end_turn', input: {} } },
      { type: 'tool_use', id: 'c3', name: 'Bash', input: {} },
      { type: 'tool_use', name: 'EndTurn' },
    ];
    expect(modelFacingToolUseIds(blocks)).toEqual(['a1', 'b2']);
    expect(modelFacingToolUseIds('nope')).toEqual([]);
    expect(modelFacingToolUseIds(undefined)).toEqual([]);
  });
});
