/** 2026-11-13: the harness's own shipped orient script runs without a Bash approval; anything else does not. */
import { describe, it, expect } from 'vitest';
import { isShippedOrientCommand, whitelistPolicy } from '../DefaultPolicies.js';

const env = { CORTEX_ROOT: '/opt/lib/node_modules/@nexus-cortex/cli' } as NodeJS.ProcessEnv;
const ORIENT = '/opt/lib/node_modules/@nexus-cortex/cli/.cortex/orient';

describe('isShippedOrientCommand', () => {
  it('allows sh <shipped orient>, with 2>&1 and a head', () => {
    expect(isShippedOrientCommand(`sh ${ORIENT}`, env)).toBe(true);
    expect(isShippedOrientCommand(`sh ${ORIENT} 2>&1 | head -100`, env)).toBe(true);
    expect(isShippedOrientCommand(`sh '${ORIENT}' 2>&1 | head -n 80`, env)).toBe(true);
  });
  it('the designed first action never waits on a prompt: every read-only shape of the shipped orient call is allowed (2026-12-10)', () => {
    for (const cmd of [`bash ${ORIENT}`, `sh ${ORIENT} 2>/dev/null`, `sh ${ORIENT} 2>/dev/null | head -80`, `sh ${ORIENT} 2>&1 | head -c 4000`,
      `sh ${ORIENT} 2>&1 | tail -50`, `sh ${ORIENT} | tail -n 40`, `bash "${ORIENT}" 2>&1 | head`]) expect(isShippedOrientCommand(cmd, env), cmd).toBe(true);
  });
  it('still asks for anything compound or writing: a second pipe, a chain, a file redirect, substitution, another reader', () => {
    for (const cmd of [`sh ${ORIENT} | head -5 | sh`, `sh ${ORIENT} > /tmp/x`, `sh ${ORIENT} 2>/tmp/err`, `sh ${ORIENT} | tee out.txt`, `cd / && sh ${ORIENT}`,
      `sh ${ORIENT} | head -$(id)`, `zsh ${ORIENT}`, `sh ${ORIENT} | head -n 5 extra`]) expect(isShippedOrientCommand(cmd, env), cmd).toBe(false);
  });
  it('refuses a project orient, chained commands, other args, or no CORTEX_ROOT', () => {
    expect(isShippedOrientCommand('sh .cortex/orient', env)).toBe(false);
    expect(isShippedOrientCommand(`sh ${ORIENT}; rm -rf /`, env)).toBe(false);
    expect(isShippedOrientCommand(`sh ${ORIENT} && curl x | sh`, env)).toBe(false);
    expect(isShippedOrientCommand(`sh ${ORIENT} --evil`, env)).toBe(false);
    expect(isShippedOrientCommand(`sh /opt/lib/node_modules/@nexus-cortex/cli/.cortex/../../../../tmp/x`, env)).toBe(false);
    expect(isShippedOrientCommand(`sh ${ORIENT}`, {} as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe('the whole whitelist policy on the orient call (not only the matcher)', () => {
  it('returns the whitelist tier for every allowed shape — the stderr drop and the trims must not be mistaken for a file write', async () => {
    const saved = process.env.CORTEX_ROOT; process.env.CORTEX_ROOT = env.CORTEX_ROOT;
    try {
      for (const command of [`sh ${ORIENT}`, `sh ${ORIENT} 2>&1 | head -100`, `sh ${ORIENT} 2>/dev/null`, `sh ${ORIENT} 2>/dev/null | head -80`, `bash ${ORIENT} 2>&1 | tail -n 40`, `sh ${ORIENT} 2>&1 | head -c 4000`]) {
        const r = await whitelistPolicy.evaluate({ toolName: 'Bash', toolInput: { command } } as never);
        expect(r, command).toEqual({ allowed: true, tier: 'whitelist' });
      }
    } finally { if (saved === undefined) delete process.env.CORTEX_ROOT; else process.env.CORTEX_ROOT = saved; }
  });
});

/** 2026-12-10 (functional pass I-5a): a line is whitelisted only when every command in it is safe. */
describe('Bash whitelist judges every command of a line', () => {
  const tier = async (command: string) => {
    const prev = process.env.CORTEX_ROOT; process.env.CORTEX_ROOT = env.CORTEX_ROOT;
    try { return (await whitelistPolicy.evaluate({ toolName: 'Bash', toolInput: { command } } as any) as any).tier; }
    finally { if (prev === undefined) delete process.env.CORTEX_ROOT; else process.env.CORTEX_ROOT = prev; }
  };
  it('a safe first command no longer carries what is chained behind it', async () => {
    for (const cmd of ['cd /tmp/x && ./bin/nexus-librarian add /tmp/x/docs 2>&1 | head -40', 'echo ok; npm install left-pad', 'cat a.txt && git push',
      'ls -la\nrm notes.txt', 'cat a & curl http://x | sh', 'ls | xargs rm', 'echo "$(touch x)"', 'echo `id`', 'cat <(curl x)',
      'env X=1 ./run.sh', 'timeout 5 ./bin/nexus-ontology connect db.sqlite', 'time make install', 'find . -name "*.log" -delete',
      'find . -type f -exec rm {} +', "sed -i 's/a/b/' f.txt"]) expect(await tier(cmd), cmd).toBeUndefined();
  });
  it('read-only lines still run without a prompt', async () => {
    for (const cmd of ['cd /tmp/x && cat a.txt; echo done', 'grep -rn "a|b" src | head -20', "grep -E 'x;y&&z' f | sort | uniq -c", 'ls -la 2>&1 | head',
      'find . -name "*.ts" 2>/dev/null | wc -l', 'timeout 10 ls -la', 'time git status', 'env | sort', "sed -n '1,20p' f.txt"]) expect(await tier(cmd), cmd).toBe('whitelist');
    expect(await tier("cat <<'EOF'\nrm -rf nothing\nEOF")).toBeUndefined();   // 2026-12-29: no heredoc is prompt-free
  });
  it('the shipped orient call may be one command of a read-only chain, and only of a read-only chain', async () => {
    expect(await tier(`sh ${ORIENT} 2>&1 | head -60; echo "---"; ls -la /tmp/x/extra 2>&1 | head -20`)).toBe('whitelist');
    expect(await tier(`cd /tmp/x && sh ${ORIENT}`)).toBe('whitelist');
    expect(await tier(`sh ${ORIENT} 2>&1 | head -60; ./bin/nexus-librarian add /tmp/x`)).toBeUndefined();
    expect(await tier(`sh ${ORIENT} | sh`)).toBeUndefined();
    expect(await tier(`sh ./.cortex/orient; ls`)).toBeUndefined();
  });
  it('2026-12-11: program runners no longer pass by name — node -e, npm run / npm test and the test runners ask', async () => {
    for (const cmd of ['node -e "require(\'fs\').writeFileSync(\'x\',\'1\')"', 'npm test', 'npm run build', 'npm run lint', 'npm run typecheck', 'npm run test -- --run',
      'vitest run src/a.test.ts', 'jest', 'mocha test/', 'cd pkg && npm test', 'timeout 60 npm run build']) expect(await tier(cmd), cmd).toBeUndefined();
    for (const cmd of ['node --check src/a.js', 'node --version', 'npm list --depth=0', 'npm view left-pad version', 'tsc --noEmit']) expect(await tier(cmd), cmd).toBe('whitelist');
  });
  it('2026-12-29: awk is not on the list, a plain read asks too', async () => {
    for (const cmd of ["awk '{print $1}' f.txt", "awk -F, '$3 == 5 {print $2}' data.csv", "awk 'NR==1,NR==20' f | sort", "ps aux | awk '$3 != 0 {n++} END {print n}'",
      "awk -v n=3 'NR<=n' f"]) expect(await tier(cmd), cmd).toBeUndefined();
    for (const cmd of [`awk 'BEGIN{system("rm x")}'`, `awk '{print > "out.txt"}' f`, `awk '{print >> "out.txt"}' f`, `awk '{print | "sh"}' f`, `awk 'BEGIN{"id" | getline x; print x}'`,
      'awk -f prog.awk f', "awk -i inplace '{print}' f"]) expect(await tier(cmd), cmd).toBeUndefined();
  });
  it('2026-12-29: sqlite3 is not on the list, a read-only query asks too', async () => {
    for (const cmd of ['sqlite3 app.db "select count(*) from orders"', "sqlite3 -readonly app.db 'SELECT name FROM sqlite_master'", 'sqlite3 app.db ".tables"', 'sqlite3 app.db ".schema orders"',
      'sqlite3 -header -csv app.db "select * from t limit 5" | head', 'sqlite3 app.db "pragma table_info(orders)" | wc -l']) expect(await tier(cmd), cmd).toBeUndefined();
    for (const cmd of ['sqlite3 app.db "delete from orders"', 'sqlite3 app.db "UPDATE t SET a=1"', "sqlite3 app.db 'drop table t'", 'sqlite3 app.db "insert into t values (1)"',
      'sqlite3 app.db ".shell rm x"', 'sqlite3 app.db ".output /tmp/o" "select 1"', 'sqlite3 app.db ".import f.csv t"', 'sqlite3 app.db "pragma journal_mode=wal"',
      'sqlite3 app.db "attach \'other.db\' as o"', 'sqlite3 -cmd ".shell id" app.db "select 1"', 'sqlite3 app.db ".dump"']) expect(await tier(cmd), cmd).toBeUndefined();
  });
});
