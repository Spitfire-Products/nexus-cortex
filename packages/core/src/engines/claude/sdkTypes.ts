/**
 * Minimal structural types for the messages a Claude Code run yields through the
 * Claude Agent SDK (0.3.x), as far as the engine's message mapper reads them.
 *
 * They MIRROR the shapes seen in a real probe of SDK 0.3.353 / Claude Code 2.1.353
 * (the init message, the synthetic error assistant message, the result message, the
 * type definitions of the package) and are deliberately loose: every field is
 * optional, every message may carry fields not listed here, and the mapper treats
 * the whole input as untrusted. The SDK package itself is NOT imported by core
 * (it is an optional, separately installed package): nothing here reaches run time.
 */

/** Any message the SDK yields. `type` is the only field the mapper requires. */
export interface SdkMessageLike {
  type: string;
  subtype?: string;
  uuid?: string;
  session_id?: string;
  timestamp?: string;
  [key: string]: unknown;
}

/** Usage object of a Messages API response, snake_case as the API (and the SDK) spell it. */
export interface SdkUsageLike {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  [key: string]: unknown;
}

/** One content block of a Messages API message (text, thinking, redacted_thinking, tool_use, ...). */
export interface SdkContentBlockLike {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  data?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  [key: string]: unknown;
}

/** `type: 'assistant'`. A streamed response arrives as several of these sharing `message.id`. */
export interface SdkAssistantMessageLike extends SdkMessageLike {
  type: 'assistant';
  message?: {
    id?: string;
    model?: string;
    role?: string;
    content?: SdkContentBlockLike[] | string;
    usage?: SdkUsageLike;
    stop_reason?: string | null;
    [key: string]: unknown;
  };
  parent_tool_use_id?: string | null;
  /** Set on a synthetic placeholder the binary writes for an API error (message.model is "<synthetic>"). */
  error?: string;
  is_api_error_message?: boolean;
}

/** `type: 'user'`. Carries `tool_result` blocks after each tool call. */
export interface SdkUserMessageLike extends SdkMessageLike {
  type: 'user';
  message?: { role?: string; content?: SdkContentBlockLike[] | string; [key: string]: unknown };
  parent_tool_use_id?: string | null;
  isSynthetic?: boolean;
  isReplay?: boolean;
}

/** `type: 'stream_event'` (only with includePartialMessages): one raw Messages API streaming event. */
export interface SdkStreamEventLike extends SdkMessageLike {
  type: 'stream_event';
  event?: {
    type?: string;
    index?: number;
    message?: { id?: string; [key: string]: unknown };
    content_block?: { type?: string; [key: string]: unknown };
    delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; [key: string]: unknown };
    [key: string]: unknown;
  };
  parent_tool_use_id?: string | null;
}

/** `type: 'system', subtype: 'init'`. */
export interface SdkInitMessageLike extends SdkMessageLike {
  type: 'system';
  subtype: 'init';
  apiKeySource?: string;
  claude_code_version?: string;
  model?: string;
  permissionMode?: string;
  tools?: string[];
  mcp_servers?: Array<{ name?: string; status?: string; source?: string }>;
}

/** `type: 'system', subtype: 'compact_boundary'`. */
export interface SdkCompactBoundaryLike extends SdkMessageLike {
  type: 'system';
  subtype: 'compact_boundary';
  compact_metadata?: { trigger?: string; pre_tokens?: number; post_tokens?: number; [key: string]: unknown };
}

/**
 * `type: 'result'`. `subtype` is 'success' or one of the error subtypes
 * (error_max_turns, error_max_budget_usd, error_during_execution,
 * error_max_structured_output_retries). NOTE (seen in the probe): a failure such as
 * "Not logged in" arrives as subtype 'success' with `is_error: true`, and the
 * `query()` iterator then THROWS after yielding this message.
 */
/*
 * Facts from real runs (SDK 0.3.353): a tool result user message can arrive between two assistant fragments of one
 * response; `result.usage` input/cache fields are SUMS over the run's requests (not the last request); `system`
 * subtypes seen: init, status, thinking_tokens, permission_denied; other types seen: rate_limit_event, tool_progress
 * (heartbeats every 30 s while a tool runs, `parent_tool_use_id` = the tool call, `elapsed_time_seconds`).
 */
export interface SdkResultMessageLike extends SdkMessageLike {
  type: 'result';
  is_error?: boolean;
  result?: string;
  errors?: string[];
  num_turns?: number;
  duration_ms?: number;
  duration_api_ms?: number;
  total_cost_usd?: number;
  stop_reason?: string | null;
  terminal_reason?: string;
  usage?: SdkUsageLike;
  modelUsage?: Record<string, unknown>;
}
