/**
 * Field report 2026-12-12 (row 40): "the ontology block says 9 tools but I can only see 6-7 names". The announcement builds the "N tools:" count and the name list from
 * ONE array, so they cannot disagree and nothing is truncated; this pins that for a server with many tools (and for the real ontology / librarian tool counts) so a later
 * "first M shown" style change cannot slip in unnoticed. The code is unchanged by this pass.
 */
import { describe, expect, it } from 'vitest';
import { buildMcpAnnouncement } from '../mcpAnnouncement.js';

const tool = (server: string, n: string) => ({ name: `${server}__${n}`, serverName: server });
const block = (text: string | null, server: string): string => { const t = text ?? ''; const i = t.indexOf(`## ${server}\n`); return t.slice(i, t.indexOf('\n', t.indexOf('\n', i) + 1)); };

describe('announcement: the N in "N tools:" is the number of names listed', () => {
  it('7 ontology tools -> "7 tools:" and exactly 7 names, none cut off', () => {
    const names = ['data_describe', 'data_query', 'data_sql', 'data_detect', 'data_connect', 'data_approve', 'data_remove'];
    const { text } = buildMcpAnnouncement(names.map((n) => tool('nexus-ontology', n)), { firstTurn: true, optionalAnnounced: false });
    const head = block(text, 'nexus-ontology'); expect(head).toContain('\n7 tools: '); const list = head.split('\n7 tools: ')[1]!.split(', '); expect(list).toHaveLength(7); expect(list.every((x) => x.startsWith('nexus-ontology__data_'))).toBe(true); expect(head).not.toContain('...');
  });
  it('any group size: count === names listed (25 tools, no "..."), and a server with one tool says "1 tools"', () => {
    const many = Array.from({ length: 25 }, (_, i) => tool('some-server', `t${i}`));
    const head = block(buildMcpAnnouncement(many, { firstTurn: true, optionalAnnounced: false }).text, 'some-server'); expect(head).toContain('\n25 tools: '); expect(head.split('\n25 tools: ')[1]!.split(', ')).toHaveLength(25); expect(head).not.toContain('...');
    expect(block(buildMcpAnnouncement([tool('one', 'a')], { firstTurn: true, optionalAnnounced: false }).text, 'one')).toContain('\n1 tools: one__a');
  });
});
