/**
 * Field defect: /continue on a session written by a headless run (the non-streaming loop, which records a file-history snapshot
 * between a tool call and its result) was refused: "Messages with role 'tool' must be a response to a preceding message with
 * 'tool_calls'". The stored file was well formed; the loader put the snapshot records into the model history, the repair took
 * every call before one for unanswered, added a synthetic result, and the real result followed it: two answers per call.
 *
 * The real path (resumeSession, then streamMessage) with a scripted provider: no network. The session is invented; only the
 * record shape is the reported one. Everything is written under a temp folder.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { CortexOrchestrator } from '../CortexOrchestrator.js';
import { APIClient } from '../APIClient.js';
import { buildModelView } from '../../session/compactBoundary.js';

// F224: every orchestrator built in this file is cleaned up in afterEach, before its folders are removed (also when a test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

const saved = { ...process.env };
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-pairing-'));
  process.env.HOME = dir; process.env.CORTEX_HOME = dir;
  process.env.DEEPSEEK_API_KEY = 'test-key';
  delete process.env.CORTEX_SUBAGENT;
});
// cleanup() does not wait for the harness's background writes (event appends, registry files): the pause lets them land before a removal.
afterEach(async () => { await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined))); await new Promise((r) => setTimeout(r, 150)); process.env = { ...saved }; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

class Provider extends APIClient {
  public requests: any[][] = [];
  override streamRequest(req: any): any {
    this.requests.push(req.messages);
    const final = { id: 'c1', object: 'chat.completion', created: 1, model: 'deepseek-v4-flash', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 } };
    async function* chunks(): AsyncGenerator<any> {
      yield { type: 'text_delta', delta: 'ok', data: {} };
      yield { type: 'message_stop', data: {} };
    }
    return { chunks: chunks(), finalMessage: Promise.resolve(final) };
  }
}

let n = 0;
const ts = () => new Date(Date.UTC(2026, 0, 1, 12, 0, n)).toISOString();
const rec = (type: 'user' | 'assistant', content: any) => {
  n++;
  return { uuid: `r${n}`, timestamp: ts(), type, message: { role: type, content }, model: { id: 'deepseek-flash', provider: 'deepseek', apiPattern: 'chat/completions' }, timeline: { sessionId: 'S', conversationId: 'C', turnNumber: 1 } };
};
const use = (id: string) => ({ type: 'tool_use', toolUse: { id, name: 'Bash', input: { command: 'true' }, metadata: {} } });
const think = () => ({ type: 'thinking', thinking: 'invented reasoning', thinkingMetadata: {} });
const result = (id: string) => rec('user', [{ type: 'tool_result', tool_use_id: id, tool_name: 'Bash', content: `ran ${id}`, is_error: false, metadata: {} }]);
const snapshot = () => { n++; return { type: 'file-history-snapshot', uuid: `snap${n}`, messageId: `m${n}`, timestamp: ts(), isSnapshotUpdate: true, snapshot: { trackedFileBackups: {} } }; };

function session(): any[] {
  n = 0;
  return [
    rec('user', 'an invented task'),
    rec('assistant', [think(), use('AbCd1234')]), result('AbCd1234'),
    rec('assistant', [use('call_00_w'), use('call_01_x'), use('call_02_y'), use('call_03_z')]), snapshot(),
    result('call_00_w'), result('call_01_x'), result('call_02_y'), result('call_03_z'),
    rec('assistant', [think(), use('call_00_b')]), snapshot(), result('call_00_b'),
    rec('assistant', [think(), use('call_00_c'), use('call_01_d')]), snapshot(), result('call_00_c'), result('call_01_d'),
    rec('assistant', [use('call_00_e')]), result('call_00_e'),
    rec('assistant', [{ type: 'text', text: 'done' }]),
  ];
}

async function resumeAndPrompt(records: any[], prompts: string[]) {
  const storage = path.join(dir, 'sessions'); fs.mkdirSync(storage, { recursive: true });
  const file = path.join(storage, 'S.jsonl');
  const stored = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(file, stored);
  const provider = new Provider();
  const orch: any = await createOrchestrator({
    defaultModelId: 'deepseek-flash', projectPath: dir, storageDir: storage, debug: false, useHelperModels: false, autoCompact: true,
    __apiClientOverride: provider,
  } as any, { enablePermissions: false });
  built.push(orch);
  await orch.resumeSession('S', dir);
  for (const prompt of prompts) for await (const chunk of orch.streamMessage(prompt)) void chunk;
  return { orch, provider, file, stored };
}

const lines = (messages: any[]) => messages.filter((m) => m.role !== 'system').map((m) =>
  m.role === 'tool' ? `tool:${m.tool_call_id}` : m.tool_calls ? `assistant:${m.tool_calls.map((t: any) => t.id).join(',')}` : m.role);

describe('resume of a session with file-history snapshots between calls and results', () => {
  it('sends every result once, behind its call, and leaves the stored file as it was', async () => {
    const { provider, file, stored } = await resumeAndPrompt(session(), ['a new invented prompt', 'and one more']);
    const expected = [
      'user',
      'assistant:AbCd1234', 'tool:AbCd1234',
      'assistant:call_00_w,call_01_x,call_02_y,call_03_z', 'tool:call_00_w', 'tool:call_01_x', 'tool:call_02_y', 'tool:call_03_z',
      'assistant:call_00_b', 'tool:call_00_b',
      'assistant:call_00_c,call_01_d', 'tool:call_00_c', 'tool:call_01_d',
      'assistant:call_00_e', 'tool:call_00_e',
      'assistant', 'user',
    ];
    expect(lines(provider.requests[0]!)).toEqual(expected);
    expect(JSON.stringify(provider.requests[0])).not.toContain('interrupted');
    // the second request starts with the first one's history, unchanged
    const history = (r: any[]) => r.filter((m) => m.role !== 'system').slice(0, expected.length - 1).map((m) => JSON.stringify(m));
    expect(history(provider.requests[1]!)).toEqual(history(provider.requests[0]!));
    expect(fs.readFileSync(file, 'utf-8').startsWith(stored)).toBe(true);
  }, 60_000);

  it('the model history holds no record without conversation', () => {
    const view = buildModelView(session() as any[]);
    expect(view.messages.map((m: any) => m.type)).not.toContain('file-history-snapshot');
    expect(view.messages).toHaveLength(session().length - 3);
  });

  it('a stored result whose call was cut away is sent as a note, not as a tool message', async () => {
    const records = session().slice(2); // the first call's message and the task are gone, its result is not
    const { provider } = await resumeAndPrompt(records, ['go on']);
    const sent = provider.requests[0]!.filter((m: any) => m.role !== 'system');
    expect(sent[0]).toMatchObject({ role: 'user' });
    expect(sent[0].content).toContain('[result of an earlier tool call that is no longer in this conversation] (Bash)\nran AbCd1234');
    expect(sent[1].tool_calls).toHaveLength(4);
  }, 60_000);
});

describe('a chained Responses request sends only what came after the held response', () => {
  it('its results keep their form: the provider holds their calls', () => {
    const history: any[] = [rec('user', 'go'), rec('assistant', [use('call_held')]), result('call_held')];
    const orch: any = Object.create((CortexOrchestrator as any).prototype);
    orch.messageHistory = history; orch.lastResponseId = 'resp_1';
    orch.injectedApiContent = new Map(); orch.hookContextByUuid = new Map(); orch.canonicalConversionCache = new Map();
    const chained = orch.convertToCanonicalMessages(history.slice(2));
    expect(chained.map((m: any) => m.content[0].type)).toEqual(['tool_result']);
    // without a chain the same orphan is a note
    orch.lastResponseId = null; orch.messageHistory = history.slice(2); orch.canonicalConversionCache = new Map();
    expect(orch.convertToCanonicalMessages(history.slice(2))[0].content[0].type).toBe('text');
  });
});
