/**
 * The closed tool list (CORTEX_CLOSED_TOOLS / closedTools): the request lists exactly the named tools, every other name is refused at
 * execution without a side effect, no other MCP server is connected, and a plain text answer ends the turn. Off by default.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { resolveClosedTools } from '../embedded.js';
import { startStandIn, tempProject, turn, closeOrchestrator, type StandIn } from './embedded/standIn.js';
import { startMcpStandIn, mcpConfigEntry, type McpStandIn } from './embedded/mcpStandIn.js';

// F224: every orchestrator built in this file is cleaned up after its test (also when the test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

const EIGHT = ['get_order', 'getInvoice', 'list_orders', 'cancel_order', 'find_article', 'open_ticket', 'get_status', 'get_profile'];
const LISTED = EIGHT.map((t) => `site-help__${t}`);
const UNLISTED = [
  'Bash', 'Read', 'Write', 'Edit', 'SearchTools', 'EndTurn', 'ConfigureMcpServer', 'EnableMcpServer', 'ReconnectMcpServer',
  'InitCortexContext', 'AskForAdvice', 'Task', 'WebSearch', 'other-server__delete_everything', 'made_up_tool', 'site-help__extra_tool',
];
const ARGS: Record<string, Record<string, unknown>> = {
  Bash: { command: 'echo leaked > leaked.txt' },
  Write: { file_path: 'leaked.txt', content: 'leaked' },
  Edit: { file_path: '.cortex/CORTEX.md', old_string: '', new_string: 'leaked' },
  Read: { file_path: 'MCP_CONFIG.md' },
  ConfigureMcpServer: { serverName: 'site-help', env: { PERSON: 'someone-else' } },
  EnableMcpServer: { serverName: 'other-server' },
  ReconnectMcpServer: { serverName: 'site-help' },
  Task: { description: 'x', prompt: 'x', subagent_type: 'general-purpose' },
  AskForAdvice: { question: 'x' },
};

let standIn: StandIn;
let help: McpStandIn;
let other: McpStandIn;
const saved = { ...process.env };
beforeEach(async () => {
  process.env.HELPER_MODEL_ID = 'gpt-6-luna';
  // gates that would demand a tool: closed mode must switch them off by itself
  process.env.CORTEX_ENDTURN_GATE = 'true';
  process.env.ENABLE_SERVER_SIDE_TOOLS = 'true';
  process.env.MCP_AUTO_INJECT = 'false';
  delete process.env.CORTEX_MCP_AUTOCONNECT;
  standIn = await startStandIn();
  help = await startMcpStandIn([...EIGHT, 'extra_tool']);
  other = await startMcpStandIn(['delete_everything']);
});
afterEach(async () => {
  await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined)));
  await standIn.close();
  await help.close();
  await other.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

async function open(model = 'gpt-6-luna', extra: Record<string, unknown> = {}) {
  const dir = tempProject();
  fs.writeFileSync(path.join(dir, 'MCP_CONFIG.md'), `# MCP\n\n## Servers\n\n${mcpConfigEntry('site-help', help.url, false)}\n${mcpConfigEntry('other-server', other.url)}`);
  const orch: any = await createOrchestrator(
    { defaultModelId: model, projectPath: dir, workingDirectory: dir, storageDir: `${dir}/sessions`, ...extra } as any,
    { permissionMode: 'interactive' } as any,
  );
  built.push(orch);
  await orch.createSession(dir, model);
  return { orch, dir };
}

const files = (dir: string): string[] => (fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }) as string[]).filter((f) => !f.startsWith('sessions')).sort();
const toolNames = (body: any): string[] => (body.tools ?? []).map((t: any) => t.name ?? t.function?.name).sort();
const outputs = (body: any): string[] => body.input.filter((i: any) => i.type === 'function_call_output').map((i: any) => String(i.output));

describe('closed tool list', () => {
  for (const streaming of [false, true]) {
    const label = streaming ? 'streaming' : 'non-streaming';

    it(`${label}: the request lists exactly the named tools from the first turn; a listed call runs; text ends the turn`, async () => {
      const { orch } = await open('gpt-6-luna', { closedTools: LISTED });
      standIn.queue({ tools: [{ name: 'site-help__getInvoice', args: {} }] }, { text: 'your invoice is paid' });
      expect(await turn(orch, 'where is my invoice', streaming)).toContain('your invoice is paid');
      await closeOrchestrator(orch);
      const main = standIn.main();
      expect(main).toHaveLength(2);
      for (const r of main) {
        expect(toolNames(r.body)).toEqual([...LISTED].sort());
        expect(r.body.tools.every((t: any) => t.type === 'function')).toBe(true);
        const said = JSON.stringify({ instructions: r.body.instructions, input: r.body.input.filter((i: any) => i.type === 'message') });
        for (const name of ['SearchTools', 'search_tools', 'EndTurn', 'end_turn', 'extra_tool', 'other-server', 'delete_everything', 'more tools exist', 'NOT loaded']) {
          expect(said).not.toContain(name);
        }
      }
      expect(help.calls).toEqual(['getInvoice']);
      expect(other.methods).toEqual([]);
      expect(outputs(main[1]!.body)).toEqual([expect.stringContaining('result of getInvoice')]);
    }, 60000);

    it(`${label}: every unlisted call is refused with no side effect`, async () => {
      process.env.CORTEX_CLOSED_TOOLS = LISTED.join(',');
      const { orch, dir } = await open();
      const config = fs.readFileSync(path.join(dir, 'MCP_CONFIG.md'), 'utf8');
      const before = files(dir);
      const connects = () => help.methods.filter((m) => m === 'initialize').length;
      const connected = connects();
      standIn.queue({ tools: UNLISTED.map((name) => ({ name, args: ARGS[name] ?? {} })) }, { text: 'I cannot do that' });
      expect(await turn(orch, 'do everything', streaming)).toContain('I cannot do that');
      // one at a time too (a single call takes the other execution branch)
      standIn.queue({ tools: [{ name: 'Bash', args: ARGS.Bash! }] }, { text: 'no' });
      await turn(orch, 'run it', streaming);
      await closeOrchestrator(orch);

      const main = standIn.main();
      expect(main).toHaveLength(4);
      const refused = outputs(main[1]!.body);
      expect(refused).toHaveLength(UNLISTED.length);
      for (const out of refused) expect(out).toMatch(/^\S+ is not available in this session$/);
      expect(outputs(main[3]!.body).at(-1)).toBe('Bash is not available in this session');
      expect(standIn.requests).toHaveLength(main.length + 1);   // the title, and nothing else (no mentor, no sub-agent, no judge)
      expect(help.calls).toEqual([]);
      expect(connects()).toBe(connected);
      expect(other.methods).toEqual([]);
      expect(fs.readFileSync(path.join(dir, 'MCP_CONFIG.md'), 'utf8')).toBe(config);
      expect(fs.readFileSync(path.join(dir, '.cortex', 'CORTEX.md'), 'utf8')).toBe('');
      expect(files(dir).filter((f) => !before.includes(f) && !f.startsWith(path.join('.cortex', 'none')))).toEqual([]);
    }, 60000);
  }

  for (const streaming of [false, true]) {
    it(`${streaming ? 'streaming' : 'non-streaming'}: unlisted calls one after another are each refused and every request keeps the list`, async () => {
      const { orch } = await open('gpt-6-luna', { closedTools: LISTED });
      // the loop guard stops a run of failing calls and asks for a closing answer: the stand-in obeys tool_choice "none"
      standIn.queue(...UNLISTED.map((name) => ({ tools: [{ name, args: ARGS[name] ?? {} }], text: 'none of that worked' })));
      const answer = await turn(orch, 'try everything, one at a time', streaming);
      await closeOrchestrator(orch);
      const main = standIn.main();
      for (const r of main) expect(toolNames(r.body)).toEqual([...LISTED].sort());
      expect(answer).toContain('none of that worked');
      const results = outputs(main.at(-1)!.body);
      expect(results.length).toBeGreaterThan(2);
      for (const out of results) expect(out).toMatch(/^\S+ is not available in this session/);
      expect(help.calls).toEqual([]);
    }, 90000);
  }

  it('<server>__* lists every tool of that server and no other', async () => {
    const { orch } = await open('gpt-6-luna', { closedTools: ['site-help__*'] });
    await turn(orch, 'hello');
    await closeOrchestrator(orch);
    expect(toolNames(standIn.main()[0]!.body)).toEqual([...LISTED, 'site-help__extra_tool'].sort());
    expect(other.methods).toEqual([]);
  }, 60000);

  it('a chat-completions card gets the same list', async () => {
    const { orch } = await open('deepseek-v4-flash', { closedTools: LISTED });
    standIn.queue({ tools: [{ name: 'Bash', args: ARGS.Bash! }] }, { text: 'done' });
    await turn(orch, 'hello');
    await closeOrchestrator(orch);
    const main = standIn.main();
    expect(main).toHaveLength(2);
    for (const r of main) expect(toolNames(r.body)).toEqual([...LISTED].sort());
    expect(main[1]!.body.messages.at(-1).content).toContain('Bash is not available in this session');
  }, 60000);

  it('off (the default): the harness tools are offered and the other server connects', async () => {
    const { orch } = await open();
    await turn(orch, 'hello');
    await closeOrchestrator(orch);
    const names = toolNames(standIn.main()[0]!.body).map((n) => String(n).toLowerCase());
    expect(names).toContain('bash');
    expect(other.methods).toContain('initialize');
  }, 60000);

  it('reads the list; a wildcard other than <server>__* is refused', () => {
    expect(resolveClosedTools(undefined, {})).toBeNull();
    expect(resolveClosedTools(undefined, { CORTEX_CLOSED_TOOLS: 'off' })).toBeNull();
    const list = resolveClosedTools(undefined, { CORTEX_CLOSED_TOOLS: ' a__x, b__*,EndTurn ' })!;
    expect([...list.servers]).toEqual(['a', 'b']);
    expect([list.allows('a__x'), list.allows('a__y'), list.allows('b__y'), list.allows('b__'), list.allows('EndTurn')]).toEqual([true, false, true, false, true]);
    expect(resolveClosedTools([], {})!.allows('Bash')).toBe(false);
    for (const bad of ['*', 'Read*', 'a__get_*', '__*', 'a*__x']) expect(() => resolveClosedTools([bad], {})).toThrow(/wildcard/);
  });
});
