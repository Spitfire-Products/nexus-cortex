/**
 * judgeEvidence — HB-JUDGE-GROUNDING (2026-09-10): the EVIDENCE the done/not-done judges (EndTurn
 * resolver, deadline exit planner) verify against.
 *
 * The judge prompts (endTurnResolver.ts / deadlineExitMentor.ts) already ask for an adversarial check of
 * the work against the task's real criteria and promise the judge "the work product + the checks it ran"
 * and an environment report. Until now the orchestrator handed them the junior's prose, the OLDEST 4K of
 * tool output and a start-of-task tooling inventory — never the deliverable. cell-d-k3 (42 rows): the
 * resolver held 9/10 PASSING finishes, the exit planner mis-called 3/3 real done/not-done decisions.
 *
 * This module supplies what the prompts assume:
 *   - collectWorkspaceDelta: the files changed since the task started (git status/diff --stat when in a
 *     repo, else a mtime scan) + a bounded head of each — the deliverable itself, not a description of it.
 *   - detectCheckCommand / runCheck: when the workspace carries an evident check entry point
 *     (Makefile `test` target, test.sh / run_tests.sh, pytest layout), run it (bounded) and hand the
 *     judge the result, so HOLD/FINISH can be anchored to a real check.
 * Every leg is fail-soft and bounded (shell timeouts, output caps); a judge must never hang or throw on
 * evidence collection. Pure config resolution is exported for tests.
 */
import { execSync, spawnSync } from 'child_process';
import { existsSync, readFileSync, statSync, readdirSync } from 'fs';
import { join, resolve, sep } from 'path';
import { resolveDeltaMaxChars } from './steerInputs.js';
import { HOME_NOT_SCANNED, planScan, findPruneShell } from '../utils/scanExclusions.js';
import { runBoundedSync } from '../utils/boundedExec.js';

export interface JudgeGroundingConfig {
  /** CORTEX_JUDGE_DELTA: hand the judges the workspace delta (files changed this task + heads). Default on. */
  delta: boolean;
  /** CORTEX_JUDGE_RUN_CHECK: at the EndTurn resolver, run an evident check entry point and hand the judge its result. Default on. */
  runCheck: boolean;
  /** CORTEX_JUDGE_CHECK_TIMEOUT_MS: cap on the check run. Default 45000. */
  checkTimeoutMs: number;
  /** CORTEX_JUDGE_DELTA_MAX_FILES: files whose head is included. Default 8. */
  deltaMaxFiles: number;
  /** CORTEX_JUDGE_DELTA_HEAD_LINES: lines of each changed file shown. Default 60. */
  deltaHeadLines: number;
  /** Total character cap on the delta text. Default 6000. */
  deltaMaxChars: number;
}

const DEFAULTS: JudgeGroundingConfig = {
  delta: true, runCheck: true, checkTimeoutMs: 45_000, deltaMaxFiles: 8, deltaHeadLines: 60, deltaMaxChars: 6000,
};

function flagNotFalse(v: string | undefined): boolean {
  return (v ?? '').trim().toLowerCase() !== 'false';
}
function intOr(v: string | undefined, d: number): number {
  const n = parseInt((v ?? '').trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : d;
}

export function resolveJudgeGroundingConfig(env: NodeJS.ProcessEnv = process.env): JudgeGroundingConfig {
  return {
    delta: flagNotFalse(env.CORTEX_JUDGE_DELTA),
    runCheck: flagNotFalse(env.CORTEX_JUDGE_RUN_CHECK),
    checkTimeoutMs: intOr(env.CORTEX_JUDGE_CHECK_TIMEOUT_MS, DEFAULTS.checkTimeoutMs),
    deltaMaxFiles: intOr(env.CORTEX_JUDGE_DELTA_MAX_FILES, DEFAULTS.deltaMaxFiles),
    deltaHeadLines: intOr(env.CORTEX_JUDGE_DELTA_HEAD_LINES, DEFAULTS.deltaHeadLines),
    // CORTEX_STEER_INPUTS=full: collect up to 16000 chars (the judge's full cap leaves room for the "…[delta truncated]" marker the old
    // 6000/6000 pairing sliced off); default unchanged.
    deltaMaxChars: resolveDeltaMaxChars(DEFAULTS.deltaMaxChars, env),
  };
}

function sh(cmd: string, cwd: string, timeoutMs: number, maxBuffer = 512 * 1024): string {
  try {
    return String(execSync(cmd, { cwd, timeout: timeoutMs, encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'ignore'], shell: '/bin/sh' }));
  } catch (e: any) {
    return String(e?.stdout ?? '');
  }
}

const SKIP_DIRS = /(^|\/)(node_modules|\.git|\.venv|venv|__pycache__|dist|build|target|\.cache|\.cortex|\.addon-tools|\.ivy2|\.sbt|\.m2|\.gradle|\.npm)(\/|$)/;
/** Same skip set as a grep -E fragment for the shell scans (applied BEFORE the head cap — R162). */
const SKIP_DIRS_GREP = '(^|/)(node_modules|\\.git|\\.venv|venv|__pycache__|dist|build|target|\\.cache|\\.cortex|\\.addon-tools|\\.ivy2|\\.sbt|\\.m2|\\.gradle|\\.npm)(/|$)';
const SOURCE_EXT = /\.(py|ts|tsx|js|jsx|mjs|cjs|scala|java|kt|go|rs|c|cc|cpp|h|hpp|rb|php|cs|swift|sh|bash|sql|yaml|yml|toml|json|md|txt|csv|tsv|html|css|rq|ttl|lean|v|cu|jl|r|m)$/i;
/** R162: source-like files first (edited code before data/artifacts), stable otherwise; skip dirs removed. */
export function prioritizeDeltaCandidates(paths: string[]): string[] {
  const keep = paths.map((p) => p.trim()).filter((p) => p && !SKIP_DIRS.test(p));
  const src = keep.filter((p) => SOURCE_EXT.test(p) && !BINARY_EXT.test(p));
  const rest = keep.filter((p) => !src.includes(p));
  return [...src, ...rest];
}
const BINARY_EXT = /\.(png|jpe?g|gif|webp|bmp|pdf|zip|tar|gz|bz2|xz|7z|whl|so|o|a|bin|exe|dll|dylib|pyc|class|jar|wasm|mp3|mp4|wav|ogg|ttf|otf|woff2?)$/i;

/** Pure: pick the files to show from a list of changed paths — skip build/vendor dirs and binaries, cap the count. */
export function selectDeltaFiles(paths: string[], maxFiles: number): string[] {
  const out: string[] = [];
  for (const raw of paths) {
    const p = raw.trim();
    if (!p || SKIP_DIRS.test(p) || BINARY_EXT.test(p)) continue;
    if (!out.includes(p)) out.push(p);
    if (out.length >= maxFiles) break;
  }
  return out;
}

/** Pure: format the delta text from the pieces (status lines + per-file heads), bounded. */
export function formatWorkspaceDelta(
  summary: string,
  files: Array<{ path: string; head: string; lines?: number; truncated?: boolean }>,
  maxChars: number,
): string {
  const parts: string[] = [];
  if (summary.trim()) parts.push(summary.trim());
  for (const f of files) {
    const tag = f.lines !== undefined ? ` (${f.lines} lines${f.truncated ? ', head shown' : ''})` : '';
    parts.push(`--- ${f.path}${tag} ---\n${f.head.replace(/\s+$/, '')}`);
  }
  const text = parts.join('\n');
  return text.length > maxChars ? text.slice(0, maxChars) + '\n…[delta truncated]' : text;
}

/**
 * The files changed since `sinceMs` (task start) and a bounded head of each. In a git repo: `git status
 * --short` (modified + untracked) + `git diff --stat`; otherwise a POSIX `find -newermt @epoch` scan.
 * Returns '' when nothing changed or on any failure (the judge then sees no delta section — fail-soft).
 */
export function collectWorkspaceDelta(cwd: string, sinceMs: number, cfg: JudgeGroundingConfig = resolveJudgeGroundingConfig()): string {
  if (!cfg.delta || !cwd || !existsSync(cwd)) return '';
  // The home folder (or above) is never walked: on macOS that reaches other apps' data (~/Library/Containers) and the system asks the person
  // for permission. The judge is told so instead of seeing a silent blank. (utils/scanExclusions.ts; CORTEX_SCAN_HOME=1 allows a pruned, capped scan)
  const plan = planScan(cwd);
  if (plan.skip) return `WORKSPACE DELTA: ${HOME_NOT_SCANNED}`;
  const inRepo = sh('git rev-parse --is-inside-work-tree 2>/dev/null', cwd, 3000).trim() === 'true';
  let summary = '';
  let candidates: string[] = [];
  if (inRepo) {
    // R162 HB-JUDGE-DELTA-BUILDDIRS (2026-09-16, tb4-p distributed-dedup): drop vendor/build dirs BEFORE the cap — sbt `target/`
    // filled the 60 slots and the edited source never reached the judge ("source file NOT present in the WORKSPACE DELTA", vetoes
    // #1 and #5). Same for the non-git scan below.
    const status = sh(`git status --short --untracked-files=all 2>/dev/null | grep -v -E '${SKIP_DIRS_GREP}' | head -200`, cwd, 5000);
    const stat = sh('git diff --stat 2>/dev/null | tail -20', cwd, 5000);
    summary = ['WORKSPACE DELTA (files changed this task, git):', status.trim() || '(no changes vs HEAD)', stat.trim()].filter(Boolean).join('\n');
    candidates = prioritizeDeltaCandidates(status.split('\n').map((l) => l.slice(3).trim()).filter(Boolean)
      .map((p) => (p.includes(' -> ') ? p.split(' -> ').pop()!.trim() : p)));
  } else {
    const epoch = Math.max(0, Math.floor(sinceMs / 1000) - 1);
    const prune = findPruneShell(plan);   // '' for every ordinary folder: the command line is unchanged
    // a hard limit that also kills the pipeline (execSync's timeout killed only the shell and left `find` behind: utils/boundedExec.ts)
    const found = runBoundedSync(`find .${prune ? ' ' + prune : ''} -type f -newermt @${epoch}${prune ? ' -print' : ''} 2>/dev/null | grep -v -E '${SKIP_DIRS_GREP}' | head -400`, { cwd, timeoutMs: plan.timeoutMs || 8000 }).stdout;
    const list = found.split('\n').map((l) => l.replace(/^\.\//, '').trim()).filter(Boolean);
    if (list.length === 0) return '';
    const ordered = prioritizeDeltaCandidates(list);
    summary = ['WORKSPACE DELTA (files modified this task):', ...ordered.slice(0, 40)].join('\n');
    candidates = ordered;
  }
  const files = selectDeltaFiles(candidates, cfg.deltaMaxFiles).map((p) => {
    try {
      const full = join(cwd, p);
      const st = statSync(full);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) return { path: p, head: `(${st.isFile() ? st.size + ' bytes, not shown' : 'not a regular file'})` };
      const all = readFileSync(full, 'utf8').split('\n');
      const truncated = all.length > cfg.deltaHeadLines;
      return { path: p, head: all.slice(0, cfg.deltaHeadLines).join('\n'), lines: all.length, truncated };
    } catch {
      return { path: p, head: '(unreadable)' };
    }
  });
  if (!summary && files.length === 0) return '';
  return formatWorkspaceDelta(summary, files, cfg.deltaMaxChars);
}

/**
 * Pure-ish: find an EVIDENT check entry point in the workspace (task-provided, not the junior's ad-hoc
 * tests): a Makefile with a `test` target, test.sh / run_tests.sh / run-tests.sh, or a pytest layout
 * (tests/ dir or test_*.py at the root). Returns the command or null.
 */
export function detectCheckCommand(cwd: string): string | null {
  try {
    for (const mk of ['Makefile', 'makefile', 'GNUmakefile']) {
      const p = join(cwd, mk);
      if (existsSync(p) && /^test\s*:/m.test(readFileSync(p, 'utf8'))) return 'make test';
    }
    for (const s of ['test.sh', 'run_tests.sh', 'run-tests.sh', 'tests.sh']) {
      if (existsSync(join(cwd, s))) return `sh ./${s}`;
    }
    if (existsSync(join(cwd, 'pytest.ini')) || existsSync(join(cwd, 'tests')) || existsSync(join(cwd, 'test'))) {
      return 'python3 -m pytest -q -x --no-header -p no:cacheprovider 2>&1 | tail -40';
    }
    const rootTests = sh("ls test_*.py *_test.py 2>/dev/null | head -1", cwd, 2000).trim();
    if (rootTests) return 'python3 -m pytest -q -x --no-header -p no:cacheprovider 2>&1 | tail -40';
  } catch { /* fail-soft */ }
  return null;
}

/** Run a check command bounded by the config; returns a labeled, capped result the judge can cite. */
/** Commands that reach OUT of the box or act on someone's behalf: a judge-named check must only observe. */
const CHECK_OUTBOUND_RE = new RegExp([
  String.raw`(^|[\s;&|(/])(sendmail|mailx?|msmtp|mutt|ssh|scp|sftp|rsync|telnet|nc|ncat)\b`,
  String.raw`\b[\w./~-]*mail[\w-]*\.(py|sh|js|mjs|ts|rb|pl)\b[^|;&]*\b(send|reply|forward|post)\b`,
  String.raw`(^|[\s;&|(])(\.{0,2}/\S+|[\w~-]\S*\.(py|sh|js|mjs|ts))\s+(send|publish|deploy|post|notify|broadcast)\b`,
  String.raw`\bcurl\b[^|;&]*(\s-X\s*(POST|PUT|PATCH|DELETE)\b|\s(-d|--data\S*|-F|--form\S*|-T|--upload-file)\b)`,
  String.raw`\bwget\b[^|;&]*--(post|method|body)`,
  String.raw`\bgh\s+(pr|issue|release|repo|workflow|api)\s+(create|comment|merge|close|edit|delete|run|review)\b`,
  String.raw`\b(npm|pnpm|yarn)\s+publish\b`, String.raw`\b(wrangler|vercel|netlify|firebase|flyctl|spacetime)\s+(deploy|publish|delete)\b`,
  String.raw`\bgit\s+(?:-C\s+\S+\s+)?(push|send-email|svn\s+dcommit)\b`, String.raw`\b(hg|jj\s+git)\s+push\b`, String.raw`\bsvn\s+(commit|ci)\b`,
  String.raw`\b(docker|podman)\s+push\b`, String.raw`\bkubectl\s+(apply|delete|create|patch|scale)\b`,
].join('|'), 'i');
/** An unfilled template slot such as `<substantive answer>` or `<your message>`: the judge wrote a pattern, not a command. */
const CHECK_PLACEHOLDER_RE = /<\s*(?:[A-Za-z][\w-]*\s+[\w -]{1,40}|your[\w -]{0,30}|name|path|file|message|text|answer|id|addr|address|recipient|subject|body|placeholder|todo|\.\.\.)\s*>/i;


/**
 * R166b (2026-09-17): classify a runCheck() result as EVIDENCE. Only a check that ran to completion, exited non-zero AND printed
 * something is a failure the veto may rest on. A timeout is inconclusive (a slow legitimate check is not a defect), and a
 * non-zero exit with no output is inconclusive too (the A/B showed judge-authored commands that were simply broken: exit 1,
 * no output, on a solution the grader accepted). PASSED is a pass.
 */
export type CheckClass = 'passed' | 'failed' | 'inconclusive';
export function classifyCheckRun(result: string): CheckClass {
  const head = result.split('\n', 1)[0] ?? '';
  if (/→ PASSED/.test(head)) return 'passed';
  if (/→ TIMED OUT/.test(head)) return 'inconclusive';
  if (/→ FAILED \(exit \d+\)/.test(head)) {
    const body = result.slice(head.length).trim();
    return body && body !== '(no output)' ? 'failed' : 'inconclusive';
  }
  return 'inconclusive';
}

export function runCheck(cwd: string, cmd: string, cfg: JudgeGroundingConfig = resolveJudgeGroundingConfig()): string {
  // Every caller (spec checks, judge-named checks, the investigation loop, plan checks) goes through here, so the observe-only rule cannot be
  // missed by one of them: the 2026-12-08 mail was sent from the evidence-veto path, which had no filter at all.
  if (isOutboundOrTemplateCheck(cmd)) return `CHECK RUN: \`${cmd}\` → ${CHECK_REFUSED_NOTE}`;
  const t0 = Date.now();
  let out = '';
  let code = 0;
  try {
    // CORTEX_CHECK_RUN=1 tells whatever the check invokes that it is being run to VERIFY, not to act: a script whose plain form has a side
    // effect (marks mail read, consumes a queue, bumps a counter) can switch to its read-only form. Field 2026-12-08: a named check ran a
    // mailbox read that marks messages read.
    out = String(execSync(cmd, { cwd, timeout: cfg.checkTimeoutMs, encoding: 'utf8', maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], shell: '/bin/sh', env: { ...process.env, CORTEX_CHECK_RUN: '1' } }));
  } catch (e: any) {
    code = typeof e?.status === 'number' ? e.status : (e?.killed || /ETIMEDOUT|timed out/i.test(String(e?.message)) ? 124 : 1);
    out = `${String(e?.stdout ?? '')}\n${String(e?.stderr ?? '')}`;
  }
  const ms = Date.now() - t0;
  const body = out.trim().length > 2500 ? out.trim().slice(-2500) : out.trim();
  const verdict = code === 0 ? 'PASSED' : code === 124 ? `TIMED OUT after ${cfg.checkTimeoutMs} ms (not a pass)` : `FAILED (exit ${code})`;
  return `CHECK RUN: \`${cmd}\` → ${verdict} in ${ms} ms\n${body || '(no output)'}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// R170 HB-JUDGE-TOOL-LOOP — the read + run surface an investigating judge uses between rounds.

/** Commands an investigation round refuses to run: anything that plausibly mutates the workspace or the box. Pure. */
const INVESTIGATE_DENY_RE = /(^|[\s;&|(])(rm|mv|dd|mkfs|shred|truncate|chmod|chown|kill|pkill|reboot|shutdown)\b|\bgit\s+(checkout|reset|clean|stash|restore|commit|push|rebase|merge|rm)\b|(^|[^<>&|])>(?!&|>&)\s*[^&\s]|\bsudo\b|\b(pip|npm|apt(-get)?|yum|apk|cargo)\s+(install|remove|uninstall|purge)\b/;
/**
 * R174c: a spec check /bin/sh cannot even parse must never run — the one-line parser keeps only the first line of a multi-line
 * `python3 -c "..."`, and a truncated command's non-zero exit read as a FAILED requirement (18 false alarms in 526 checks, offline
 * experiment 2026-09-27). `sh -n` = syntax only, nothing executes.
 */
export function specCheckParses(cmd: string): boolean {
  try { return spawnSync('/bin/sh', ['-n', '-c', cmd], { timeout: 3000, stdio: 'ignore' }).status === 0; } catch { return false; }
}

export function isInvestigateCommandAllowed(cmd: string): boolean {
  return !INVESTIGATE_DENY_RE.test(String(cmd ?? ''));
}

/**
 * May the harness run a CHECK line a judge named? Only when it observes: not a mutating command (INVESTIGATE_DENY_RE), not an outbound /
 * on-behalf action (mail, post, publish, deploy, upload, remote shell) and not an unfilled template. Field 2026-12-08: an EndTurn judge named
 * a mail-send command with the body `<substantive answer>` as its "check" and the harness executed it — a content-free mail left the box under
 * the agent's identity. A refused check is reported as REFUSED and counts as inconclusive, never as a pass or a failure.
 */
export function isJudgeCheckRunnable(cmd: string): boolean {
  const c = String(cmd ?? '');
  return isInvestigateCommandAllowed(c) && !isOutboundOrTemplateCheck(c);
}
/** The part of the rule every check run enforces (runCheck): an outbound / on-behalf action or an unfilled template never executes. */
export function isOutboundOrTemplateCheck(cmd: string): boolean {
  const c = String(cmd ?? '');
  return CHECK_OUTBOUND_RE.test(c) || CHECK_PLACEHOLDER_RE.test(c);
}
/** What runCheck returns instead of running such a command. Neither PASSED nor FAILED: classifyCheckRun reads it as inconclusive. */
export const CHECK_REFUSED_NOTE = 'REFUSED (a check may only observe: no sends, posts, publishes, deploys or unfilled templates)';

/** R170: read a bounded slice of one workspace file for the judge. `spec` = `path` or `path:START-END` (1-based, inclusive).
 *  The path must resolve INSIDE cwd (no escapes, no absolute paths outside it); binary and oversize files are refused. Pure-ish (fs only). */
export function readFileSlice(cwd: string, spec: string, maxLines = 120, maxChars = 4000): string {
  const m = String(spec ?? '').trim().match(/^(.+?)(?::(\d+)(?:-(\d+))?)?$/);
  const rel = (m?.[1] ?? '').trim();
  if (!rel) return `READ: (empty path) → REFUSED`;
  const abs = resolve(cwd, rel);
  const root = resolve(cwd);
  if (abs !== root && !abs.startsWith(root + sep)) return `READ: \`${rel}\` → REFUSED (outside the workspace)`;
  if (BINARY_EXT.test(abs)) return `READ: \`${rel}\` → REFUSED (binary)`;
  let st; try { st = statSync(abs); } catch { return `READ: \`${rel}\` → NOT FOUND`; }
  if (st.isDirectory()) {
    let names: string[] = [];
    try { names = readdirSync(abs).filter((n) => !SKIP_DIRS.test(n)).slice(0, 80); } catch { /* ignore */ }
    return `READ: \`${rel}\` → DIRECTORY (${names.length} entries shown)\n${names.join('\n')}`;
  }
  if (st.size > 2 * 1024 * 1024) return `READ: \`${rel}\` → REFUSED (${st.size} bytes; over 2 MiB)`;
  let text = '';
  try { text = readFileSync(abs, 'utf8'); } catch (e: any) { return `READ: \`${rel}\` → ERROR ${String(e?.message ?? e).slice(0, 120)}`; }
  const lines = text.split('\n');
  const start = m?.[2] ? Math.max(1, parseInt(m[2], 10)) : 1;
  const end = m?.[3] ? Math.max(start, parseInt(m[3], 10)) : Math.min(lines.length, start + maxLines - 1);
  const slice = lines.slice(start - 1, Math.min(end, start + maxLines - 1));
  let body = slice.map((l, i) => `${start + i}: ${l}`).join('\n');
  const truncated = body.length > maxChars;
  if (truncated) body = body.slice(0, maxChars);
  const shown = `${start}-${start + slice.length - 1} of ${lines.length}`;
  return `READ: \`${rel}\` → lines ${shown}${truncated ? ' (truncated)' : ''}\n${body}`;
}

/** R170: one labelled EVIDENCE block for the judge prompt, bounded. Pure. */
export function formatEvidenceRound(round: number, checkResults: string[], readResults: string[], maxChars = 6000): string {
  const parts = [`EVIDENCE (investigation round ${round}, executed by the harness just now; ground truth):`];
  for (const r of checkResults) parts.push(r.trim());
  for (const r of readResults) parts.push(r.trim());
  const out = parts.join('\n\n');
  return out.length > maxChars ? out.slice(0, maxChars) + '\n… (evidence truncated)' : out;
}
