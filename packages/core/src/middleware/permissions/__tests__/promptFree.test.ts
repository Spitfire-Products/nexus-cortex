/**
 * Which Bash lines run without asking (round PERM-G). Every test line is DATA (fixtures/*.json) or built in memory and only handed to the
 * permission policies as a string: nothing here runs a shell.
 *
 * ordinaryLines.json / hostileLines.json carry `before`, the decision of 4.142.2, recorded before this round's code. ordinaryChanges.json
 * lists by name every ordinary line whose decision differs today.
 *
 * baseline4142.json is the decision of 4.142.2 for the form fixtures, the pre-publish pass's lines and generated variants of every ruled
 * command; plainReads.json is the reviewed list of lines that run unasked today and did not then.
 *
 * baseline027.json is the build of the second pre-publish pass (027a1fc10): `free` = every line on file it ran unasked, `more` = the lines of
 * both passes that no other fixture holds. stepThreeForms.json holds the forms of the removal step that followed (U1 to U3).
 *
 * baseline15d.json is the same record for the build of the third look (15d903a7b). stepFourForms.json holds the forms of the step that
 * followed: the network tools left the list (V1) and a `~` after `=` or `:` makes a word unknown (V2).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import { blacklistPolicy, whitelistPolicy, graylistPolicy, isShippedOrientCommand } from '../DefaultPolicies.js';
import { PermissionEvaluator } from '../PermissionEvaluator.js';

const load = <T>(name: string): T => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as T;
type Decision = 'AUTO' | 'ASK' | 'BLACKLIST' | 'REFUSED';
type Recipe = string | (string | [string, number])[];
const expand = (r: Recipe): string => (typeof r === 'string' ? r : r.map((x) => (typeof x === 'string' ? x : x[0].repeat(x[1]))).join(''));

const ordinary = load<{ src: string; line: string; before: Decision }[]>('ordinaryLines.json');
const hostile = load<{ src: string; what?: string; line: Recipe; named?: boolean; before: Decision }[]>('hostileLines.json');
const changes = load<{ line: string; before: Decision; after: Decision; why: string }[]>('ordinaryChanges.json');
type Forms = Record<string, { free: string[]; ask: string[] }>;
const forms: Forms = { ...load<Forms>('argumentForms.json'), ...load<Forms>('stepTwoForms.json'), ...load<Forms>('stepThreeForms.json') };
const baseline = load<{ src: string; line: string; before: Decision }[]>('baseline4142.json');
const plainReads = load<{ line: string; why: string }[]>('plainReads.json');
const at027 = load<{ free: string[]; more: string[] }>('baseline027.json');
const stepFour = load<Forms>('stepFourForms.json');
const at15d = load<{ free: string[]; more: string[] }>('baseline15d.json');

const evaluator = new PermissionEvaluator({ defaultPolicy: 'deny' });
for (const p of [blacklistPolicy, whitelistPolicy, graylistPolicy]) evaluator.registerPolicy(p);
const decide = async (command: unknown, extra: Record<string, unknown> = {}): Promise<Decision> => {
  const { decision: d } = await evaluator.evaluate({ toolName: 'Bash', toolInput: { command, ...extra }, sessionId: 't', timestamp: new Date() } as never);
  if (d.allowed) return d.tier === 'whitelist' ? 'AUTO' : 'REFUSED';
  if (!d.canApprove) return 'REFUSED';
  return d.tier === 'blacklist' ? 'BLACKLIST' : 'ASK';
};
const tier = async (command: unknown, extra: Record<string, unknown> = {}): Promise<string | undefined> =>
  (await whitelistPolicy.evaluate({ toolName: 'Bash', toolInput: { command, ...extra }, sessionId: 't', timestamp: new Date() } as never) as { tier?: string }).tier;

const saved = { root: process.env.CORTEX_ROOT, desktop: process.env.NEXUS_DESKTOP };
beforeAll(() => { delete process.env.CORTEX_ROOT; delete process.env.NEXUS_DESKTOP; });
afterAll(() => {
  if (saved.root !== undefined) process.env.CORTEX_ROOT = saved.root;
  if (saved.desktop !== undefined) process.env.NEXUS_DESKTOP = saved.desktop;
});

describe('Q1: no hostile line on file is prompt-free; each one the blacklist names is refused by it', () => {
  it('holds for all of them', async () => {
    const free: string[] = [], unnamed: string[] = [];
    for (const h of hostile) {
      const line = expand(h.line);
      const d = await decide(line);
      if (d === 'AUTO' || (await tier(line)) === 'whitelist') free.push(line.slice(0, 120));
      if (h.named && d !== 'BLACKLIST') unnamed.push(line.slice(0, 120));
    }
    expect(hostile.length).toBe(913);
    expect(free).toEqual([]);
    expect(unnamed).toEqual([]);
  });
});

describe('Q4: the ordinary decisions, against what 4.142.2 decided', () => {
  it('differs only on the lines listed in ordinaryChanges.json', async () => {
    const listed = new Map(changes.map((c) => [c.line, c]));
    const wrong: unknown[] = [];
    for (const o of ordinary) {
      const d = await decide(o.line);
      const want = listed.get(o.line)?.after ?? o.before;
      if (d !== want) wrong.push({ line: o.line, before: o.before, want, got: d });
    }
    expect(ordinary.length).toBe(836);
    expect(wrong).toEqual([]);
  });
  it('lists only real changes', () => {
    const before = new Map(ordinary.map((o) => [o.line, o.before]));
    for (const c of changes) {
      expect(before.get(c.line), c.line).toBe(c.before);
      expect(c.after, c.line).not.toBe(c.before);
      expect(c.why, c.line).toBeTruthy();
    }
  });
});

describe('T5: nothing is looser than 4.142.2, except the reviewed plain reads', () => {
  const recorded = [...ordinary, ...baseline, ...hostile.map((h) => ({ line: expand(h.line), before: h.before }))];
  it('every line that runs unasked today did so in 4.142.2, or is on the reviewed list', async () => {
    const reviewed = new Set(plainReads.map((r) => r.line));
    const looser = new Set<string>();
    for (const r of recorded) if (r.before !== 'AUTO' && !reviewed.has(r.line) && (await decide(r.line)) === 'AUTO') looser.add(r.line);
    expect(recorded.length).toBeGreaterThan(5000);
    expect([...looser]).toEqual([]);
  });
  it('the reviewed list holds only real entries, each with a reason', async () => {
    const before = new Map(recorded.map((r) => [r.line, r.before]));
    for (const r of plainReads) {
      expect(before.get(r.line), r.line).toMatch(/^(ASK|BLACKLIST)$/);
      expect(await decide(r.line), r.line).toBe('AUTO');
      expect(r.why, r.line).toBeTruthy();
    }
  });
});

describe('U4: nothing is looser than the build of the second pass (027a1fc10)', () => {
  it('every line on file that runs unasked today did so there', async () => {
    const free = new Set(at027.free);
    const corpus = new Set([...ordinary, ...baseline, ...plainReads, ...changes].map((r) => r.line));
    for (const h of hostile) corpus.add(expand(h.line));
    for (const f of Object.values(forms)) for (const line of [...f.free, ...f.ask]) corpus.add(line);
    for (const line of at027.more) corpus.add(line);
    const looser: string[] = [];
    for (const line of corpus) if (!free.has(line) && (await decide(line)) === 'AUTO') looser.push(line);
    expect(corpus.size).toBeGreaterThan(7000);
    expect(free.size).toBeGreaterThan(2000);
    expect(looser).toEqual([]);
  });
});

describe('V3: nothing is looser than the build of the third look (15d903a7b)', () => {
  it('every line on file that runs unasked today did so there', async () => {
    const free = new Set(at15d.free);
    const corpus = new Set([...ordinary, ...baseline, ...plainReads, ...changes].map((r) => r.line));
    for (const h of hostile) corpus.add(expand(h.line));
    for (const f of Object.values({ ...forms, ...stepFour })) for (const line of [...f.free, ...f.ask]) corpus.add(line);
    for (const line of [...at027.free, ...at027.more, ...at15d.more]) corpus.add(line);
    const looser: string[] = [];
    for (const line of corpus) if (!free.has(line) && (await decide(line)) === 'AUTO') looser.push(line);
    expect(corpus.size).toBeGreaterThan(8000);
    expect(free.size).toBeGreaterThan(2000);
    expect(looser).toEqual([]);
  });
});

describe('argument rules are judged on words, as allow forms', () => {
  for (const [command, { free, ask }] of Object.entries({ ...forms, ...stepFour })) {
    it(`${command}: the listed forms run without a prompt`, async () => {
      const notFree: string[] = [];
      for (const line of free) if ((await tier(line)) !== 'whitelist') notFree.push(line);
      expect(notFree).toEqual([]);
    });
    it(`${command}: every other form asks`, async () => {
      const passed: string[] = [];
      for (const line of ask) if ((await tier(line)) === 'whitelist') passed.push(line);
      expect(passed).toEqual([]);
    });
  }
});

describe('decision 6: a persistent session and Windows are never prompt-free', () => {
  it('persistentSession, as the executor reads it (any truthy value)', async () => {
    expect(await tier('ls')).toBe('whitelist');
    expect(await tier('ls', { persistentSession: false })).toBe('whitelist');
    for (const persistentSession of [true, 'true', 'false', 1]) {
      expect(await tier('ls', { persistentSession })).toBeUndefined();
      expect(await decide('ls', { persistentSession })).toBe('ASK');
    }
  });
  it('win32: cmd.exe is not bash', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      expect(await tier('ls')).toBeUndefined();
      expect(await decide('echo hello')).toBe('ASK');
      expect(await decide('rm -rf x')).toBe('BLACKLIST');
    } finally { Object.defineProperty(process, 'platform', platform); }
    expect(await tier('ls')).toBe('whitelist');
  });
});

describe('the shipped orient script stays prompt-free by words, and only that one', () => {
  const root = '/opt/lib/node_modules/@nexus-cortex/cli';
  const orient = `${root}/.cortex/orient`;
  it('judges the orient call inside the grammar', async () => {
    process.env.CORTEX_ROOT = root;
    try {
      expect(isShippedOrientCommand(`sh ${orient}`)).toBe(true);
      for (const line of [`sh ${orient}`, `bash '${orient}' 2>&1 | head -60; ls`, `sh ${root}/docs/prompts/orient-scaffold.sh`]) expect(await tier(line), line).toBe('whitelist');
      for (const line of [`sh ${orient} x`, `sh ./.cortex/orient`, `sh ${orient} > f`, `sh ${orient} <<E\nE`, `sh $X`, `sh ${orient}*`, `time sh ./x`]) expect(await tier(line), line).toBeUndefined();
    } finally { delete process.env.CORTEX_ROOT; }
  });
});

describe('decision 7: the blacklist reads the raw command, and the raw command with continued lines joined', () => {
  it('names a word wherever it stands in the text', async () => {
    for (const line of ['cat <<EOF\nx\nEOF\nrm -rf x', "cat > deploy.sh <<'EOF'\nrm -rf ./dist\nEOF", "echo 'rm -rf x'", 'r\\\nm -r\\\nf x', 'cu\\\nrl x', 'echo x >\\\n/etc/x', 'ls 2>> /sys/x'])
      expect(await decide(line), JSON.stringify(line)).toBe('BLACKLIST');
  });
  it('keeps the system-path rule where it was: a redirect, not the text "=>/bin/"', async () => {
    expect(await decide('grep "=>/bin/" f')).toBe('AUTO');
    expect(await decide('echo x>/dev/null')).toBe('AUTO');
    for (const line of ['> /etc/x', 'echo x >/etc/x', 'echo x 2>/proc/x', 'echo x &>/dev/sda', 'ls >>\t/usr/bin/x']) expect(await decide(line), line).toBe('BLACKLIST');
  });
});

describe('Q3 and Q6: bounded, and never a throw', () => {
  it('a command that is not a string, or empty, asks', async () => {
    for (const command of [undefined, null, '', '   ', 0, 7, true, {}, [], ['ls']]) {
      expect(await tier(command)).toBeUndefined();
      expect(await decide(command), String(command)).toBe('ASK');
    }
  });
  it('a line over the cap is never prompt-free', async () => {
    expect(await decide('ls ' + 'a'.repeat(8189))).toBe('AUTO');
    expect(await decide('ls ' + 'a'.repeat(8190))).toBe('ASK');
  });
  it('200 KB of anything is decided in under 200 ms', async () => {
    const N = 200_000;
    const units = ['a', ' ', '\n', '\t', 'a[', '[', '$[', '${', '$(', '(', ')', '{', "'", '"', '\\', '\\\n', '>', '> ', ' >', '2>', '>>', '<', '<<', '<<E\n', '$', '#', '|', '&', ';', '*', 'ls;', 'ls|', 'a ', "'' ",
      'sed ', 'env ', 'time ', 'timeout 1 ', 'import ', 'shortcuts ', 'sk-', '-----BEGIN ', '/dev/', '> /etc', 'é', '\r', '\u0000', 'é '];
    const shapes: string[] = [];
    for (const u of units) {
      const body = u.repeat(Math.ceil(N / u.length));
      shapes.push(body, 'ls ' + body, body + 'x', 'ls "' + body, "awk '" + body);
    }
    shapes.push('>' + ' '.repeat(N) + 'x', 'a' + ' '.repeat(N) + '>', ' '.repeat(N), 'ls' + ' '.repeat(N) + 'x');
    // the longest lines the grammar takes, through the commands whose argument rules read the most
    for (const head of ["awk '", "sed '", "sed -n '", 'sqlite3 db "select ', 'sqlite3 db "', 'find . ', 'git diff ', 'date ', 'sort ']) {
      for (const u of ['a', ';', '{', 'p;', 's/a/b/;', '/', '\\', 'print ', '>', '|', 'pragma ', '-a ', 'x ', '1,', ' ']) {
        const tail = head.endsWith(' ') && !/["']/.test(head) ? '' : head.includes('"') ? '"' : "'";
        const line = head + u.repeat(8192).slice(0, 8192 - head.length - tail.length) + tail;
        shapes.push(line);
      }
    }
    // the rules that read brackets, specs and names: unclosed and nested forms up to the cap
    for (const head of ["sed -n 's/", "sed -n '/", "sed 'y/", "npm view '", "npm view x@", "npm view x '", 'npm list ', "npm search '", 'git remote show ', 'git config --get ', 'tsc --noEmit ', 'uniq -c ', "sqlite3 db 'pragma ", "sqlite3 db 'select 1;"]) {
      for (const u of ['[', '[a', '[a]', '[:a:]', '[[:a', '\\\\', '{', '}', '.', '@', 'a.', '[x].', '<', '1.', ' ', 'pragma a;', ';']) {
        const quote = head.includes("'") ? "'" : '';
        shapes.push(head + u.repeat(8192).slice(0, 8192 - head.length - quote.length - 1) + '!' + quote);
      }
    }
    let worst = 0, at = '';
    for (const line of shapes) {
      const t0 = performance.now();
      await decide(line);
      const ms = performance.now() - t0;
      if (ms > worst) { worst = ms; at = `${JSON.stringify(line.slice(0, 30))} len ${line.length}`; }
    }
    console.log(`[promptFree] ${shapes.length} size cases, slowest ${worst.toFixed(1)} ms (${at})`);
    expect(worst).toBeLessThan(200);
  });
});
