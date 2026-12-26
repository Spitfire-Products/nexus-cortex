/**
 * A scripted stand-in model on 127.0.0.1 for the embedded-use tests. It answers the OpenAI Responses API (JSON and SSE), chat completions and
 * the Messages API, and records every request body. Nothing leaves the machine: CORTEX_PROXY_BASE_URL sends each provider call here.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type Step = { tools: Array<{ name: string; args: Record<string, unknown> }>; text?: string } | { text: string };

export interface Captured {
  url: string;
  body: any;
  raw: string;
  title: boolean;
  /** the id this stand-in gave its answer (Responses) */
  responseId?: string;
  /** the output items this stand-in answered with (Responses) */
  output?: any[];
}

export interface StandIn {
  requests: Captured[];
  /** main (non-title) requests only */
  main(): Captured[];
  queue(...steps: Step[]): void;
  /** drop the steps not yet used */
  reset(): void;
  close(): Promise<void>;
}

const bare = (s: string) => s.toLowerCase().replace(/_/g, '');

/** The wire name the request itself lists for a tool (so a script can say `Glob` whatever the card's naming is). */
function listedName(body: any, wanted: string): string {
  const names: string[] = (body?.tools ?? []).map((t: any) => t?.name ?? t?.function?.name).filter(Boolean);
  return names.find((n) => n === wanted) ?? names.find((n) => bare(n) === bare(wanted)) ?? wanted;
}

export async function startStandIn(): Promise<StandIn> {
  const requests: Captured[] = [];
  const steps: Step[] = [];
  let n = 0;

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('url') ?? req.url ?? '';
      let body: any = {};
      try { body = JSON.parse(raw); } catch { /* not JSON */ }
      const title = !body.tools && /concise[^"]{0,40}title/i.test(raw);
      requests.push({ url, body, raw, title });
      const step: Step = title ? { text: 'A scripted title' } : (steps.shift() ?? { text: `scripted answer ${n + 1}` });
      n += 1;
      requests[requests.length - 1]!.responseId = `resp_${n}`;
      const calls = 'tools' in step && body.tool_choice !== 'none' ? step.tools.map((t, i) => ({ id: `call_${n}_${i}`, name: listedName(body, t.name), args: JSON.stringify(t.args) })) : [];
      const text = step.text ?? '';
      const json = (o: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

      if (url.includes('/responses')) {
        const encrypted = Array.isArray(body.include) && body.include.includes('reasoning.encrypted_content');
        const output: any[] = [];
        if (!title && /^(gpt-[56]|o\d)/.test(body.model ?? '')) {
          output.push({ type: 'reasoning', id: `rs_${n}`, summary: [], ...(encrypted ? { encrypted_content: `ENC-${n}` } : {}) });
        }
        if (text) output.push({ type: 'message', id: `msg_${n}`, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] });
        for (const c of calls) output.push({ type: 'function_call', id: `fc_${n}_${c.id}`, call_id: c.id, name: c.name, arguments: c.args, status: 'completed' });
        requests[requests.length - 1]!.output = output;
        const response = { id: `resp_${n}`, object: 'response', created_at: 0, status: 'completed', model: body.model, output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
        if (!body.stream) return json(response);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (o: any) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        send({ type: 'response.created', response: { id: response.id, created_at: 0 } });
        output.forEach((item, output_index) => {
          if (item.type === 'message') send({ type: 'response.output_text.delta', output_index, delta: item.content[0].text });
          send({ type: 'response.output_item.done', output_index, item });
        });
        send({ type: 'response.completed', response: { id: response.id, created_at: 0, status: 'completed', usage: response.usage } });
        return void res.end();
      }
      if (url.includes('/messages')) {
        const content: any[] = [];
        if (body.thinking && !title) content.push({ type: 'thinking', thinking: `thought ${n}`, signature: `sig-${n}` });
        if (text) content.push({ type: 'text', text });
        for (const c of calls) content.push({ type: 'tool_use', id: `toolu_${c.id}`, name: c.name, input: JSON.parse(c.args) });
        return json({ id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content, stop_reason: calls.length ? 'tool_use' : 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
      }
      const tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args } }));
      return json({
        id: `chatcmpl-${n}`, object: 'chat.completion', created: 0, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: text, ...(tool_calls.length ? { tool_calls } : {}) }, finish_reason: tool_calls.length ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    });
  });
  server.keepAliveTimeout = 120_000;   // a kept-alive connection closed under a slow client reads as "fetch failed"
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.CORTEX_PROXY_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/proxy`;
  for (const k of ['OPENAI_API_KEY', 'XAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY']) {
    process.env[k] = ['sk', 'stand', 'in', 'not', 'a', 'key'].join('-');
  }
  delete process.env.OPENAI_BASE_URL;

  return {
    requests,
    main: () => requests.filter((r) => !r.title),
    queue: (...s: Step[]) => { steps.push(...s); },
    reset: () => { steps.length = 0; },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** A throwaway project folder (outside any repository). */
export function tempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-proj-'));
  fs.mkdirSync(path.join(dir, '.cortex'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.cortex', 'CORTEX.md'), '');
  return dir;
}

/** One turn through the streaming or the non-streaming path; returns the answer text. */
export async function turn(orch: any, text: string, streaming = false, options: Record<string, unknown> = {}): Promise<string> {
  if (!streaming) {
    const r = await orch.sendMessage(text, options);
    return typeof r.content === 'string' ? r.content : (r.content ?? []).map((b: any) => b.text ?? '').join('');
  }
  let out = '';
  for await (const ev of orch.streamMessage(text, options)) {
    if (ev?.type === 'error') throw new Error(JSON.stringify(ev));
    if (ev?.type === 'text_delta' && typeof ev.delta === 'string') out += ev.delta;
  }
  return out;
}

/** The session meta is written without being awaited; give it time before the orchestrator goes away. */
export async function closeOrchestrator(orch: any): Promise<void> {
  await new Promise((r) => setTimeout(r, 150));
  await orch.cleanup();
}
