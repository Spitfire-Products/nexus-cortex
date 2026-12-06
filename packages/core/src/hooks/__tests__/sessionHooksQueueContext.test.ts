import { describe, it, expect } from 'vitest';
import { SessionHooks } from '../SessionHooks.js';

const mk = (env: Record<string, string> = {}) => new SessionHooks({ projectDir: () => '/tmp', env: env as NodeJS.ProcessEnv });

describe('SessionHooks.queueContext (built-in context sources)', () => {
  it('queued text drains as one hook-context block on the next request', () => {
    const h = mk(); h.sessionCreated('s1', 'new');
    h.queueContext('UserPromptSubmit', 'RECALL (automatic): - [memory] /m/feedback-x.md:1-9 (score 1.0) — never do X');
    expect(h.hasPending()).toBe(true);
    const out = h.drain()!;
    expect(out).toContain('<system-reminder>'); expect(out).toContain('UserPromptSubmit hook additional context: RECALL'); expect(out).toContain('never do X');
    expect(h.drain()).toBeNull();
  });
  it('is a no-op when hooks are disabled (CORTEX_HOOKS=off) and for empty text', () => {
    const off = mk({ CORTEX_HOOKS: 'off' }); off.sessionCreated('s', 'new'); off.queueContext('UserPromptSubmit', 'x'); expect(off.hasPending()).toBe(false);
    const on = mk(); on.sessionCreated('s', 'new'); on.queueContext('UserPromptSubmit', ''); expect(on.hasPending()).toBe(false);
  });
  it('exposes how the session started (scheduled sessions skip recall)', () => {
    const h = mk(); expect(h.sessionSource).toBeNull();
    h.sessionCreated('s', 'schedule'); expect(h.sessionSource).toBe('schedule');
    h.sessionCreated('s2', 'resume'); expect(h.sessionSource).toBe('resume');
  });
});
