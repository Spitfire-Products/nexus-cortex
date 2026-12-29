/**
 * The recogniser of the prompt-free tier (shellGrammar.ts). Every test line is DATA from fixtures/grammarRows.json or built in memory:
 * nothing here runs a shell.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { recognise, GRAMMAR_CAP } from '../shellGrammar.js';
import { whitelistPolicy } from '../DefaultPolicies.js';

const rows = JSON.parse(fs.readFileSync(new URL('./fixtures/grammarRows.json', import.meta.url), 'utf8')) as {
  in: [string, string[][]][]; out: [string, string, string][]; notSafeInGrammar: string[];
  insertBases: string[]; insertQuotedBases: string[]; insertions: string[];
};

const words = (line: string): string[][] | string => {
  const r = recognise(line);
  return r.ok ? r.commands.map((c) => c.words.map((w) => w.v)) : r.why;
};
const promptFree = async (command: unknown): Promise<boolean> =>
  (await whitelistPolicy.evaluate({ toolName: 'Bash', toolInput: { command }, sessionId: 't', timestamp: new Date() } as never) as { tier?: string }).tier === 'whitelist';
const names = (line: string): string => {
  const r = recognise(line);
  return r.ok ? r.commands.map((c) => c.words[0]!.v).join(' ') : '';
};

describe('inside the grammar: the words are the ones the shell hands over', () => {
  it.each(rows.in)('%j', (line, expected) => { expect(words(line)).toEqual(expected); });

  it('marks expanding and globbed words, what is fed, and a write', () => {
    const r = recognise('a $x "$y" *.c b?c \'*\' | b < f && c <<< z; d > out');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [a, b, c, d] = r.commands;
    expect(a!.words.map((w) => [w.expands, w.glob, w.leadGlob])).toEqual([[false, false, false], [true, false, false], [true, false, false], [false, true, true], [false, true, false], [false, false, false]]);
    expect([a!.fed, b!.fed, c!.fed, d!.fed]).toEqual([false, true, true, false]);
    expect(r.write).toBe(true);
    expect((recognise('ls 2>/dev/null') as { write: boolean }).write).toBe(false);
  });
});

describe('outside the grammar (one row or more for each element of PLAN.md B)', () => {
  it.each(rows.out)('%s: %s', async (_element, _what, line) => {
    expect(recognise(line).ok).toBe(false);
    expect(await promptFree(line)).toBe(false);
  });

  it('in the grammar but never prompt-free: writes, assignments, reserved words, computed or pathed command names', async () => {
    for (let i = 1; i < rows.notSafeInGrammar.length; i += 2) expect(await promptFree(rows.notSafeInGrammar[i]), rows.notSafeInGrammar[i - 1]).toBe(false);
  });
});

describe('generated: a construct from outside inserted at every position', () => {
  it('a line without quotes or comments is never prompt-free after an insertion', async () => {
    let cases = 0;
    const free: string[] = [];
    for (const base of rows.insertBases) {
      expect(await promptFree(base), base).toBe(true);
      for (const ins of rows.insertions) for (let i = 0; i <= base.length; i++) {
        const line = base.slice(0, i) + ins + base.slice(i);
        // a blank-like insertion at an end is removed by the shell's own word splitting only when it is a blank: none of these is
        cases++;
        if (await promptFree(line)) free.push(line);
      }
    }
    expect(free).toEqual([]);
    expect(cases).toBeGreaterThan(4000);
  });

  it('a line with quotes or comments is prompt-free after an insertion only when the result is in the grammar with the same commands', async () => {
    let cases = 0;
    const bad: string[] = [];
    for (const base of rows.insertQuotedBases) {
      expect(await promptFree(base), base).toBe(true);
      for (const ins of rows.insertions) for (let i = 0; i <= base.length; i++) {
        const line = base.slice(0, i) + ins + base.slice(i);
        cases++;
        if (await promptFree(line) && names(line) !== names(base)) bad.push(line);
      }
    }
    expect(bad).toEqual([]);
    expect(cases).toBeGreaterThan(3000);
  });
});

describe('bounded', () => {
  it('refuses a line over the cap, and only over the cap', () => {
    expect(GRAMMAR_CAP).toBe(8192);
    expect(recognise('ls ' + 'a'.repeat(GRAMMAR_CAP - 3)).ok).toBe(true);
    expect(recognise('ls ' + 'a'.repeat(GRAMMAR_CAP - 2)).ok).toBe(false);
  });
  it('never throws on anything', () => {
    for (const v of [undefined, null, 0, 1, true, {}, [], ['ls'], Object.create(null), Symbol('x'), () => 1]) expect(recognise(v as unknown as string).ok).toBe(false);
    const alphabet = ' \t\n\r\'"\\$`(){}[]<>|&;#*?~!abc-=/é0123';
    let seed = 7;
    const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
    for (let n = 0; n < 20000; n++) {
      let s = '';
      const len = rnd() % 40;
      for (let i = 0; i < len; i++) s += alphabet[(rnd() >>> 8) % alphabet.length];
      expect(typeof recognise(s).ok).toBe('boolean');
    }
  });
});
