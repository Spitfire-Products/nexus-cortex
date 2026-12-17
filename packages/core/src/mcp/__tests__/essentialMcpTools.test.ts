/**
 * Curated essential sets of pinned MCP servers: which tools go into every request, which stay deferred (found through SearchTools).
 */
import { describe, it, expect } from 'vitest';
import { ESSENTIAL_MCP_TOOLS, isEssentialMcpTool } from '../essentialMcpTools.js';

describe('essential MCP tools', () => {
  it('library surface: the question tools are direct, the setup tools are deferred', () => {
    for (const t of ['corpus_search', 'corpus_answer', 'corpus_list']) expect(isEssentialMcpTool('nexus-librarian', t)).toBe(true);
    for (const t of ['corpus_add', 'corpus_remove', 'corpus_refresh']) expect(isEssentialMcpTool('nexus-librarian', t)).toBe(false);
  });
  it('data surface: ask, describe and propose are direct; detect / connect / approve / remove / raw SQL / the proposal list are deferred', () => {
    for (const t of ['data_query', 'data_describe', 'data_propose']) expect(isEssentialMcpTool('nexus-ontology', t)).toBe(true);
    for (const t of ['data_detect', 'data_connect', 'data_approve', 'data_remove', 'data_sql', 'data_proposals']) expect(isEssentialMcpTool('nexus-ontology', t)).toBe(false);
  });
  it('the browser set is unchanged and a server without a curated set keeps every tool pinned', () => {
    expect(ESSENTIAL_MCP_TOOLS['nexus-browser']!.size).toBe(19);
    expect(isEssentialMcpTool('nexus-browser', 'browse')).toBe(true);
    expect(isEssentialMcpTool('nexus-browser', 'extract_table')).toBe(false);
    expect(isEssentialMcpTool('some-user-server', 'anything')).toBe(true);
  });
});
