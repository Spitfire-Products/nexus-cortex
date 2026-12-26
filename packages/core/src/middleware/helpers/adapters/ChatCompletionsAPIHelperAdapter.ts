/**
 * Chat Completions API Helper Adapter
 * Phase 1.5: Week 2 - Independent Helper Middleware
 *
 * Handles helper model communication using Chat Completions API pattern
 * (/v1/chat/completions). Used by OpenAI, DeepSeek, Groq, and other
 * OpenAI-compatible providers.
 *
 * ARCHITECTURE:
 * - Self-contained: No dependency on main adapter system
 * - Makes real API calls using fetch
 * - Converts canonical format to Chat Completions format internally
 * - Handles compaction and tool result summarization
 */
import { cortexProxyFetch } from '../../../orchestrator/cortexProxyFetch.js';

import {
  BaseHelperAdapter,
  type HelperCanonicalMessage,
  type CompactionResult,
  type ToolSummaryResult
} from '../HelperMiddlewareAdapter.interface.js';
import type { ModelConfig } from '../../../models/ModelConfig.interface.js';

/**
 * Chat Completions API format
 */
interface ChatCompletionsMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
}

import { reasoningAllowanceTokens } from '../../../training/mentorRole.js';

/** What the last helper/mentor call actually carried and returned (HB-MENTOR-BUDGET observability). */
export interface HelperCallMeta {
  finishReason?: string;
  contentChars: number;
  reasoningTokens?: number;
  completionTokens?: number;
  maxTokensSent: number;
  thinking: boolean;
  /** empty content on a thinking-on call (finish_reason=length or all-reasoning) */
  truncated: boolean;
  /** the call was re-issued once with thinking disabled after a truncation */
  retriedThinkingOff: boolean;
  /** max_tokens on the thinking-off retry (the plain content cap) */
  retryMaxTokensSent?: number;
  /** the thinking-on request was aborted at firstCallTimeoutMs (it had not returned) */
  abortedFirstCall?: boolean;
  firstCallTimeoutMs?: number;
}

interface ChatCompletionsRequest {
  model: string;
  messages: ChatCompletionsMessage[];
  max_tokens?: number;
  temperature?: number;
  /** DeepSeek dual-mode toggle: 'none' disables thinking; 'low'|'high'|'max' set effort. */
  reasoning_effort?: string;
}

interface ChatCompletionsResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: 'assistant';
      content: string;
      reasoning_content?: string;
    };
    finish_reason: string;
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

/**
 * Helper adapter for Chat Completions API pattern
 *
 * Supports: OpenAI GPT models, DeepSeek, Groq, and any OpenAI-compatible API
 */
export class ChatCompletionsAPIHelperAdapter extends BaseHelperAdapter {
  readonly apiPattern = 'chat/completions';
  readonly name = 'ChatCompletionsAPIHelperAdapter';

  /**
   * Compact conversation history via Chat Completions API helper model
   */
  async compact(
    messages: HelperCanonicalMessage[],
    helperConfig: ModelConfig,
    targetTokens: number,
    promptOverride?: string
  ): Promise<CompactionResult> {
    const startTime = Date.now();

    // Estimate original tokens
    const originalText = this.extractTextContent(messages);
    const originalTokens = this.estimateTokens(originalText);

    // Check if content needs chunking (smart chunking based on model's context limit)
    if (this.needsChunking(originalText, helperConfig, targetTokens)) {
      const contentTokens = this.estimateTokens(originalText);
      const contextInfo = this.getContextInfo(helperConfig);
      console.log(` ⚠  Content too large (${contentTokens} tokens) for ${contextInfo}, using smart chunking...`);

      return await this.compactWithChunking(messages, helperConfig, targetTokens, startTime);
    }

    // Create compaction prompt
    const prompt = this.resolveCompactionPrompt(messages, targetTokens, promptOverride);

    // Convert to Chat Completions format
    const chatMessages: ChatCompletionsMessage[] = [
      {
        role: 'system',
        content: this.helperSystemFor('compaction', 'Summarize an agentic coding conversation for context compaction.', targetTokens)
      },
      {
        role: 'user',
        content: prompt
      }
    ];

    // Make real API call
    const response = await this.makeAPICall(helperConfig, chatMessages, targetTokens);

    // Extract summary from response
    const summary = response.choices[0]?.message.content || '';
    const compressedTokens = response.usage.completion_tokens;
    const tokensSaved = originalTokens - compressedTokens;

    // Create compacted messages (summary + keep most recent messages)
    const recentCount = Math.min(5, messages.length);
    const recentMessages = messages.slice(-recentCount);
    const compactedMessages: HelperCanonicalMessage[] = [
      {
        role: 'system',
        content: `[Compacted History]\n${summary}`
      },
      ...recentMessages
    ];

    const processingTime = Date.now() - startTime;
    const cost = this.calculateCost(
      response.usage.prompt_tokens,
      response.usage.completion_tokens,
      helperConfig
    );

    return {
      summary,
      compactedMessages,
      originalTokens,
      compressedTokens,
      tokensSaved,
      helperModelId: helperConfig.id,
      processingTime,
      cost
    };
  }

  /**
   * Summarize tool result via Chat Completions API helper model
   */
  async summarizeToolResult(
    toolResult: string,
    helperConfig: ModelConfig,
    maxTokens: number
  ): Promise<ToolSummaryResult> {
    const startTime = Date.now();

    // Estimate original tokens
    const originalTokens = this.estimateTokens(toolResult);

    // Create summarization prompt
    const prompt = this.createToolSummaryPrompt(toolResult, maxTokens);

    // Convert to Chat Completions format
    const chatMessages: ChatCompletionsMessage[] = [
      {
        role: 'system',
        content: this.helperSystemFor('tool-result-summary', 'Summarize a large tool result, preserving errors and key data.', maxTokens)
      },
      {
        role: 'user',
        content: prompt
      }
    ];

    // Make real API call
    const response = await this.makeAPICall(helperConfig, chatMessages, maxTokens);

    // Extract summary from response
    const summary = response.choices[0]?.message.content || '';
    const summaryTokens = response.usage.completion_tokens;
    const tokensSaved = originalTokens - summaryTokens;

    const processingTime = Date.now() - startTime;
    const cost = this.calculateCost(
      response.usage.prompt_tokens,
      response.usage.completion_tokens,
      helperConfig
    );

    return {
      summary,
      originalTokens,
      summaryTokens,
      tokensSaved,
      helperModelId: helperConfig.id,
      processingTime,
      cost
    };
  }

  /**
   * Compact with chunking for large content
   * Uses smart chunking from base adapter
   */
  private async compactWithChunking(
    messages: HelperCanonicalMessage[],
    helperConfig: ModelConfig,
    targetTokens: number,
    startTime: number
  ): Promise<CompactionResult> {
    const originalText = this.extractTextContent(messages);
    const originalTokens = this.estimateTokens(originalText);

    // Use base class smart chunking (dynamically calculates based on model config)
    const chunks = this.chunkContent(originalText, helperConfig, targetTokens);
    const chunkSummaries: string[] = [];

    console.log(` Processing ${chunks.length} chunks (smart chunking for ${this.getContextInfo(helperConfig)})...`);

    // Compress each chunk
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (!chunk) continue;

      console.log(` ⏳ Chunk ${i + 1}/${chunks.length} (${this.estimateTokens(chunk)} tokens)...`);

      try {
        const chatMessages: ChatCompletionsMessage[] = [
          {
            role: 'system',
            content: this.helperSystemFor('compaction-chunk', 'Summarize one section of an agentic coding conversation.', Math.floor(targetTokens / chunks.length))
          },
          {
            role: 'user',
            content: this.createChunkCompactionPrompt(chunk, Math.floor(targetTokens / chunks.length))
          }
        ];

        const response = await this.makeAPICall(
          helperConfig,
          chatMessages,
          Math.floor(targetTokens / chunks.length)
        );

        chunkSummaries.push(response.choices[0]?.message.content || '');
      } catch (error: any) {
        console.warn(` ⚠  Chunk ${i + 1} failed: ${error.message}`);
        chunkSummaries.push(`[Chunk ${i + 1} compression failed]`);
      }
    }

    // Combine chunk summaries
    const combinedSummary = chunkSummaries.join('\n\n---\n\n');

    // If combined is still too large, do one final pass
    const combinedTokens = this.estimateTokens(combinedSummary);
    if (combinedTokens > targetTokens) {
      console.log(` Final compression pass (${combinedTokens} → ${targetTokens} tokens)...`);

      const finalMessages: ChatCompletionsMessage[] = [
        {
          role: 'system',
          content: this.helperSystemFor('compaction-merge', 'Merge section summaries of one agentic coding conversation into a single coherent summary, keeping the category structure.', targetTokens)
        },
        {
          role: 'user',
          content: `Combine and summarize these section summaries into ${targetTokens} tokens:\n\n${combinedSummary}`
        }
      ];

      const finalResponse = await this.makeAPICall(helperConfig, finalMessages, targetTokens);
      const finalSummary = finalResponse.choices[0]?.message.content || '';
      const compressedTokens = finalResponse.usage.completion_tokens;

      // Create compacted messages
      const recentCount = Math.min(5, messages.length);
      const recentMessages = messages.slice(-recentCount);
      const compactedMessages: HelperCanonicalMessage[] = [
        {
          role: 'system',
          content: `[Compacted History]\n${finalSummary}`
        },
        ...recentMessages
      ];

      const processingTime = Date.now() - startTime;
      const cost = this.calculateCost(finalResponse.usage.prompt_tokens, compressedTokens, helperConfig);

      return {
        summary: finalSummary,
        compactedMessages,
        originalTokens,
        compressedTokens,
        tokensSaved: originalTokens - compressedTokens,
        helperModelId: helperConfig.id,
        processingTime,
        cost
      };
    }

    // Use combined summary as-is
    const compressedTokens = combinedTokens;
    const recentCount = Math.min(5, messages.length);
    const recentMessages = messages.slice(-recentCount);
    const compactedMessages: HelperCanonicalMessage[] = [
      {
        role: 'system',
        content: `[Compacted History]\n${combinedSummary}`
      },
      ...recentMessages
    ];

    const processingTime = Date.now() - startTime;
    // Estimate cost from all chunks
    const estimatedInputTokens = originalTokens;
    const cost = this.calculateCost(estimatedInputTokens, compressedTokens, helperConfig);

    return {
      summary: combinedSummary,
      compactedMessages,
      originalTokens,
      compressedTokens,
      tokensSaved: originalTokens - compressedTokens,
      helperModelId: helperConfig.id,
      processingTime,
      cost
    };
  }

  /**
   * Send messages directly without compaction wrapping.
   */
  async generate(
    messages: HelperCanonicalMessage[],
    helperConfig: ModelConfig,
    maxTokens: number
  ): Promise<string> {
    const chatMessages: ChatCompletionsMessage[] = messages.map(m => {
      const role = (m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : 'system') as 'system' | 'user' | 'assistant';
      if (typeof m.content === 'string') return { role, content: m.content };
      // Vision hand-off: image parts become OpenAI/DeepSeek `image_url` data URIs on a
      // multimodal content array; text-only messages keep the joined-string shape.
      const hasImage = m.content.some((b: any) => b.type === 'image' && b.image);
      if (!hasImage) return { role, content: m.content.map((b: any) => b.text || '').join('\n') };
      const parts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
      for (const b of m.content as any[]) {
        if (b.type === 'image' && b.image) parts.push({ type: 'image_url', image_url: { url: `data:${b.image.mediaType};base64,${b.image.data}` } });
        else if (b.text) parts.push({ type: 'text', text: b.text });
      }
      return { role, content: parts };
    });
    const mentorRole = (helperConfig as unknown as { mentorRole?: { thinking: boolean; effort: string; firstCallTimeoutMs?: number } }).mentorRole;
    // THINKING-AWARE FIRST-CALL BUDGET (2026-09-10, cell-m-r1): a thinking-on call may reason past the surface timeout
    // (pro@high / flash@max ran ~90 s+), in which case the orchestrator's race gives up and the thinking-off retry never
    // runs. Abort the FIRST request at mentorRole.firstCallTimeoutMs (60% of the thinking-aware surface timeout) so the
    // retry always has the remaining 40%. An aborted first call is banked `abortedFirstCall` and treated like a blank.
    let response: ChatCompletionsResponse | null = null;
    let abortedFirstCall = false;
    const firstBudget = mentorRole?.thinking && mentorRole.firstCallTimeoutMs && mentorRole.firstCallTimeoutMs > 0 ? mentorRole.firstCallTimeoutMs : undefined;
    if (firstBudget) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), firstBudget);
      try {
        response = await this.makeAPICall(helperConfig, chatMessages, maxTokens, ac.signal);
      } catch (e: any) {
        if (ac.signal.aborted || /abort/i.test(String(e?.name ?? e?.message ?? e))) abortedFirstCall = true;
        else throw e;
      } finally { clearTimeout(timer); }
    } else {
      response = await this.makeAPICall(helperConfig, chatMessages, maxTokens);
    }
    let content = response?.choices[0]?.message.content || '';
    const meta: HelperCallMeta = {
      finishReason: response?.choices[0]?.finish_reason,
      contentChars: content.length,
      reasoningTokens: response?.usage?.completion_tokens_details?.reasoning_tokens,
      completionTokens: response?.usage?.completion_tokens,
      maxTokensSent: this.lastMaxTokensSent,
      thinking: !!mentorRole?.thinking,
      // 2026-09-16: a content answer cut by the output cap IS truncated (the flag used to be set only on the
      // thinking-on empty-content path, so a 400-token consult hint ending mid-sentence banked truncated:false).
      truncated: response?.choices[0]?.finish_reason === 'length',
      retriedThinkingOff: false,
      ...(abortedFirstCall ? { abortedFirstCall: true } : {}),
      ...(firstBudget ? { firstCallTimeoutMs: firstBudget } : {}),
    };
    // HB-MENTOR-BUDGET (2026-09-10): a thinking-on call that returns NO content spent its cap on reasoning
    // (finish_reason=length, or every completion token was reasoning) — or was aborted at its first-call budget.
    // Never hand '' up as a plan/verdict — re-issue ONCE with thinking disabled (the proven baseline) and record it.
    if (mentorRole?.thinking && !content.trim()) {
      meta.truncated = true;
      const offConfig = { ...helperConfig, mentorRole: { ...mentorRole, thinking: false } } as ModelConfig;
      try {
        response = await this.makeAPICall(offConfig, chatMessages, maxTokens);
        content = response.choices[0]?.message.content || '';
        meta.retriedThinkingOff = true;
        meta.retryMaxTokensSent = this.lastMaxTokensSent;
        meta.contentChars = content.length;
        meta.finishReason = response.choices[0]?.finish_reason;
      } catch { /* keep the empty result; the surfaces already fail-safe on '' */ }
    }
    this.lastCallMeta = meta;
    return content;
  }

  /** Observability: what the most recent call carried/returned (read by HelperModelMiddleware after a mentor call). */
  public lastCallMeta?: HelperCallMeta;
  private lastMaxTokensSent = 0;

  /**
   * Make real API call to Chat Completions endpoint
   *
   * CRITICAL: This makes REAL API calls, not mocks!
   */
  protected async makeAPICall(
    config: ModelConfig,
    messages: ChatCompletionsMessage[],
    maxTokens: number,
    signal?: AbortSignal
  ): Promise<ChatCompletionsResponse> {
    // Get API key from environment
    const apiKey = process.env[config.api.apiKeyEnvVar];
    if (!apiKey) {
      throw new Error(
        `ChatCompletionsAPIHelper: API key not found in environment variable: ${config.api.apiKeyEnvVar}`
      );
    }

    // Get request URL (endpoint contains full URL)
    const url = config.api.endpoint;

    // Build headers
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      [config.api.authHeader]: `${config.api.authPrefix} ${apiKey}`
    };

    // Add version header if specified
    if (config.api.versionHeader) {
      headers[config.api.versionHeader.name] = config.api.versionHeader.value;
    }

    // MENTOR ROLE (2026-09-10): a mentor call carries `mentorRole` (thinking/effort/temperature) on the config —
    // set by HelperModelMiddleware.generateGuidance from training/mentorRole.ts. Helper-role calls carry none.
    const mentorRole = (config as unknown as { mentorRole?: { thinking: boolean; effort: string; temperature?: number } }).mentorRole;
    // Build request body.
    // HB-MENTOR-BUDGET: reasoning shares max_tokens on DeepSeek — a thinking-on mentor call gets the content
    // budget PLUS a per-effort reasoning allowance (CORTEX_MENTOR_REASONING_ALLOWANCE overrides), capped by the card.
    const wireMax = mentorRole?.thinking
      ? Math.min(maxTokens + reasoningAllowanceTokens(mentorRole.effort), config.limits.outputTokens)
      : Math.min(maxTokens, config.limits.outputTokens);
    this.lastMaxTokensSent = wireMax;
    const requestBody: ChatCompletionsRequest = {
      model: config.id,
      messages,
      max_tokens: wireMax,
      temperature: mentorRole?.temperature ?? 0.7,
      // THINKING-MODE TOGGLE (DeepSeek dual-mode; validated 2026-08-27 + api-docs.deepseek.com/
      // guides/thinking_mode): helper configs set reasoning_effort:'none' to DISABLE thinking.
      // deepseek-v4-* default to thinking (effort 'high'), which under a small helper cap spends
      // the whole budget on reasoning_content and leaves message.content EMPTY ~50% of the time.
      // Helper tasks are simple → no reasoning wanted (reliable content, cheaper, faster).
      // Only sent when the card specifies reasoning.defaultEffort, so non-DeepSeek helpers
      // are unaffected.
      // 🔴 MENTOR ROLE (HB-MENTOR-THINKING, 2026-09-10): until 4.103.0 this adapter never read the effort the
      // mentor surfaces set, so every registry-resolved DeepSeek mentor call fell through to the helper-role
      // "thinking disabled" branch (wire-verified: thinking:{disabled} → 0 reasoning tokens). Precedence now:
      // helper-role defaultEffort (cheap configs, 'none') > mentorRole.thinking → reasoning_effort > mentorRole
      // thinking-off → disabled > DeepSeek registry-card fallback → disabled.
      ...(config.reasoning?.defaultEffort
        ? { reasoning_effort: config.reasoning.defaultEffort }
        : mentorRole && mentorRole.thinking
          ? { reasoning_effort: mentorRole.effort }
        : mentorRole && !mentorRole.thinking && config.provider === 'deepseek'
          ? { thinking: { type: 'disabled' } }
        : config.provider === 'deepseek' && config.reasoning?.supported
          // 🔴 Registry-resolved deepseek helpers (e.g. MENTORSHIP_HELPER_MODEL=
          // deepseek-v4-pro hits the MAIN card via getHelperModelConfig priority 1,
          // which has no defaultEffort) ran with thinking ON — the small helper
          // budget went entirely to reasoning_content and message.content came back
          // EMPTY (mentor hints were silently blank; found 2026-08-30 via the
          // auto-consult seeded test). The helper ROLE never wants thinking:
          // explicitly disable it (DeepSeek OpenAI-format toggle, same as the
          // forced-tool_choice path).
          ? { thinking: { type: 'disabled' } }
          : {})
    };

    if ((config as { responsesStateless?: boolean }).responsesStateless) (requestBody as { store?: boolean }).store = false;

    // Make real API call
    const response = await cortexProxyFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      ...(signal ? { signal } : {})
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `ChatCompletionsAPIHelper: API call failed (${response.status}): ${errorText}`
      );
    }

    const data = await response.json() as ChatCompletionsResponse;
    return data;
  }
}
