/**
 * nexus-canon CLI — minimal, dependency-free verb dispatcher.
 * (The full themed experience lives in the nexus-cortex harness as
 * `cortex canon <verb>`; this bin serves harness-less installs.)
 */
import { defaultCanonStore } from './storePath.js';
import { canonArchive } from './canonArchive.js';
import { canonArtifacts } from './canonArtifacts.js';
import { canonGraph } from './canonGraph.js';
import { canonInit } from './canonInit.js';
import { canonList, canonPull, canonPullNative, canonPullNativeAll, canonSegments } from './canonPull.js';
import { canonRechunk } from './canonRechunk.js';
import { canonSync } from './canonSync.js';
import { deriveToolInventory, TOOL_CONCEPTS } from './canonTools.js';
import { canonTranslate } from './canonTranslate.js';
import { canonWatch } from './canonWatch.js';
import { canonFindCmd, canonHistoryDocsCmd, canonRelatedCmd, canonTimelineCmd, canonWhoCmd, parseQueryArgs } from './canonQueryCmd.js';

const USAGE = `nexus-canon — portable agent memory in a git repo you own

Usage: nexus-canon <verb> [options]

Verbs:
  init [dir] [--remote <url>]         scaffold a canon store repository
  sync [--dry-run] [--store <dir>] [--scope auto|<labels>]  native harness sessions -> store (scrubbed); --scope = sparse sync-only clone of just those legs (auto = harnesses present on this machine)
  translate [--dry-run] [--store <dir>]  native -> canonical line + projections
  list [--all] [--project N/A] [--store <dir>]  list canon sessions
  list --segments <uuid> [--native] [--harness <h>] [--rel <stored path>] [--json]  one session's compaction windows (lines, time span, tokens, first prompt, summary)
  pull <uuid> [--native] [--to <dir>] [--project <cwd>] [--harness <h>] [--rel <stored path>] [--force] [--store <dir>]  materialize a session (--native = byte-exact original-harness files, e.g. into ~/.claude/projects for claude --resume)
  pull <uuid> --segment <n> [--native] [--to <dir>] ...  materialize ONE compaction window as <uuid>.seg-NNNN.jsonl
  rechunk <uuid> [--dry-run] [--harness <h>] [--rel <native path>] [--store <dir>]  store an existing native session by compaction segment (old files kept; nothing deleted)
  artifacts [--dry-run] [--store <dir>]  capture capability artifacts
  archive [--days N] [--dry-run] [--no-push] [--store <dir>]  move sessions older than N days (default 30) to archive/ (remote keeps all; local goes sparse + FLAT)
  tools [--store <dir>] [--json]      observed tool inventory + cross-harness concept map
  graph [--project <id>] [--merge-graph <path>] [--cognition] [--include-thought-text] [--dry-run] [--store <dir>]
  watch [--debounce <ms>] [--dry-run] [--store <dir>]  watch harness roots & auto-sync on change
  history-docs [--out <dir>] [--max-age-days N] [--budget-ms N] [--json] [--store <dir>]  build small searchable markdown from the operator/agent text of every session (incremental, read-only on the store)
  find "<terms>" [--session <id>] [--harness <h>] [--any] [--json] [-n N] [--store <dir>]  ranked search of the session text: newest first, operator/agent excerpt (read-only)
  who|related|timeline <path-substring> [--json] [-n N] [--store <dir>]  read-only queries over the knowledge graphs (who touched a file, what co-changes, when)

Default store: $CANON_STORE, else an existing /tmp/canon-store, else ~/.cache/nexus-canon/store (override with --store; CANON_REPO sets the remote).
Spec: docs/CANON.md in the nexus-cortex repository.`;

function signal(): AbortSignal {
  const ctrl = new AbortController();
  process.once('SIGINT', () => ctrl.abort());
  process.once('SIGTERM', () => ctrl.abort());
  return ctrl.signal;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [verb, ...rest] = argv;
  const flag = (k: string) => rest.includes(k);
  const opt = (k: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : undefined);
  const VALUE_OPTS = ['--to', '--store', '--remote', '--merge-graph', '--project', '--rel', '--segment', '--segments', '--harness', '--max-mb', '--recent', '--recent-max-mb', '--days', '--debounce', '--scope'];
  const valueIdx = new Set(VALUE_OPTS.map((k) => rest.indexOf(k)).filter((i) => i >= 0).map((i) => i + 1));
  const positional = rest.find((a, i) => !a.startsWith('--') && !valueIdx.has(i));
  const segOpt = opt('--segment');
  const segment = segOpt === undefined ? undefined : Number(segOpt);
  if (segOpt !== undefined && (!Number.isInteger(segment) || segment! < 0)) { console.error('--segment must be a non-negative integer'); return 2; }

  const QUERY_VALUE_OPTS = ['--store', '--out', '--state', '--max-age-days', '--budget-ms', '--session', '--harness', '-n'];
  if (verb === 'history-docs' || verb === 'find' || verb === 'who' || verb === 'related' || verb === 'timeline') {
    const a = parseQueryArgs(rest, QUERY_VALUE_OPTS);
    const store = a.opt('--store'); const json = a.flag('--json'); const nRaw = a.opt('-n'); const limit = nRaw ? parseInt(nRaw, 10) : undefined;
    const int = (k: string): number | undefined => { const v = a.opt(k); const n = v === undefined ? undefined : parseInt(v, 10); return n !== undefined && Number.isFinite(n) ? n : undefined; };
    if (verb === 'history-docs') return canonHistoryDocsCmd({ store, json, out: a.opt('--out'), state: a.opt('--state'), maxAgeDays: int('--max-age-days'), budgetMs: int('--budget-ms'), quiet: a.flag('--quiet') });
    if (verb === 'find') return canonFindCmd({ store, json, terms: a.pos, session: a.opt('--session'), harness: a.opt('--harness'), any: a.flag('--any'), limit });
    if (!a.pos.trim()) { console.error(`usage: nexus-canon ${verb} <path-substring> [--json] [-n N] [--store <dir>]`); return 2; }
    if (verb === 'who') return canonWhoCmd({ store, json, path: a.pos, limit });
    if (verb === 'related') return canonRelatedCmd({ store, json, path: a.pos, limit });
    return canonTimelineCmd({ store, json, path: a.pos });
  }

  switch (verb) {
    case 'init': {
      const r = await canonInit({ dir: positional, remote: opt('--remote') });
      console.log(`Canon store ${r.repoInitialized ? 'initialized' : 'updated'} at ${r.root}`);
      for (const c of r.created) console.log(`  + ${c}`);
      for (const s of r.skipped) console.log(`  = ${s} (exists, untouched)`);
      return 0;
    }
    case 'sync':
      await canonSync({ dryRun: flag('--dry-run'), store: opt('--store'), scope: opt('--scope') });
      return 0;
    case 'translate': {
      const r = await canonTranslate({ dryRun: flag('--dry-run'), store: opt('--store') });
      return r.errors.length ? 1 : 0;
    }
    case 'list': {
      const segOf = opt('--segments');
      if (rest.includes('--segments')) {
        if (!segOf || segOf.startsWith('--')) { console.error('usage: nexus-canon list --segments <sessionUuid> [--native] [--harness <h>] [--rel <path>] [--json]'); return 2; }
        return (await canonSegments({ session: segOf, native: flag('--native'), harness: opt('--harness'), rel: opt('--rel'), json: flag('--json'), store: opt('--store') })).code;
      }
      await canonList({ store: opt('--store'), all: flag('--all') });
      return 0;
    }
    case 'rechunk': {
      if (!positional) { console.error('usage: nexus-canon rechunk <sessionUuid> [--dry-run] [--harness <h>] [--rel <native path>] [--store <dir>]'); return 2; }
      return (await canonRechunk({ session: positional, dryRun: flag('--dry-run'), harness: opt('--harness'), rel: opt('--rel'), store: opt('--store') })).code;
    }
    case 'pull': {
      if (flag('--native') && flag('--all')) {
        const maxMb = opt('--max-mb');
        const recent = opt('--recent');
        const recentMaxMb = opt('--recent-max-mb');
        const ra = await canonPullNativeAll({
          harness: opt('--harness'), to: opt('--to'), project: opt('--project') ?? process.cwd(),
          maxMb: maxMb ? parseInt(maxMb, 10) : undefined,
          recent: recent ? parseInt(recent, 10) : undefined,
          recentMaxMb: recentMaxMb ? parseInt(recentMaxMb, 10) : undefined,
          force: flag('--force'), store: opt('--store'),
        });
        return ra.failed.length ? 1 : 0;
      }
      if (!positional) { console.error('usage: nexus-canon pull <sessionUuid> [--segment <n>] [--native [--all]] [--to <dir>] [--project <cwd>] [--harness <h>] [--max-mb <n>] [--rel <stored path>] [--force] [--strip-signatures]'); return 2; }
      if (flag('--native')) {
        const rn = await canonPullNative({ session: positional, to: opt('--to'), project: opt('--project'), harness: opt('--harness'), force: flag('--force'), store: opt('--store'), rel: opt('--rel'), segment });
        return rn.code;
      }
      const r = await canonPull({ session: positional, to: opt('--to'), force: flag('--force'), store: opt('--store'), stripSignatures: flag('--strip-signatures'), rel: opt('--rel'), harness: opt('--harness'), segment });
      return r.code;
    }
    case 'tools': {
      const inv = await deriveToolInventory(opt('--store') ?? defaultCanonStore());
      if (flag('--json')) { console.log(JSON.stringify({ inventory: inv, concepts: TOOL_CONCEPTS }, null, 2)); return 0; }
      for (const [h, tools] of Object.entries(inv)) {
        const top = Object.entries(tools).sort((a, b) => b[1] - a[1]);
        console.log(`${h} (${top.length} distinct): ${top.slice(0, 12).map(([n, c]) => `${n}:${c}`).join(', ')}`);
      }
      console.log(`concepts mapped: ${Object.keys(TOOL_CONCEPTS).length} (see TOOL_CONCEPTS via --json)`);
      return 0;
    }
    case 'artifacts':
      await canonArtifacts({ dryRun: flag('--dry-run'), store: opt('--store') });
      return 0;
    case 'graph':
      await canonGraph({ store: opt('--store'), project: opt('--project'), mergeGraph: opt('--merge-graph'), dryRun: flag('--dry-run'), cognition: flag('--cognition'), includeThoughtText: flag('--include-thought-text') });
      return 0;
    case 'archive': {
      const d = opt('--days');
      const days = d ? parseInt(d, 10) : undefined;
      if (d && (isNaN(days!) || days! < 1)) { console.error('--days must be a positive integer'); return 2; }
      return canonArchive({ store: opt('--store') ?? defaultCanonStore(), days, dryRun: flag('--dry-run'), push: !flag('--no-push') });
    }
    case 'watch': {
      const debounceMs = opt('--debounce');
      const debounce = debounceMs ? parseInt(debounceMs, 10) : undefined;
      if (debounceMs && (isNaN(debounce!) || debounce! < 0)) { console.error('--debounce must be a non-negative ms value'); return 2; }
      console.log(`[canon-watch] watching harness session roots (debounce ${debounce ?? 60_000}ms)`);
      await canonWatch({
        store: opt('--store'),
        dryRun: flag('--dry-run'),
        debounceMs: debounce,
        onSync: (r) => console.log(`[canon-watch] synced ${r.copied} (${r.unchanged} unchanged, ${r.skipped.length} skipped, pushed=${r.pushed})`),
        onWatch: (root) => console.log(`[canon-watch] watching ${root}`),
        signal: signal(),
      });
      return 0;
    }
    default:
      console.log(USAGE);
      return verb ? 2 : 0;
  }
}
