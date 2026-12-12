/**
 * inProcessEnv: the in-process transport sets the listed variables in THIS process just before it calls the factory — how a sub-agent gets the
 * librarian READ-ONLY (LIBRARIAN_READONLY=1 → the package leaves its configuration tools out). Real McpClient + a stand-in factory module that
 * mimics the package's switch (no mocks of the client).
 */
import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { McpClient } from '../McpClient.js';

const dir = path.join(__dirname, '.tmp-inprocess-env');   // inside the package so @modelcontextprotocol/sdk resolves
const mod = path.join(dir, 'index.mjs');
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); delete process.env.LIBRARIAN_READONLY; });
beforeEach(() => {
  delete process.env.LIBRARIAN_READONLY; fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(mod, `import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
export function createLibrarianMCP() {
  const server = new McpServer({ name: 'fake-librarian', version: '0' });
  server.tool('corpus_search', 's', async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  if (process.env.LIBRARIAN_READONLY !== '1') server.tool('corpus_add', 'a', async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  return server;
}
`);
});

const toolsOf = async (inProcessEnv?: Record<string, string>) => {
  const c = new McpClient({ name: 'nexus-librarian', transport: 'inprocess', inProcessModule: mod, inProcessFactory: 'createLibrarianMCP', ...(inProcessEnv ? { inProcessEnv } : {}) });
  await c.connect(); const names = (await c.discoverTools()).map((t) => t.name).sort(); await c.disconnect(); return names;
};

describe('McpClient inprocess + inProcessEnv', () => {
  it('without inProcessEnv the factory sees the process as it is (all tools)', async () => { expect(await toolsOf()).toEqual(['corpus_add', 'corpus_search']); });
  it('with LIBRARIAN_READONLY=1 the factory leaves the configuration tool out', async () => { expect(await toolsOf({ LIBRARIAN_READONLY: '1' })).toEqual(['corpus_search']); expect(process.env.LIBRARIAN_READONLY).toBe('1'); });
});
