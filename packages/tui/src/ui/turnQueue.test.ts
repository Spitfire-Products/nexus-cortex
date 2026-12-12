/**
 * Seam test for the chalk REPL (fuzzycortex): a slash command typed while a turn is running must not reach the message-sending function,
 * is announced with one visible line, and runs through the command path once the turn has ended.
 */
import { describe, it, expect } from 'vitest';
import { PersistentInput } from './PersistentInput.js';
import { drainAfterTurn } from './turnQueue.js';

function typeLine(pi: PersistentInput, text: string): void {
  // The keystroke handler is private; the REPL feeds it raw stdin chunks while a turn streams.
  (pi as any).isStreaming = true;
  (pi as any).handleInput(Buffer.from(text));
  (pi as any).handleInput(Buffer.from('\r'));
}

function makeInput(notices: string[]): PersistentInput {
  return new PersistentInput({ getStatusState: () => ({}), theme: {}, notify: (l) => notices.push(l) });
}

describe('mid-turn slash command at the chalk REPL seam', () => {
  it('/exit typed mid-turn is not sent as chat, is announced once, and runs after the turn', async () => {
    const notices: string[] = [];
    const pi = makeInput(notices);
    const sent: string[] = [];
    const ran: string[] = [];

    typeLine(pi, '/exit'); // typed while the turn is running

    expect(notices).toEqual(['queued: /exit — runs when this turn ends (Ctrl+C interrupts now)']);
    expect(sent).toEqual([]);
    expect(ran).toEqual([]); // not yet: the turn is still running

    // turn-complete callback
    await drainAfterTurn(pi, {
      processMessage: async (t) => { sent.push(t); },
      runCommand: async (l) => { ran.push(l); },
    });

    expect(sent).toEqual([]); // never reached the model
    expect(ran).toEqual(['/exit']);
    expect(pi.hasQueuedMessages()).toBe(false);
  });

  it('ordinary steering text still queues silently and is sent as chat, in order with commands', async () => {
    const notices: string[] = [];
    const pi = makeInput(notices);
    const order: string[] = [];

    typeLine(pi, 'also check the tests');
    typeLine(pi, '/model');
    typeLine(pi, 'and the docs');

    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/^queued: \/model — runs when this turn ends/);

    await drainAfterTurn(pi, {
      processMessage: async (t) => { order.push(`chat:${t}`); },
      runCommand: async (l) => { order.push(`cmd:${l}`); },
    });
    expect(order).toEqual(['chat:also check the tests', 'cmd:/model', 'chat:and the docs']);
  });

  it('an unknown /word is announced and queued (the idle path reports it); a bare slash is refused and not queued', async () => {
    const notices: string[] = [];
    const pi = makeInput(notices);
    typeLine(pi, '/nope');
    typeLine(pi, '/');
    expect(notices[0]).toContain('not a known command');
    expect(notices[1]).toMatch(/^not run: \//);

    const ran: string[] = [];
    const sent: string[] = [];
    await drainAfterTurn(pi, { processMessage: async (t) => { sent.push(t); }, runCommand: async (l) => { ran.push(l); } });
    expect(ran).toEqual(['/nope']);
    expect(sent).toEqual([]);
  });

  it('a queued /help is queued (this REPL cannot run it mid-turn), not run now', async () => {
    const notices: string[] = [];
    const pi = makeInput(notices);
    typeLine(pi, '/help');
    expect(notices[0]).toMatch(/^queued: \/help/);
    expect(pi.getQueuedMessages()).toEqual(['/help']);
  });
});
