/**
 * `cortex skills [name]` — READ-ONLY view of the skills an agent's Skill tool can load, without starting an agent (field reports 2026-12-12: there
 * was no shell command; `cortex skill x` was sent to the model as a prompt). No argument = the list with where each skill comes from; a name =
 * where its SKILL.md is and its description, or a not-found message that names every folder searched, the built-in one included.
 * The folders and their order are the Skill tool's own (project → central → personal → built-in; the first one that has a skill wins).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';

export type SkillTier = 'project' | 'central' | 'personal' | 'builtin';
export interface SkillRow { name: string; tier: SkillTier; file: string; description: string }
export interface SkillDir { path: string; tier: SkillTier }

/** The folders the Skill tool searches, in priority order. `builtinRoot` = the install root that holds the shipped `.cortex` scaffold (CORTEX_ROOT). */
export function skillDirs(cwd: string, home: string = homedir(), builtinRoot: string | undefined = process.env.CORTEX_ROOT): SkillDir[] {
  const all: SkillDir[] = [
    { path: join(cwd, '.agents', 'skills'), tier: 'project' }, { path: join(cwd, '.cortex', 'skills'), tier: 'project' },
    { path: join(home, '.agents', 'skills'), tier: 'central' }, { path: join(String(process.env.CORTEX_HOME ?? '').trim() || home, '.cortex', 'skills'), tier: 'personal' },
    ...(builtinRoot ? [{ path: join(builtinRoot, '.cortex', 'skills'), tier: 'builtin' as const }] : []),
  ];
  // run from the home directory the project and personal folders are the same two paths: list each folder once (field report 2026-12-12)
  const seen = new Set<string>();
  return all.filter((d) => { const k = resolve(d.path); if (seen.has(k)) return false; seen.add(k); return true; });
}

const describe = (file: string): string => {
  try {
    const head = readFileSync(file, 'utf-8').slice(0, 4000); const fm = /^---\n([\s\S]*?)\n---/.exec(head);
    const d = fm && /^description:\s*(.*)$/m.exec(fm[1]!);
    const one = (d ? d[1]! : '').replace(/^["'>|\s]+|["'\s]+$/g, '').replace(/\s+/g, ' ');
    return one.length > 110 ? one.slice(0, 109) + '…' : one;
  } catch { return ''; }
};

/** Every loadable skill, first folder wins on a name clash (the Skill tool's rule). */
export function listSkills(dirs: SkillDir[]): SkillRow[] {
  const seen = new Map<string, SkillRow>();
  for (const d of dirs) {
    let names: string[] = []; try { names = readdirSync(d.path); } catch { continue; }
    for (const n of names.sort()) {
      const file = join(d.path, n, 'SKILL.md');
      try { if (!statSync(join(d.path, n)).isDirectory() || !existsSync(file)) continue; } catch { continue; }
      if (!seen.has(n)) seen.set(n, { name: n, tier: d.tier, file, description: describe(file) });
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function runSkills(name: string | undefined, opts: { json?: boolean; cwd?: string; home?: string; builtinRoot?: string } = {}): number {
  const dirs = skillDirs(opts.cwd ?? process.cwd(), opts.home ?? homedir(), opts.builtinRoot ?? process.env.CORTEX_ROOT);
  const rows = listSkills(dirs);
  const searched = dirs.map((d) => `${d.path}${d.tier === 'builtin' ? '  (built-in skills shipped with nexus-cortex)' : ''}`);
  if (!name) {
    if (opts.json) { console.log(JSON.stringify({ skills: rows, searched: dirs }, null, 2)); return 0; }
    if (!rows.length) { console.log(`No skills found.\nSearched:\n${searched.map((s) => '  ' + s).join('\n')}`); return 0; }
    const w = Math.max(...rows.map((r) => r.name.length));
    console.log(`${rows.length} skill${rows.length === 1 ? '' : 's'} an agent can load with its Skill tool (this command only lists them; it starts no agent):`);
    for (const r of rows) console.log(`  ${r.name.padEnd(w)}  ${r.tier.padEnd(8)}  ${r.description}`);
    console.log(`\nSearched, first match wins:\n${searched.map((s) => '  ' + s).join('\n')}\nShow one: cortex skills <name>`);
    return 0;
  }
  const hit = rows.find((r) => r.name === name.replace(/^\/+/, ''));
  if (opts.json) { console.log(JSON.stringify(hit ? { skill: hit } : { error: 'not_found', name, searched: dirs, available: rows.map((r) => r.name) }, null, 2)); return hit ? 0 : 1; }
  if (!hit) {
    console.error(`Skill '${name}' not found.\nSearched:\n${searched.map((s) => '  ' + s).join('\n')}\nAvailable: ${rows.map((r) => `${r.name} (${r.tier})`).join(', ') || '(none)'}`);
    return 1;
  }
  console.log(`${hit.name}  (${hit.tier})\n  file: ${hit.file}\n  ${hit.description || '(no description in the file header)'}\nAn agent loads it with its Skill tool; to read it yourself open the file above.`);
  return 0;
}
