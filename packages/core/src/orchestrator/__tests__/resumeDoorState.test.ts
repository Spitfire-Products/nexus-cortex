/** 2026-12-10: a resumed session that already acted does not go back through the narrow door. */
import { describe, it, expect } from 'vitest';
import { resumedHistoryHasToolResult, mcpServerOfTool } from '../CortexOrchestrator.js';

describe('resumedHistoryHasToolResult', () => {
  it('finds a tool result in the stored shapes', () => {
    expect(resumedHistoryHasToolResult([{ type: 'user', message: { role: 'user', content: 'hi' } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }])).toBe(true);
    expect(resumedHistoryHasToolResult([{ role: 'tool', content: 'ok' }])).toBe(true);
    expect(resumedHistoryHasToolResult([{ role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }])).toBe(true);
  });
  it('a session that never acted keeps the door', () => {
    expect(resumedHistoryHasToolResult([])).toBe(false);
    expect(resumedHistoryHasToolResult([{ type: 'user', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }, { type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }])).toBe(false);
  });
});

describe('mcpServerOfTool', () => {
  it('names the server from the field, the metadata, or the name prefix', () => {
    expect(mcpServerOfTool({ name: 'a__b', serverName: 'srv' })).toBe('srv');
    expect(mcpServerOfTool({ name: 'nexus-librarian__corpus_list', metadata: { serverName: 'nexus-librarian' } })).toBe('nexus-librarian');
    expect(mcpServerOfTool({ name: 'nexus-ontology__data_query' })).toBe('nexus-ontology');
    expect(mcpServerOfTool({ name: 'plain' })).toBe('unknown');
  });
});
