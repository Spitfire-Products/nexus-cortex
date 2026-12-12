/**
 * The Skill tool's "not found" message names the built-in (shipped) skills directory the loader really searches (0.1.2 field report: the driver skills
 * `librarian` / `ontology` ship inside the package, and the message listed only the user and project directories).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { SkillToolExecutor } from '../implementations/extensions/SkillTool.js';

const saved = process.env.CORTEX_ROOT; const dirs: string[] = [];
afterEach(async () => { if (saved === undefined) delete process.env.CORTEX_ROOT; else process.env.CORTEX_ROOT = saved; for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true }); });
const tmp = async (): Promise<string> => { const d = await fs.mkdtemp(join(os.tmpdir(), 'skill-loc-')); dirs.push(d); return d; };
const run = (x: SkillToolExecutor, command: string) => x.execute({ command }, new AbortController().signal);

describe('Skill not-found message lists the built-in skills location', () => {
  it('CORTEX_ROOT set: the real shipped directory is named, and a skill that lives there is found', async () => {
    const root = await tmp(); const cwd = await tmp(); await fs.mkdir(join(root, '.cortex', 'skills', 'shipped-one'), { recursive: true });
    await fs.writeFile(join(root, '.cortex', 'skills', 'shipped-one', 'SKILL.md'), '---\nname: shipped-one\ndescription: a shipped skill\n---\nBody.\n');
    process.env.CORTEX_ROOT = root; const x = new SkillToolExecutor({ workingDirectory: cwd });
    const missing = await run(x, 'no-such-skill'); expect(missing.success).toBe(false);
    expect(missing.returnDisplay).toContain('Searched: .agents/skills/, .cortex/skills/, ~/.agents/skills/, ~/.cortex/skills/, ');
    expect(missing.returnDisplay).toContain(`${join(root, '.cortex', 'skills')}/ (built-in skills shipped with nexus-cortex)`);
    expect((await run(x, 'shipped-one')).success).toBe(true);
  });
  it('CORTEX_ROOT unset: says the built-in location could not be located', async () => {
    delete process.env.CORTEX_ROOT; const x = new SkillToolExecutor({ workingDirectory: await tmp() });
    expect((await run(x, 'no-such-skill')).returnDisplay).toContain('built-in skills shipped with nexus-cortex (not located: CORTEX_ROOT is not set)');
  });
});
