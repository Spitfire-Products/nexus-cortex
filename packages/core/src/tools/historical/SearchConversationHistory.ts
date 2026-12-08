/**
 * SearchConversationHistory Tool
 *
 * Searches conversation history including both recent messages and compacted boundaries.
 * Provides semantic search across the full conversation timeline.
 *
 * Phase 1.5: Week 3 Implementation
 * Based on: CORTEX_V4_PHASE_1.5_ARCHITECTURE.md, Part 4
 */

import type { Message } from '../../session/MessageTypes.js';
import { StoredCompactionManager } from '../../conversation/StoredCompactionManager.js';
import { searchHistory, tokenizeHistoryText, historyExcerpt, type HistorySource } from './historySearch.js';

/**
 * Input schema for SearchConversationHistory tool
 */
export interface SearchConversationHistoryInput {
  /** Search query string */
  query: string;

  /** Maximum number of results to return */
  maxResults?: number;

  /** Time range filter */
  timeRange?: {
    start: Date;
    end: Date;
  };

  /** Include compacted messages in search */
  includeCompacted?: boolean;
}

/**
 * Search result from conversation history
 */
export interface SearchResult {
  /** Session ID this result came from */
  sessionId: string;

  /** Turn number in conversation */
  turnNumber: number;

  /** Timestamp of the message */
  timestamp: Date;

  /** Preview of the content */
  preview: string;

  /** Relevance score (0-100) */
  relevanceScore: number;

  /** Whether this result is from a compacted section */
  isCompacted: boolean;

  /** Compaction ID if applicable */
  compactionId?: string;

  /** Message ID */
  messageId?: string;

  /** Who wrote the record: user / assistant text, or tool traffic (down-weighted). */
  role?: 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'system';

  /** 0-based record index in the session file (turnNumber is this + 1). */
  recordIndex?: number;

  /** Ordinal of the user turn the record belongs to. */
  userTurn?: number;
}

/**
 * Tool for searching conversation history
 */
export class SearchConversationHistoryTool {
  private compactionManager: StoredCompactionManager;

  constructor(workspaceRoot?: string) {
    this.compactionManager = new StoredCompactionManager(workspaceRoot);
  }

  /**
   * Tool definition for registration
   */
  static get definition() {
    return {
      name: 'SearchConversationHistory',
      description: 'Search through conversation history including compacted boundaries. Term-based (BM25), stemmed; the current question and this tool\'s own calls are excluded',
      input_schema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search query string'
          },
          maxResults: {
            type: 'number',
            description: 'Maximum number of results to return',
            default: 10
          },
          timeRange: {
            type: 'object',
            properties: {
              start: { type: 'string', format: 'date-time' },
              end: { type: 'string', format: 'date-time' }
            },
            description: 'Optional time range filter'
          },
          includeCompacted: {
            type: 'boolean',
            description: 'Include compacted messages in search',
            default: true
          }
        },
        required: ['query']
      }
    };
  }

  /**
   * Execute the search over messages of one or more sessions. Messages tagged `_sourceSessionId` (or carrying `timeline.sessionId`) are grouped
   * per session so record indexes are per file; untagged messages belong to `sessionId`. The in-flight turn of `sessionId` is never returned.
   */
  async execute(
    input: SearchConversationHistoryInput,
    sessionId: string,
    recentMessages: Message[]
  ): Promise<SearchResult[]> {
    const groups = new Map<string, any[]>();
    for (const m of recentMessages as any[]) {
      const sid = m?._sourceSessionId || sessionId || 'unknown';
      let g = groups.get(sid); if (!g) groups.set(sid, g = []);
      g.push(m);
    }
    const sources: HistorySource[] = [...groups].map(([sid, messages]) => ({ sessionId: sid, messages }));
    return this.executeSources(input, sessionId, sources);
  }

  /** Same search over per-session sources (what the executor passes after a bounded scan of the session store). */
  async executeSources(
    input: SearchConversationHistoryInput,
    sessionId: string,
    sources: HistorySource[]
  ): Promise<SearchResult[]> {
    const maxResults = input.maxResults || 10;
    const results: SearchResult[] = searchHistory(sources, input.query, {
      maxResults,
      timeRange: input.timeRange,
      currentSessionId: sessionId,
      includeCompacted: input.includeCompacted,
    });

    // Stored compaction summaries (older harness versions): term-matched, lower weight than the transcript itself.
    if (input.includeCompacted !== false) {
      try {
        const compacted = await this.searchCompactedMessages(sessionId, input.query, input.timeRange);
        results.push(...compacted);
      } catch { /* no compaction store: the transcript search stands alone */ }
    }

    results.sort((a, b) => b.relevanceScore - a.relevanceScore || b.timestamp.getTime() - a.timestamp.getTime());
    return results.slice(0, maxResults);
  }

  /**
   * Stored compaction summaries (legacy store). Term-based like the transcript search; capped below a direct transcript hit because a
   * summary is a derivative of text the transcript still holds.
   */
  private async searchCompactedMessages(
    sessionId: string,
    query: string,
    timeRange?: { start: Date; end: Date }
  ): Promise<SearchResult[]> {
    const qTerms = new Set(tokenizeHistoryText(query));
    if (qTerms.size === 0) return [];
    const compactions = await this.compactionManager.queryCompactions({ sessionId, status: 'active' });
    const results: SearchResult[] = [];
    for (const c of compactions) {
      const when = new Date(c.timestamp);
      if (timeRange && (when < timeRange.start || when > timeRange.end)) continue;
      const md = c.summaries.metadata;
      const text = [c.summaries.standard, c.summaries.detailed, c.summaries.compressed, ...md.topics, ...md.decisions].filter(Boolean).join('\n');
      const have = new Set(tokenizeHistoryText(text));
      let hit = 0; for (const t of qTerms) if (have.has(t)) hit++;
      if (hit < Math.min(2, qTerms.size)) continue;
      results.push({
        sessionId,
        turnNumber: c.timeline.turnRange.start,
        timestamp: when,
        preview: historyExcerpt(text, qTerms),
        relevanceScore: Math.round(40 * hit / qTerms.size),
        isCompacted: true,
        compactionId: c.id,
      });
    }
    return results;
  }
}
