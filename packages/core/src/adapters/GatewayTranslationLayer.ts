/**
 * Gateway Translation Layer
 *
 * Orchestrates bidirectional message and tool format conversion between
 * canonical internal format and provider-specific formats.
 *
 * Phase 1.5: Multi-Provider Architecture
 * Based on: CORTEX_V4_PHASE_1.5_ARCHITECTURE.md
 */

import {
  CanonicalTool,
  CanonicalMessage
} from '../adapters/FormatAdapter.interface.js';
import { ModelConfig } from '../models/ModelConfig.interface.js';
import { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import { ToolNamingHandler } from '../adapters/ToolNamingHandler.js';
import { noteServedModel, formatDriftWarning } from './servedModelDrift.js';
import { translateToolChoice, type WireToolChoice, type NormalizedToolChoice } from '../orchestrator/toolChoiceTranslation.js';
import { isChatRemindersToSystemEnabled, liftRemindersFromCanonical, isResponsesStopReasonEnabled, mapResponsesStopReason, mapHFSpaceStopReason } from '../orchestrator/transportFixes.js';
import { isForcedChoiceFullToolsEnabled } from '../orchestrator/transportCacheFixes.js';
import { ownContentOnly } from '../orchestrator/embedded.js';
import {
  isOpenAIToolsReasoningEnabled,
  isGeminiToolsThinkingEnabled,
  geminiThinkingConfigForEffort,
} from '../orchestrator/transportEffortFixes.js';

/**
 * Decode HTML entities in tool arguments (recursive).
 *
 * Some models (notably XAI grok-4-1-fast) HTML-encode special characters
 * in tool call arguments (e.g. && becomes &amp;&amp;). The streaming paths
 * in APIClient already decode these; this function covers the non-streaming
 * response conversion path.
 */
function decodeHtmlEntities(obj: any): any {
  if (typeof obj === 'string') {
    return obj
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'");
  }
  if (Array.isArray(obj)) {
    return obj.map(item => decodeHtmlEntities(item));
  }
  if (obj !== null && typeof obj === 'object') {
    const decoded: any = {};
    for (const key in obj) {
      if (obj.hasOwnProperty(key)) {
        decoded[key] = decodeHtmlEntities(obj[key]);
      }
    }
    return decoded;
  }
  return obj;
}

/**
 * Request preparation result
 */
export interface PreparedRequest {
  /** Provider-specific messages */
  messages: unknown[];

  /** Provider-specific tools (if applicable) */
  tools?: unknown[];

  /**
   * Forced tool selection for ONE turn (MENTORSHIP_ASK_FOR_ADVICE_SPEC §3/§13-B1),
   * ALREADY translated to the provider wire shape by the gateway ({key, value} —
   * e.g. Chat/xAI `tool_choice:{type:'function',function:{name}}`, google SDK
   * `toolConfig:{functionCallingConfig:...}`). The transport (APIClient) just splats
   * `body[key] = value` — no per-provider logic there. Per-request → NOT part of the
   * cached tool/prefix, so setting it is cache-safe. Unset = provider default (auto).
   */
  toolChoice?: WireToolChoice;

  /** Request headers */
  headers: Record<string, string>;

  /** Request parameters */
  parameters: Record<string, unknown>;

  /** System message (handled separately for some providers) */
  systemMessage?: string;

  /**
   * R231 CORTEX_CHAT_REMINDERS_TO_SYSTEM: `<system-reminder>` blocks lifted out of the user text blocks by the gateway
   * (chat/completions adapter only, flag on); the APIClient chat builder appends them to the system message.
   */
  liftedReminders?: string[];
  /** Closed tool list: user text is the caller's own words; the transport must not move tagged parts of it into the system text. */
  verbatimUserText?: boolean;

  /** Model ID to use */
  modelId: string;

  /** Previous response ID for stateful Responses API chaining (XAI, OpenAI) */
  previousResponseId?: string;

  /**
   * Conversation/session identifier for cache-routing.
   * Used as `x-grok-conv-id` header (Chat Completions / Messages API) and
   * `prompt_cache_key` body field (Responses API).
   */
  conversationId?: string;
}

/**
 * Cache performance metrics
 */
export interface CacheMetrics {
  /** Tokens written to cache (cache creation) */
  cacheCreationTokens: number;

  /** Tokens read from cache (cache hits) */
  cacheReadTokens: number;

  /** Uncached input tokens */
  uncachedInputTokens: number;

  /** Cache hit rate (0.0 to 1.0) */
  cacheHitRate: number;

  /** Estimated cost savings ratio (0.0 to 1.0) */
  costSavingsRatio: number;
}

/**
 * Token usage with optional cache breakdown
 */
export interface TokenUsageMetrics {
  /** Total input tokens (cached + uncached) */
  inputTokens: number;

  /** Generated output tokens */
  outputTokens: number;

  /** Total tokens (input + output) */
  totalTokens: number;

  /** Cache-specific metrics (optional - provider-dependent) */
  cache?: CacheMetrics;

  /**
   * Provider-authoritative billed cost for THIS request, in xAI "ticks"
   * (1 USD = 1e10 ticks). xAI returns `usage.cost_in_usd_ticks` on chat
   * completions, Responses API, and agentic loops — the actual amount
   * billed after caching discounts, inclusive of all token AND server-side
   * tool/reasoning costs (the otherwise-opaque server-side spend). Absent
   * for providers that don't report it.
   */
  costUsdTicks?: number;

  /** `costUsdTicks` converted to dollars (costUsdTicks / 1e10). */
  costUsd?: number;

  /** Number of server-side tool invocations xAI billed for this request. */
  serverSideToolsUsed?: number;
  /** xAI `server_side_tool_usage_details` (web_search_calls, x_search_calls, x_posts_fetched, …) — passed through verbatim when present */
  serverSideToolUsageDetails?: Record<string, number>;

  /**
   * Internal-reasoning tokens billed as output but NOT included in the visible
   * text (xAI docs tools/tool-usage-details: `completion_tokens` = final text
   * ONLY; reasoning is separate — and on the Responses path the reasoning body
   * is an encrypted blob the client cannot tokenize). Read from whichever field
   * the wire provides: `completion_tokens_details.reasoning_tokens` (OpenAI
   * chat), `output_tokens_details.reasoning_tokens` (Responses), or flat
   * `usage.reasoning_tokens`. Absent when the provider doesn't report it.
   * NOTE for cost consumers: when `costUsd` is present it is the authoritative
   * post-discount billed amount — prefer it over any token-math estimate.
   */
  reasoningTokens?: number;
}

/**
 * Response conversion result
 */
export interface ConvertedResponse {
  /** Canonical messages */
  messages: CanonicalMessage[];

  /** Token usage information with cache metrics */
  usage?: TokenUsageMetrics;

  /** Stop reason */
  stopReason?: string;

  /** Raw provider response (for debugging) */
  rawResponse?: unknown;

  /**
   * Served-model drift (2026-08-01): the provider's response `model` field
   * when it differs from the requested wire id (backend aliasing, e.g. xAI
   * serving grok-4-1-fast-* requests with grok-4.3). Informational only —
   * budgets are never auto-adjusted from this. Absent when no drift or when
   * the response carries no model field.
   */
  servedModel?: string;
  servedModelDrift?: boolean;
}

/**
 * Session Context
 *
 * Required for timeline tracking in canonical messages
 */
export interface SessionContext {
  /** Session ID */
  sessionId: string;

  /** Conversation ID (for branching) */
  conversationId: string;

  /** Current turn number */
  turnNumber: number;
}

/**
 * Gateway Translation Layer
 *
 * Central orchestrator for format conversion between canonical and provider formats.
 */
// ---------------------------------------------------------------------------------------------------------
// Reasoning-effort vocabulary translation (gateway-owned: every transport + helper calls this)
// ---------------------------------------------------------------------------------------------------------

/**
 * OpenAI reasoning.effort / reasoning_effort vocabularies differ per model, and our levers speak the DeepSeek ladder
 * (low | high | max) plus medium/xhigh/none. Sending a value a model does not accept is a 400 ("Unsupported value:
 * 'max' is not supported with the 'gpt-5.4-nano' model"). Accepted sets — live-probed on /v1/responses 2026-10-03
 * where marked, otherwise from the card's cited docs. Unknown OpenAI models fall back to the conservative common set.
 */
const OPENAI_EFFORT_LADDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const OPENAI_EFFORT_LEVELS: Array<[RegExp, string[]]> = [
  [/^gpt-6\.1-sol/i, ['low', 'medium', 'high', 'xhigh', 'max']],              // live 2026-10-03: none + minimal rejected
  [/^gpt-6-astra/i, ['low', 'medium', 'high', 'xhigh', 'max']],                // docs (premium: only low probed)
  [/^gpt-6/i, ['none', 'low', 'medium', 'high', 'xhigh', 'max']],              // live 2026-10-03: luna + sol, minimal rejected
  [/^gpt-5\.4-nano/i, ['none', 'low', 'medium', 'high', 'xhigh']],            // live 2026-10-03: minimal + max rejected
  [/^gpt-5\.6-luna/i, ['none', 'low', 'medium', 'high', 'xhigh', 'max']],     // live 2026-10-03: minimal rejected, max ok
  [/^gpt-5\.6/i, ['none', 'low', 'medium', 'high', 'xhigh', 'max']],          // sol / terra / 5.6 docs
  [/^gpt-5\.5-pro/i, ['medium', 'high', 'xhigh']],                             // docs: no none/low
  [/^gpt-5\.3-codex/i, ['low', 'medium', 'high', 'xhigh']],                    // docs
];
const OPENAI_DEFAULT_EFFORT_LEVELS = ['low', 'medium', 'high'];

/**
 * The effort value to put on the wire for an OpenAI reasoning model: the requested level if the model accepts it,
 * otherwise the highest accepted level BELOW it (max → xhigh on nano), otherwise the model's lowest accepted level.
 * Unknown / empty input → undefined (send nothing; provider default applies).
 */
function openaiReasoningEffort(modelId: string, reasoningEffort: unknown): string | undefined {
  const e = String(reasoningEffort ?? '').trim().toLowerCase();
  const rank = (OPENAI_EFFORT_LADDER as readonly string[]).indexOf(e);
  if (rank < 0) return undefined;
  const id = String(modelId ?? '').trim();
  const levels = OPENAI_EFFORT_LEVELS.find(([re]) => re.test(id))?.[1] ?? OPENAI_DEFAULT_EFFORT_LEVELS;
  if (levels.includes(e)) return e;
  for (let i = rank - 1; i >= 0; i--) {
    const lvl = OPENAI_EFFORT_LADDER[i] as string;
    if (levels.includes(lvl)) return lvl;
  }
  return levels[0];
}

/**
 * GATEWAY-OWNED effort translation (operator 2026-10-03: "the gateway translator in the library should handle
 * conversions"). Our levers speak one vocabulary (DeepSeek ladder low|high|max + medium/xhigh/none); each provider/model
 * accepts its own. Every request builder and helper adapter sends `translateReasoningEffort(model, effort)`, never the
 * raw lever value. OpenAI: per-model accepted set (above). Other providers: unchanged (their builders already gate).
 * Returns undefined for an unknown/empty OpenAI value (send nothing → provider default).
 */
export function translateReasoningEffort(
  modelConfig: { id: string; provider?: string; modelId?: string },
  reasoningEffort: unknown,
): string | undefined {
  if (reasoningEffort === undefined || reasoningEffort === null || reasoningEffort === '') return undefined;
  if (modelConfig.provider === 'openai') return openaiReasoningEffort(modelConfig.modelId || modelConfig.id, reasoningEffort);
  return String(reasoningEffort);
}

export class GatewayTranslationLayer {
  private adapterRegistry: AdapterRegistry;
  private toolNamingHandler: ToolNamingHandler;

  constructor(adapterRegistry?: AdapterRegistry, toolNamingHandler?: ToolNamingHandler) {
    this.adapterRegistry = adapterRegistry || new AdapterRegistry();
    this.toolNamingHandler = toolNamingHandler || new ToolNamingHandler();
  }

  /**
   * Prepare request for provider API
   *
   * Converts canonical messages and tools to provider-specific format,
   * adds headers, authentication, and parameters.
   *
   * @param messages - Canonical messages
   * @param tools - Canonical tools (optional)
   * @param modelConfig - Model configuration
   * @param options - Additional options
   * @returns Prepared request ready for API call
   */
  prepareRequest(
    messages: CanonicalMessage[],
    tools: CanonicalTool[] | undefined,
    modelConfig: ModelConfig,
    options?: {
      temperature?: number;
      maxTokens?: number;
      topP?: number;
      topK?: number;
      stream?: boolean;
      disableThinking?: boolean; // Phase 2.8: Disable thinking for continuation requests
      reasoningEffort?: 'none' | 'low' | 'medium' | 'high'; // GPT-5.1 reasoning level
      /**
       * R28: byte-stable static system prompt. When set, used as the system
       * field instead of scanning for role:'system' messages — so the prompt
       * lives in the provider `system` field (cacheable prefix) rather than
       * riding the moving latest-user-message slot.
       */
      staticSystemPrompt?: string;
      /**
       * R28b: session/conversation id → `x-grok-conv-id` header. xAI's
       * prompt-cache prefix lives on a specific backend instance; consistent
       * routing via this id is required for cache hits even when the prefix
       * is byte-stable. Without it the header is never sent and every request
       * may hit a cold instance.
       */
      conversationId?: string;
      /**
       * AskForAdvice v2 (MENTORSHIP_ASK_FOR_ADVICE_SPEC §12.D.3 / §13-B1): forced
       * tool_choice for a single turn. Pass the CANONICAL, NORMALIZED choice (e.g.
       * {type:'tool', name:'AskForAdvice'}). The gateway does BOTH translations here —
       * naming (canonical→wire via ToolNamingHandler) AND schema shape (via
       * translateToolChoice) — so PreparedRequest carries the fully provider-shaped
       * result and the transport just splats it. Body-level → cache-safe.
       */
      toolChoice?: NormalizedToolChoice;
    }
  ): PreparedRequest {
    // Forced tool_choice capability gate (2026-10-03): a card declaring tools.supportsToolChoice === false
    // (Claude Opus 5.5 / Sonnet 5.5 / Fable 5.1 — forced `any`/`tool` returns 400) never receives a forced
    // choice: drop it here, before it narrows the tools array or reaches the wire. 'auto' passes. Cards
    // without the declaration are unaffected.
    if (
      modelConfig.tools.supportsToolChoice === false &&
      options?.toolChoice &&
      options.toolChoice.type !== 'auto'
    ) {
      options = { ...options, toolChoice: undefined };
    }

    // Embedded use (both unset by default): the closed tool list is applied to EVERY request built here; the stateless mark tells the
    // Responses adapter to replay kept items instead of inventing them.
    // A closed list also sends only the conversation's own content (ownContentOnly) under the closed system text.
    if (this.closedTools && tools) tools = tools.filter((t) => this.closedTools!.allows(t.name));
    if (this.closedTools) messages = ownContentOnly(messages, this.closedTools.allows);
    modelConfig = this.markStateless(modelConfig);

    // Get appropriate adapter
    const adapter = this.adapterRegistry.getAdapterForModel(modelConfig);

    // Extract system message (handled separately for some providers).
    // R28: prefer the explicit byte-stable static prompt when provided.
    const systemMessage = this.closedTools ? this.closedSystemText?.() : options?.staticSystemPrompt ?? this.extractSystemMessage(messages);
    const nonSystemMessages = messages.filter(msg => msg.role !== 'system');

    // R231 (DARK, CORTEX_CHAT_REMINDERS_TO_SYSTEM): chat/completions mirror of the Responses-OFF reminder delivery —
    // lift the <system-reminder> blocks out of the user text blocks BEFORE the adapter strips their tags, and carry
    // them on the PreparedRequest for the APIClient chat builder to append to the system message. Scoped to the
    // chat/completions adapter; every other transport (Messages, Responses, Gemini) is untouched.
    let liftedReminders: string[] | undefined;
    let messagesForAdapter = nonSystemMessages;
    if (adapter.name === 'ChatCompletionsAPIAdapter' && isChatRemindersToSystemEnabled()) {
      const lifted = liftRemindersFromCanonical(nonSystemMessages);
      messagesForAdapter = lifted.messages;
      if (lifted.lifted.length > 0) liftedReminders = lifted.lifted;
    }

    // Convert messages to provider format
    const providerMessages = adapter.toProviderMessages(messagesForAdapter, modelConfig);

    // Convert tools to provider format (if provided)
    let providerTools: unknown[] | undefined;
    if (tools && tools.length > 0 && modelConfig.tools.supported) {
      // §13-B1: a FORCED named tool_choice must ship ONLY that tool in the tools array. With the full
      // catalog present, providers (DeepSeek observed 2026-08-29) IGNORE the named choice and call
      // another available tool. Restrict to the forced tool (canonical name, pre-naming-conversion).
      const forcedName =
        options?.toolChoice?.type === 'tool' ? options.toolChoice.name : undefined;
      // R225 (DARK, CORTEX_FORCED_CHOICE_FULL_TOOLS): keep the full array (cache-stable tools prefix) and let
      // the provider's named tool_choice force the call. ⚠ DeepSeek ignored the choice with the full catalog.
      const effectiveTools = forcedName && !isForcedChoiceFullToolsEnabled() ? tools.filter((t) => t.name === forcedName) : tools;
      // Apply naming convention BEFORE passing to adapter
      // This is the key architectural change - gateway handles naming
      const toolsWithCorrectNaming = this.toolNamingHandler.applyNamingConvention(
        effectiveTools,
        modelConfig.tools.namingConvention
      );

      // Dedupe by post-naming name. Two canonical tools with different cases
      // (e.g. PascalCase `SearchTools` from BaseToolRegistry and camelCase
      // `searchTools` from an MCP server) collapse to the same `search_tools`
      // after snake_case conversion and would be rejected by Anthropic/XAI as
      // a duplicate function definition. First registration wins.
      const seen = new Set<string>();
      const dedupedTools = toolsWithCorrectNaming.filter((t) => {
        if (seen.has(t.name)) return false;
        seen.add(t.name);
        return true;
      });

      // Adapter now receives tools with correct naming and only handles API format
      providerTools = adapter.toProviderTools(dedupedTools, modelConfig);
    }

    // Prepare headers
    const headers = this.prepareHeaders(modelConfig);

    // Prepare parameters
    const parameters = this.prepareParameters(modelConfig, options);

    // Phase 2.8: Use provider-specific model ID if available
    // Priority: modelId (explicit API ID) > openRouterModelId > id (registry ID)
    // This allows model cards to have different registry IDs (e.g., "gpt-5.1-reasoning")
    // while sending the correct API model ID (e.g., "gpt-5.1")
    const modelIdToSend = (modelConfig as any).modelId || (modelConfig as any).openRouterModelId || modelConfig.id;

    // AskForAdvice v2 (§13-B1): the gateway does BOTH translations for a forced
    // tool_choice — naming (canonical→wire) AND provider schema shape — so the
    // transport carries a ready-to-splat {key, value}. A forced `tool` choice is only
    // meaningful when tools are actually sent.
    let wireToolChoice: WireToolChoice | undefined;
    if (options?.toolChoice && providerTools && providerTools.length > 0) {
      const tc = options.toolChoice;
      const named: NormalizedToolChoice =
        tc.type === 'tool' && tc.name
          ? { type: 'tool', name: this.toolNamingHandler.convertName(tc.name, modelConfig.tools.namingConvention) }
          : { type: tc.type };
      wireToolChoice = translateToolChoice(named, modelConfig.api.pattern);
    }

    return {
      messages: providerMessages,
      tools: providerTools,
      headers,
      parameters,
      systemMessage,
      ...(liftedReminders ? { liftedReminders } : {}),
      ...(this.closedTools ? { verbatimUserText: true } : {}),
      modelId: modelIdToSend,
      conversationId: options?.conversationId, // R28b: enables x-grok-conv-id sticky routing
      toolChoice: wireToolChoice
    };
  }

  private closedTools: { allows(name: string): boolean } | null = null;
  private responsesStateless = false;
  private closedSystemText: (() => string) | null = null;

  /** The system text of a closed conversation: it replaces whatever a caller of prepareRequest passed. */
  setClosedSystemText(text: () => string): void {
    this.closedSystemText = text;
  }

  /** Set once by the factory; both are off unless embedded use asks for them. */
  setEmbeddedMode(mode: { closedTools: { allows(name: string): boolean } | null; responsesStateless: boolean }): void {
    this.closedTools = mode.closedTools;
    this.responsesStateless = mode.responsesStateless;
  }

  private markStateless(modelConfig: ModelConfig): ModelConfig {
    if (!this.responsesStateless || modelConfig.provider !== 'openai' || modelConfig.api.pattern !== 'responses') return modelConfig;
    return { ...modelConfig, responsesStateless: true } as ModelConfig;
  }

  /**
   * Prepare tools with PTC support.
   * Essential tools sent normally, standard tools get defer_loading: true,
   * PTC system tools (code_execution, tool_search) appended.
   *
   * @param tools - Canonical tools
   * @param modelConfig - Model configuration
   * @returns Array of provider-formatted tools with PTC system tools
   */
  prepareToolsWithPTC(
    tools: CanonicalTool[],
    modelConfig: ModelConfig,
  ): unknown[] {
    const adapter = this.adapterRegistry.getAdapterForModel(modelConfig);
    const toolsWithCorrectNaming = this.toolNamingHandler.applyNamingConvention(
      tools,
      modelConfig.tools.namingConvention,
    );

    // Dedupe by post-naming name (see prepareRequest for rationale).
    const seen = new Set<string>();
    const dedupedTools = toolsWithCorrectNaming.filter((t) => {
      if (seen.has(t.name)) return false;
      seen.add(t.name);
      return true;
    });

    // Convert to provider format
    const providerTools = adapter.toProviderTools(dedupedTools, modelConfig);

    // Apply defer_loading to non-essential tools
    const ptcTools = (providerTools as any[]).map((tool: any) => {
      // Find the canonical tool to check discoveryTier
      const canonicalName = tool.name;
      const canonical = tools.find(
        (t) => t.name === canonicalName || this.toolNamingHandler.applyNamingConvention([t], modelConfig.tools.namingConvention)[0]?.name === canonicalName,
      );
      const isEssential = canonical?.discoveryTier === 'essential';

      if (!isEssential) {
        return { ...tool, defer_loading: true };
      }
      return tool;
    });

    // Append PTC system tools
    ptcTools.push({ type: 'code_execution_20260120' });
    ptcTools.push({ type: 'tool_search_tool_bm25_20251119' });

    return ptcTools;
  }

  /**
   * Convert provider response to canonical format
   *
   * @param providerResponse - Raw provider response
   * @param modelConfig - Model configuration
   * @param sessionContext - Session context for timeline tracking
   * @returns Converted canonical messages with metadata
   */
  convertResponse(
    providerResponse: unknown,
    modelConfig: ModelConfig,
    sessionContext: SessionContext
  ): ConvertedResponse {
    // Get appropriate adapter
    const adapter = this.adapterRegistry.getAdapterForModel(modelConfig);

    modelConfig = this.markStateless(modelConfig);

    // Extract messages from provider response
    const providerMessages = this.extractMessagesFromResponse(providerResponse, modelConfig);

    // Convert to canonical format
    const canonicalMessages = adapter.fromProviderMessages(
      providerMessages,
      modelConfig,
      sessionContext
    );

    // Post-process tool_use blocks:
    // 1. Decode HTML entities in tool arguments (fixes grok-4-1-fast && → &amp;&amp; bug)
    // 2. Apply reverse naming conversion back to PascalCase
    for (const message of canonicalMessages) {
      for (const block of message.content) {
        if (block.type === 'tool_use' && block.toolUse) {
          // Decode HTML entities in tool input
          if (block.toolUse.input) {
            block.toolUse.input = decodeHtmlEntities(block.toolUse.input);
          }

          // Convert tool name back to PascalCase for executor lookup
          if (modelConfig.tools.supported && modelConfig.tools.namingConvention !== 'PascalCase') {
            const convertedToolUse = this.toolNamingHandler.applyNamingToToolUse(
              block.toolUse,
              'PascalCase'
            );
            block.toolUse = convertedToolUse;
          }
        }
      }
    }

    // Extract usage information
    const usage = this.extractUsage(providerResponse, modelConfig);

    // Extract stop reason
    const stopReason = this.extractStopReason(providerResponse, modelConfig);

    // Served-model drift check (2026-08-01): compare the wire id we sent
    // (same priority chain as prepareRequest: modelId > openRouterModelId >
    // id) against the response `model` field. Discovered live on xAI: slugs
    // are silently served by different backends (grok-4-1-fast-* -> grok-4.3,
    // grok-code-fast-1 -> grok-build-0.1), so card limits may not match the
    // serving backend. Warn ONCE per (requested, served) pair per process;
    // surface additively; NEVER auto-adjust budgets from this signal.
    const requestedWireId = (modelConfig as any).modelId || (modelConfig as any).openRouterModelId || modelConfig.id;
    const servedModelId = (providerResponse as any)?.model;
    let servedModel: string | undefined;
    let servedModelDrift: boolean | undefined;
    if (typeof servedModelId === 'string' && typeof requestedWireId === 'string') {
      const sighting = noteServedModel(requestedWireId, servedModelId);
      if (sighting.drift) {
        servedModel = servedModelId;
        servedModelDrift = true;
        if (sighting.firstSighting) {
          console.warn(formatDriftWarning(requestedWireId, servedModelId));
        }
      }
    }

    return {
      messages: canonicalMessages,
      usage,
      stopReason,
      rawResponse: providerResponse,
      ...(servedModelDrift ? { servedModel, servedModelDrift } : {})
    };
  }

  /**
   * Validate request before sending
   *
   * @param messages - Canonical messages
   * @param tools - Canonical tools
   * @param modelConfig - Model configuration
   * @returns Validation result
   */
  validateRequest(
    messages: CanonicalMessage[],
    tools: CanonicalTool[] | undefined,
    modelConfig: ModelConfig
  ): {
    valid: boolean;
    errors?: string[];
    warnings?: string[];
  } {
    const errors: string[] = [];
    const warnings: string[] = [];
    const adapter = this.adapterRegistry.getAdapterForModel(modelConfig);

    // Validate messages
    if (!messages || messages.length === 0) {
      errors.push('At least one message is required');
    }

    // Validate tools if provided
    if (tools && tools.length > 0) {
      if (!modelConfig.tools.supported) {
        errors.push(`Model ${modelConfig.id} does not support tools`);
      }

      // Check tool count limit
      const maxTools = adapter.getMaxTools(modelConfig);
      if (tools.length > maxTools) {
        errors.push(`Too many tools: ${tools.length} (max: ${maxTools})`);
      }

      // Validate naming convention at gateway level (NEW)
      const namingValidation = this.toolNamingHandler.validateNaming(
        tools,
        modelConfig.tools.namingConvention
      );
      if (!namingValidation.valid && namingValidation.errors) {
        warnings.push(...namingValidation.errors);
        warnings.push(`Tools will be automatically converted to ${modelConfig.tools.namingConvention}`);
      }

      // Apply naming convention before adapter validation
      const toolsWithCorrectNaming = this.toolNamingHandler.applyNamingConvention(
        tools,
        modelConfig.tools.namingConvention
      );

      // Validate each tool (adapter validates API format, not naming)
      for (const tool of toolsWithCorrectNaming) {
        const validation = adapter.validateTool(tool, modelConfig);
        if (!validation.valid && validation.errors) {
          errors.push(...validation.errors);
        }
      }

      // Check parallel tool calls support
      if (!adapter.supportsParallelToolCalls(modelConfig)) {
        warnings.push('This model does not support parallel tool calls');
      }
    }

    // Validate context window
    const totalTokens = this.estimateTokenCount(messages, tools);
    const contextWindow = modelConfig.limits.contextWindow;
    if (totalTokens > contextWindow) {
      errors.push(
        `Estimated tokens (${totalTokens}) exceed context window (${contextWindow})`
      );
    }

    return {
      valid: errors.length === 0,
      errors: errors.length > 0 ? errors : undefined,
      warnings: warnings.length > 0 ? warnings : undefined
    };
  }

  // ============================================
  // PRIVATE HELPER METHODS
  // ============================================

  /**
   * Extract system message from messages
   */
  private extractSystemMessage(messages: CanonicalMessage[]): string | undefined {
    const systemMessages = messages.filter(msg => msg.role === 'system');
    if (systemMessages.length === 0) {
      return undefined;
    }

    // Combine all system messages
    return systemMessages
      .map(msg =>
        msg.content
          .filter(block => block.type === 'text')
          .map(block => block.text || '')
          .join('\n')
      )
      .join('\n\n');
  }

  /**
   * Prepare HTTP headers for provider API
   */
  private prepareHeaders(modelConfig: ModelConfig): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };

    // Add authentication header. Local / self-hosted OpenAI-compatible servers
    // (LM Studio, llama-server, vLLM, proxies) commonly need no auth, so a missing
    // key is only fatal for remote providers.
    const apiKey = process.env[modelConfig.api.apiKeyEnvVar];
    if (apiKey) {
      const authPrefix = modelConfig.api.authPrefix || 'Bearer';
      headers[modelConfig.api.authHeader] = `${authPrefix} ${apiKey}`;
    } else if (modelConfig.provider !== 'local') {
      throw new Error(
        `API key not found in environment variable: ${modelConfig.api.apiKeyEnvVar}`
      );
    }

    // Add version header if specified
    if (modelConfig.api.versionHeader) {
      headers[modelConfig.api.versionHeader.name] = modelConfig.api.versionHeader.value;
    }

    return headers;
  }

  /**
   * Prepare request parameters based on model config
   */
  private prepareParameters(
    modelConfig: ModelConfig,
    options?: {
      temperature?: number;
      maxTokens?: number;
      topP?: number;
      topK?: number;
      stream?: boolean;
      disableThinking?: boolean; // Phase 2.8: Disable thinking for continuation requests
      reasoningEffort?: 'none' | 'low' | 'medium' | 'high'; // GPT-5.1 reasoning level
    }
  ): Record<string, unknown> {
    const params: Record<string, unknown> = {};

    // Add model ID
    params.model = modelConfig.id;

    // Add temperature. Per-request value wins; otherwise fall back to the
    // model card's parameters.temperature.default. When BOTH are undefined no
    // temperature is sent and the provider applies its own default — cards
    // opt in to a fixed temperature by setting parameters.temperature.default.
    const effectiveTemperature =
      options?.temperature ?? modelConfig.parameters.temperature.default;
    if (effectiveTemperature !== undefined && modelConfig.parameters.temperature.supported) {
      const paramName = modelConfig.parameters.temperature.paramName;
      const value = Math.max(
        modelConfig.parameters.temperature.min ?? 0,
        Math.min(modelConfig.parameters.temperature.max ?? 2, effectiveTemperature)
      );

      if (modelConfig.parameters.temperature.path) {
        // Nested parameter (e.g., Gemini's generationConfig.temperature)
        this.setNestedParam(params, modelConfig.parameters.temperature.path, value);
      } else {
        params[paramName] = value;
      }
    }

    // Add max tokens
    // Default to model's output limit if not specified, to prevent premature cutoffs
    if (modelConfig.parameters.maxTokens.supported) {
      const paramName = modelConfig.parameters.maxTokens.paramName;
      const requestedTokens = options?.maxTokens ?? modelConfig.limits.outputTokens;
      const value = Math.min(modelConfig.limits.outputTokens, requestedTokens);

      if (modelConfig.parameters.maxTokens.path) {
        this.setNestedParam(params, modelConfig.parameters.maxTokens.path, value);
      } else {
        params[paramName] = value;
      }
    }

    // Add top_p — fall through to the card default (symmetric with temperature
    // above); previously top_p was sent ONLY when a request passed it explicitly,
    // so the card's parameters.topP.default was dead code.
    const effectiveTopP = options?.topP ?? modelConfig.parameters.topP?.default;
    if (effectiveTopP !== undefined && modelConfig.parameters.topP?.supported) {
      const paramName = modelConfig.parameters.topP.paramName;
      const value = Math.max(0, Math.min(1, effectiveTopP));

      if (modelConfig.parameters.topP.path) {
        this.setNestedParam(params, modelConfig.parameters.topP.path, value);
      } else {
        params[paramName] = value;
      }
    }

    // Add top_k
    if (options?.topK !== undefined && modelConfig.parameters.topK?.supported) {
      const paramName = modelConfig.parameters.topK.paramName;

      if (modelConfig.parameters.topK.path) {
        this.setNestedParam(params, modelConfig.parameters.topK.path, options.topK);
      } else {
        params[paramName] = options.topK;
      }
    }

    // Add streaming
    if (options?.stream !== undefined && modelConfig.streaming.supported) {
      params.stream = options.stream;
    }

    // Phase 2.8: Pass through disableThinking flag for continuation requests
    // IMPORTANT: Only pass disableThinking to models that support it as an API parameter
    // Anthropic, XAI, and other /messages API providers support this
    // Gemini does NOT - thinking is handled via streaming chunks (part.thought flag)
    if (options?.disableThinking !== undefined) {
      // Exclude only Google's generateContent API (doesn't support this parameter)
      if (modelConfig.api.pattern !== 'generateContent') {
        params.disableThinking = options.disableThinking;
      }
      // For Gemini (generateContent API), thinking is handled at the chunk level via part.thought
      // Don't pass disableThinking to Gemini's API - it will reject it
    }

    // Extended reasoning effort (Tab toggle)
    // Passed through for models with toggleable reasoning:
    //   - Anthropic Claude: controls budget_tokens in thinking parameter
    //   - OpenAI GPT-5: maps to reasoning_effort API parameter
    // NOT passed for native thinkers with no API control (XAI grok — toggleable: false)
    if (options?.reasoningEffort !== undefined
        && modelConfig.reasoning?.supported
        && modelConfig.reasoning?.toggleable) {
      params.reasoningEffort = options.reasoningEffort;
    } else if (options?.reasoningEffort !== undefined
        && modelConfig.reasoning?.supported
        && modelConfig.provider === 'openai'
        && isOpenAIToolsReasoningEnabled()) {
      // DARK (CORTEX_OPENAI_TOOLS_REASONING): OpenAI reasoning cards never declare `toggleable`, so the
      // request/action effort was withheld and only the builder default ('medium' / card) applied. Forward it
      // (chat/completions → reasoning_effort, Responses → reasoning.effort). The value is converted to the model's own
      // vocabulary (DeepSeek-ladder `max` → `xhigh` on gpt-5.4-nano, etc.) — an unaccepted value is a 400.
      params.reasoningEffort = translateReasoningEffort(modelConfig as any, options.reasoningEffort) ?? options.reasoningEffort;
    } else if (options?.reasoningEffort !== undefined
        && modelConfig.reasoning?.supported
        && modelConfig.provider === 'xai'
        && modelConfig.api.pattern === 'chat/completions') {
      // xAI chat/completions (third xAI transport, DARK — only an xAI card pinned/moded to 'chat' reaches this): grok cards
      // declare toggleable:false (correct for /v1/messages, which stays untouched), but the chat route takes
      // `reasoning_effort` — forward the request/action effort; the builder's per-card capability gate
      // (xaiChatReasoningEffort) decides whether it is actually sent (never for grok-build-0.1).
      params.reasoningEffort = options.reasoningEffort;
    }

    // Gemini tunable thinking (thinking_level, Gemini 3.6+/3.7): translate the
    // card's reasoning.defaultEffort ('low'|'medium'|'high', set via
    // createGeminiModelConfig({ thinkingLevel })) to the API's
    // generationConfig.thinkingConfig.thinkingLevel. Card-level opt-in ONLY —
    // cards without defaultEffort send no thinkingConfig and ride the API
    // default (gemini-3.6/3.7-flash: medium), so shipped behavior is unchanged.
    // Gated on the generateContent pattern so xai/openai cards (which also use
    // defaultEffort, consumed by the Responses path) are untouched.
    if (modelConfig.api.pattern === 'generateContent'
        && modelConfig.reasoning?.supported
        && modelConfig.reasoning.defaultEffort) {
      this.setNestedParam(params, 'generationConfig.thinkingConfig.thinkingLevel', modelConfig.reasoning.defaultEffort);
    }

    // DARK (CORTEX_GEMINI_TOOLS_THINKING): map the request/action effort to generationConfig.thinkingConfig on BOTH
    // Gemini patterns (REST generateContent + @google/genai SDK, which merges generationConfig into its config),
    // with or without tools: thinkingLevel on Gemini 3.x, thinkingBudget on 2.5 and older. Replaces (never merges
    // with) a card-level thinkingLevel — the request effort wins, and level + budget together is a 400.
    if ((modelConfig.api.pattern === 'generateContent' || modelConfig.api.pattern === 'google-sdk')
        && modelConfig.reasoning?.supported
        && options?.reasoningEffort !== undefined
        && options?.disableThinking !== true
        && isGeminiToolsThinkingEnabled()) {
      const thinkingConfig = geminiThinkingConfigForEffort(
        (modelConfig as any).modelId || modelConfig.id,
        options.reasoningEffort,
      );
      if (thinkingConfig) this.setNestedParam(params, 'generationConfig.thinkingConfig', thinkingConfig);
    }

    // Enable parallel tool calls for ChatCompletions API models that support tools
    // This allows models to output multiple tool_use blocks in a single response
    // OpenAI docs: https://platform.openai.com/docs/guides/function-calling/parallel-function-calling
    // 🔴 §13-B1 (root cause 2026-08-29): a FORCED tool_choice + parallel_tool_calls makes DeepSeek
    // IGNORE the forced choice and echo the LAST history tool_call (bisected against the live wire).
    // A forced single-tool choice is inherently non-parallel — disable it when forcing.
    if (modelConfig.api.pattern === 'chat/completions' && modelConfig.tools.supported) {
      const forcing = (options as { toolChoice?: { type?: string } } | undefined)?.toolChoice?.type === 'tool';
      params.parallel_tool_calls = !forcing;
    }

    return params;
  }

  /**
   * Set nested parameter using dot notation path
   */
  private setNestedParam(params: Record<string, unknown>, path: string, value: unknown): void {
    const parts = path.split('.');
    let current: any = params;

    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!part) continue; // Skip undefined parts
      if (!current[part]) {
        current[part] = {};
      }
      current = current[part];
    }

    const lastPart = parts[parts.length - 1];
    if (lastPart) {
      current[lastPart] = value;
    }
  }

  /**
   * Extract messages from provider response
   */
  private extractMessagesFromResponse(
    response: unknown,
    modelConfig: ModelConfig
  ): unknown[] {
    const resp = response as any;

    // Handle different response formats
    if (modelConfig.api.pattern === 'messages') {
      // Anthropic/XAI: { content: [...] }
      return resp.content ? [{ role: 'assistant', content: resp.content }] : [];
    } else if (modelConfig.api.pattern === 'chat/completions' || modelConfig.api.pattern === 'hf-space') {
      // OpenAI shape: { choices: [{ message: {...} }] }. hf-space returns the same
      // shape (sendHFSpaceAPI normalizes the Gradio output into an OpenAI completion).
      return resp && Array.isArray(resp.choices) ? resp.choices.map((c: any) => c.message) : []; // R152: null-safe
    } else if (modelConfig.api.pattern === 'responses') {
      // OpenAI/XAI Responses API: { output: [...] }
      // Return the full response as a single-item array so ResponsesAPIAdapter can handle it
      return [resp];
    } else if (modelConfig.api.pattern === 'generateContent' || modelConfig.api.pattern === 'google-sdk') {
      // Gemini REST API or Google GenAI SDK: { candidates: [{ content: {...} }] }
      // Both use the same structure with candidates array
      return resp.candidates ? resp.candidates.map((c: any) => c.content) : [];
    } else if (modelConfig.api.pattern === 'google-genai') {
      // Google GenAI (@google/genai): { text: string }
      // Used by FREE Gemma models
      return resp.text ? [{ role: 'assistant', content: resp.text }] : [];
    }

    return [];
  }

  /**
   * Extract token usage from provider response with cache metrics
   */
  private extractUsage(response: unknown, modelConfig: ModelConfig): TokenUsageMetrics | undefined {
    const resp = response as any;

    if (!resp.usage && !resp.usageMetadata) {
      return undefined;
    }

    const provider = modelConfig.provider.toLowerCase();
    const apiPattern = modelConfig.api.pattern;

    // Extract base metrics
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;

    // Extract cache metrics (provider-specific)
    let cacheMetrics: CacheMetrics | undefined;

    if (apiPattern === 'messages' && (provider === 'anthropic' || provider === 'xai')) {
      // Anthropic Messages API OR XAI Messages API (Anthropic-compatible).
      // The three input fields are MUTUALLY EXCLUSIVE (partitioned by cache
      // breakpoint): `input_tokens` is ONLY the post-breakpoint, non-cached
      // remainder — NOT the grand total. True total input =
      // input_tokens + cache_creation_input_tokens + cache_read_input_tokens.
      // (Other providers' prompt_tokens/promptTokenCount DO include cached
      // tokens — only this branch needs the recombination.)
      const cacheCreation = resp.usage.cache_creation_input_tokens || 0;
      const cacheRead = resp.usage.cache_read_input_tokens || 0;
      const postBreakpointInput = resp.usage.input_tokens || 0;
      inputTokens = postBreakpointInput + cacheCreation + cacheRead;
      outputTokens = resp.usage.output_tokens || 0;
      totalTokens = inputTokens + outputTokens;

      if (cacheCreation > 0 || cacheRead > 0) {
        // input_tokens already IS the uncached remainder — do not subtract.
        const uncached = postBreakpointInput;
        const hitRate = inputTokens > 0 ? cacheRead / inputTokens : 0;

        // Provider-specific discount rates
        let discountRate: number;
        if (provider === 'anthropic') {
          // Anthropic: cache writes = 25% markup, cache reads = 90% discount — unless the card publishes its
          // own read rate (Opus 5.5 0.05x, Fable 5.1 0.025x), which wins.
          const cachedPM = modelConfig.cost?.cachedInputPerMillion;
          const inputPM = modelConfig.cost?.inputPerMillion;
          discountRate =
            typeof cachedPM === 'number' && typeof inputPM === 'number' && inputPM > 0
              ? Math.max(0, Math.min(1, 1 - cachedPM / inputPM))
              : 0.9;
        } else {
          // XAI: cache reads = 75% discount (no cache creation - always automatic)
          discountRate = 0.75;
        }

        const costSavings = (cacheRead * discountRate) / inputTokens;

        cacheMetrics = {
          cacheCreationTokens: cacheCreation,
          cacheReadTokens: cacheRead,
          uncachedInputTokens: Math.max(0, uncached),
          cacheHitRate: hitRate,
          costSavingsRatio: costSavings
        };
      }
    } else if (apiPattern === 'chat/completions' && provider === 'openai') {
      // OpenAI Chat Completions API
      inputTokens = resp.usage.prompt_tokens || 0;
      outputTokens = resp.usage.completion_tokens || 0;
      totalTokens = resp.usage.total_tokens || (inputTokens + outputTokens);

      // Extract OpenAI cache fields
      const cachedTokens = resp.usage.prompt_tokens_details?.cached_tokens || 0;

      if (cachedTokens > 0) {
        const uncached = inputTokens - cachedTokens;
        const hitRate = inputTokens > 0 ? cachedTokens / inputTokens : 0;

        // OpenAI pricing: cached tokens = 50% discount
        const costSavings = (cachedTokens * 0.5) / inputTokens;

        cacheMetrics = {
          cacheCreationTokens: 0, // OpenAI doesn't report cache creation separately
          cacheReadTokens: cachedTokens,
          uncachedInputTokens: Math.max(0, uncached),
          cacheHitRate: hitRate,
          costSavingsRatio: costSavings
        };
      }
    } else if (apiPattern === 'chat/completions' && provider === 'deepseek') {
      // DeepSeek Chat Completions API — reports caching at usage top-level
      // (prompt_cache_hit_tokens / prompt_cache_miss_tokens), NOT via OpenAI's
      // prompt_tokens_details.cached_tokens. Automatic prefix caching, no
      // separate cache-creation accounting. Without this branch the generic
      // catch-all reads 0 and DeepSeek's real server-side caching is invisible.
      inputTokens = resp.usage.prompt_tokens || 0;
      outputTokens = resp.usage.completion_tokens || 0;
      totalTokens = resp.usage.total_tokens || (inputTokens + outputTokens);

      const cacheRead = resp.usage.prompt_cache_hit_tokens || 0;

      if (cacheRead > 0) {
        const miss = resp.usage.prompt_cache_miss_tokens;
        const uncached = typeof miss === 'number'
          ? miss
          : Math.max(0, inputTokens - cacheRead);
        const hitRate = inputTokens > 0 ? cacheRead / inputTokens : 0;
        // DeepSeek pricing: cache-hit input ≈ 26% of cache-miss → ~75% discount.
        const costSavings = inputTokens > 0 ? (cacheRead * 0.75) / inputTokens : 0;

        cacheMetrics = {
          cacheCreationTokens: 0,
          cacheReadTokens: cacheRead,
          uncachedInputTokens: Math.max(0, uncached),
          cacheHitRate: hitRate,
          costSavingsRatio: costSavings
        };
      }
    } else if (apiPattern === 'chat/completions' || apiPattern === 'responses') {
      // OpenAI/XAI/Other: { usage: { prompt_tokens, completion_tokens, total_tokens } }
      // OR Responses API: { usage: { input_tokens, output_tokens, total_tokens } }
      inputTokens = resp.usage.input_tokens || resp.usage.prompt_tokens || 0;
      outputTokens = resp.usage.output_tokens || resp.usage.completion_tokens || 0;
      totalTokens = resp.usage.total_tokens || 0;

      // Extract cache tokens: Responses API uses input_tokens_details.cached_tokens,
      // Chat Completions uses prompt_tokens_details.cached_tokens, and Inception
      // (Mercury) reports a top-level usage.cached_input_tokens. The Inception
      // entry is a MONITORING HOOK: their automatic prefix caching is ~0% in
      // practice today (flat ~4 tokens), so this surfaces it the moment it ever
      // starts working — see the mercury-2 caching note in .cortex/MEMORY.md.
      const cachedTokens =
        resp.usage.input_tokens_details?.cached_tokens ||
        resp.usage.prompt_tokens_details?.cached_tokens ||
        resp.usage.cached_input_tokens ||
        0;

      if (cachedTokens > 0 && inputTokens > 0) {
        const uncached = Math.max(0, inputTokens - cachedTokens);
        const hitRate = cachedTokens / inputTokens;
        // Cached-token discount. Prefer the card's ACTUAL published rates — the
        // true discount is 1 - cachedInputPerMillion/inputPerMillion (e.g.
        // Cloudflare GLM-5.2 = 1 - 0.26/1.40 = 0.814, and it's per-model). Fall
        // back to provider defaults only when the card omits a cached price:
        //   OpenAI Chat Completions: 50% · XAI Responses: 75% · Mercury: 90%
        const cachedPM = modelConfig.cost?.cachedInputPerMillion;
        const inputPM = modelConfig.cost?.inputPerMillion;
        const discountRate =
          typeof cachedPM === 'number' && typeof inputPM === 'number' && inputPM > 0
            ? Math.max(0, Math.min(1, 1 - cachedPM / inputPM))
            : provider === 'openai' ? 0.5 : provider === 'mercury' ? 0.9 : 0.75;
        const costSavings = (cachedTokens * discountRate) / inputTokens;
        cacheMetrics = {
          cacheCreationTokens: 0, // Neither API reports cache creation separately
          cacheReadTokens: cachedTokens,
          uncachedInputTokens: uncached,
          cacheHitRate: hitRate,
          costSavingsRatio: costSavings
        };
      }
    } else if ((apiPattern === 'generateContent' || apiPattern === 'google-sdk') && provider === 'google') {
      // Google Gemini REST API or Google GenAI SDK
      inputTokens = resp.usageMetadata?.promptTokenCount || 0;
      outputTokens = resp.usageMetadata?.candidatesTokenCount || 0;
      totalTokens = resp.usageMetadata?.totalTokenCount || (inputTokens + outputTokens);

      // Extract Google cache fields
      const cachedTokens = resp.usageMetadata?.cachedContentTokenCount || 0;

      if (cachedTokens > 0) {
        const uncached = inputTokens - cachedTokens;
        const hitRate = inputTokens > 0 ? cachedTokens / inputTokens : 0;

        // Google pricing: cached tokens = 75% discount
        const costSavings = (cachedTokens * 0.75) / inputTokens;

        cacheMetrics = {
          cacheCreationTokens: 0, // Google doesn't report cache creation separately
          cacheReadTokens: cachedTokens,
          uncachedInputTokens: Math.max(0, uncached),
          cacheHitRate: hitRate,
          costSavingsRatio: costSavings
        };
      }
    } else if (apiPattern === 'generateContent' || apiPattern === 'google-sdk') {
      // Gemini (non-Google provider): { usageMetadata: { promptTokenCount, candidatesTokenCount, totalTokenCount } }
      inputTokens = resp.usageMetadata?.promptTokenCount || 0;
      outputTokens = resp.usageMetadata?.candidatesTokenCount || 0;
      totalTokens = resp.usageMetadata?.totalTokenCount || 0;
    } else if (apiPattern === 'google-genai') {
      // Google GenAI: { usage: { inputTokens, outputTokens } }
      inputTokens = resp.usage?.inputTokens || 0;
      outputTokens = resp.usage?.outputTokens || 0;
      totalTokens = (resp.usage?.inputTokens || 0) + (resp.usage?.outputTokens || 0);
    }

    // xAI returns the authoritative billed cost for the request (post-discount,
    // inclusive of server-side tool + reasoning spend that is otherwise opaque
    // to the client). Provider-agnostic read — undefined elsewhere.
    const costTicksRaw = resp.usage?.cost_in_usd_ticks;
    const costUsdTicks = typeof costTicksRaw === 'number' ? costTicksRaw : undefined;
    const serverSideToolsRaw = resp.usage?.num_server_side_tools_used;
    const serverSideDetailsRaw = resp.usage?.server_side_tool_usage_details;
    const serverSideToolUsageDetails = serverSideDetailsRaw && typeof serverSideDetailsRaw === 'object' ? (serverSideDetailsRaw as Record<string, number>) : undefined;

    // Internal-reasoning tokens (billed as output, excluded from visible text) —
    // provider-agnostic read across the three wire conventions. On the Responses
    // path the reasoning body is an encrypted blob, so this field is the ONLY
    // client-visible accounting of that spend (xAI docs tools/tool-usage-details).
    const reasoningRaw =
      resp.usage?.completion_tokens_details?.reasoning_tokens ??
      resp.usage?.output_tokens_details?.reasoning_tokens ??
      resp.usage?.reasoning_tokens;
    const reasoningTokens = typeof reasoningRaw === 'number' ? reasoningRaw : undefined;

    return {
      inputTokens,
      outputTokens,
      totalTokens,
      cache: cacheMetrics,
      ...(costUsdTicks !== undefined
        ? { costUsdTicks, costUsd: costUsdTicks / 1e10 }
        : {}),
      ...(typeof serverSideToolsRaw === 'number'
        ? { serverSideToolsUsed: serverSideToolsRaw }
        : {}),
      ...(serverSideToolUsageDetails ? { serverSideToolUsageDetails } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {})
    };
  }

  /**
   * Extract stop reason from provider response
   */
  private extractStopReason(response: unknown, modelConfig: ModelConfig): string | undefined {
    const resp = response as any;

    if (modelConfig.api.pattern === 'messages') {
      // Anthropic: { stop_reason }
      return resp.stop_reason;
    } else if (modelConfig.api.pattern === 'chat/completions') {
      // OpenAI: { choices: [{ finish_reason }] }
      return resp.choices?.[0]?.finish_reason;
    } else if (modelConfig.api.pattern === 'generateContent' || modelConfig.api.pattern === 'google-sdk') {
      // Gemini REST API or Google GenAI SDK: { candidates: [{ finishReason }] }
      return resp.candidates?.[0]?.finishReason;
    } else if (modelConfig.api.pattern === 'responses' && isResponsesStopReasonEnabled()) {
      // R216 (DARK, CORTEX_RESPONSES_STOP_REASON=on): { status: 'incomplete', incomplete_details: { reason:
      // 'max_output_tokens' } } → 'max_output_tokens' (truncation, seen by the empty-response classifier).
      return mapResponsesStopReason(resp);
    } else if (modelConfig.api.pattern === 'hf-space' && isResponsesStopReasonEnabled()) {
      // R216: hf-space is normalized to a chat.completion shape (APIClient.sendHFSpaceAPI).
      return mapHFSpaceStopReason(resp);
    }

    return undefined;
  }

  /**
   * Estimate token count for messages and tools
   *
   * Simple estimation: ~4 characters per token
   */
  private estimateTokenCount(
    messages: CanonicalMessage[],
    tools?: CanonicalTool[]
  ): number {
    let totalChars = 0;

    // Count message characters
    for (const msg of messages) {
      for (const block of msg.content) {
        if (block.type === 'text') {
          totalChars += (block.text || '').length;
        } else if (block.type === 'tool_use' && block.toolUse) {
          totalChars += JSON.stringify(block.toolUse).length;
        } else if (block.type === 'tool_result' && block.toolResult) {
          totalChars += JSON.stringify(block.toolResult.content).length;
        }
      }
    }

    // Count tool characters
    if (tools) {
      for (const tool of tools) {
        totalChars += JSON.stringify(tool).length;
      }
    }

    // Rough estimate: 4 characters per token
    return Math.ceil(totalChars / 4);
  }
}

/**
 * Default singleton instance
 */
export const gatewayTranslationLayer = new GatewayTranslationLayer();
