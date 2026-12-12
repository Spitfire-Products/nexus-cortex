/**
 * The librarian's setup tools (corpus_add / corpus_remove / corpus_refresh) and the ontology's (data_connect / data_approve / data_remove) are WRITE-class MCP
 * tools (2026-12-10): they ask the user like Write/Edit do (graylist tier: asked unless auto-approve / YOLO), under every permission profile;
 * corpus_list / corpus_search / corpus_answer, data_describe / data_query / data_sql / data_detect and every other tool name pass through untouched.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDefaultPolicies } from '../../../orchestrator/OrchestratorFactory.js';
import { PermissionsMiddleware } from '../../PermissionsMiddleware.js';
import { mcpWriteToolsPolicy } from '../DefaultPolicies.js';
import { isMcpWriteToolName, mcpWriteToolName, MCP_WRITE_TOOLS } from '../mcpWriteTools.js';

let dir: string | undefined;
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = undefined; });
const ctx = (autoApproveActions = false) => ({ sessionId: 's', conversationId: 'c', turnNumber: 1, modelId: 'm', config: {}, approvalMode: { autoApproveActions } }) as any;

async function check(tool: string, opts: { profile?: 'dev' | 'prod' | 'none'; answer?: boolean; auto?: boolean; yolo?: boolean; input?: (dir: string) => object } = {}) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpw-'));
  const profile = opts.profile ?? 'none';
  if (profile !== 'none') {
    fs.mkdirSync(path.join(dir, '.cortex'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cortex', `permissions.${profile}.json`), JSON.stringify(profile === 'dev'
      ? { name: 'dev', defaultPolicy: 'allow', policies: [{ type: 'bash-command', name: 'bash', priority: 80, enabled: true, allowedCommands: ['*'] }] }
      : { name: 'prod', defaultPolicy: 'deny', policies: [{ type: 'whitelist', name: 'allow-reads', priority: 100, enabled: true, tools: ['Read', 'Grep', 'Glob'] }] }));
  }
  const resolved = await createDefaultPolicies({ permissionProfile: profile === 'none' ? undefined : profile, projectPath: dir, workingDirectory: dir } as any);
  const handler = { requestApproval: vi.fn().mockResolvedValue(opts.answer ?? false) };
  const mw = new PermissionsMiddleware({ policies: resolved.policies, defaultPolicy: resolved.defaultPolicy, approvalHandler: handler, ...(opts.yolo ? { bypassAll: true } : {}) } as any);
  const d = await mw.checkPermission(tool, opts.input ? opts.input(dir) : { path: '/some/docs', dry_run: true }, ctx(opts.auto));
  await mw.close();
  const req = handler.requestApproval.mock.calls[0]?.[0];
  return { allowed: d.allowed, asked: !!req, tier: req?.tier as string | undefined, reason: String(req?.reason ?? '') };
}

describe('classification table', () => {
  it('only the three librarian and the three ontology setup tools are write-class, by (server, raw name)', () => {
    expect(MCP_WRITE_TOOLS).toEqual({ 'nexus-librarian': ['corpus_add', 'corpus_remove', 'corpus_refresh', 'corpus_scope'], 'nexus-ontology': ['data_connect', 'data_approve', 'data_remove'] });
    for (const t of ['data_connect', 'data_approve', 'data_remove']) { expect(mcpWriteToolName('nexus-ontology', t)).toBe(`nexus-ontology__${t}`); expect(isMcpWriteToolName(`nexus-ontology__${t}`)).toBe(true); expect(mcpWriteToolName('nexus-librarian', t)).toBeUndefined(); }
    for (const t of ['data_describe', 'data_query', 'data_sql', 'data_detect']) { expect(mcpWriteToolName('nexus-ontology', t)).toBeUndefined(); expect(isMcpWriteToolName(`nexus-ontology__${t}`)).toBe(false); }
    expect(mcpWriteToolName('nexus-librarian', 'corpus_add')).toBe('nexus-librarian__corpus_add'); expect(mcpWriteToolName('other', 'data_connect')).toBeUndefined();
    for (const t of ['corpus_add', 'corpus_remove', 'corpus_refresh', 'corpus_scope']) { expect(mcpWriteToolName('nexus-librarian', t)).toBe(`nexus-librarian__${t}`); expect(isMcpWriteToolName(`nexus-librarian__${t}`)).toBe(true); }
    for (const t of ['corpus_list', 'corpus_search', 'corpus_answer']) { expect(mcpWriteToolName('nexus-librarian', t)).toBeUndefined(); expect(isMcpWriteToolName(`nexus-librarian__${t}`)).toBe(false); }
    expect(mcpWriteToolName('other-server', 'corpus_add')).toBeUndefined(); expect(mcpWriteToolName(undefined, 'corpus_add')).toBeUndefined(); expect(isMcpWriteToolName('corpus_add')).toBe(false);
  });
});

describe('the policy through the real permission middleware', () => {
  for (const profile of ['none', 'dev', 'prod'] as const) {
    it(`[profile ${profile}] corpus_add asks (graylist, like Write/Edit); refused → not allowed; approved → allowed`, async () => {
      const no = await check('nexus-librarian__corpus_add', { profile, answer: false }); expect(no.asked).toBe(true); expect(no.tier).toBe('graylist'); expect(no.allowed).toBe(false); expect(no.reason).toMatch(/requires approval/);
      const yes = await check('nexus-librarian__corpus_add', { profile, answer: true }); expect(yes.asked).toBe(true); expect(yes.allowed).toBe(true);
    });
    it(`[profile ${profile}] the three write tools ask; the read tools and look-alikes never do`, async () => {
      for (const t of ['corpus_add', 'corpus_remove', 'corpus_refresh', 'corpus_scope']) expect((await check(`nexus-librarian__${t}`, { profile })).asked, t).toBe(true);
      for (const t of ['nexus-librarian__corpus_list', 'nexus-librarian__corpus_search', 'nexus-librarian__corpus_answer', 'other__corpus_add', 'corpus_add']) { const r = await check(t, { profile }); expect(r.asked, t).toBe(false); }
    });
  }
  for (const profile of ['none', 'dev', 'prod'] as const) {
    it(`[profile ${profile}] the ontology setup tools ask (graylist, with their own reason); data_query / data_detect / data_describe / data_sql never do`, async () => {
      for (const t of ['data_connect', 'data_approve', 'data_remove']) {
        const no = await check(`nexus-ontology__${t}`, { profile, answer: false, input: () => ({ kind: 'sqlite', path: '/data/shop.db', dry_run: true }) }); expect(no.asked, t).toBe(true); expect(no.tier).toBe('graylist'); expect(no.allowed).toBe(false); expect(no.reason).toMatch(/connects read-only and writes only the ontology's own config and draft files, never the database/); expect(no.reason).toMatch(/requires approval/);
        const yes = await check(`nexus-ontology__${t}`, { profile, answer: true }); expect(yes.allowed).toBe(true);
      }
      for (const t of ['nexus-ontology__data_query', 'nexus-ontology__data_detect', 'nexus-ontology__data_describe', 'nexus-ontology__data_sql', 'other__data_connect', 'data_connect']) { const r = await check(t, { profile }); expect(r.asked, t).toBe(false); }
    });
  }
  it('the librarian keeps its own wording (the reason is per server)', async () => {
    const r = await check('nexus-librarian__corpus_add'); expect(r.reason).toMatch(/changes the library the agent answers from/);
  });
  it('auto-approve ON → allowed without asking; YOLO (bypass) → allowed without asking — the same as Write', async () => {
    const auto = await check('nexus-librarian__corpus_add', { auto: true }); expect(auto.allowed).toBe(true); expect(auto.asked).toBe(false);
    const autoOnto = await check('nexus-ontology__data_connect', { auto: true }); expect(autoOnto.allowed).toBe(true); expect(autoOnto.asked).toBe(false); const yoloOnto = await check('nexus-ontology__data_remove', { yolo: true }); expect(yoloOnto.allowed).toBe(true); expect(yoloOnto.asked).toBe(false);
    const yolo = await check('nexus-librarian__corpus_add', { yolo: true }); expect(yolo.allowed).toBe(true); expect(yolo.asked).toBe(false);
    const write = await check('Write', { auto: true, input: (d) => ({ file_path: path.join(d, 'x.md'), content: 'x' }) }); expect(write.allowed).toBe(true); expect(write.asked).toBe(false);
  });
  it('the existing classification of built-in tools is untouched (Write still asks as graylist, Read still passes)', async () => {
    const w = await check('Write', { input: (d) => ({ file_path: path.join(d, 'x.md'), content: 'x' }) }); expect(w.asked).toBe(true); expect(w.tier).toBe('graylist');
    const r = await check('Read', { input: (d) => ({ file_path: path.join(d, 'x.md') }) }); expect(r.asked).toBe(false); expect(r.allowed).toBe(true);
  });
});

describe('dark identity: the policy is a pure pass-through for every other tool name', () => {
  it('returns { allowed: true } with no tier for built-in, browser, desktop and unprefixed names', async () => {
    for (const t of ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Task', 'EndTurn', 'nexus-browser__browse', 'nexus-browser__load_session', 'nexus-desktop__desktop', 'nexus-ontology__data_query', 'nexus-ontology__data_detect', 'data_connect', 'corpus_search', '']) {
      expect(await mcpWriteToolsPolicy.evaluate({ toolName: t, toolInput: {}, sessionId: 's', timestamp: new Date() } as any), t).toEqual({ allowed: true });
    }
  });
});
