/**
 * `nexus-canon find "<terms>"` — ranked, field-projected search over a store's native transcripts. READ-ONLY.
 *
 * ripgrep (when on PATH) picks the candidate files; a projection pass over those files only then reads each matching record and prints the operator
 * text or the agent's visible reply text around the match — never thinking blocks, tool calls, tool results or whole records. Records that contain
 * ALL terms rank first, then newest first. Without `rg` a pure-Node scan produces the same result, slower.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { listNativeStreams, nativeLines, projectRecord, type NativeStream } from './canonHistory.js';

export interface FindOptions {
  store: string;
  /** whitespace-separated words; "double quotes" keep a phrase together */
  terms: string;
  /** session id (or a prefix of it) */
  session?: string;
  harness?: string;
  /** OR instead of AND across terms */
  any?: boolean;
  limit?: number;
  /** force the pure-Node scan (tests) */
  noRg?: boolean;
}
export interface FindHit { ts: number; date: string; harness: string; project: string; session: string; segment: number | null; role: 'operator' | 'agent'; allTerms: boolean; text: string }
export interface FindResult { hits: FindHit[]; terms: string[]; files: number; matchedFiles: number; engine: 'rg' | 'node'; ms: number }

const HEAD = /"(?:type|role)"\s*:\s*"(?:user|assistant)"/;
/** Stream `file`, `line` for every line of the files that holds one of `terms` (rg, fixed strings, case-insensitive). */
function rgLines(rg: string, terms: string[], files: string[], onLine: (file: string, line: string) => void): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(rg, ['-H', '-i', '-F', '--no-line-number', '--no-messages', '--no-ignore', '--no-heading', ...terms.flatMap((t) => ['-e', t]), '--', ...files], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.setEncoding('utf8'); let buf = '';
    const set = new Set(files);
    const emit = (l: string): void => {
      // `<path>:<line>` — the path is one of the files we passed (a path may itself hold ':', so match against the known list by prefix)
      for (const f of set) if (l.startsWith(f) && l[f.length] === ':') { onLine(f, l.slice(f.length + 1)); return; }
    };
    child.stdout.on('data', (d: string) => { buf += d; let i: number; while ((i = buf.indexOf('\n')) >= 0) { emit(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.on('close', () => resolve()); child.on('error', () => resolve());
  });
}

export function parseTerms(s: string): string[] {
  const out: string[] = []; const re = /"([^"]+)"|(\S+)/g; let m: RegExpExecArray | null;
  while ((m = re.exec(s ?? ''))) out.push((m[1] ?? m[2])!);
  return out.filter((t) => t.length >= 2);
}
const esc = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const which = (cmd: string, env: NodeJS.ProcessEnv = process.env): string | null => {
  for (const d of (env.PATH ?? '').split(delimiter)) { if (!d) continue; const p = join(d, cmd); if (existsSync(p)) return p; }
  return null;
};

function snippet(text: string, res: RegExp[], width = 200): string {
  let m: RegExpExecArray | null = null;
  for (const r of res) { m = r.exec(text); if (m) break; }
  if (!m) return text.slice(0, width);
  const a = Math.max(0, m.index - Math.floor(width / 3)); const s = text.slice(a, a + width);
  return `${a ? '…' : ''}${s}${a + width < text.length ? '…' : ''}`;
}

function candidateFilesRg(rg: string, roots: string[], terms: string[], any: boolean, session?: string): string[] | null {
  const globs = ['-g', '*.jsonl*', '-g', '!**/subagents/**', '-g', '!**/tool-results/**', '-g', '!*.segments.json', '-g', '!*.meta.json', '-g', '!*.events.jsonl'];
  if (session) globs.push('-g', `${session}*`);
  const base = ['-l', '-i', '--no-messages', '--no-ignore', '-F'];
  const run = (args: string[]): string[] | null => {
    const r = spawnSync(rg, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (r.error || (r.status !== 0 && r.status !== 1)) return null;   // 1 = no match
    return (r.stdout ?? '').split('\n').filter(Boolean);
  };
  if (any) return run([...base, ...terms.flatMap((t) => ['-e', t]), ...globs, ...roots]);
  const order = [...terms].sort((a, b) => b.length - a.length);
  let files = run([...base, '-e', order[0]!, ...globs, ...roots]);
  for (const t of order.slice(1)) {   // each later term is searched only inside the files the earlier ones matched
    if (!files || !files.length) break;
    const next: string[] = [];
    for (let i = 0; i < files.length; i += 150) { const r = run([...base, '-e', t, '--', ...files.slice(i, i + 150)]); if (!r) return null; next.push(...r); }
    files = next;
  }
  return files;
}

export async function canonFind(o: FindOptions): Promise<FindResult> {
  const t0 = Date.now(); const terms = parseTerms(o.terms); const limit = Math.max(1, o.limit ?? 12);
  const empty = (engine: 'rg' | 'node'): FindResult => ({ hits: [], terms, files: 0, matchedFiles: 0, engine, ms: Date.now() - t0 });
  const nativeRoot = join(o.store, 'native');
  if (!terms.length || !existsSync(nativeRoot)) return empty('node');
  const streams = listNativeStreams(o.store).filter((s) => (!o.harness || s.harness === o.harness) && (!o.session || s.session.startsWith(o.session)));
  const byPath = new Map<string, NativeStream>();
  for (const s of streams) for (const p of s.parts) byPath.set(p.path, s);
  const rg = o.noRg ? null : which('rg');
  let files: string[] | null = null; let engine: 'rg' | 'node' = 'node';
  if (rg) {
    const roots = [o.harness ? join(nativeRoot, o.harness) : nativeRoot].filter((r) => existsSync(r));
    const got = roots.length ? candidateFilesRg(rg, roots, terms, !!o.any, o.session) : [];
    if (got) { files = got.filter((f) => byPath.has(f)); engine = 'rg'; }
  }
  const lcTerms = terms.map((t) => t.toLowerCase());
  const lineHas = (line: string): boolean => { const l = line.toLowerCase(); return o.any ? lcTerms.some((t) => l.includes(t)) : lcTerms.every((t) => l.includes(t)); };
  if (!files) {   // pure-Node candidate scan: whole-file AND is approximated by the per-record check below
    files = [...byPath.keys()];
  }
  const res = terms.map((t) => new RegExp(esc(t), 'i'));
  const hits: FindHit[] = []; const perFile = new Map<NativeStream, number>(); const matched = new Set<NativeStream>();
  const consider = (s: NativeStream, line: string): void => {
    if ((perFile.get(s) ?? 0) >= 6 || !lineHas(line)) return;
    let rec: unknown; try { rec = JSON.parse(line); } catch { return; }
    const p = projectRecord(rec);
    if (!p || p.kind === 'machine' || !p.text || !p.ts || !res.some((r) => r.test(p.text))) return;
    const all = res.every((r) => r.test(p.text));
    if (!o.any && !all) return;
    perFile.set(s, (perFile.get(s) ?? 0) + 1); matched.add(s);
    hits.push({ ts: p.ts, date: new Date(p.ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC', harness: s.harness, project: s.project, session: s.session, segment: s.seg, role: p.kind, allTerms: all, text: snippet(p.text, res) });
  };
  if (engine === 'rg' && rg) {
    // rg prints only the lines holding the rarest-looking term (the longest); the others are checked on those lines. Far less to read than every record of every candidate file.
    const key = [...terms].sort((x, y) => y.length - x.length)[0]!;
    for (let i = 0; i < files.length; i += 100) {
      const group = files.slice(i, i + 100);
      await rgLines(rg, o.any ? terms : [key], group, (file, line) => { const s = byPath.get(file); if (s && HEAD.test(line.length > 700 ? line.slice(0, 700) : line)) consider(s, line); });
    }
  } else {
    const seenStream = new Set<NativeStream>();
    for (const f of files) { const s = byPath.get(f); if (!s || seenStream.has(s)) continue; seenStream.add(s); for await (const line of nativeLines(s.parts.map((p) => p.path))) { consider(s, line); if ((perFile.get(s) ?? 0) >= 6) break; } }
  }
  const matchedFiles = matched.size;
  const seen = new Set<string>(); const out: FindHit[] = [];
  for (const h of hits.sort((a, b) => Number(b.allTerms) - Number(a.allTerms) || b.ts - a.ts)) {
    const k = `${h.harness}|${h.session}|${h.role}|${h.text.slice(0, 60)}`;
    if (seen.has(k)) continue; seen.add(k); out.push(h);
  }
  return { hits: out.slice(0, limit), terms, files: files.length, matchedFiles, engine, ms: Date.now() - t0 };
}

export function renderFind(r: FindResult): string[] {
  return r.hits.map((h) => `${h.date}  ${h.harness.padEnd(12)} ${basename(h.project || '-').slice(0, 22).padEnd(22)} ${h.session.slice(0, 8)}${h.segment !== null ? ` seg${h.segment}` : ''} ${h.allTerms ? '*' : ' '} ${h.role}: ${h.text}`);
}
