/**
 * A slash command typed while a turn is running is never delivered to the model as chat.
 */
import { describe, it, expect, vi } from 'vitest';
import { classifySubmittedLine, decideMidTurn, decideIdleCtrlC, drainQueuedInput, midTurnHint, MID_TURN_POLICY } from '../midTurnInput.js';
import { slashCommandRegistry } from '../SlashCommandRegistry.js';

describe('classifySubmittedLine', () => {
  it('treats plain text as chat, untouched', () => {
    expect(classifySubmittedLine('also check the tests')).toEqual({ kind: 'chat', text: 'also check the tests' });
    expect(classifySubmittedLine('what about /exit in the middle')).toEqual({ kind: 'chat', text: 'what about /exit in the middle' });
  });

  it('recognises a known command, its alias, its args and case', () => {
    const exit = classifySubmittedLine('/exit');
    expect(exit).toMatchObject({ kind: 'command', name: 'exit', canonical: 'exit', known: true, args: [] });
    expect(classifySubmittedLine('/QUIT')).toMatchObject({ kind: 'command', canonical: 'exit', known: true });
    expect(classifySubmittedLine('  /model picker  ')).toMatchObject({ kind: 'command', canonical: 'model', args: ['picker'], known: true });
  });

  it('resolves words the TUIs handle but the registry does not list', () => {
    expect(classifySubmittedLine('/q')).toMatchObject({ canonical: 'exit', known: true });
    expect(classifySubmittedLine('/?')).toMatchObject({ canonical: 'help', known: true });
    expect(classifySubmittedLine('/thinking')).toMatchObject({ known: true });
  });

  it('marks an unknown /word as an unknown command, never chat', () => {
    expect(classifySubmittedLine('/definitely-not-a-command now')).toMatchObject({ kind: 'command', known: false });
    expect(classifySubmittedLine('/tmp/x.log is broken')).toMatchObject({ kind: 'command', known: false });
  });

  it('a bare slash is a command with an empty name', () => {
    expect(classifySubmittedLine('/')).toMatchObject({ kind: 'command', name: '', known: false });
  });
});

describe('decideMidTurn', () => {
  it('leaves ordinary steering text alone', () => {
    expect(decideMidTurn('please use the other file')).toEqual({ action: 'chat' });
  });

  it('queues /exit with the exact visible line', () => {
    const d = decideMidTurn('/exit');
    expect(d.action).toBe('queue');
    expect((d as any).notice).toBe('queued: /exit — runs when this turn ends (Ctrl+C interrupts now)');
  });

  it('queues every known command with no declared policy', () => {
    for (const c of slashCommandRegistry.getAllCommands()) {
      if (MID_TURN_POLICY[c.name]) continue;
      expect(decideMidTurn(`/${c.name}`).action, c.name).toBe('queue');
    }
  });

  it('runs display commands now only where the TUI says it can; otherwise queues them', () => {
    expect(decideMidTurn('/help', { supportsRunNow: true }).action).toBe('run-now');
    expect(decideMidTurn('/about', { supportsRunNow: true }).action).toBe('run-now');
    expect(decideMidTurn('/help').action).toBe('queue');
    expect(decideMidTurn('/h', { supportsRunNow: true }).action).toBe('run-now');
  });

  it('classification table: exactly help, about and thinking run at once; every other registry command is queued', () => {
    const runNow = Object.entries(MID_TURN_POLICY).filter(([, v]) => v === 'run-now').map(([k]) => k).sort();
    expect(runNow).toEqual(['about', 'help', 'thinking']);
    expect(decideMidTurn('/thinking', { supportsRunNow: true }).action).toBe('run-now');
    expect(decideMidTurn('/thinking').action).toBe('queue');
    for (const c of slashCommandRegistry.getAllCommands()) {
      const expected = c.name === 'help' || c.name === 'about' ? 'run-now' : 'queue';
      expect(decideMidTurn(`/${c.name}`, { supportsRunNow: true }).action, c.name).toBe(expected);
    }
  });

  it('does not run-now anything that touches the turn or stdin', () => {
    for (const name of ['exit', 'clear', 'model', 'secrets', 'signins', 'yolo', 'session', 'init', 'continue', 'resume', 'ask', 'data']) {
      expect(decideMidTurn(`/${name}`, { supportsRunNow: true }).action, name).toBe('queue');
    }
  });

  it('refuses the bare palette with one line, and queues an unknown command so the idle path reports it', () => {
    const bare = decideMidTurn('/');
    expect(bare.action).toBe('refuse');
    expect((bare as any).notice).toMatch(/^not run: \//);
    const unknown = decideMidTurn('/nope');
    expect(unknown.action).toBe('queue');
    expect((unknown as any).notice).toContain('not a known command');
  });

  it('bounds and cleans the echoed line', () => {
    const d = decideMidTurn('/exit ' + 'x'.repeat(200) + '\u001b[31m');
    const notice = (d as any).notice as string;
    expect(notice.length).toBeLessThan(160);
    expect(notice).not.toContain('\u001b');
  });
});

describe('drainQueuedInput', () => {
  it('runs commands through runCommand in typed order and never through sendChat', async () => {
    const calls: string[] = [];
    await drainQueuedInput(['look at foo', '/exit', 'and bar', '/nope'], {
      sendChat: (t) => { calls.push(`chat:${t}`); },
      runCommand: (l, c) => { calls.push(`cmd:${l}:${c.known}`); },
    });
    expect(calls).toEqual(['chat:look at foo', 'cmd:/exit:true', 'chat:and bar', 'cmd:/nope:false']);
  });

  it('waits for each handler before the next', async () => {
    const order: string[] = [];
    const sendChat = vi.fn(async (t: string) => { await Promise.resolve(); order.push(`c:${t}`); });
    const runCommand = vi.fn(async (l: string) => { await Promise.resolve(); order.push(`r:${l}`); });
    await drainQueuedInput(['a', '/b', 'c'], { sendChat, runCommand });
    expect(order).toEqual(['c:a', 'r:/b', 'c:c']);
  });
});

describe('midTurnHint (the composer hint comes from the policy table)', () => {
  it('names exactly the run-now commands', () => {
    const h = midTurnHint();
    for (const [name, policy] of Object.entries(MID_TURN_POLICY)) {
      if (policy === 'run-now' && name) expect(h).toContain(`/${name}`);
    }
    expect(h).toContain('other /commands wait');
    expect(h).not.toContain('runs when the turn ends');
  });
  it('follows a changed table, so it cannot drift', () => {
    expect(midTurnHint({ foo: 'run-now', bar: 'queue' })).toContain('/foo run now');
    expect(midTurnHint({ bar: 'queue' })).not.toContain('run now');
  });
});

describe('decideIdleCtrlC', () => {
  it('clears a line that holds text on the first press', () => {
    expect(decideIdleCtrlC(true, 0, 5000)).toBe('clear');
  });
  it('exits at an empty line', () => {
    expect(decideIdleCtrlC(false, 0, 5000)).toBe('exit');
  });
  it('exits on a second press within one second, clears again after it', () => {
    expect(decideIdleCtrlC(true, 4500, 5000)).toBe('exit');
    expect(decideIdleCtrlC(true, 3000, 5000)).toBe('clear');
  });
});
