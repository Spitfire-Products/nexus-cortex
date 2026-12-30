/**
 * A resumed OpenAI Responses session either chains correctly (the stored response id WITH only the new messages) or sends the full history
 * without an id. New messages only AND no id would lose the conversation.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createOrchestrator } from '../OrchestratorFactory.js';
import { startStandIn, tempProject, turn, closeOrchestrator, type StandIn } from './embedded/standIn.js';

// F224: every orchestrator built in this file is cleaned up after its test (also when the test fails).
const built: Array<{ cleanup(): Promise<void> }> = [];

let standIn: StandIn | undefined;
afterEach(async () => { await Promise.all(built.splice(0).map((o) => o.cleanup().catch(() => undefined))); await standIn?.close(); standIn = undefined; });

const config = (dir: string) => ({ defaultModelId: 'gpt-6-luna', projectPath: dir, workingDirectory: dir, storageDir: `${dir}/sessions`, enableMcp: false });

async function firstTurnThenResume(streaming: boolean, editMeta?: (chain: any) => void) {
  standIn = await startStandIn();
  const dir = tempProject();
  let orch: any = await createOrchestrator(config(dir) as any, { permissionMode: 'interactive' } as any);
  built.push(orch);
  await orch.createSession(dir, 'gpt-6-luna');
  standIn.queue({ text: 'the first answer is heliotrope' });
  await turn(orch, 'remember the word cinnabar', streaming);
  const sid = orch.getSessionId();
  await closeOrchestrator(orch);

  if (editMeta) {
    for (const f of fs.readdirSync(`${dir}/sessions`, { recursive: true, encoding: 'utf8' })) {
      if (!f.endsWith(`${sid}.meta.json`)) continue;
      const file = path.join(dir, 'sessions', f);
      const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (meta.responsesApiChain) { editMeta(meta.responsesApiChain); fs.writeFileSync(file, JSON.stringify(meta)); }
    }
  }

  orch = await createOrchestrator(config(dir) as any, { permissionMode: 'interactive' } as any);
  built.push(orch);
  await orch.resumeSession(sid, dir);
  standIn.queue({ text: 'the second answer' });
  const before = standIn.main().length;
  await turn(orch, 'what was the word', streaming);
  await closeOrchestrator(orch);
  return { body: standIn.main()[before]!.body, firstId: standIn.main()[before - 1]!.responseId! };
}

function expectNothingLost({ body, firstId }: { body: any; firstId: string }) {
  const input = JSON.stringify(body.input);
  expect(input).toContain('what was the word');
  if (body.previous_response_id) {
    expect(body.previous_response_id).toBe(firstId);
    expect(input).not.toContain('cinnabar');
  } else {
    expect(input).toContain('cinnabar');
    expect(input).toContain('heliotrope');
  }
}

describe('resume of an OpenAI Responses session', () => {
  for (const streaming of [false, true]) {
    const label = streaming ? 'streaming' : 'non-streaming';
    it(`${label}: the first request after a resume keeps the conversation`, async () => {
      const got = await firstTurnThenResume(streaming);
      expectNothingLost(got);
      expect(got.body.previous_response_id).toBe(got.firstId);
    }, 60000);

    it(`${label}: a chain saved without its provider (older session files) keeps it too`, async () => {
      expectNothingLost(await firstTurnThenResume(streaming, (chain) => { delete chain.lastResponseIdProvider; }));
    }, 60000);
  }
});
