/**
 * Persisted compaction (2026-12-08). A compaction drops messages from the IN-MEMORY history only; the session file is append-only and keeps
 * every message, so a later /resume used to reload everything the compaction had dropped (field: a field agent 67dd864d, 286,561 real tokens before a
 * restart -> 427,268..446,961 after, 95-99% of the 451,724 threshold; macbook 2c20983c compacted once per restart, 488k -> 532k -> 626k -> 816k).
 *
 * The orchestrator now appends ONE `compact_boundary` system record per compaction that dropped messages: the ids of the messages the model
 * KEPT (the selector is not always a contiguous suffix: 'preserve-critical' keeps older critical messages) and the id of the resume reminder it
 * was given in their place (that reminder is already appended to the file just before the boundary). `buildModelView` replays it: the history
 * the model last saw = [reminder, kept messages before the boundary in file order, everything after the boundary]. Messages before the
 * boundary stay on disk for the historical tools, the TUI transcript, export and canon. Pure: no I/O, never mutates its input.
 *
 * Record shape follows Claude Code's boundary (`type:'system'`, `subtype:'compact_boundary'`, `compactMetadata:{trigger,preTokens,postTokens}`)
 * so canon's `claudeCodeBoundary` detector would segment these files if it is ever registered for the nexus-cortex harness; the cortex-only data
 * lives under `cortexCompaction`. A boundary without a valid `cortexCompaction` (Claude Code's, or a torn/old one) is ignored by the view.
 */
import type { Message, SystemMessage } from './MessageTypes.js';

export interface CortexCompactionInfo {
  v: 1;
  mode: 'proactive' | 'model_switch';
  turn: number;
  droppedCount: number;
  keptCount: number;
  /** uuids of the stored messages the model kept (the reminder is not in this list). */
  keptIds: string[];
  /** kept messages that carried no uuid and so cannot be restored (0 and omitted in practice). */
  keptUnidentified?: number;
  /** uuid of the resume reminder (a user message already in the file just before this record); null when none was written. */
  reminderId: string | null;
  /** The reminder text, ONLY when appending the reminder to the file failed — so a resume still shows the model its memory. */
  reminderText?: string;
  tokensBefore: number;
  tokensAfter: number;
}

export interface CortexCompactBoundary extends SystemMessage {
  subtype: 'compact_boundary';
  cortexCompaction: CortexCompactionInfo;
}

export interface BuildBoundaryInput {
  uuid: string;
  timestamp: string;
  mode: CortexCompactionInfo['mode'];
  turn: number;
  droppedCount: number;
  /** The kept messages (reminder excluded), in history order. */
  kept: any[];
  reminderId: string | null;
  reminderText?: string;
  tokensBefore: number;
  tokensAfter: number;
  timeline?: { sessionId: string; conversationId: string; turnNumber: number };
}

export function buildCompactBoundaryRecord(i: BuildBoundaryInput): CortexCompactBoundary {
  const keptIds: string[] = [];
  let unidentified = 0;
  for (const m of i.kept) { if (m && typeof m.uuid === 'string' && m.uuid) keptIds.push(m.uuid); else unidentified++; }
  return {
    uuid: i.uuid,
    timestamp: i.timestamp,
    type: 'system',
    subtype: 'compact_boundary',
    content: 'Conversation compacted',
    compactMetadata: { trigger: 'auto', preTokens: i.tokensBefore, postTokens: i.tokensAfter, timestamp: i.timestamp, ...(i.reminderId ? { summaryUuid: i.reminderId } : {}) } as any,
    cortexCompaction: {
      v: 1, mode: i.mode, turn: i.turn, droppedCount: i.droppedCount, keptCount: keptIds.length, keptIds,
      ...(unidentified > 0 ? { keptUnidentified: unidentified } : {}),
      reminderId: i.reminderId, ...(i.reminderText ? { reminderText: i.reminderText } : {}),
      tokensBefore: i.tokensBefore, tokensAfter: i.tokensAfter,
    },
    ...(i.timeline ? { timeline: i.timeline } : {}),
  } as CortexCompactBoundary;
}

/** True for a boundary this harness wrote and can replay (valid v1 info with a kept-id list). */
export function isCortexCompactBoundary(msg: any): msg is CortexCompactBoundary {
  if (!msg || msg.type !== 'system' || msg.subtype !== 'compact_boundary') return false;
  const c = msg.cortexCompaction;
  return !!c && typeof c === 'object' && c.v === 1 && Array.isArray(c.keptIds);
}

export interface ModelView {
  /** The history the model last saw (or the input itself, same array, when no boundary applies). */
  messages: Message[];
  /** Index in `messages` of the first message appended AFTER the boundary (0 with no boundary). A usage record before it describes the old request. */
  postBoundaryIndex: number;
  boundary: CortexCompactBoundary | null;
  /** Stored messages before the boundary that the model view leaves out (the display transcript still has them). */
  hidden: Message[];
}

function blocks(m: any): any[] {
  const c = m?.message?.content ?? m?.content;
  return Array.isArray(c) ? c : [];
}

/**
 * A record that carries conversation. File-history snapshots (written between a tool call and its result) and other bookkeeping
 * records live in the session file only: the live history never holds them, so a resumed one must not either.
 */
export function isConversationRecord(m: any): boolean {
  return !!m && m.type !== 'file-history-snapshot' && (m.message !== undefined || m.content !== undefined);
}

/** Rebuild the model's history from a full stored session. No applicable boundary = every conversation record, in order. */
export function buildModelView(stored: Message[]): ModelView {
  const all = stored.every(isConversationRecord) ? stored : stored.filter(isConversationRecord);
  let b = -1;
  for (let i = all.length - 1; i >= 0; i--) { if (isCortexCompactBoundary(all[i])) { b = i; break; } }
  if (b < 0) return { messages: all, postBoundaryIndex: 0, boundary: null, hidden: [] };

  const boundary = all[b] as CortexCompactBoundary;
  const info = boundary.cortexCompaction;
  const before = all.slice(0, b);
  const after = all.slice(b + 1).filter((m) => !isCortexCompactBoundary(m));
  const keptSet = new Set(info.keptIds);

  const include = new Set<number>();                                   // indexes into `before`
  let reminder: Message | null = null;
  before.forEach((m: any, idx) => {
    if (info.reminderId && m?.uuid === info.reminderId) { reminder = m; return; }
    if (isCortexCompactBoundary(m)) return;
    if (m?.uuid && keptSet.has(m.uuid)) include.add(idx);
  });
  if (!reminder && info.reminderText) {
    // The reminder append failed when the compaction ran: rebuild the message from the text the boundary carries.
    reminder = { uuid: info.reminderId ?? `${boundary.uuid}-reminder`, timestamp: boundary.timestamp, type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: info.reminderText }] } } as unknown as Message;
  }

  // Pair integrity: a tool_result in the view needs the message holding its tool_use, and the other way round. Pull the partner in from the
  // file (before the boundary) until nothing is orphaned by the cut. Pairs wholly after the boundary are never split.
  const useAt = new Map<string, number>(); const resAt = new Map<string, number[]>();
  before.forEach((m, idx) => {
    if (isCortexCompactBoundary(m)) return;
    for (const bl of blocks(m)) {
      if (bl?.type === 'tool_use' && typeof bl.id === 'string') useAt.set(bl.id, idx);
      else if (bl?.type === 'tool_result' && typeof bl.tool_use_id === 'string') { const a = resAt.get(bl.tool_use_id) ?? []; a.push(idx); resAt.set(bl.tool_use_id, a); }
    }
  });
  const pull = (m: any) => {
    let grew = false;
    for (const bl of blocks(m)) {
      if (bl?.type === 'tool_result' && typeof bl.tool_use_id === 'string') {
        const u = useAt.get(bl.tool_use_id); if (u !== undefined && !include.has(u)) { include.add(u); grew = true; }
      } else if (bl?.type === 'tool_use' && typeof bl.id === 'string') {
        for (const r of resAt.get(bl.id) ?? []) if (!include.has(r)) { include.add(r); grew = true; }
      }
    }
    return grew;
  };
  for (let guard = 0; guard < 8; guard++) {
    let grew = false;
    for (const idx of [...include]) if (pull(before[idx])) grew = true;
    for (const m of after) if (pull(m)) grew = true;
    if (!grew) break;
  }

  const keptBefore = [...include].sort((x, y) => x - y).map((idx) => before[idx]!);
  const messages: Message[] = [...(reminder ? [reminder] : []), ...keptBefore, ...after];
  const hidden = before.filter((m, idx) => !include.has(idx) && m !== reminder && !isCortexCompactBoundary(m));
  return { messages, postBoundaryIndex: (reminder ? 1 : 0) + keptBefore.length, boundary, hidden };
}
