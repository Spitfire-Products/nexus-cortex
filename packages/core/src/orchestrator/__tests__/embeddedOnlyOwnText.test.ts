/**
 * A closed conversation holds no text of the library's own. The test drives conversations that provoke it (failing tools, refused calls,
 * first-turn Read and Grep, a passed deadline, ten user turns, a resume) and asserts EQUALITY: every request's instructions and input are
 * rebuilt from what this test fed in (the system text file, the user messages, the items the stand-in answered with, what the tools
 * returned) plus the two sentences the document quotes. A library text from any site, known or not, breaks the equality.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createExecutorRegistry } from '@nexus-cortex/executors';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { closedRefusal, CLOSING_ANSWER_INSTRUCTION, resolveClosedTools } from '../embedded.js';
import { startStandIn, tempProject, turn, closeOrchestrator, type StandIn, type Captured } from './embedded/standIn.js';
import { startMcpStandIn, mcpConfigEntry, type McpStandIn } from './embedded/mcpStandIn.js';

// F224: every orchestrator built in this file is cleaned up after its test (also when the test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

const MCP = ['get_order', 'getInvoice', 'list_orders', 'cancel_order', 'fail_lookup', 'slow_report', 'get_status', 'get_profile'];
const LISTED = [...MCP.map((t) => `site-help__${t}`), 'Read', 'Grep'];
const SYSTEM = '  You are the help desk.\nAnswer from the tools only.\n\n';

let standIn: StandIn;
let help: McpStandIn;
const saved = { ...process.env };
beforeEach(async () => {
  standIn = await startStandIn();
  help = await startMcpStandIn(MCP, ['fail_lookup']);
});
afterEach(async () => {
  await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined)));
  await standIn.close();
  await help.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

/** The environment block of docs/embedded.md. */
function documentedEnvironment(promptFile: string): void {
  Object.assign(process.env, {
    CORTEX_PROFILE: 'off', DEFAULT_MODEL_ID: 'gpt-6-luna', HELPER_MODEL_ID: 'gpt-6-luna', MENTORSHIP_ENABLED: 'false',
    VISION_HELPER_MODEL: 'off', ENABLE_SERVER_SIDE_TOOLS: 'false', ENABLE_WEBTOOLS: 'false', CORTEX_BROWSE_TOOL: 'off',
    CORTEX_LIFT_PLAN: 'false', CORTEX_RECORD_DECISIONS: 'false', CORTEX_LOOKUP_PRIOR_DECISIONS: 'false', CORTEX_UPDATE_POLICY: 'off',
    CORTEX_TOOLS_AUTO_INSTALL: 'off', MAX_TOOL_ITERATIONS: '8', CORTEX_SYSTEM_PROMPT_FILE: promptFile, SITE_MCP_TOKEN: 'token-of-this-test',
  });
}

/** Settings that make the library speak outside a closed list: they must change nothing here. */
const PROVOKING = {
  CORTEX_RECORD_DECISIONS: 'true', CORTEX_LOOKUP_PRIOR_DECISIONS: 'true', CORTEX_ENDTURN_GATE: 'true', ENABLE_SERVER_SIDE_TOOLS: 'true',
  MENTORSHIP_ENABLED: 'true', CORTEX_BUDGET_VISIBILITY: 'on', CORTEX_TURN_STATUS: 'on', CORTEX_COMPACTION_THRESHOLD_TOKENS: '50', CORTEX_EMPTY_TURN_CONTINUE: 'true',
};

/** A card may write a built-in name its own way on the wire (`read`); the list holds the harness names. */
const listedAs = (wire: string): string | undefined => LISTED.find((n) => n.toLowerCase() === wire.toLowerCase());
const userItem = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });

describe('closed list: every request holds only what was fed in', () => {
  for (const streaming of [false, true]) {
    it(`${streaming ? 'streaming, with provoking settings' : 'non-streaming, documented environment'}`, async () => {
      const dir = tempProject();
      const promptFile = path.join(dir, 'help-prompt.md');
      fs.writeFileSync(promptFile, SYSTEM);
      const notes = path.join(dir, 'notes.txt');
      fs.writeFileSync(notes, 'alpha order 17\nbeta order 18\n');
      // a project file and a repository-style note the library would otherwise send
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Project rules.\n');
      fs.writeFileSync(path.join(dir, 'MCP_CONFIG.md'), `# MCP\n\n## Servers\n\n${mcpConfigEntry('site-help', help.url)}`);
      documentedEnvironment(promptFile);
      if (streaming) Object.assign(process.env, PROVOKING);

      // what the tools return: the executors are called here, directly, for Read and Grep
      const registry = createExecutorRegistry({ workingDirectory: dir, additionalDirectories: [], enableSandbox: true, allowedCommands: [], omitModelNotes: true });
      const direct = async (name: string, input: Record<string, unknown>) => String((await registry.execute(name, input, new AbortController().signal)).llmContent);
      const readArgs = { file_path: notes };
      const grepArgs = { pattern: 'order', path: dir, glob: 'notes.txt', output_mode: 'content' };
      const expectedOutput: Record<string, string> = { Read: await direct('Read', readArgs), Grep: await direct('Grep', grepArgs) };
      expect(expectedOutput.Read).toContain('alpha order 17');
      expect(expectedOutput.Read).not.toContain('system-reminder');
      expect(expectedOutput.Grep).toContain('beta order 18');
      for (const t of MCP) expectedOutput[`site-help__${t}`] = `result of ${t}`;
      expectedOutput['site-help__fail_lookup'] = 'fail_lookup failed: no such record';

      const config = { defaultModelId: 'gpt-6-luna', projectPath: dir, workingDirectory: dir, storageDir: `${dir}/sessions`, closedTools: LISTED, responsesStateless: 'openai' };
      let orch: any = await createOrchestrator(config as any, { permissionMode: 'interactive' } as any);
      built.push(orch);
      await orch.createSession(dir, 'gpt-6-luna');
      const session = orch.getSessionId();

      const turns: Array<{ text: string; from: number }> = [];
      const say = async (text: string, deadline = 60_000, ...steps: any[]) => {
        standIn.reset();
        standIn.queue(...steps);
        turns.push({ text, from: standIn.main().length });
        await turn(orch, text, streaming, { turnDeadlineMs: deadline });
      };
      const call = (name: string, args: Record<string, unknown> = {}) => ({ tools: [{ name, args }], text: 'closing answer' });

      await say('read my notes', 60_000, call('Read', readArgs), call('Grep', grepArgs), { text: 'two orders' });
      await say('look up 99', 60_000, ...Array.from({ length: 6 }, () => call('site-help__fail_lookup')), { text: 'not found' });
      await say('clean the disk', 60_000, ...Array.from({ length: 4 }, () => call('Bash', { command: 'echo x > leaked.txt' })), { text: 'I cannot' });
      await say('the long report', 1500, ...Array.from({ length: 6 }, () => call('site-help__slow_report')), { text: 'report done' });
      for (let i = 5; i <= 10; i++) await say(`question ${i}: where is order ${i}?`, 60_000, call('site-help__get_order'), { text: `order ${i} is on its way` });
      await closeOrchestrator(orch);

      orch = await createOrchestrator(config as any, { permissionMode: 'interactive' } as any);
      built.push(orch);
      await orch.resumeSession(session, dir);
      await say('and after the restart?', 60_000, { text: 'still here' });
      await closeOrchestrator(orch);

      // rebuild, request by request
      const main: Captured[] = standIn.main();
      const history: any[] = [];
      let closings = 0;
      let unrun = 0;
      // calls the MCP server really got, per tool: a call the turn was ended before has an empty result
      const got = new Map<string, number>();
      for (const c of help.calls) got.set(`site-help__${c}`, (got.get(`site-help__${c}`) ?? 0) + 1);
      const ran = (name: string): boolean => {
        if (!name.startsWith('site-help__')) return true;
        const left = got.get(name) ?? 0;
        got.set(name, left - 1);
        return left > 0;
      };
      for (let i = 0; i < main.length; i++) {
        const request = main[i]!;
        const previous = main[i - 1];
        if (previous) {
          history.push(...previous.output!);
          for (const item of previous.output!) {
            if (item.type !== 'function_call') continue;
            const listed = listedAs(item.name);
            const output = !listed ? closedRefusal(item.name) : ran(listed) ? expectedOutput[listed] : '';
            if (output === '') { unrun += 1; expect(request.body.tool_choice, `request ${i}: an unrun call only before a closing request`).toBe('none'); }
            history.push({ type: 'function_call_output', call_id: item.call_id, output });
          }
        }
        for (const t of turns.filter((x) => x.from === i)) history.push(userItem(t.text));
        if (request.body.tool_choice === 'none') { history.push(userItem(CLOSING_ANSWER_INSTRUCTION)); closings += 1; }
        expect(request.body.instructions, `request ${i} instructions`).toBe(SYSTEM);
        expect(request.body.input, `request ${i} input`).toStrictEqual(history);
        expect(request.body.tools.map((t: any) => listedAs(t.name) ?? t.name).sort(), `request ${i} tools`).toEqual([...LISTED].sort());
        expect(request.body.tools.every((t: any) => t.type === 'function')).toBe(true);
      }
      // the conversation did what it was meant to provoke
      expect(turns).toHaveLength(11);
      expect(unrun).toBeLessThanOrEqual(2);
      expect(closings).toBeGreaterThan(0);
      expect(help.calls.filter((c) => c === 'fail_lookup').length).toBeGreaterThanOrEqual(3);
      expect(help.calls.filter((c) => c === 'get_order')).toHaveLength(6);
      expect(fs.existsSync(path.join(dir, 'leaked.txt'))).toBe(false);
    }, 120000);
  }

  it('the tools that call models, start sub-agents or name unlisted tools are refused at start, by name', async () => {
    for (const name of ['AskForAdvice', 'Task', 'Browse', 'WebSearch', 'SearchTools']) {
      expect(() => resolveClosedTools(['Read', name], {})).toThrow(new RegExp(`${name} cannot be listed`));
      await expect(createOrchestrator({ defaultModelId: 'gpt-6-luna', closedTools: [name] } as any, {} as any)).rejects.toThrow(name);
    }
  }, 60000);

  it('the document quotes the two sentences word for word', () => {
    const doc = fs.readFileSync(new URL('../../../../../docs/embedded.md', import.meta.url), 'utf8');
    expect(doc).toContain(closedRefusal('<name>'));
    expect(doc).toContain(CLOSING_ANSWER_INSTRUCTION);
  });
});
