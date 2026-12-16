import { describe, it, expect, vi, afterEach } from 'vitest';
import { summarizeTurnCheckLog, logTurnCheck, turnCheckVerbose, isInternalLogLine, installInternalLogFilter, logInternal } from '../turnCheckLog.js';

// The exact lines of the field report, plus the other verdict lines.
const CASES: Array<[string, string | null | undefined]> = [
  ['[EndTurnResolver] ACCEPT-WITH-GAP — finish accepted with a recorded gap (rejects 1/2, confidence high): PRIOR VETO ITEMS (1) the file was never run', 'turn check: accepted with a gap'],
  ['[EndTurnResolver] GAP — vetoed finish (412-char plan, reject 1/2, budget remaining 80%)', 'turn check: sent back (1 of 2)'],
  ['[EndTurnResolver] GAP — vetoed finish (412-char plan, reject 2/2)', 'turn check: sent back (2 of 2)'],
  ['[EndTurnResolver] R192 LEDGER-FAILED VETO — finish returned (r1 failed at this finish; veto 1/2)', 'turn check: sent back (1 of 2)'],
  ['[EndTurnResolver] R187 LEDGER-HOLD — finish held (2 open of 5 stated requirements; hold 1/1)', 'turn check: held for a second look'],
  ['[EndTurnResolver] R167 FINISH-CONFIRM — held once for confirmation (budget remaining 70%, accept)', 'turn check: held for a second look'],
  ['[EndTurnResolver] R260 ACCEPT-GATE HOLD — finish held (1/1)', 'turn check: held for a second look'],
  ['[EndTurnResolver] MEETS — finish confirmed (parsed=true, evidencePassed=true)', 'turn check: accepted'],
  ['[EndTurnResolver] RETIRE — abstained (unclosable): x', 'turn check: accepted without a verdict'],
  ['[EndTurnResolver] R174 SPEC-TESTS — 3 blind check(s) authored at lift in 2100 ms (0 refused)', null],
  ['[EndTurnResolver] R187 REQUIREMENT LEDGER — 5 line(s) (3 with checks, 0 refused) in 900 ms', null],
  ['[EndTurnResolver] R170 INVESTIGATE round 1/2 — 2 check(s), 1 read(s)', null],
  ['[EndTurnResolver] R176 DERIVATION — agree (2 check(s), methodsDiffer=true) in 800 ms', null],
  ['[Orchestrator] EndTurn gate: missing-EndTurn (nudge 1/2, iteration=3).', 'turn check: sent back (1 of 2)'],
  ['[Orchestrator Streaming] EndTurn gate: missing-EndTurn (nudge 2/2, iteration=5) — re-requesting.', 'turn check: sent back (2 of 2)'],
  ['[Orchestrator] EndTurn gate FALLBACK-ACCEPT: missing-EndTurn after 2 nudges — turn ships un-attested.', 'turn check: accepted without an attestation'],
  ['[Orchestrator Streaming] EndTurn gate FALLBACK-ACCEPT: missing-EndTurn after 2 nudges — turn ships un-attested.', 'turn check: accepted without an attestation'],
  ['[Orchestrator] Stage2: EndTurn rejected — 2 ungrounded citation(s).', 'turn check: sent back'],
  ['[Orchestrator] Stage4: EndTurn rejected — requirements attestation unsatisfied.', 'turn check: sent back'],
  ['[Orchestrator Streaming] R29a: loop exited without a delivered answer (iteration=7). Forcing one tools-suppressed synthesis turn.', null],
  ['[Orchestrator] R29a: loop exited without a delivered answer (iteration=3). Forcing one tools-suppressed synthesis turn.', null],
  ['[Orchestrator] some other message', undefined],
  ['Tool execution failed: boom', undefined],
  ['', undefined],
];

describe('summarizeTurnCheckLog', () => {
  for (const [line, want] of CASES) it(`${JSON.stringify(line.slice(0, 72))} -> ${JSON.stringify(want)}`, () => { expect(summarizeTurnCheckLog(line)).toBe(want); });
});

describe('logTurnCheck', () => {
  const realTTY = process.stdout.isTTY;
  const realDebug = process.env.DEBUG;
  afterEach(() => { (process.stdout as any).isTTY = realTTY; if (realDebug === undefined) delete process.env.DEBUG; else process.env.DEBUG = realDebug; vi.restoreAllMocks(); });
  const LINE = '[EndTurnResolver] ACCEPT-WITH-GAP — finish accepted with a recorded gap (rejects 1/2, confidence high): PRIOR VETO ITEMS';

  it('no terminal (server, headless, logs): the full text, unchanged', () => {
    (process.stdout as any).isTTY = false;
    const w = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logTurnCheck(LINE);
    expect(w).toHaveBeenCalledWith(LINE);
  });
  it('a terminal: one muted line', () => {
    (process.stdout as any).isTTY = true; delete process.env.DEBUG;
    const w = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logTurnCheck(LINE);
    expect(w).toHaveBeenCalledTimes(1);
    expect(String(w.mock.calls[0]![0])).toContain('turn check: accepted with a gap');
    expect(String(w.mock.calls[0]![0])).not.toContain('PRIOR VETO');
  });
  it('a terminal with the debug switch (DEBUG=true or debug=true): the full text', () => {
    (process.stdout as any).isTTY = true;
    const w = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.DEBUG = 'true'; logTurnCheck(LINE);
    delete process.env.DEBUG; logTurnCheck(LINE, 'warn', true);
    expect(w.mock.calls.map((c) => c[0])).toEqual([LINE, LINE]);
    expect(turnCheckVerbose(true)).toBe(true);
  });
  it('a terminal: internal detail lines are not printed at all', () => {
    (process.stdout as any).isTTY = true; delete process.env.DEBUG;
    const w = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logTurnCheck('[EndTurnResolver] R174 SPEC-TESTS — 3 blind check(s) authored');
    expect(w).not.toHaveBeenCalled();
  });
  it('the log level is kept, and a line that is not a turn check passes through', () => {
    (process.stdout as any).isTTY = true; delete process.env.DEBUG;
    const l = vi.spyOn(console, 'log').mockImplementation(() => {});
    logTurnCheck('[EndTurnResolver] MEETS — finish confirmed (parsed=true)', 'log');
    expect(String(l.mock.calls[0]![0])).toContain('turn check: accepted');
    logTurnCheck('hello', 'log');
    expect(l.mock.calls[1]![0]).toBe('hello');
  });
});

describe('the guards\' own state lines (round 6, item 2)', () => {
  const FIELD = '[Orchestrator] announce_stop_guard fired=false letThrough=false blockerStated=true turn=abc:1 phrase=«I will check»';
  it('announce_stop_guard: a pass is hidden, a bounce is one muted line', () => {
    expect(summarizeTurnCheckLog(FIELD)).toBeNull();
    expect(summarizeTurnCheckLog(FIELD.replace('fired=false', 'fired=true'))).toBe('turn check: sent back (promised work not done)');
  });
  const table: Array<[string, string | null]> = [
    ['[Orchestrator] Surrender guard: remaining-steps finish detected — execute-your-plan nudge.', 'turn check: sent back (steps left undone)'],
    ['[Orchestrator] Budget guard (R151): open-items finish with 80% of the wall budget left — continue-with-budget nudge 1/1.', 'turn check: sent back (time remains)'],
    ['[Orchestrator] Inaction guard: actless-verbose response (5000 chars, 0 tool calls). Injecting act-first nudge (single retry).', 'turn check: sent back (no action yet)'],
    ['[Orchestrator Streaming] Inaction guard: actless-verbose response (5000 chars, 0 tool calls). Injecting act-first nudge (single retry).', 'turn check: sent back (no action yet)'],
    ['[Orchestrator Streaming] HB-ENDTURN continue (truncated, iteration=3) — re-requesting with tools.', null],
  ];
  for (const [line, want] of table) it(`${line.slice(0, 60)}... -> ${want}`, () => expect(summarizeTurnCheckLog(line)).toBe(want));
  it('in a terminal the writer prints no raw announce_stop_guard line; headless / DEBUG keep it whole', () => {
    const w = vi.spyOn(console, 'warn').mockImplementation(() => {});
    (process.stdout as any).isTTY = true; delete process.env.DEBUG;
    logTurnCheck(FIELD, 'warn');
    expect(w).not.toHaveBeenCalled();
    (process.stdout as any).isTTY = false;
    logTurnCheck(FIELD, 'warn');
    expect(w.mock.calls[0]![0]).toBe(FIELD);
    (process.stdout as any).isTTY = true; process.env.DEBUG = 'true';
    logTurnCheck(FIELD, 'warn');
    expect(w.mock.calls[1]![0]).toBe(FIELD);
    delete process.env.DEBUG;
  });
});


describe('internal log lines in a terminal', () => {
  const HIDDEN = [
    '[INIT] Created new artifact registry at /state/artifacts/registry.json',
    "[Orchestrator Phase 2.5] Failed to auto-connect nexus-browser: Failed to connect to MCP server 'nexus-browser': fetch failed",
  ];
  const SHOWN = ['[Orchestrator Phase 2.5] Unknown tool: Endturn. Did you mean: EndTurn?', 'Tool execution failed: boom', '[Thinking]', ''];
  for (const l of HIDDEN) it(`internal: ${l.slice(0, 50)}`, () => expect(isInternalLogLine(l)).toBe(true));
  for (const l of SHOWN) it(`not internal: ${l.slice(0, 50) || '(empty)'}`, () => expect(isInternalLogLine(l)).toBe(false));

  it('the filter hides them in a terminal, keeps everything else, and puts the console back', () => {
    const seen: string[] = [];
    const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    console.log = (...a: any[]) => { seen.push(String(a[0])); };
    console.error = (...a: any[]) => { seen.push(String(a[0])); };
    try {
      const restore = installInternalLogFilter({ isTty: true, debug: false });
      console.error(HIDDEN[0]); console.log(HIDDEN[1]); console.log('plain line'); console.error('Tool execution failed: boom');
      restore();
      console.log(HIDDEN[0]);
    } finally { console.log = orig.log; console.error = orig.error; console.warn = orig.warn; console.info = orig.info; }
    expect(seen).toEqual(['plain line', 'Tool execution failed: boom', HIDDEN[0]]);
  });
  it('no terminal, or DEBUG: nothing is hidden (the filter is not installed)', () => {
    const before = console.log;
    const r1 = installInternalLogFilter({ isTty: false, debug: false }); expect(console.log).toBe(before); r1();
    const r2 = installInternalLogFilter({ isTty: true, debug: true }); expect(console.log).toBe(before); r2();
  });
  it('logInternal prints in full when there is no terminal, nothing in a terminal', () => {
    const tty = process.stdout.isTTY; const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      (process.stdout as any).isTTY = true; delete process.env.DEBUG; logInternal('[INIT] x', 'error'); expect(spy).not.toHaveBeenCalled();
      (process.stdout as any).isTTY = false; logInternal('[INIT] x', 'error'); expect(spy).toHaveBeenCalledWith('[INIT] x');
    } finally { (process.stdout as any).isTTY = tty; spy.mockRestore(); }
  });
});
