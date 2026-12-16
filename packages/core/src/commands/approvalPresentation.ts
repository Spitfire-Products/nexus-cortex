/**
 * What a permission dialog says (shared by every TUI; the TUIs only lay it out).
 *
 * One pure function turns an approval request into the words the person reads:
 *   - the QUESTION names the whole action: a shell command is "a shell command (4 parts; writes files)", never its first token;
 *   - the COMMAND TEXT is shown in full, wrapped, up to a line cap, with the count of lines left out and a key to expand;
 *   - the FLAGS line comes from `describeShellCommand` (display only: it never approves or denies anything);
 *   - the REASON is the short person-facing sentence (`request.personReason`), or else the first line of the model-facing `reason`
 *     (never the multi-line instruction block a tool wrote for the model).
 *
 * @module commands/approvalPresentation
 */

import { describeShellCommand, wrapCommandText, type ShellFlag } from './shellCommandFlags.js';

export interface ApprovalPresentationInput {
  toolName: string;
  toolInput?: any;
  reason?: string;
  personReason?: string;
}

export interface ApprovalPresentation {
  /** "run" / "create" / ... */
  verb: string;
  /** What the verb acts on: a file name, or the whole-command description for a shell command. */
  subject: string;
  /** "Do you want to <verb> <subject>?" */
  question: string;
  /** The full command text for Bash-like tools, else ''. */
  commandText: string;
  /** Command text wrapped to the width, capped (or whole when expanded). */
  commandLines: string[];
  /** Lines left out of `commandLines` (0 = nothing hidden). */
  hiddenLines: number;
  /** Plain flags ("Flags: writes probe42.txt"), '' when none or not a shell command. */
  flagLine: string;
  /** Flags left out of `flagLine` (capped per kind; `expanded` shows them all). */
  hiddenFlags: number;
  flags: ShellFlag[];
  /** Full path of the file the action targets, '' when none. */
  path: string;
  /** The short reason for the person, '' when there is none. */
  reason: string;
}

const REASON_MAX = 400;
export const COMMAND_LINE_CAP = 12;

/** The first line of a reason, with the model-facing prefix removed and capped: the safety net for any tool that sends a long block. */
export function personFacingReason(reason: unknown, personReason?: unknown): string {
  const pick = (v: unknown): string => {
    const t = typeof v === 'string' ? v : '';
    const first = t.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
    const cleaned = first.replace(/^PERMISSION REQUIRED:\s*/i, '');
    return cleaned.length > REASON_MAX ? `${cleaned.slice(0, REASON_MAX - 1)}…` : cleaned;
  };
  const p = pick(personReason);
  return p || pick(reason);
}

function fileLabel(input: any): string {
  const p = typeof input?.file_path === 'string' && input.file_path ? input.file_path : typeof input?.path === 'string' ? input.path : '';
  if (!p) return '';
  const parts = p.split('/');
  return parts[parts.length - 1] || p;
}

function verbFor(toolName: string): string {
  switch (toolName) {
    case 'Write': return 'create';
    case 'Edit': return 'edit';
    case 'Read': return 'read';
    case 'Bash': return 'run';
    case 'Glob':
    case 'Grep': return 'search';
    default: return 'execute';
  }
}

export function describeApproval(
  req: ApprovalPresentationInput,
  opts: { width?: number; expanded?: boolean; maxLines?: number } = {},
): ApprovalPresentation {
  const input = req.toolInput ?? {};
  const command = typeof input.command === 'string' ? input.command : '';
  const verb = verbFor(req.toolName);
  const reason = personFacingReason(req.reason, req.personReason);
  const path = typeof input.file_path === 'string' ? input.file_path : typeof input.path === 'string' ? input.path : '';

  if (command) {
    const info = describeShellCommand(command);
    const wrapped = wrapCommandText(command, opts.width ?? 76, opts.maxLines ?? COMMAND_LINE_CAP, opts.expanded === true);
    return {
      verb: 'run', subject: info.title, question: `Do you want to run ${info.title}?`,
      commandText: command, commandLines: wrapped.lines, hiddenLines: wrapped.hidden,
      flagLine: opts.expanded === true ? info.flagLineFull : info.flagLine, hiddenFlags: opts.expanded === true ? 0 : info.hiddenFlags, flags: info.flags, path, reason,
    };
  }
  const subject = fileLabel(input) || 'operation';
  return {
    verb, subject, question: `Do you want to ${verb} ${subject}?`,
    commandText: '', commandLines: [], hiddenLines: 0, flagLine: '', hiddenFlags: 0, flags: [], path, reason,
  };
}
