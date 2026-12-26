/** A minimal streamable-HTTP MCP server on 127.0.0.1 for the embedded-use tests: fixed tools, every request recorded. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface McpStandIn {
  url: string;
  /** every JSON-RPC method received */
  methods: string[];
  /** tool names called */
  calls: string[];
  close(): Promise<void>;
}

export async function startMcpStandIn(toolNames: string[], failing: string[] = []): Promise<McpStandIn> {
  const methods: string[] = [];
  const calls: string[] = [];
  const server = createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); return void res.end(); }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      methods.push(msg.method);
      if (msg.id === undefined) { res.writeHead(202); return void res.end(); }
      let result: unknown = {};
      if (msg.method === 'resources/list') result = { resources: [] };
      if (msg.method === 'prompts/list') result = { prompts: [] };
      if (msg.method === 'resources/templates/list') result = { resourceTemplates: [] };
      if (msg.method === 'initialize') result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stand-in', version: '1.0.0' } };
      if (msg.method === 'tools/list') result = { tools: toolNames.map((name) => ({ name, description: `Does ${name}`, inputSchema: { type: 'object', properties: {} } })) };
      if (msg.method === 'tools/call') { calls.push(msg.params.name); result = failing.includes(msg.params.name)
        ? { content: [{ type: 'text', text: `${msg.params.name} failed: no such record` }], isError: true }
        : { content: [{ type: 'text', text: `result of ${msg.params.name}` }] }; }
      const answer = () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      };
      if (msg.method === 'tools/call' && String(msg.params.name).startsWith('slow_')) return void setTimeout(answer, 900);
      answer();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    methods,
    calls,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

export const mcpConfigEntry = (name: string, url: string, autoStart = true): string =>
  `### ${name}\n**Status**: [OK] Enabled\n**Description**: test tools\n**Transport**: http\n**URL**: \`${url}\`\n**Auto-start**: ${autoStart}\n`;
