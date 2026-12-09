/**
 * Helper Model Middleware
 * Based on: CORTEX_V4_PHASE_1.5_ARCHITECTURE.md Part 6
 *
 * Two-Tier Token Economy:
 * - Expensive models (Claude, GPT-4) for actual work
 * - Cheap helper models (Haiku, GPT-3.5, Flash) for context management
 *
 * Features:
 * - Automatic fallback on context rejection
 * - Transparent processing (helper does work, returns to main)
 * - Cost tracking (60-80% savings on context operations)
 *
 * Week 2 Integration:
 * - Uses independent helper middleware adapter system
 * - Real API calls via pattern-based adapters
 * - Supports Messages API, Chat Completions API, Google GenAI API
 */

import { REQ_LEDGER_SYSTEM, buildRequirementLedgerPrompt } from '../training/requirementLedger.js';
import { parseAuthoredCandidates, buildAuthorPromptLegacy } from '../frames/terminusFrame.js';
import { frameHelperPrompt, type HelperFrameSpec } from './helpers/helperFrame.js';
import { resolveMentorRoleConfig, mentorWireHint } from '../training/mentorRole.js';
import { resolveVisionHelperModel } from '../tools/ToolProfile.js';
import { hasImageBlocks, extractImages, replaceImageBlocks, markerFor } from './helpers/helperImageBlocks.js';
import { matchHelperToActionProvider, resolveHelperMatchProviderFlag } from './helpers/helperProviderMatch.js'; // R217
import { getShippedDefault } from '../config/SettingsLoader.js';
import {
  buildMentorUserPrompt,
  MENTOR_REFRAME_SYSTEM,
  MENTOR_INTERVIEW_SYSTEM,
} from '../training/mentorConsult.js';
import {
  plannerSystem,
  buildPlannerUserPrompt,
  resolveLiftPlanConfig,
  type LiftPlanContext,
} from '../training/liftPlanner.js';
import { ATTEMPT_JUDGE_SYSTEM } from '../training/attemptJudge.js'; // R251
import {
  resolverSystemPrompt,
  buildResolverUserPrompt,
  resolveEndTurnResolverConfig,
  type EndTurnResolverContext,
  SPEC_TESTS_SYSTEM, buildSpecTestsPrompt,
} from '../training/endTurnResolver.js';
import { WALL_SUMMARY_SYSTEM, buildWallSummaryPrompt } from '../orchestrator/wallGuard.js';
import { DERIVATION_SYSTEM, buildDerivationPrompt } from '../training/independentDerivation.js'; // R176
import {
  DEADLINE_EXIT_SYSTEM,
  buildDeadlineExitPrompt,
  type DeadlineExitContext,
} from '../training/deadlineExitMentor.js';
import {
  LOOP_EXIT_SYSTEM,
  buildLoopExitPrompt,
  type LoopExitContext,
} from '../training/loopExitPlanner.js';
import { ModelConfig, ModelRegistry } from '../models/ModelConfig.interface.js';
import {
  HelperModelMiddlewareRegistry,
  helperRegistry,
  registerDefaultHelperAdapters,
  type HelperCanonicalMessage
} from './helpers/index.js';
import { StoredCompactionManager, type CompactionSummaries, type CompactionProcessing, type TimelineReference } from '../conversation/StoredCompactionManager.js';
import { SessionTimeline } from '../session/SessionTimeline.js';
import type { Message } from '../session/MessageTypes.js';
import { TokenCounter } from '../utils/TokenCounter.js';
import { ErrorDetector } from '../utils/ErrorDetector.js';
import { buildQueriesPrompt, parseQueries, buildJudgePrompt, parseJudge } from '../recall/workRecall.js';

/**
 * Context Limit Error
 *
 * Represents an error when a model rejects a request due to context window limits
 */
export interface ContextLimitError extends Error {
  type: 'context_limit';
  provider: string;
  modelId: string;
  requestedTokens?: number;
  maxTokens?: number;
  details?: any;
}

/**
 * Context Rejection Analysis
 */
export interface RejectionAnalysis {
  reason: 'history_too_large' | 'tool_results_too_large' | 'combined_overflow';
  historyTokens: number;
  toolResultTokens: number;
  totalTokens: number;
  maxTokens: number;
  excessTokens: number;
}

/**
 * Model Request (generic)
 */
export interface ModelRequest {
  messages: any[];
  tools?: any[];
  parameters?: Record<string, any>;
  systemPrompt?: string;
}

/**
 * Model Response (generic)
 */
export interface ModelResponse {
  content: string | any[];
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  stopReason?: string;
  metadata?: Record<string, any>;
}

/**
 * Helper Model Registry
 *
 * Maps main model providers to their appropriate helper models
 */
export const HELPER_MODEL_REGISTRY: Record<string, string> = {
  // Anthropic: Claude -> Haiku ($1/1M tokens)
  anthropic: 'claude-haiku-4-5',

  // OpenAI: cheap helper -> GPT-4.1 mini (registered, current; gpt-3.5-turbo deprecated/unregistered)
  openai: 'gpt-4.1-mini',

  // Google: cheap helper -> Gemini 2.5 Flash Lite (registered, current; 1.5/2.0-flash deprecated)
  google: 'gemini-2.5-flash-lite',

  // XAI: -> grok-4.3 (the live model; grok-4 family incl. -1-fast-* deprecated → redirects here anyway)
  xai: 'grok-4.3',

  // DeepSeek: -> DeepSeek V4 Flash ($0.14/1M tokens; supersedes the deprecated deepseek-chat)
  deepseek: 'deepseek-flash',

  // Mistral: Use same model (cost-effective already)
  mistral: 'mistral-small',

  // Groq: Use same model (fast and cheap)
  groq: 'llama-3.1-8b-instant',
};

/**
 * Compaction Request
 */
export interface CompactionRequest {
  messages: any[];
  targetTokenCount: number;
  preserveRecent?: number;
}

/**
 * Compaction Result
 */
export interface CompactionResult {
  compactedMessages: any[];
  summary: string;
  originalTokens: number;
  compressedTokens: number;
  tokensSaved: number;
  helperModelId: string;
  processingTime: number;
  cost: number;
}

/**
 * Cost Tracking
 */
export interface CostTracking {
  helperModelCalls: number;
  helperTokensProcessed: number;
  helperCost: number;
  mainModelCalls: number;
  mainTokensProcessed: number;
  mainCost: number;
  totalCost: number;
  savings: number;
  savingsPercentage: number;
}

/**
 * Helper Model Middleware
 *
 * Automatically handles context rejections by routing to cheaper helper models
 */
export class HelperModelMiddleware {
  private costTracking: CostTracking = {
    helperModelCalls: 0,
    helperTokensProcessed: 0,
    helperCost: 0,
    mainModelCalls: 0,
    mainTokensProcessed: 0,
    mainCost: 0,
    totalCost: 0,
    savings: 0,
    savingsPercentage: 0,
  };

  private helperAdapterRegistry: HelperModelMiddlewareRegistry;
  private compactionManager?: StoredCompactionManager;
  private timeline?: SessionTimeline;
  private modelRegistry?: ModelRegistry;

  constructor(options?: {
    compactionManager?: StoredCompactionManager;
    timeline?: SessionTimeline;
    modelRegistry?: ModelRegistry;
  }) {
    // Initialize helper adapter registry
    this.helperAdapterRegistry = helperRegistry;

    // Register default adapters (Messages API, Chat Completions API, Google GenAI API)
    registerDefaultHelperAdapters(this.helperAdapterRegistry);

    // Optional integrations for persistence
    this.compactionManager = options?.compactionManager;
    this.timeline = options?.timeline;
    this.modelRegistry = options?.modelRegistry;
  }

  /** R217: reads the ACTION model's provider (late-bound by OrchestratorFactory to orchestrator.getCurrentModel()). */
  private actionProviderResolver?: () => string | undefined;
  private static _roleShippedDefaults: string[] | null = null;

  /** R217: bind the action-model provider source (live — follows /model switches). */
  setActionProviderResolver(fn: (() => string | undefined) | undefined): void {
    this.actionProviderResolver = fn;
  }

  /**
   * R217 CORTEX_HELPER_MATCH_PROVIDER: a defaulted HELPER/MENTOR role id resolves from the action model's provider
   * (HELPER_MODEL_REGISTRY, the selectHelperModel map); an explicit id always wins. Flag off = `id` unchanged.
   */
  resolveRoleModelId(id: string): string {
    if (!resolveHelperMatchProviderFlag(process.env)) return id;
    if (HelperModelMiddleware._roleShippedDefaults === null) {
      try {
        HelperModelMiddleware._roleShippedDefaults = [getShippedDefault('HELPER_MODEL_ID'), getShippedDefault('MENTORSHIP_HELPER_MODEL')];
      } catch { HelperModelMiddleware._roleShippedDefaults = []; }
    }
    let actionProvider: string | undefined;
    try { actionProvider = this.actionProviderResolver?.(); } catch { actionProvider = undefined; }
    return matchHelperToActionProvider({
      resolvedId: id,
      actionProvider,
      registry: HELPER_MODEL_REGISTRY,
      shippedDefaults: HelperModelMiddleware._roleShippedDefaults,
    });
  }

  /**
   * Handle context rejection with automatic fallback
   *
   * Main entry point for context limit errors
   */
  async handleContextRejection(
    originalRequest: ModelRequest,
    rejectionError: ContextLimitError,
    mainModel: ModelConfig
  ): Promise<ModelResponse> {
    console.log('⚠  Context limit reached - activating helper model...');

    // Select appropriate helper model
    // Priority: 1) User-configured helperModelId, 2) Provider-based default
    const helperModelId = mainModel.compaction?.behavior?.helperModelId
      || this.selectHelperModel(mainModel.provider);

    const source = mainModel.compaction?.behavior?.helperModelId ? 'user-configured' : 'provider-default';
    console.log(` Using helper model: ${helperModelId} (${source})`);

    // Analyze rejection to determine strategy
    const analysis = this.analyzeRejection(originalRequest, rejectionError, mainModel);

    console.log(
      ` Reason: ${analysis.reason} (${analysis.excessTokens} tokens over limit)`
    );

    // Route to appropriate handler based on rejection reason
    let response: ModelResponse;

    switch (analysis.reason) {
      case 'history_too_large':
        response = await this.handleHistoryOverflow(
          originalRequest,
          mainModel,
          helperModelId,
          analysis
        );
        break;

      case 'tool_results_too_large':
        response = await this.handleToolResultOverflow(
          originalRequest,
          mainModel,
          helperModelId,
          analysis
        );
        break;

      case 'combined_overflow':
        response = await this.handleCombinedOverflow(
          originalRequest,
          mainModel,
          helperModelId,
          analysis
        );
        break;
    }

    console.log('[OK] Request processed via helper model fallback');
    return response;
  }

  /**
   * Handle history overflow
   *
   * Strategy: Compact conversation history via helper model
   */
  private async handleHistoryOverflow(
    request: ModelRequest,
    mainModel: ModelConfig,
    helperModelId: string,
    analysis: RejectionAnalysis
  ): Promise<ModelResponse> {
    const startTime = Date.now();

    // Calculate target token count (main model's available history budget)
    const targetTokens = this.calculateHistoryBudget(mainModel);

    // Get helper model configuration from ID
    const helperConfig = this.getHelperModelConfig(helperModelId);

    // Compact history using helper model
    const compaction = await this.compactHistoryViaHelper(
      request.messages,
      targetTokens,
      helperConfig
    );

    // Store compaction record (integrated with timeline in Week 3)
    if (this.compactionManager && this.timeline) {
      try {
        const currentConversation = this.timeline.getCurrentConversation();

        if (currentConversation) {
          // Prepare timeline reference
          const timelineRef: TimelineReference = {
            sessionId: this.timeline.sessionId,
            conversationId: currentConversation.id,
            eventId: `compaction-${Date.now()}`,
            turnRange: {
              start: Math.max(0, currentConversation.turnCount - request.messages.length),
              end: currentConversation.turnCount
            }
          };

          // Prepare compaction summaries
          const summaries: CompactionSummaries = {
            compressed: compaction.summary.substring(0, 500), // ~100-200 tokens
            standard: compaction.summary, // Full summary
            detailed: compaction.summary, // Use same for now
            metadata: {
              topics: this.extractTopics(compaction.summary),
              decisions: [],
              toolsUsed: this.extractTools(request.messages),
              filesModified: [],
              modelsInvolved: [mainModel.id, helperModelId],
              keyMoments: []
            }
          };

          // Prepare processing details
          const processing: CompactionProcessing = {
            helperModelId: compaction.helperModelId,
            helperProvider: helperConfig.provider,
            processingTime: compaction.processingTime,
            cost: compaction.cost,
            tokens: {
              input: compaction.originalTokens,
              output: compaction.compressedTokens
            }
          };

          // Convert compacted messages to Message format
          // Use a simple user message format for storage
          const originalMessages: Message[] = request.messages.map((msg: any, idx: number) => ({
            uuid: `msg-${idx}-${Date.now()}`,
            type: 'user',
            role: 'user',
            message: {
              role: msg.role || 'user',
              content: msg.content || ''
            },
            timestamp: new Date().toISOString()
          } as unknown as Message));

          // Store compaction
          await this.compactionManager.createCompaction({
            type: 'helper-fallback',
            timeline: timelineRef,
            originalMessages,
            summaries,
            processing
          });

          // Record compaction in timeline
          this.timeline.recordCompaction(
            timelineRef.eventId,
            timelineRef.turnRange.start,
            timelineRef.turnRange.end,
            request.messages.length,
            compaction.originalTokens,
            compaction.compressedTokens,
            'helper-fallback',
            helperModelId
          );

          console.log(` [OK] Compaction stored (ID: ${timelineRef.eventId})`);
        }
      } catch (error) {
        console.warn(` ⚠  Failed to store compaction: ${(error as Error).message}`);
        // Continue even if storage fails - compaction still worked
      }
    }

    const processingTime = Date.now() - startTime;

    // Track costs
    this.trackHelperModelUsage(
      compaction.originalTokens + compaction.compressedTokens,
      compaction.cost
    );

    // Return response that indicates caller should retry with compacted messages
    // The actual main model request is made by the calling code, not by this middleware
    return {
      content: compaction.compactedMessages,
      usage: {
        inputTokens: compaction.compressedTokens,
        outputTokens: 0, // No output yet - this is for retry
        totalTokens: compaction.compressedTokens,
      },
      stopReason: 'needs_retry',
      metadata: {
        usedHelperModel: true,
        helperModelId,
        compaction: {
          ...compaction,
          analysis, // Include original analysis
          compactedMessages: compaction.compactedMessages
        },
        processingTime,
        action: 'retry_with_compacted_history'
      },
    };
  }

  /**
   * Handle tool result overflow
   *
   * Strategy: Summarize large tool results via helper model
   */
  private async handleToolResultOverflow(
    request: ModelRequest,
    _mainModel: ModelConfig,
    helperModelId: string,
    analysis: RejectionAnalysis
  ): Promise<ModelResponse> {
    const startTime = Date.now();

    // Get helper model configuration
    const helperConfig = this.getHelperModelConfig(helperModelId);
    const adapter = this.helperAdapterRegistry.getAdapterForModel(helperConfig);

    // Find messages with large tool results
    const modifiedMessages = [...request.messages];
    let totalSaved = 0;
    let totalCost = 0;

    for (let i = 0; i < modifiedMessages.length; i++) {
      const msg = modifiedMessages[i];

      // Check if this is a tool result message
      if (msg.role === 'tool' || msg.type === 'tool_result') {
        // Image passthrough (2026-09-09): describe {type:'image'} blocks to text BEFORE stringify,
        // so a screenshot / ReadImage tool result becomes a readable line instead of a base64 blob
        // the text summarizer would choke on (and it shrinks the message). No-op without an image.
        if (hasImageBlocks(msg.content)) {
          modifiedMessages[i] = { ...msg, content: await this.describeAndReplaceImages(msg.content) };
        }
        const cur = modifiedMessages[i];
        const content = typeof cur.content === 'string' ? cur.content : JSON.stringify(cur.content);
        const estimatedTokens = content.length / 4;

        // If tool result is large (>2000 tokens), summarize it
        if (estimatedTokens > 2000) {
          const targetTokens = Math.min(500, Math.floor(estimatedTokens * 0.25)); // Reduce to 25%

          console.log(` Summarizing tool result ${i} (${Math.floor(estimatedTokens)} → ${targetTokens} tokens)...`);

          try {
            // Summarize via helper model
            const result = await adapter.summarizeToolResult(content, helperConfig, targetTokens);

            // Replace with summarized version
            modifiedMessages[i] = {
              ...cur,
              content: result.summary,
              metadata: {
                ...cur.metadata,
                summarized: true,
                originalTokens: result.originalTokens,
                summaryTokens: result.summaryTokens
              }
            };

            totalSaved += result.tokensSaved;
            totalCost += result.cost;

            console.log(` [OK] Tool result ${i} summarized: ${result.originalTokens} → ${result.summaryTokens} tokens`);
          } catch (error) {
            console.warn(` ⚠  Failed to summarize tool result ${i}: ${(error as Error).message}`);
            // Keep original message if summarization fails
          }
        }
      }
    }

    const processingTime = Date.now() - startTime;

    // Track costs
    this.trackHelperModelUsage(analysis.toolResultTokens + totalSaved, totalCost);

    // Return response with modified messages for retry
    return {
      content: modifiedMessages,
      usage: {
        inputTokens: analysis.totalTokens - totalSaved,
        outputTokens: 0,
        totalTokens: analysis.totalTokens - totalSaved,
      },
      stopReason: 'needs_retry',
      metadata: {
        usedHelperModel: true,
        helperModelId,
        strategy: 'tool_result_summarization',
        summarization: {
          toolResultsSummarized: modifiedMessages.filter(m => m.metadata?.summarized).length,
          tokensSaved: totalSaved,
          cost: totalCost
        },
        processingTime,
        action: 'retry_with_summarized_tools'
      },
    };
  }

  /**
   * Handle combined overflow
   *
   * Strategy: Compact history AND summarize tool results
   */
  private async handleCombinedOverflow(
    request: ModelRequest,
    mainModel: ModelConfig,
    helperModelId: string,
    analysis: RejectionAnalysis
  ): Promise<ModelResponse> {
    const startTime = Date.now();

    console.log(' Using combined strategy: compacting history AND summarizing tool results...');

    // Step 1: Summarize tool results first (more targeted reduction)
    const toolSummarizationResult = await this.handleToolResultOverflow(
      request,
      mainModel,
      helperModelId,
      analysis
    );

    // Extract modified messages from tool summarization
    const messagesAfterToolSummary = toolSummarizationResult.content as any[];
    const toolSummaryCost = toolSummarizationResult.metadata?.summarization?.cost || 0;
    const toolTokensSaved = toolSummarizationResult.metadata?.summarization?.tokensSaved || 0;

    // Step 2: Check if we still need history compaction
    const remainingTokens = analysis.totalTokens - toolTokensSaved;
    const maxTokens = analysis.maxTokens;

    if (remainingTokens > maxTokens * 0.9) {
      // Still need history compaction
      console.log(` Still ${remainingTokens} tokens (limit: ${maxTokens}), compacting history...`);

      const historyCompactionRequest = {
        ...request,
        messages: messagesAfterToolSummary
      };

      const historyResult = await this.handleHistoryOverflow(
        historyCompactionRequest,
        mainModel,
        helperModelId,
        {
          ...analysis,
          totalTokens: remainingTokens,
          excessTokens: remainingTokens - maxTokens
        }
      );

      const processingTime = Date.now() - startTime;
      const historyCost = historyResult.metadata?.compaction?.cost || 0;
      const historyTokensSaved = historyResult.metadata?.compaction?.tokensSaved || 0;

      // Return combined result
      return {
        content: historyResult.content, // Compacted messages
        usage: {
          inputTokens: remainingTokens - historyTokensSaved,
          outputTokens: 0,
          totalTokens: remainingTokens - historyTokensSaved,
        },
        stopReason: 'needs_retry',
        metadata: {
          usedHelperModel: true,
          helperModelId,
          strategy: 'combined',
          combined: {
            toolSummarization: toolSummarizationResult.metadata?.summarization,
            historyCompaction: historyResult.metadata?.compaction,
            totalTokensSaved: toolTokensSaved + historyTokensSaved,
            totalCost: toolSummaryCost + historyCost
          },
          processingTime,
          action: 'retry_with_combined_reduction'
        },
      };
    } else {
      // Tool summarization was enough
      const processingTime = Date.now() - startTime;

      console.log(` [OK] Tool summarization sufficient (now ${remainingTokens} tokens)`);

      return {
        content: messagesAfterToolSummary,
        usage: {
          inputTokens: remainingTokens,
          outputTokens: 0,
          totalTokens: remainingTokens,
        },
        stopReason: 'needs_retry',
        metadata: {
          usedHelperModel: true,
          helperModelId,
          strategy: 'combined',
          combined: {
            toolSummarization: toolSummarizationResult.metadata?.summarization,
            historyCompaction: null,
            totalTokensSaved: toolTokensSaved,
            totalCost: toolSummaryCost
          },
          processingTime,
          action: 'retry_with_tool_summarization_only'
        },
      };
    }
  }

  /**
   * Compact conversation history using helper model
   *
   * Week 2 Integration: Uses real API calls via helper middleware adapters
   */
  /**
   * HB-COMPACTION-RESUME (4.108.0): summarize the messages the PROACTIVE compaction is about to drop into a
   * resume memory (the same helper-adapter compaction prompt the reactive path uses). Best-effort; the
   * orchestrator degrades to a task-only reminder when this throws.
   */
  async summarizeForResume(
    messages: any[],
    mainModel: ModelConfig,
    targetTokens = 6000,
    promptOverride?: string
  ): Promise<{ summary: string; helperModelId: string; cost: number; originalTokens: number; compressedTokens: number; processingTime: number }> {
    const helperModelId = mainModel.compaction?.behavior?.helperModelId || this.selectHelperModel(mainModel.provider);
    const helperConfig = this.getHelperModelConfig(helperModelId);
    const r = await this.compactHistoryViaHelper(messages, targetTokens, helperConfig, promptOverride, 'resume-memory');
    return {
      summary: r.summary,
      helperModelId: r.helperModelId,
      cost: r.cost,
      originalTokens: r.originalTokens,
      compressedTokens: r.compressedTokens,
      processingTime: r.processingTime,
    };
  }

  private async compactHistoryViaHelper(
    messages: any[],
    targetTokens: number,
    helperConfig: ModelConfig,
    promptOverride?: string,
    /** 'resume-memory' = the helper only WRITES A SUMMARY (checkpoint / resume memory); nothing is dropped from the conversation by this call.
     *  Field 2026-12-09: the checkpoint rung printed "Compacting 1083 messages … 56376 → 6000 tokens" right after a /resume and read as a compaction. */
    purpose: 'compaction' | 'resume-memory' = 'compaction'
  ): Promise<CompactionResult> {
    console.log(purpose === 'resume-memory'
      ? ` Writing resume memory: summarising ${messages.length} messages via ${helperConfig.id} (the conversation is not changed)...`
      : ` Compacting ${messages.length} messages via ${helperConfig.id}...`);

    // Image passthrough (2026-09-09): describe {type:'image'} blocks to text so vision info
    // survives compaction instead of being silently dropped by the text flatten. No-op (same
    // array reference) when the history carries no image. This is the single compaction choke
    // point, so handleHistoryOverflow AND handleCombinedOverflow are both covered here.
    const prepared = await this.prepareMessagesForHelper(messages);

    // Convert messages to HelperCanonicalMessage format
    const canonicalMessages: HelperCanonicalMessage[] = prepared.map(msg => ({
      role: msg.role || 'user',
      content: msg.content || '',
      timestamp: msg.timestamp
    }));

    // Get the appropriate adapter for this helper model's API pattern
    const adapter = this.helperAdapterRegistry.getAdapterForModel(helperConfig);

    console.log(` Using adapter: ${adapter.name} (pattern: ${adapter.apiPattern})`);

    // Make REAL API call via adapter
    const result = await adapter.compact(canonicalMessages, helperConfig, targetTokens, promptOverride);

    console.log(purpose === 'resume-memory'
      ? ` [OK] Resume memory written: ${result.compressedTokens} tokens summarising ${result.originalTokens} tokens of history text (cost: $${result.cost.toFixed(4)}); context size unchanged`
      : ` [OK] Compaction complete: ${result.originalTokens} → ${result.compressedTokens} tokens ` +
        `(saved ${result.tokensSaved}, cost: $${result.cost.toFixed(4)})`
    );

    // Update cost tracking
    this.costTracking.helperModelCalls++;
    this.costTracking.helperTokensProcessed += result.originalTokens + result.compressedTokens;
    this.costTracking.helperCost += result.cost;

    // Convert back to the original message format expected by CompactionResult
    const compactedMessages = result.compactedMessages.map(msg => ({
      role: msg.role,
      content: msg.content,
      ...(msg.timestamp && { timestamp: msg.timestamp })
    }));

    return {
      compactedMessages,
      summary: result.summary,
      originalTokens: result.originalTokens,
      compressedTokens: result.compressedTokens,
      tokensSaved: result.tokensSaved,
      helperModelId: result.helperModelId,
      processingTime: result.processingTime,
      cost: result.cost
    };
  }

  /**
   * Select helper model based on main model provider
   */
  selectHelperModel(provider: string): string {
    // Last-resort default = deepseek-flash (V4.1-Flash-1017). SINGLE-PROVIDER congruence: the
    // shipped harness (and the TB2 bench container) runs one provider key; a
    // Gemma/CF default would force the user to enter a 2nd API key before the
    // helper works. deepseek-flash is cheap, large-context, and reuses the
    // main DeepSeek key for the text-only helper role (compaction/mentorship).
    return HELPER_MODEL_REGISTRY[provider.toLowerCase()] || 'deepseek-flash';
  }

  /**
   * Get ModelConfig for a helper/mentorship model by ID
   *
   * Priority:
   * 1. Main model registry (allows ANY model including premium models for mentorship)
   * 2. Fallback to hardcoded cheap helper models (for backward compatibility)
   */
  private static _helperConfigsCache: Record<string, Partial<ModelConfig>> | null = null;

  /**
   * R11 (Opus finding): the helper-config dictionary was rebuilt as an
   * object literal on every getHelperModelConfig call. Hoisted to a
   * memoized static — built once, same reference across calls.
   */
  static getHelperConfigsCached(): Record<string, Partial<ModelConfig>> {
    if (HelperModelMiddleware._helperConfigsCache) {
      return HelperModelMiddleware._helperConfigsCache;
    }
    const helperConfigs: Record<string, Partial<ModelConfig>> = {
      // Messages API (pattern: 'messages')
      'claude-haiku-4-5': {
        id: 'claude-haiku-4-5',
        displayName: 'Claude 3.5 Haiku',
        provider: 'anthropic',
        family: 'claude-3.5',
        api: {
          pattern: 'messages',
          endpoint: 'https://api.anthropic.com/v1/messages',
          apiKeyEnvVar: 'ANTHROPIC_API_KEY',
          authHeader: 'x-api-key',
          authPrefix: '',
          versionHeader: { name: 'anthropic-version', value: '2023-06-01' }
        },
        limits: {
          contextWindow: 200000,
          outputTokens: 8192,
          requestsPerMinute: 4000,
          tokensPerMinute: 400000
        }
      },
      // Chat Completions API (pattern: 'chat/completions')
      'gpt-3.5-turbo': {
        id: 'gpt-3.5-turbo',
        displayName: 'GPT-3.5 Turbo',
        provider: 'openai',
        family: 'gpt-3.5',
        api: {
          pattern: 'chat/completions',
          endpoint: 'https://api.openai.com/v1/chat/completions',
          apiKeyEnvVar: 'OPENAI_API_KEY',
          authHeader: 'Authorization',
          authPrefix: 'Bearer'
        },
        limits: {
          contextWindow: 16385,
          outputTokens: 4096,
          requestsPerMinute: 10000,
          tokensPerMinute: 2000000
        }
      },
      // Google GenAI API (pattern: 'google-genai') - FREE Gemma models
      'gemma-3-27b-it': {
        id: 'gemma-3-27b-it',
        displayName: 'Gemma 3 27B (FREE)',
        provider: 'google',
        family: 'gemma-3',
        api: {
          pattern: 'google-genai',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemma-3-27b-it:generateContent',
          apiKeyEnvVar: 'GOOGLE_API_KEY',
          authHeader: 'x-goog-api-key',
          authPrefix: ''
        },
        limits: {
          contextWindow: 128000,
          outputTokens: 8192,
          requestsPerMinute: 60,
          tokensPerMinute: 1000000
        }
      },
      // GenerateContent API (pattern: 'generateContent') - Paid Gemini models
      'gemini-2.0-flash-lite': {
        id: 'gemini-2.0-flash-lite',
        displayName: 'Gemini 2.0 Flash Lite',
        provider: 'google',
        family: 'gemini-2.0',
        api: {
          pattern: 'generateContent',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash-lite:generateContent',
          apiKeyEnvVar: 'GOOGLE_API_KEY',
          authHeader: 'x-goog-api-key',
          authPrefix: ''
        },
        limits: {
          contextWindow: 1000000,
          outputTokens: 8192,
          requestsPerMinute: 1000,
          tokensPerMinute: 4000000
        }
      },
      // ResponsesAPI (pattern: 'responses') - OpenAI stateful conversation API
      'gpt-5-codex': {
        id: 'gpt-5-codex',
        displayName: 'GPT-5 Codex',
        provider: 'openai',
        family: 'gpt-5',
        api: {
          pattern: 'responses',
          endpoint: 'https://api.openai.com/v1/responses',
          apiKeyEnvVar: 'OPENAI_API_KEY',
          authHeader: 'Authorization',
          authPrefix: 'Bearer'
        },
        limits: {
          contextWindow: 400000,
          outputTokens: 128000,
          requestsPerMinute: 500,
          tokensPerMinute: 1000000
        }
      },
      // X.AI Grok 4.1 Fast Non-Reasoning (pattern: 'chat/completions') - OpenAI-compatible API
      'grok-4-1-fast-non-reasoning': {
        id: 'grok-4-1-fast-non-reasoning',
        displayName: 'Grok 4.1 Fast (Non-Reasoning)',
        provider: 'xai',
        family: 'grok-4',
        api: {
          pattern: 'chat/completions',
          endpoint: 'https://api.x.ai/v1/chat/completions',
          apiKeyEnvVar: 'XAI_API_KEY',
          authHeader: 'Authorization',
          authPrefix: 'Bearer'
        },
        limits: {
          contextWindow: 131072,
          outputTokens: 16384,
          requestsPerMinute: 60,
          tokensPerMinute: 100000
        }
      },
      // X.AI Grok Beta (legacy alias, pattern: 'chat/completions')
      'grok-beta': {
        id: 'grok-beta',
        displayName: 'Grok Beta (deprecated)',
        provider: 'xai',
        family: 'grok',
        api: {
          pattern: 'chat/completions',
          endpoint: 'https://api.x.ai/v1/chat/completions',
          apiKeyEnvVar: 'XAI_API_KEY',
          authHeader: 'Authorization',
          authPrefix: 'Bearer'
        },
        limits: {
          contextWindow: 131072,
          outputTokens: 4096,
          requestsPerMinute: 60,
          tokensPerMinute: 100000
        }
      }
    };
    // grok-4.3 = live xAI model (grok-4 family deprecated → redirects here).
    helperConfigs['grok-4.3'] = {
      id: 'grok-4.3',
      displayName: 'Grok 4.3',
      provider: 'xai',
      family: 'grok-4.3',
      api: {
        pattern: 'chat/completions',
        endpoint: 'https://api.x.ai/v1/chat/completions',
        apiKeyEnvVar: 'XAI_API_KEY',
        authHeader: 'Authorization',
        authPrefix: 'Bearer'
      },
      limits: {
        contextWindow: 1000000,
        outputTokens: 16384,
        requestsPerMinute: 60,
        tokensPerMinute: 100000
      }
    };
    // Current cheap helpers matching the modernized HELPER_MODEL_REGISTRY
    // defaults — so the no-registry fallback path resolves them too.
    helperConfigs['gpt-4.1-mini'] = {
      id: 'gpt-4.1-mini',
      displayName: 'GPT-4.1 mini',
      provider: 'openai',
      family: 'gpt-4.1',
      api: {
        pattern: 'chat/completions',
        endpoint: 'https://api.openai.com/v1/chat/completions',
        apiKeyEnvVar: 'OPENAI_API_KEY',
        authHeader: 'Authorization',
        authPrefix: 'Bearer'
      },
      limits: {
        contextWindow: 1000000,
        outputTokens: 32768,
        requestsPerMinute: 5000,
        tokensPerMinute: 2000000
      }
    };
    helperConfigs['gemini-2.5-flash-lite'] = {
      id: 'gemini-2.5-flash-lite',
      displayName: 'Gemini 2.5 Flash Lite',
      provider: 'google',
      family: 'gemini-2.5',
      api: {
        pattern: 'generateContent',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent',
        apiKeyEnvVar: 'GOOGLE_API_KEY',
        authHeader: 'x-goog-api-key',
        authPrefix: ''
      },
      limits: {
        contextWindow: 1000000,
        outputTokens: 8192,
        requestsPerMinute: 1000,
        tokensPerMinute: 4000000
      }
    };
    // DeepSeek — current cheap helper (OpenAI-compatible chat/completions).
    // (deepseek-chat removed 2026-06-10 — DeepSeek deprecating it 2026-07-24;
    // deepseek-v4-flash supersedes it at the same price.)
    helperConfigs['deepseek-flash'] = {
      id: 'deepseek-flash',
      displayName: 'DeepSeek V4 Flash',
      provider: 'deepseek',
      family: 'deepseek-v4',
      // DISABLE thinking for the HELPER role — deepseek-v4-* is dual-mode (thinking on by
      // default); helper tasks (compaction/guidance/summaries) need no reasoning, and leaving
      // it on starves message.content (all budget → reasoning_content). The ChatCompletions
      // helper adapter forwards defaultEffort as `reasoning_effort` (DeepSeek OpenAI-format
      // toggle: 'none' disables thinking).
      reasoning: { supported: true, defaultEffort: 'none' },
      api: {
        pattern: 'chat/completions',
        endpoint: 'https://api.deepseek.com/chat/completions',
        apiKeyEnvVar: 'DEEPSEEK_API_KEY',
        authHeader: 'Authorization',
        authPrefix: 'Bearer'
      },
      limits: {
        contextWindow: 1000000,
        outputTokens: 8192,
        requestsPerMinute: 1000,
        tokensPerMinute: 1000000
      }
    };
    // FREE Gemma 3 family — zero-cost helpers (provider google, google-genai
    // pattern). Preferred for compaction/mentorship since they cost nothing.
    for (const g of [
      { id: 'gemma-3-1b-it', name: 'Gemma 3 1B IT (FREE)' },
      { id: 'gemma-3-4b-it', name: 'Gemma 3 4B IT (FREE)' },
      { id: 'gemma-3-12b-it', name: 'Gemma 3 12B IT (FREE)' },
      { id: 'gemma-3-27b-it', name: 'Gemma 3 27B IT (FREE)' },
    ]) {
      helperConfigs[g.id] = {
        id: g.id,
        displayName: g.name,
        provider: 'google',
        family: 'gemma-3',
        api: {
          pattern: 'google-genai',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
          apiKeyEnvVar: 'GEMINI_API_KEY',
          authHeader: 'x-goog-api-key',
          authPrefix: ''
        },
        limits: {
          contextWindow: 8192,
          outputTokens: 8192,
          requestsPerMinute: 1000,
          tokensPerMinute: 1000000
        }
      };
    }
    // Gemma 4 via Cloudflare Workers AI (OpenAI-compatible chat/completions).
    // The default helper; also the "function gemma" model (gemma-4 +
    // function-call synthesis — N/A for the text-only helper role).
    helperConfigs['@cf/google/gemma-4-26b-a4b-it'] = {
      id: '@cf/google/gemma-4-26b-a4b-it',
      displayName: 'Gemma 4 26B A4B (Cloudflare)',
      provider: 'cloudflare',
      family: 'gemma',
      api: {
        pattern: 'chat/completions',
        endpoint: 'https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1/chat/completions',
        apiKeyEnvVar: 'CLOUDFLARE_API_TOKEN',
        authHeader: 'Authorization',
        authPrefix: 'Bearer'
      },
      limits: {
        contextWindow: 256000,
        outputTokens: 8192,
        requestsPerMinute: 300,
        tokensPerMinute: 1000000
      }
    };
    HelperModelMiddleware._helperConfigsCache = helperConfigs;
    return helperConfigs;
  }

  private getHelperModelConfig(modelId: string): ModelConfig {
    // PRIORITY 1: Try main model registry first (enables premium models for mentorship)
    if (this.modelRegistry && this.modelRegistry.hasModel(modelId)) {
      return this.modelRegistry.getModel(modelId);
    }

    // PRIORITY 2: Fallback to hardcoded cheap helper configurations
    // Using partial configs with type assertion - full configs should come from central registry
    // Covers ALL 5 API patterns: messages, chat/completions, google-genai, generateContent, responses
    const helperConfigs = HelperModelMiddleware.getHelperConfigsCached();

    const config = helperConfigs[modelId];
    if (!config) {
      throw new Error(
        `HelperModelMiddleware: No configuration found for helper model "${modelId}". ` +
        `Available: ${Object.keys(helperConfigs).join(', ')}`
      );
    }

    // Type assertion: These partial configs have all fields needed by helper adapters
    // Full ModelConfig validation should happen in central model registry
    return config as ModelConfig;
  }

  /**
   * Analyze context rejection to determine cause
   */
  analyzeRejection(
    request: ModelRequest,
    _error: ContextLimitError,
    model: ModelConfig
  ): RejectionAnalysis {
    // Use provider-specific tokenizer for accurate counting
    const countTokens = (obj: any): number => {
      return TokenCounter.count(obj, model).tokens;
    };

    const historyTokens = request.messages.reduce(
      (sum, m) => sum + countTokens(m),
      0
    );

    // Calculate token count specifically from tool result messages
    const toolResultTokens = request.messages.reduce((sum, msg) => {
      if (msg.role === 'tool' || msg.type === 'tool_result') {
        return sum + countTokens(msg);
      }
      return sum;
    }, 0);

    // R11 (Cortex finding): toolResultTokens is a SUBSET breakdown of
    // historyTokens (tool messages are already counted in historyTokens) —
    // adding it again double-counts every tool_result.
    const totalTokens = historyTokens;
    const maxTokens = model.limits.contextWindow;
    const excessTokens = totalTokens - maxTokens;

    // Determine primary cause
    let reason: RejectionAnalysis['reason'];
    if (toolResultTokens > maxTokens * 0.3) {
      if (historyTokens > maxTokens * 0.5) {
        reason = 'combined_overflow';
      } else {
        reason = 'tool_results_too_large';
      }
    } else {
      reason = 'history_too_large';
    }

    return {
      reason,
      historyTokens,
      toolResultTokens,
      totalTokens,
      maxTokens,
      excessTokens,
    };
  }

  /**
   * Calculate available history budget for a model
   */
  private calculateHistoryBudget(model: ModelConfig): number {
    const total = model.limits.contextWindow;
    const outputReserve = model.limits.outputTokens || 4096;
    const toolsReserve = 2000; // Reserve for tool definitions
    const systemReserve = 500; // Reserve for system prompts

    return total - outputReserve - toolsReserve - systemReserve;
  }

  /**
   * Check if error is a context limit error using provider-specific detection
   */
  isContextLimitError(error: any, provider?: string): error is ContextLimitError {
    // Use ErrorDetector for provider-specific detection
    return ErrorDetector.isContextLimitError(error, provider);
  }

  // R190: every helper/mentor call is counted by size (the adapters return text, not provider usage) so the session ledger can carry an estimate.
  private helperUsageEst = { calls: 0, inputTokensEst: 0, outputTokensEst: 0, bySurface: {} as Record<string, number> };
  private currentSurface = 'helper';
  private async generateTracked(adapter: { generate: (m: HelperCanonicalMessage[], c: ModelConfig, n: number) => Promise<string> }, messages: HelperCanonicalMessage[], cfg: ModelConfig, maxTokens: number): Promise<string> {
    const promptChars = messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content ?? '').length), 0);
    const out = await adapter.generate(messages, cfg, maxTokens);
    const i = Math.ceil(promptChars / 4); const o = Math.ceil(String(out ?? '').length / 4);
    this.helperUsageEst.calls += 1; this.helperUsageEst.inputTokensEst += i; this.helperUsageEst.outputTokensEst += o;
    this.helperUsageEst.bySurface[this.currentSurface] = (this.helperUsageEst.bySurface[this.currentSurface] ?? 0) + i + o;
    return out;
  }
  /** R190: the session's helper/mentor call estimate (chars/4) for the response's usage.session. */
  getHelperUsageEstimate(): { calls: number; inputTokensEst: number; outputTokensEst: number; bySurface: Record<string, number> } { return { ...this.helperUsageEst, bySurface: { ...this.helperUsageEst.bySurface } }; }

  /**
   * Track helper model usage for cost analysis
   */
  private trackHelperModelUsage(tokens: number, cost: number): void {
    this.costTracking.helperModelCalls++;
    this.costTracking.helperTokensProcessed += tokens;
    this.costTracking.helperCost += cost;
    this.costTracking.totalCost += cost;

    // Calculate savings (compared to using main model)
    // Assuming main model is ~10x more expensive
    const mainModelEquivalentCost = cost * 10;
    this.costTracking.savings += mainModelEquivalentCost - cost;
    this.costTracking.savingsPercentage =
      (this.costTracking.savings / (this.costTracking.totalCost + this.costTracking.savings)) *
      100;
  }

  /**
   * Track main model usage
   */
  trackMainModelUsage(tokens: number, cost: number): void {
    this.costTracking.mainModelCalls++;
    this.costTracking.mainTokensProcessed += tokens;
    this.costTracking.mainCost += cost;
    this.costTracking.totalCost += cost;
  }

  /**
   * Get cost tracking statistics
   */
  getCostTracking(): CostTracking {
    return { ...this.costTracking };
  }

  /**
   * Reset cost tracking
   */
  resetCostTracking(): void {
    this.costTracking = {
      helperModelCalls: 0,
      helperTokensProcessed: 0,
      helperCost: 0,
      mainModelCalls: 0,
      mainTokensProcessed: 0,
      mainCost: 0,
      totalCost: 0,
      savings: 0,
      savingsPercentage: 0,
    };
  }

  /**
   * Extract topics from summary text
   * Simple heuristic: look for key phrases and noun phrases
   */
  private extractTopics(summary: string): string[] {
    const topics: string[] = [];
    const lines = summary.split('\n');

    for (const line of lines) {
      // Look for bullet points or numbered items
      if (line.match(/^[-*•]\s+/) || line.match(/^\d+\.\s+/)) {
        const topic = line.replace(/^[-*•]\s+/, '').replace(/^\d+\.\s+/, '').trim();
        if (topic.length > 10 && topic.length < 100) {
          topics.push(topic);
        }
      }
    }

    // If no topics found, extract first few sentences
    if (topics.length === 0) {
      const sentences = summary.match(/[^.!?]+[.!?]+/g) || [];
      topics.push(...sentences.slice(0, 3).map(s => s.trim()));
    }

    return topics.slice(0, 10); // Max 10 topics
  }

  /**
   * Extract tool names from messages
   */
  private extractTools(messages: any[]): string[] {
    const tools = new Set<string>();

    for (const msg of messages) {
      if (msg.type === 'tool_use' || msg.role === 'assistant') {
        // Check for tool calls in various formats
        if (msg.tool_calls) {
          for (const call of msg.tool_calls) {
            if (call.function?.name) tools.add(call.function.name);
            if (call.name) tools.add(call.name);
          }
        }
        if (msg.toolUse) {
          tools.add(msg.toolUse.name || msg.toolUse.toolName);
        }
      }
    }

    return Array.from(tools);
  }

  // ============================================
  // REACTIVE MENTORSHIP METHODS
  // ============================================

  /**
   * Generate error guidance using helper model
   *
   * Reactive Mentorship: Phase 1 - Error-Triggered Mentorship
   *
   * Analyzes tool errors and provides strategic guidance for recovery
   */
  /**
   * Item 10 — doctrine curation one-shot (session-start boundary; frame layer
   * item 11a). Receives the stale CORTEX.md + the orient script's staged
   * mechanical refresh + the diff, returns the CURATED doc. Runs in a
   * disposable side context — the MAIN model never sees the diff or makes
   * the merge decision (foreign-deliberation hazard, operator-set doctrine).
   * The caller (orchestrator) validates size, applies atomically with a
   * .prev rollback, and records provenance; this method only curates.
   */
  async curateDoctrine(context: {
    staleDoc: string;
    stagedNext: string;
    diff: string;
    workspaceLine?: string;
    maxOutputTokens?: number;
    helperModelId?: string;
  }): Promise<string> {
    const budget = context.maxOutputTokens ?? 4000;
    const body = `CURRENT CORTEX.md (the doc in use — its curated sections are load-bearing):
---
${context.staleDoc}
---
STAGED MECHANICAL REFRESH (machine-authored sections regenerated from live workspace state):
---
${context.stagedNext}
---
DIFF (current -> staged):
---
${context.diff}
---
Produce the FULL updated CORTEX.md. Rules, in priority order:
1. Adopt the staged machine-authored sections (they reflect live workspace state).
2. PRESERVE all human/model-curated content outside the machine markers — never delete text you did not regenerate; you may append dated observations.
3. Keep the machine-section markers exactly as they appear in the staged version.
4. Output ONLY the file content — no commentary, no code fences.`;
    const prompt = frameHelperPrompt({
      surface: 'doctrine-curation',
      persona: 'You are a documentation curator for an agentic coding workspace.',
      task: 'Merge a mechanical refresh into the workspace doctrine file, preserving curated knowledge.',
      workspaceLine: context.workspaceLine,
      outputBudgetTokens: budget,
    }, body);
    const helperConfig = this.getHelperModelConfig(
      this.resolveRoleModelId(context.helperModelId || process.env.HELPER_MODEL_ID || 'deepseek-flash') // R217
    );
    const adapter = this.helperAdapterRegistry.getAdapterForModel(helperConfig);
    const messages: HelperCanonicalMessage[] = [{ role: 'user', content: prompt }];
    const out = await this.generateTracked(adapter, messages, helperConfig, budget);
    // strip accidental fences
    return out.replace(/^```[a-z]*\n/, '').replace(/\n```\s*$/, '').trim();
  }

  /**
   * Shared reactive-mentorship guidance generator (item-11a frame migration, 2026-08-27).
   * Every generator builds a PLAIN body and routes through the item-11a helper frame
   * (frameHelperPrompt: persona + verbatim-grounding rule + output budget), then generate()
   * (RAW — the rewrap fix). No legacy <thinking> framing, no extractThinkingContent — the
   * helper's output is plain guidance delivered as attributed user-role text (item 11c).
   * Reasoning is disabled per the DeepSeek helper card (reasoning.defaultEffort:'none').
   */
  private async generateGuidance(
    spec: HelperFrameSpec,
    body: string,
    helperModelId?: string,
  ): Promise<string> {
    // R232: a per-surface *_MODEL override (spec.mentor.modelSource = the var name) wins over the caller's helperModelId.
    const requested = spec.mentor?.modelSource?.startsWith('CORTEX_') ? spec.mentor.modelId : helperModelId;
    const modelId = this.resolveRoleModelId(requested || 'deepseek-flash'); // R217 (flag off = unchanged)
    // R217: keep the banked mentor role honest — the ledger/wire model is the one actually called.
    if (spec.mentor && spec.mentor.modelId !== modelId && resolveHelperMatchProviderFlag(process.env)) {
      spec = { ...spec, mentor: { ...spec.mentor, modelId } };
    }
    let helperConfig = this.getHelperModelConfig(modelId);
    // Optional per-call reasoning-effort override (e.g. 'max' for the lift planner). Only applies
    // when the model's reasoning is toggleable; clone so the shared registry config is not mutated.
    // MENTOR ROLE (2026-09-10): a mentor call carries its resolved role on the request as `mentorRole`
    // (thinking on/off, effort, temperature). The adapters read THAT — never inferred from the card —
    // so the wire matches the ledger. Helper-role calls carry nothing and keep their thinking-off default.
    if (spec.mentor) {
      helperConfig = { ...helperConfig, mentorRole: mentorWireHint(spec.mentor) } as ModelConfig;
      // Delivery accounting: clear the previous call's meta BEFORE this call so a timeout (the orchestrator gives
      // up while the request is in flight) banks `deliveredBy:'none'`, never a stale meta from an earlier surface.
      this.lastMentorCallMeta = undefined;
    }
    const adapter = this.helperAdapterRegistry.getAdapterForModel(helperConfig);
    const prompt = frameHelperPrompt(spec, body);
    const messages: HelperCanonicalMessage[] = [{ role: 'user', content: prompt }];
    this.currentSurface = spec.surface || 'helper';
    const out = await this.generateTracked(adapter, messages, helperConfig, spec.outputBudgetTokens);
    // HB-MENTOR-BUDGET observability: what the mentor call actually carried/returned, banked on the mentor event.
    if (spec.mentor) this.lastMentorCallMeta = (adapter as unknown as { lastCallMeta?: Record<string, unknown> }).lastCallMeta;
    return (out || '').replace(/^```[a-z]*\n/, '').replace(/\n```\s*$/, '').trim();
  }

  /** The most recent mentor call's wire/return facts (finishReason, contentChars, reasoningTokens, maxTokensSent,
   *  truncated, retriedThinkingOff) — read by the orchestrator right after each mentor surface call. */
  public lastMentorCallMeta?: Record<string, unknown>;

  /**
   * WebFetch fallback summarization (provider-agnostic). The tool's original
   * fallback hard-required a GOOGLE/GEMINI key to process fetched content —
   * keyless/single-key deployments (e.g. DeepSeek-only) had WebFetch dead on
   * every path even with the content in hand (def-268e614134). This routes the
   * summarization through the SAME helper layer as every other auxiliary task,
   * so whatever cheap helper the deployment has (deepseek/gemma/…) serves it.
   */
  async summarizeWebContent(context: {
    content: string;
    prompt: string;
    url?: string;
    helperModelId?: string;
  }): Promise<string> {
    const body = `The user requested the following from a fetched web page${context.url ? ` (${context.url})` : ''}: "${context.prompt}"

Below is the raw fetched page content. Answer the request using ONLY this content. Do not attempt to access the URL.

---
${context.content}
---`;
    return this.generateGuidance(
      {
        surface: 'web-fetch-summary',
        persona: 'You are a precise web-content processor: extract and answer exactly what was requested from the provided page content.',
        task: 'Answer the request from the fetched content. Be concise and factual; quote exact values where relevant.',
        outputBudgetTokens: 700,
      },
      body,
      context.helperModelId,
    );
  }

  /**
   * VISION HAND-OFF (2026-09-02, operator design): a text-only primary called ReadImage; send the
   * image + the caller's question to the vision helper card through this middleware and return
   * TEXT. Same shape as summarizeWebContent — the vision model is just a helper call. The helper
   * card must accept image parts on user messages (DeepSeek vision envelope, probe-verified 08-25).
   */
  async describeImage(context: {
    mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
    base64: string;
    prompt?: string;
    filePath?: string;
    helperModelId?: string;
  }): Promise<string> {
    const modelId = context.helperModelId || resolveVisionHelperModel() || 'deepseek-flash';
    const helperConfig = this.getHelperModelConfig(modelId);
    const adapter = this.helperAdapterRegistry.getAdapterForModel(helperConfig);
    const ask = (context.prompt || '').trim() ||
      'Describe this image in full detail. Transcribe ALL visible text exactly (character-for-character, preserving line order and layout); for boards, charts, tables or diagrams give exact structured readings (positions, values, labels).';
    const body = `A text-only agent loaded the image${context.filePath ? ` ${context.filePath}` : ''} and asks: "${ask}"

Answer from the IMAGE ONLY. Be exact: transcribe text verbatim; give coordinates/positions/values precisely; state explicitly when something is unreadable or uncertain rather than guessing.
If the image is a BOARD, GRID, TABLE or DIAGRAM: work cell by cell in row-major order (name each cell, e.g. a8…h1 or row/col), never guess a whole layout from a glance; if a cell is ambiguous say so for THAT cell. If it is a FIGURE with panels/labels: transcribe labels and arrows literally and describe each panel separately.`;
    const text = frameHelperPrompt(
      {
        surface: 'vision-handoff',
        persona: 'You are a precise visual transcriber and describer acting as the eyes of a text-only agent.',
        task: 'Answer the request from the image. Exact transcription beats paraphrase; structure beats prose; flag uncertainty.',
        outputBudgetTokens: 900,
      },
      body,
    );
    const messages: HelperCanonicalMessage[] = [{
      role: 'user',
      content: [
        { type: 'text', text },
        { type: 'image', image: { mediaType: context.mediaType, data: context.base64 } },
      ],
    }];
    const out = await this.generateTracked(adapter, messages, helperConfig, 900);
    return (out || '').replace(/^```[a-z]*\n/, '').replace(/\n```\s*$/, '').trim();
  }

  /**
   * IMAGE PASSTHROUGH for the overflow paths (2026-09-09): before this, compaction dropped
   * {type:'image'} blocks (renderBlock's `return ''`) and tool-result summarization JSON.stringify'd
   * them into a base64 text blob — the visual information was lost and the base64 bloated the summary.
   * This DESCRIBES each image via the vision hand-off (describeImage always resolves a vision card,
   * independent of HELPER_MODEL_ID) and REPLACES the image block with that one line of text, so the
   * information survives compaction AND the context shrinks (base64 → a sentence). Fires only when
   * `content` actually carries an image block (rare — overflow + a vision-primary session), and each
   * describe is guarded: on any failure it falls back to a compact `[image: type]` marker so a helper
   * hiccup can never break the overflow-recovery path. Returns `content` unchanged when it has none.
   */
  private async describeAndReplaceImages(content: unknown): Promise<unknown> {
    if (!hasImageBlocks(content)) return content;
    const images = extractImages(content);
    const descriptions: string[] = [];
    for (const img of images) {
      try {
        const text = await this.describeImage({ mediaType: img.mediaType, base64: img.data });
        descriptions.push(text && text.trim() ? `[image (${img.mediaType}): ${text.trim()}]` : markerFor(img));
      } catch (error) {
        console.warn(` ⚠  describeAndReplaceImages: describe failed, using marker: ${(error as Error).message}`);
        descriptions.push(markerFor(img));
      }
    }
    return replaceImageBlocks(content, (img, i) => descriptions[i] ?? markerFor(img));
  }

  /** Map messages through describeAndReplaceImages, preserving message shape; only messages that
   *  actually carry an image block are transformed. Returns the SAME array reference (no work)
   *  when nothing in the batch has an image, so the common overflow path is byte-identical. */
  private async prepareMessagesForHelper(messages: any[]): Promise<any[]> {
    if (!Array.isArray(messages) || !messages.some(m => hasImageBlocks(m?.content))) return messages;
    const out: any[] = [];
    for (const msg of messages) {
      out.push(hasImageBlocks(msg?.content)
        ? { ...msg, content: await this.describeAndReplaceImages(msg.content) }
        : msg);
    }
    return out;
  }

  async generateErrorGuidance(context: {
    toolName: string;
    toolUseId: string;
    error: string | object;
    recentHistory: Message[];
    helperModelId?: string;
  }): Promise<string> {
    const errorText = typeof context.error === 'string'
      ? context.error
      : JSON.stringify(context.error, null, 2);
    const historyContext = this.formatRecentHistory(context.recentHistory);
    const body = `A tool call just failed.

Tool: ${context.toolName}
Error: ${errorText}

Recent actions:
${historyContext}

Give concise, actionable guidance in plain text with these labeled parts:
- Error analysis (what went wrong, 1-2 sentences)
- Immediate fix (2-3 concrete steps)
- Why this works (brief)`;
    return this.generateGuidance(
      {
        surface: 'error-guidance',
        persona: 'You are an AI coding mentor analyzing a tool execution error.',
        task: 'Diagnose the failure and give the immediate next steps to fix it.',
        outputBudgetTokens: 500,
      },
      body,
      context.helperModelId,
    );
  }

  /**
   * AskForAdvice mentor hint (MENTORSHIP_ASK_FOR_ADVICE_SPEC §5). A STRONGER model
   * (helperModelId = MENTORSHIP_HELPER_MODEL, e.g. deepseek-v4-pro) reads the junior's
   * failed trace and returns a HINT or a structured diagnostic — NEVER the solution.
   * `rung` picks the directed-reframe vs structured-interview persona (spec §4).
   * Prompts + context assembly live in training/mentorConsult (pure, tested).
   */
  async generateMentorHint(context: {
    rung: 'reframe' | 'interview';
    task: string;
    failed: Array<{ call: string; error: string }>;
    question?: string;
    helperModelId?: string;
  }): Promise<string> {
    const body = buildMentorUserPrompt({
      task: context.task,
      failed: context.failed,
      question: context.question,
    });
    const persona =
      context.rung === 'interview' ? MENTOR_INTERVIEW_SYSTEM : MENTOR_REFRAME_SYSTEM;
    return this.generateGuidance(
      {
        surface: 'mentor-consult',
        persona,
        task:
          context.rung === 'interview'
            ? 'Run a short structured diagnosis to isolate the blocker. Do not provide the solution or code.'
            : 'Give a directed hint or redirection. Do not provide the solution or code.',
        outputBudgetTokens: 400,
        mentor: resolveMentorRoleConfig('mentor-consult', process.env, { modelId: context.helperModelId, outputBudgetTokens: 400 }),
      },
      body,
      context.helperModelId,
    );
  }

  /**
   * generateTaskPlan (LIFT_MENTOR_PLANNER_EXPERIMENT_SPEC §2.2) — the mentor-as-bounded-planner
   * payload. Sibling of generateMentorHint: ONE single-shot generateGuidance call (no tool loop —
   * none exists in this middleware; v1 is single-shot, bounded by the output budget, NOT a token
   * cap which would truncate DeepSeek mid-thought). Fed the task + the agent's first observation at
   * the lift; returns a criteria-anchored numbered plan (or a RETIRE plan). Max reasoning is the
   * helper card's default; the helper is normally the elder (deepseek-v4-pro).
   */
  async generateTaskPlan(context: {
    task: string;
    observations: string;
    envReport?: string;
    helperModelId?: string;
    /** R171: EVIDENCE blocks from earlier investigation rounds + whether INVESTIGATE is offered / withdrawn this call. */
    evidenceRounds?: string[];
    investigate?: 'offer' | 'withdraw';
  }): Promise<string> {
    const ctx: LiftPlanContext = {
      task: context.task,
      observations: context.observations,
      envReport: context.envReport,
      evidenceRounds: context.evidenceRounds, // R171
    };
    const body = buildPlannerUserPrompt(ctx, context.investigate);
    const cfg = resolveLiftPlanConfig();
    return this.generateGuidance(
      {
        surface: 'lift-plan',
        // 2026-10-06: pass the planner's OWN timeout lever (CORTEX_LIFT_PLAN_TIMEOUT_MS, base 90 s) into the mentor resolve so the helper's
        // first-call abort (0.6 × max(base, thinking table)) follows it — until now the lever governed only the orchestrator's outer wait and
        // every long plan was aborted at 180 s regardless (10-05 cap cell: firstCallTimeoutMs 180,000 with the lever at 1,000,000).
        mentor: resolveMentorRoleConfig('lift-plan', process.env, { modelId: context.helperModelId, effort: cfg.effort, outputBudgetTokens: cfg.outputBudgetTokens, timeoutMs: parseInt(process.env.CORTEX_LIFT_PLAN_TIMEOUT_MS ?? '90000', 10) || 90000 }),
        persona: plannerSystem(process.env, context.investigate), // R171
        task: context.investigate === 'offer'
          ? 'Either investigate first (first line INVESTIGATE, then CHECK:/READ: lines) or produce the criteria-anchored numbered plan (or a RETIRE plan). Do not write the full solution.'
          : 'Produce the criteria-anchored numbered plan (or a RETIRE plan). Do not write the full ' +
            'solution.',
        outputBudgetTokens: cfg.outputBudgetTokens,
        // Max reasoning: the pro card ships 'medium', but a bounded single-shot planner can't grind,
        // and max produced markedly better plans in the eval. Needs a large budget (see cfg) so the
        // reasoning doesn't consume the whole output and leave an empty answer.
        effort: cfg.effort,
      },
      body,
      context.helperModelId,
    );
  }

  /**
   * evaluateEndTurn (endTurnResolver) — the mentor-as-EndTurn-judge. Single-shot generateGuidance
   * call (like generateTaskPlan): given the task + env report + work product + the junior's attestation,
   * returns the judge's verdict text ("VERDICT: MEETS" or "VERDICT: GAP" + fix plan). The orchestrator
   * parses it with parseResolverVerdict. Max reasoning is the design intent (a bounded single-shot judge
   * cannot grind); the big output budget avoids the reasoning-eats-the-answer truncation.
   */
  async evaluateEndTurn(context: {
    task: string;
    liftPlan?: string;
    envReport?: string;
    workProduct: string;
    attestation?: string;
    workspaceDelta?: string;
    checkResult?: string;
    helperModelId?: string;
    /** R165: the previous veto's fix plan + what the junior did since (the judge grades progress first). */
    priorVetoItems?: string;
    progressSummary?: string;
    /** R165: 'on' = one thinking-on escalation call (per-surface reasoning forced on for this call only). */
    reasoning?: 'on';
    /** Per-call judge effort (2026-11-03: web-only turns may be judged at lower effort — CORTEX_RESOLVER_WEB_EFFORT). Default: the resolver config's. */
    effort?: string;
    /** R170: EVIDENCE blocks from earlier investigation rounds + whether INVESTIGATE is offered / withdrawn this call. */
    evidenceRounds?: string[];
    investigate?: 'offer' | 'withdraw';
    /** 2026-11-04: a WEB turn (web results read, no files changed) — appends the web-answer rubric (CORTEX_RESOLVER_WEB_RULE). */
    webAnswer?: boolean;
  }): Promise<string> {
    const ctx: EndTurnResolverContext = {
      evidenceRounds: context.evidenceRounds, // R170
      liftPlan: context.liftPlan,
      task: context.task,
      envReport: context.envReport,
      workProduct: context.workProduct,
      attestation: context.attestation,
      workspaceDelta: context.workspaceDelta,
      checkResult: context.checkResult,
      priorVetoItems: context.priorVetoItems,
      progressSummary: context.progressSummary,
    };
    const cfg = resolveEndTurnResolverConfig();
    const roleEnv = context.reasoning === 'on' ? { ...process.env, CORTEX_ENDTURN_RESOLVER_REASONING: 'on' } : process.env;
    return this.generateGuidance(
      {
        surface: 'endturn-resolver',
        mentor: resolveMentorRoleConfig('endturn-resolver', roleEnv, { modelId: context.helperModelId, effort: context.effort || cfg.effort, outputBudgetTokens: cfg.outputBudgetTokens }),
        persona: resolverSystemPrompt(cfg.abstain, cfg.meetsConfirm, context.investigate, cfg.verifyScale, cfg.taskRules, cfg.scopeTask, !!context.webAnswer), // R168 / R170 / R208 / R211–R214 / scope=task / web rule
        task: (context.investigate === 'offer' ? 'Adjudicate whether the work product meets the task requirements, investigating first if the evidence does not settle it. First line VERDICT: INVESTIGATE (with CHECK:/READ: lines)' : 'Adjudicate whether the work product meets the task requirements. First line VERDICT: ') +
          (context.investigate === 'offer' ? ' or ' : '') + (cfg.abstain ? 'MEETS|GAP|RETIRE; ' : 'MEETS|GAP; ') +
          'if GAP, a terse numbered fix plan' + (cfg.meetsConfirm ? '; if MEETS, the proving CHECK lines' : '') + (cfg.abstain ? '; if RETIRE, one line on why it is unclosable.' : '.'), // R170 fix 4.117.1
        outputBudgetTokens: cfg.outputBudgetTokens,
        effort: cfg.effort,
      },
      buildResolverUserPrompt(ctx, cfg.abstain, cfg.meetsConfirm, context.investigate), // R168 / R170
      context.helperModelId,
    );
  }

  /**
   * compareAttempts (R251, CORTEX_SECOND_ATTEMPT_SELECT=judge, 2026-10-11) — ONE comparative judge call over every finished attempt of a
   * second-attempt chain (packets built by attemptController; prompt/parse in training/attemptJudge.ts). Same wire and role config as
   * the EndTurn judge (`endturn-resolver`); returns the raw reply — the controller parses the RANKING line and applies the hard
   * shipped-check gate.
   */
  async compareAttempts(context: { body: string; nAttempts: number; helperModelId?: string }): Promise<string> {
    const cfg = resolveEndTurnResolverConfig();
    return this.generateGuidance(
      {
        surface: 'endturn-resolver',
        mentor: resolveMentorRoleConfig('endturn-resolver', process.env, { modelId: context.helperModelId, effort: cfg.effort, outputBudgetTokens: 600 }),
        persona: ATTEMPT_JUDGE_SYSTEM,
        task: `Rank the ${context.nAttempts} independent attempts by the likelihood that the hidden grader accepts the tree as left on disk. First line RANKING: (every attempt, best first); second line REASON:.`,
        outputBudgetTokens: 600,
        effort: cfg.effort,
      },
      context.body,
      context.helperModelId,
    );
  }

  /**
   * summarizeWalledThinking (HB-WALL-SUMMARY, 2026-10-01) — condenses the reasoning of a turn that hit the output wall into CONCLUDED /
   * STUCK ON / NEXT lines (wallGuard.ts WALL_SUMMARY_SYSTEM). Same mentor wire as the EndTurn judge, small budget. Returns the raw reply;
   * the orchestrator attributes it and carries it inside the wall nudge (user-role system-reminder; never the thinking channel).
   */
  async summarizeWalledThinking(context: { reasoning: string; helperModelId?: string }): Promise<string> {
    const cfg = resolveEndTurnResolverConfig();
    const budget = 500;
    return this.generateGuidance(
      {
        surface: 'endturn-resolver',
        mentor: resolveMentorRoleConfig('endturn-resolver', process.env, { modelId: context.helperModelId, effort: cfg.effort, outputBudgetTokens: budget }),
        persona: WALL_SUMMARY_SYSTEM,
        task: 'Condense the cut-off reasoning into at most five lines: CONCLUDED, STUCK ON, NEXT. Output only those lines.',
        outputBudgetTokens: budget,
        effort: cfg.effort,
      },
      buildWallSummaryPrompt(context.reasoning),
      context.helperModelId,
    );
  }

  /**
   * deriveSpecChecks (R174 HB-SPEC-TESTS) — the BLIND spec-check author. Same mentor wire as the EndTurn judge
   * (endturn-resolver surface: model/reasoning/effort) but a different persona and a prompt that carries ONLY the task
   * text + the environment report — never the work product — so the checks are written from the spec, not from the
   * solution. Returns the raw reply; the orchestrator parses `CHECK:` lines (parseSpecChecks) and runs them.
   */
  async deriveSpecChecks(context: { task: string; envReport?: string; max: number; helperModelId?: string }): Promise<string> {
    const cfg = resolveEndTurnResolverConfig();
    const budget = 1200;
    return this.generateGuidance(
      {
        surface: 'endturn-resolver',
        mentor: resolveMentorRoleConfig('endturn-resolver', process.env, { modelId: context.helperModelId, effort: cfg.effort, outputBudgetTokens: budget }),
        persona: SPEC_TESTS_SYSTEM,
        task: `Write at most ${context.max} read-only CHECK lines that exit non-zero (with a printed reason) when a requirement stated in the task is not met. Output only CHECK: lines.`,
        outputBudgetTokens: budget,
        effort: cfg.effort,
      },
      buildSpecTestsPrompt(context.task, context.envReport, context.max),
      context.helperModelId,
    );
  }

  /**
   * deriveRequirementLedger (R187 HB-REQUIREMENT-LEDGER) — the stated-requirements extractor. Same mentor wire as the judge; sees the
   * task text + environment report ONLY (never the work product) and answers typed `REQ n | kind | text | CHECK: cmd|NONE` lines
   * (parseRequirementLedger). Sibling of deriveSpecChecks.
   */
  async deriveRequirementLedger(context: { task: string; envReport?: string; max: number; helperModelId?: string }): Promise<string> {
    const cfg = resolveEndTurnResolverConfig();
    const budget = 2000;
    return this.generateGuidance(
      {
        surface: 'endturn-resolver',
        mentor: resolveMentorRoleConfig('endturn-resolver', process.env, { modelId: context.helperModelId, effort: cfg.effort, outputBudgetTokens: budget }),
        persona: REQ_LEDGER_SYSTEM,
        task: `List at most ${context.max} stated requirements as REQ lines, each with a read-only CHECK that exits non-zero when it is not met, or NONE. Output only REQ lines.`,
        outputBudgetTokens: budget,
        effort: cfg.effort,
      },
      buildRequirementLedgerPrompt(context.task, context.envReport, context.max),
      context.helperModelId,
    );
  }

  /**
   * deriveIndependentCheck (R176 HB-INDEPENDENT-DERIVATION) — the independent recomputation author. Same mentor wire as the
   * judge; sees the task, the deliverable the harness read, the agent's own summary, and the value names — and must pick a
   * DIFFERENT method and emit CHECK lines that print `VALUE <name>=…`. Returns the raw reply (parseDerivationReply).
   */
  async deriveIndependentCheck(context: { task: string; deliverable: string; agentSummary: string; envReport?: string; values: string[]; helperModelId?: string }): Promise<string> {
    const cfg = resolveEndTurnResolverConfig();
    const budget = 1600;
    return this.generateGuidance(
      {
        surface: 'endturn-resolver',
        mentor: resolveMentorRoleConfig('endturn-resolver', process.env, { modelId: context.helperModelId, effort: cfg.effort, outputBudgetTokens: budget }),
        persona: DERIVATION_SYSTEM,
        task: 'Recompute the agent\'s result by a genuinely different method. Output METHOD_AGENT:, METHOD_INDEPENDENT:, then CHECK: lines whose commands print VALUE <name>=<value>.',
        outputBudgetTokens: budget,
        effort: cfg.effort,
      },
      buildDerivationPrompt(context),
      context.helperModelId,
    );
  }

  /**
   * evaluateDeadlineExit (deadlineExitMentor) — the mentor-as-deadline-checkpoint. Single-shot
   * generateGuidance like evaluateEndTurn, but the budget/timeout are RESIDUAL-SCALED by the caller
   * (the orchestrator computes them via deadlineExitCallBudget so the checkpoint can't eat the
   * residual it is trying to preserve). Returns the verdict text; the orchestrator parses it.
   */
  async evaluateDeadlineExit(context: {
    task: string;
    liftPlan?: string;
    envReport?: string;
    workProduct: string;
    remainingBudget: string;
    recentProgress?: string;
    workspaceDelta?: string;
    outputBudgetTokens: number;
    effort: string;
    helperModelId?: string;
  }): Promise<string> {
    const ctx: DeadlineExitContext = {
      liftPlan: context.liftPlan,
      task: context.task,
      envReport: context.envReport,
      workProduct: context.workProduct,
      remainingBudget: context.remainingBudget,
      recentProgress: context.recentProgress,
      workspaceDelta: context.workspaceDelta,
    };
    return this.generateGuidance(
      {
        surface: 'deadline-exit-mentor',
        mentor: resolveMentorRoleConfig('deadline-exit-mentor', process.env, { modelId: context.helperModelId, effort: context.effort, outputBudgetTokens: context.outputBudgetTokens }),
        persona: DEADLINE_EXIT_SYSTEM,
        task:
          'Checkpoint the turn near its deadline. First line VERDICT: CONTINUE|FINISH|ACTION|RETIRE; ' +
          'if ACTION the single step + its check, if RETIRE one line why, if FINISH one confirming clause.',
        outputBudgetTokens: context.outputBudgetTokens,
        effort: context.effort,
      },
      buildDeadlineExitPrompt(ctx),
      context.helperModelId,
    );
  }

  /**
   * evaluateLoopExit (loopExitPlanner) — the mentor-as-loop-exit-planner. The 4th bounded pro-max
   * sibling: when CORTEX_LOOP_TOOL_BLOCK has fired twice on the same tool without breaking the loop,
   * the orchestrator direct-invokes THIS (not a tool the low-compliance model must reach for) and
   * delivers the verdict as the block's redirect. Single-shot generateGuidance; max reasoning + big
   * budget by design (a bounded planner cannot grind; avoids DeepSeek reasoning-eats-the-answer).
   */
  async evaluateLoopExit(context: {
    task: string;
    liftPlan?: string;
    envReport?: string;
    loopingTool: string;
    recentAttempts?: string;
    outputBudgetTokens: number;
    effort: string;
    helperModelId?: string;
  }): Promise<string> {
    const ctx: LoopExitContext = {
      liftPlan: context.liftPlan,
      task: context.task,
      envReport: context.envReport,
      loopingTool: context.loopingTool,
      recentAttempts: context.recentAttempts,
    };
    return this.generateGuidance(
      {
        surface: 'loop-exit-planner',
        mentor: resolveMentorRoleConfig('loop-exit-planner', process.env, { modelId: context.helperModelId, effort: context.effort, outputBudgetTokens: context.outputBudgetTokens }),
        persona: LOOP_EXIT_SYSTEM.replace('{{TOOL}}', context.loopingTool),
        task:
          'The junior is stuck in a non-converging loop on the tool above, blocked twice. First line ' +
          'VERDICT: REPLAN|RETIRE; if REPLAN a terse numbered plan of concrete DIFFERENT steps each with ' +
          'its check; if RETIRE one line why it is unclosable + tell it to record best-effort and stop.',
        outputBudgetTokens: context.outputBudgetTokens,
        effort: context.effort,
      },
      buildLoopExitPrompt(ctx),
      context.helperModelId,
    );
  }

  /**
   * Generate a concise session title from the first user message.
   * Fire-and-forget on turn 0 — result is saved to session metadata.
   */
  async generateSessionTitle(
    firstUserMessage: string,
    helperModelId?: string,
  ): Promise<string> {
    const truncated = firstUserMessage.slice(0, 500);
    const prompt = `Generate a concise 5-10 word title for this conversation. Return ONLY the title, no quotes, no explanation.\n\nUser message: ${truncated}`;

    const modelId = this.resolveRoleModelId(helperModelId || process.env.HELPER_MODEL_ID || 'deepseek-flash'); // R217
    const helperConfig = this.getHelperModelConfig(modelId);
    const adapter = this.helperAdapterRegistry.getAdapterForModel(helperConfig);

    const messages: HelperCanonicalMessage[] = [{ role: 'user', content: prompt }];
    const text = await this.generateTracked(adapter, messages, helperConfig, 100);

    return (text || '').split('\n')[0]!.trim().replace(/^["']|["']$/g, '');
  }

  /**
   * Generate a turn summary and predict the user's next action.
   * Called post-turn when TURN_SUMMARY_PREDICTION=true.
   */
  async generateTurnSummaryAndPrediction(context: {
    lastAssistantText: string;
    lastUserText: string;
    toolsUsed: string[];
    helperModelId?: string;
  }): Promise<{ summary: string; prediction: string }> {
    const assistantSnippet = context.lastAssistantText.slice(0, 800);
    const userSnippet = context.lastUserText.slice(0, 400);
    const tools = context.toolsUsed.length > 0
      ? `Tools used: ${context.toolsUsed.join(', ')}\n`
      : '';

    const prompt = `Given this conversation turn, produce two things:
1. SUMMARY: A single sentence (under 15 words) describing what just happened.
2. PREDICTION: The most likely thing the user will type next (a realistic prompt, 5-20 words).

User said: ${userSnippet}
${tools}Assistant responded: ${assistantSnippet}

Respond in exactly this format (no other text):
SUMMARY: <summary>
PREDICTION: <prediction>`;

    const modelId = this.resolveRoleModelId(context.helperModelId || process.env.HELPER_MODEL_ID || 'deepseek-flash'); // R217
    const helperConfig = this.getHelperModelConfig(modelId);
    const adapter = this.helperAdapterRegistry.getAdapterForModel(helperConfig);

    const messages: HelperCanonicalMessage[] = [{ role: 'user', content: prompt }];
    const text = await this.generateTracked(adapter, messages, helperConfig, 150);

    const summaryMatch = text.match(/SUMMARY:\s*(.+)/i);
    const predictionMatch = text.match(/PREDICTION:\s*(.+)/i);

    return {
      summary: (summaryMatch?.[1] || '').trim(),
      prediction: (predictionMatch?.[1] || '').trim(),
    };
  }

  /**
   * Mid-loop WORK RECALL (dark, CORTEX_WORK_RECALL): turn a digest of the work in progress into <= 2 archive searches. Called fire-and-forget
   * from the orchestrator's tool-result lens, never on the critical path. Prompt + parser: recall/workRecall.ts.
   */
  async generateWorkRecallQueries(context: { digest: string; helperModelId?: string }): Promise<{ task: string; queries: string[] }> {
    const modelId = this.resolveRoleModelId(context.helperModelId || process.env.HELPER_MODEL_ID || 'deepseek-flash');
    const helperConfig = this.getHelperModelConfig(modelId);
    const adapter = this.helperAdapterRegistry.getAdapterForModel(helperConfig);
    const messages: HelperCanonicalMessage[] = [{ role: 'user', content: buildQueriesPrompt(context.digest) }];
    return parseQueries(await this.generateTracked(adapter, messages, helperConfig, 150));
  }

  /** Mid-loop WORK RECALL: judge numbered archive candidates against the current task; only a pick bearing directly on it qualifies. */
  async judgeWorkRecall(context: { task: string; candidates: string[]; helperModelId?: string }): Promise<Array<{ id: number; confidence: 'high' | 'medium'; why: string }>> {
    const modelId = this.resolveRoleModelId(context.helperModelId || process.env.HELPER_MODEL_ID || 'deepseek-flash');
    const helperConfig = this.getHelperModelConfig(modelId);
    const adapter = this.helperAdapterRegistry.getAdapterForModel(helperConfig);
    const messages: HelperCanonicalMessage[] = [{ role: 'user', content: buildJudgePrompt(context.task, context.candidates) }];
    return parseJudge(await this.generateTracked(adapter, messages, helperConfig, 200), context.candidates.length);
  }

  /**
   * R185 FRAME CANDIDATE AUTHOR — the turn-prediction slot with the roles flipped (R178 §1: "predict the agent, not the human"). Given the task,
   * the pane, the state and the writer's own candidates, the helper (thinking off) proposes `count` GENUINELY DIFFERENT next actions for the
   * Terminus-frame menu; the typed chooser picks among writer + author candidates. One short helper call per turn (~2–4 s, sub-cent).
   * Returns parsed candidates; an unparseable answer returns [] (the menu falls back to the writer's candidates — never worse than the frame).
   */
  async generateFrameCandidates(context: {
    task: string; screen: string; stateCard: string; writerAnalysis: string; writerPlan: string;
    writerCandidates: Array<{ label: string; keystrokes: string; why?: string }>; count: number; helperModelId?: string;
    /** R188: the runner builds the prompt (buildAuthorPrompt) with the full task, the diagnosis, the digest, the ledger and the plan. */
    prompt?: string;
  }): Promise<Array<{ label: string; keystrokes: string; durationS: number; why: string }>> {
    const n = Math.max(1, Math.min(3, context.count));
    const prompt = context.prompt ?? buildAuthorPromptLegacy({ ...context, history: [] });
    const modelId = this.resolveRoleModelId(context.helperModelId || process.env.HELPER_MODEL_ID || 'deepseek-flash'); // R217
    const helperConfig = this.getHelperModelConfig(modelId);
    const adapter = this.helperAdapterRegistry.getAdapterForModel(helperConfig);
    const text = await this.generateTracked(adapter, [{ role: 'user', content: prompt }], helperConfig, 500);
    return parseAuthoredCandidates(text, n);
  }

  /**
   * Generate keyword-based guidance using helper model
   *
   * Reactive Mentorship: Phase 1 - Keyword-Triggered Mentorship
   *
   * Handles @ultrathink, @analyze, @rethink keyword requests
   */
  async generateKeywordGuidance(context: {
    keyword: string;
    recentHistory: Message[];
    helperModelId?: string;
  }): Promise<string> {
    const historyContext = this.formatRecentHistory(context.recentHistory);
    const body = this.buildKeywordPrompt(context.keyword, historyContext);
    const budget = context.keyword === '@ultrathink' ? 1000 : 500;
    return this.generateGuidance(
      {
        surface: `keyword:${context.keyword}`,
        persona: 'You are an AI coding mentor giving on-demand strategic guidance.',
        task: 'Answer the user\'s keyword request directly and concisely.',
        outputBudgetTokens: budget,
      },
      body,
      context.helperModelId,
    );
  }

  /**
   * Format recent history for mentorship context
   */
  private formatRecentHistory(messages: Message[]): string {
    // Take last 5 messages for context
    const recentMessages = messages.slice(-5);

    return recentMessages.map((msg, idx) => {
      const role = msg.type || 'unknown';
      const content = this.extractTextContent(msg);
      return `${idx + 1}. [${role}] ${content.substring(0, 200)}${content.length > 200 ? '...' : ''}`;
    }).join('\n');
  }

  /**
   * Extract text content from a message
   */
  private extractTextContent(msg: Message): string {
    const content = (msg as any).message?.content || (msg as any).content;

    if (typeof content === 'string') {
      return content;
    }

    if (Array.isArray(content)) {
      return content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join(' ');
    }

    return JSON.stringify(content);
  }

  /**
   * Build keyword-specific prompt
   */
  private buildKeywordPrompt(keyword: string, historyContext: string): string {
    const bodies: Record<string, string> = {
      '@ultrathink': `Recent context:
${historyContext}

The user requested @ultrathink — give deep strategic guidance in plain text with these labeled parts:
- Current situation (2-3 sentences)
- Strategy options (3 options, each with its trade-offs)
- Recommended approach (which option and why)
- Next steps (concrete actions to take)`,

      '@analyze': `Recent context:
${historyContext}

The user requested @analyze — give a quick efficiency assessment in plain text with these labeled parts:
- What worked (2-3 points)
- What could improve (2-3 points)
- Quick wins (immediate improvements to try)`,

      '@rethink': `Recent context:
${historyContext}

The user requested @rethink — reconsider from first principles in plain text with these labeled parts:
- Current assumptions (2-3 points)
- Alternative perspectives (different ways to think about this)
- Recommended shift (new approach to try and why)`
    };
    return bodies[keyword] ?? bodies['@analyze']!;
  }

  // ============================================================
  // Phase 2 Mentorship Features
  // ============================================================

  /**
   * Generate periodic review guidance (Phase 2)
   * Triggered every N turns for strategic check-in
   */
  async generatePeriodicReview(context: {
    turnNumber: number;
    recentHistory: Message[];
    includeStrategicAdvice: boolean;
    helperModelId?: string;
  }): Promise<string> {
    const body = context.includeStrategicAdvice
      ? this.buildStrategicReviewPrompt(context)
      : this.buildSummaryReviewPrompt(context);
    return this.generateGuidance(
      {
        surface: 'periodic-review',
        persona: 'You are an AI coding mentor doing a periodic check-in.',
        task: 'Review recent progress and keep the work on track.',
        outputBudgetTokens: context.includeStrategicAdvice ? 800 : 400,
      },
      body,
      context.helperModelId,
    );
  }

  /**
   * Build strategic review prompt (comprehensive)
   */
  private buildStrategicReviewPrompt(context: {
    turnNumber: number;
    recentHistory: Message[];
  }): string {
    const historyContext = this.formatRecentHistory(context.recentHistory);

    return `Current turn: ${context.turnNumber}
Conversation snapshot (last 5 messages):
${historyContext}

Give a strategic review in plain text with these labeled parts:
- Progress summary (what's been accomplished in recent turns, 2-3 sentences)
- Current trajectory (is the approach effective? any concerns?)
- Strategic recommendations (2 bullets)
- Watch out for (potential issues to monitor)`;
  }

  /**
   * Build summary review prompt (lightweight)
   */
  private buildSummaryReviewPrompt(context: {
    turnNumber: number;
    recentHistory: Message[];
  }): string {
    const historyContext = this.formatRecentHistory(context.recentHistory.slice(-3));

    return `Turn: ${context.turnNumber}
Recent: ${historyContext}

Give a brief progress check in plain text with:
- Summary (what's been done, 1-2 sentences)
- Status (on track / needs adjustment / going well)`;
  }

  /**
   * Generate pattern detection guidance (Phase 2)
   * Triggered when repeated error patterns are detected
   */
  async generatePatternDetectionGuidance(context: {
    errorPattern: string;
    occurrences: number;
    recentHistory: Message[];
    helperModelId?: string;
  }): Promise<string> {
    const historyContext = this.formatRecentHistory(context.recentHistory);
    const body = `A repeated error pattern is blocking progress.

Pattern: ${context.errorPattern}
Occurrences: ${context.occurrences} times

Recent context:
${historyContext}

Give pattern-breaking guidance in plain text with these labeled parts:
- Why this keeps happening (root cause, 2-3 sentences)
- Breaking the pattern (3 concrete steps: a different approach, how to avoid the error, how to verify success)
- Alternative strategy (one completely different approach)`;
    return this.generateGuidance(
      {
        surface: 'pattern-detection',
        persona: 'You are an AI coding mentor helping an agent break out of a repeated failure loop.',
        task: 'Diagnose why the error keeps recurring and give concrete, different next steps.',
        outputBudgetTokens: 600,
      },
      body,
      context.helperModelId,
    );
  }

  /**
   * Generate interleaved thinking assistance (Phase 2)
   * Provides reasoning guidance for non-reasoning models
   */
  async generateInterleavedThinking(context: {
    userMessage: string;
    recentHistory: Message[];
    helperModelId?: string;
  }): Promise<string> {
    const historyContext = this.formatRecentHistory(context.recentHistory);
    const body = `Help think through this problem before acting.

User request: ${context.userMessage}

Recent context:
${historyContext}

Give thinking assistance in plain text with these labeled parts:
- Problem understanding (restate the core challenge, 2 sentences)
- Key considerations (3 important factors)
- Approach (suggested reasoning path)
- First step (concrete action to start with)`;
    return this.generateGuidance(
      {
        surface: 'interleaved-thinking',
        persona: 'You are an AI coding mentor helping a model reason through a problem step by step.',
        task: 'Map the problem and suggest a concrete first step.',
        outputBudgetTokens: 500,
      },
      body,
      context.helperModelId,
    );
  }

  /**
   * Generate interleaved continuation thinking (between tool iterations)
   * Short, subtle inner monologue — not a full structured analysis.
   * Reflects on what just happened and suggests next step.
   */
  async generateInterleavedContinuationThinking(context: {
    userMessage: string;
    toolResults: Array<{ toolName: string; isError: boolean; summary: string }>;
    iterationNumber: number;
    recentHistory: Message[];
    helperModelId?: string;
  }): Promise<string> {
    const toolResultsSummary = context.toolResults
      .map(r => `- ${r.toolName}: ${r.isError ? 'FAILED — ' : ''}${r.summary}`)
      .join('\n');

    const body = `Tool call iteration ${context.iterationNumber} just completed.

Tool results:
${toolResultsSummary}

Original user request: ${context.userMessage}

Write a brief reflection (2-3 sentences max) on what just happened and what to do next. Write naturally, like stream of consciousness — no headers, bullets, or structured formatting.`;
    return this.generateGuidance(
      {
        surface: 'interleaved-continuation',
        persona: 'You are the inner monologue of an AI assistant between tool calls.',
        task: 'Reflect briefly and naturally on the last result and the next move.',
        outputBudgetTokens: 150,
        grounding: false,
      },
      body,
      context.helperModelId,
    );
  }

  /**
   * Generate Active Discovery guidance (Phase 2)
   * Encourages thorough file reading and evidence-based analysis
   * Works for ALL models (reasoning and non-reasoning)
   */
  async generateActiveDiscoveryGuidance(context: {
    userMessage: string;
    recentHistory: Message[];
    filesRead: string[];
    helperModelId?: string;
  }): Promise<string> {
    const historyContext = this.formatRecentHistory(context.recentHistory);
    const filesReadList = context.filesRead.length > 0
      ? context.filesRead.join('\n- ')
      : 'None yet';

    const body = `Core rule: NEVER infer how code works from documentation, imports, or comments alone — ALWAYS verify by reading the actual source.

User request: ${context.userMessage}

Files already read:
- ${filesReadList}

Recent context:
${historyContext}

Give Active Discovery guidance in plain text with these labeled parts:
- What needs investigation (the core question or system)
- Files read so far (are they sufficient?)
- Critical gaps — files that MUST be read (each with why: the import, function call, or type reference that leads there)
- Research plan (specific files to read and what to look for in each)
Anti-patterns to avoid: inferring behavior from docs or file names; citing line numbers in unread files; "this likely calls…" without verifying; using CLAUDE.md/system context as a substitute for reading source. Trace the complete dependency chain; every claim must cite a specific file and line actually read.`;
    return this.generateGuidance(
      {
        surface: 'active-discovery',
        persona: 'You are an AI research-methodology advisor enforcing the Active Discovery methodology.',
        task: 'Identify exactly which source files must be read to answer accurately.',
        outputBudgetTokens: 600,
      },
      body,
      context.helperModelId,
    );
  }
}
