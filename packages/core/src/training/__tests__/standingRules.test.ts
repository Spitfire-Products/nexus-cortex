/**
 * STANDING RULES lens (2026-12-05, docs/RECALL_STANDING_RULES_SPEC.md) — the tool-time memory prior.
 * Pure functions: parse a rules file, match a tool call, format an attributed reminder, cool down repeats, and apply the whole thing to a
 * tool result. Dark by default: when the lever is off the SAME result object comes back (bench profiles stay byte-identical).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  parseStandingRules, stripHeredocs, commandOf, matchStandingRules, formatStandingRuleReminder, StandingRuleState,
  standingRulesEnabled, loadStandingRules, applyStandingRules, _resetStandingRulesCache,
} from '../standingRules.js';

const TSV = [
  '# comment line',
  '',
  'mail\\.py\\s+read\\b[^\\n;&|]*(?:\\|\\s*(?:head|tail|cut)\\b|>\\s*/dev/null)\tfeedback-never-discard-mail-read-output.md\tRead mail into a file first.',
  '(^|[\\s;&|(])df(\\s|$)\tworkspace-storage-quota-ceiling.md\tdf shows the disk, not the quota.',
  'git\\s+push\\b\tfeedback-workspace-git-is-local-only.md\tNever push the workspace git.\tBash',
  '([unclosed\tbad-regex.md\tskipped, never throws',
  'only-two-columns\tx',
].join('\n');

describe('parseStandingRules', () => {
  it('parses regex<TAB>id<TAB>rule[<TAB>tools], skipping comments, blanks, short lines and bad regexes', () => {
    const rules = parseStandingRules(TSV);
    expect(rules.map((r) => r.id)).toEqual(['feedback-never-discard-mail-read-output.md', 'workspace-storage-quota-ceiling.md', 'feedback-workspace-git-is-local-only.md']);
    expect(rules[2]!.tools.has('Bash')).toBe(true);
    expect(rules[0]!.tools.has('Shell')).toBe(true); // default tools = Bash,Shell
  });
  it('never throws on garbage', () => {
    expect(parseStandingRules('\u0000\t\t\n\t\t\t\t')).toEqual([]);
    expect(parseStandingRules(undefined as unknown as string)).toEqual([]);
  });
});

describe('stripHeredocs / commandOf', () => {
  it('drops heredoc bodies (text written into a file is not a command)', () => {
    const cmd = "cat >> notes.md <<'E'\nrun git push and df -h later\nE\necho done";
    expect(stripHeredocs(cmd)).not.toContain('git push');
    expect(stripHeredocs(cmd)).toContain('echo done');
  });
  it('reads command|cmd and tolerates other shapes', () => {
    expect(commandOf({ command: 'ls' })).toBe('ls');
    expect(commandOf({ cmd: 'pwd' })).toBe('pwd');
    expect(commandOf({ file_path: '/x' })).toBe('');
    expect(commandOf(null)).toBe('');
  });
});

describe('matchStandingRules', () => {
  const rules = parseStandingRules(TSV);
  it('matches shell tool calls by command text', () => {
    expect(matchStandingRules(rules, 'Bash', { command: 'python3 mail.py read | cut -c1-9' }).map((r) => r.id)).toContain('feedback-never-discard-mail-read-output.md');
    expect(matchStandingRules(rules, 'Shell', { command: 'df -h /home' }).map((r) => r.id)).toEqual(['workspace-storage-quota-ceiling.md']);
  });
  it('does not match other tools, benign commands, or text inside heredocs', () => {
    expect(matchStandingRules(rules, 'Read', { command: 'df -h' })).toEqual([]);
    expect(matchStandingRules(rules, 'Bash', { command: 'ls -la' })).toEqual([]);
    expect(matchStandingRules(rules, 'Bash', { command: "cat > f <<'E'\ngit push\nE" })).toEqual([]);
    expect(matchStandingRules(rules, 'Shell', { command: 'git push' })).toEqual([]); // that rule is Bash-only
  });
  it('bounds work on pathological input', () => {
    expect(matchStandingRules(rules, 'Bash', { command: 'x'.repeat(2_000_000) })).toEqual([]);
  });
});

describe('formatStandingRuleReminder', () => {
  const rules = parseStandingRules(TSV);
  it('wraps in an attributed system-reminder, max 2 rules, capped length', () => {
    const out = formatStandingRuleReminder(rules)!;
    expect(out.startsWith('<system-reminder>STANDING RULE')).toBe(true);
    expect(out.endsWith('</system-reminder>\n\n')).toBe(true);
    expect((out.match(/STANDING RULE \(/g) ?? []).length).toBe(2);
    expect(out.length).toBeLessThanOrEqual(700);
  });
  it('returns null for no rules', () => { expect(formatStandingRuleReminder([])).toBeNull(); });
});

describe('StandingRuleState cooldown', () => {
  it('shows a rule once, then not again until the cooldown passes', () => {
    const rules = parseStandingRules(TSV).slice(0, 1);
    const st = new StandingRuleState(3);
    expect(st.select(rules).length).toBe(1);          // call 1: fires
    expect(st.select(rules).length).toBe(0);          // call 2
    expect(st.select(rules).length).toBe(0);          // call 3
    expect(st.select(rules).length).toBe(1);          // call 4: cooldown (3) elapsed
  });
});

describe('lever + apply', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srules-')); _resetStandingRulesCache(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const result = (content: string, extra: object = {}) => ({ tool_use_id: 't1', tool_name: 'Bash', content, ...extra });

  it('is enabled only by the string "true"', () => {
    expect(standingRulesEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(standingRulesEnabled({ CORTEX_STANDING_RULES: 'false' } as NodeJS.ProcessEnv)).toBe(false);
    expect(standingRulesEnabled({ CORTEX_STANDING_RULES: '1' } as NodeJS.ProcessEnv)).toBe(false);
    expect(standingRulesEnabled({ CORTEX_STANDING_RULES: 'true' } as NodeJS.ProcessEnv)).toBe(true);
  });

  it('OFF ⇒ the very same result object (bench byte-identity), and the rules file is never read', () => {
    const f = path.join(dir, 'r.tsv'); fs.writeFileSync(f, TSV);
    const r = result('out');
    const out = applyStandingRules({ env: { CORTEX_STANDING_RULES_FILE: f } as NodeJS.ProcessEnv, toolUse: { name: 'Bash', input: { command: 'df' } }, result: r, state: new StandingRuleState(25) });
    expect(out).toBe(r);
  });

  it('ON + match ⇒ reminder PREPENDED, metadata kept, onFire called once per rule', () => {
    const f = path.join(dir, 'r.tsv'); fs.writeFileSync(f, TSV);
    const fired: string[] = [];
    const r = result('Filesystem 256G', { metadata: { a: 1 } });
    const out = applyStandingRules({ env: { CORTEX_STANDING_RULES: 'true', CORTEX_STANDING_RULES_FILE: f } as NodeJS.ProcessEnv, toolUse: { name: 'Bash', input: { command: 'df -h' } }, result: r, state: new StandingRuleState(25), onFire: (x) => fired.push(x.id) });
    expect(out).not.toBe(r);
    expect(out.content.startsWith('<system-reminder>STANDING RULE (workspace-storage-quota-ceiling.md)')).toBe(true);
    expect(out.content.endsWith('Filesystem 256G')).toBe(true);
    expect(out.metadata).toEqual({ a: 1 });
    expect(fired).toEqual(['workspace-storage-quota-ceiling.md']);
    expect(r.content).toBe('Filesystem 256G'); // input untouched
  });

  it('ON + no match / missing file / blocked result ⇒ same object', () => {
    const f = path.join(dir, 'r.tsv'); fs.writeFileSync(f, TSV);
    const env = { CORTEX_STANDING_RULES: 'true', CORTEX_STANDING_RULES_FILE: f } as NodeJS.ProcessEnv;
    const a = result('x'); expect(applyStandingRules({ env, toolUse: { name: 'Bash', input: { command: 'ls' } }, result: a, state: new StandingRuleState(25) })).toBe(a);
    const b = result('x'); expect(applyStandingRules({ env: { CORTEX_STANDING_RULES: 'true', CORTEX_STANDING_RULES_FILE: path.join(dir, 'nope.tsv') } as NodeJS.ProcessEnv, toolUse: { name: 'Bash', input: { command: 'df' } }, result: b, state: new StandingRuleState(25) })).toBe(b);
    const c = result('blocked', { metadata: { loopToolBlock: true } }); expect(applyStandingRules({ env, toolUse: { name: 'Bash', input: { command: 'df' } }, result: c, state: new StandingRuleState(25) })).toBe(c);
  });

  it('cooldown applies across calls through the shared state', () => {
    const f = path.join(dir, 'r.tsv'); fs.writeFileSync(f, TSV);
    const env = { CORTEX_STANDING_RULES: 'true', CORTEX_STANDING_RULES_FILE: f } as NodeJS.ProcessEnv; const st = new StandingRuleState(25);
    const mk = () => result('o');
    const o1 = applyStandingRules({ env, toolUse: { name: 'Bash', input: { command: 'df' } }, result: mk(), state: st });
    const o2 = applyStandingRules({ env, toolUse: { name: 'Bash', input: { command: 'df' } }, result: mk(), state: st });
    expect(o1.content).toContain('STANDING RULE'); expect(o2.content).toBe('o');
  });

  it('loadStandingRules re-reads when the file changes and fails open on read errors', () => {
    const f = path.join(dir, 'r.tsv'); fs.writeFileSync(f, 'a\\b\tid1\ttext one');
    const env = { CORTEX_STANDING_RULES_FILE: f } as NodeJS.ProcessEnv;
    expect(loadStandingRules(env).map((r) => r.id)).toEqual(['id1']);
    fs.writeFileSync(f, 'c\td2\ttext two'); const t = Date.now() / 1000 + 5; fs.utimesSync(f, t, t);
    expect(loadStandingRules(env).map((r) => r.id)).toEqual(['d2']);
    expect(loadStandingRules({ CORTEX_STANDING_RULES_FILE: dir } as NodeJS.ProcessEnv)).toEqual([]); // a directory: read error → []
  });

  it('the fleet rules file (agent-home tripwires.tsv) compiles in JS when present', () => {
    const p = path.join(os.homedir(), 'agent-home', 'scripts', 'recall', 'tripwires.tsv');
    if (!fs.existsSync(p)) return;
    const lines = fs.readFileSync(p, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#')).length;
    expect(parseStandingRules(fs.readFileSync(p, 'utf8')).length).toBe(lines);
  });
});
