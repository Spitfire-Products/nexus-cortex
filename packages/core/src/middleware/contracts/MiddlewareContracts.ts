/**
 * Middleware Interface Contracts
 *
 * These interfaces define the contracts that all middleware components must implement.
 * They are locked in on Day 1 of the parallel refactor and should NOT be changed
 * after Wave 1 begins.
 *
 * @version 1.0.0
 * @locked 2025-11-12
 */

import type { ModelConfig } from '../../models/ModelConfig.interface.js';
import type { OrchestratorConfig } from '../../orchestrator/CortexOrchestrator.js';

// ============================================
// BASE MIDDLEWARE INTERFACES
// ============================================

/**
 * Context passed to all middleware operations
 */
export interface MiddlewareContext {
  sessionId: string;
  conversationId: string;
  turnNumber: number;
  modelId: string;
  config: OrchestratorConfig;
  approvalMode?: {
    autoApproveActions: boolean; // "auto approve actions - ON/OFF"
  };
}

/**
 * Base middleware interface
 */
export interface Middleware<TInput, TOutput> {
  name: string;
  enabled: boolean;

  process(
    input: TInput,
    context: MiddlewareContext,
    next: () => Promise<TOutput>
  ): Promise<TOutput>;
}

// ============================================
// ERROR CLASSIFICATION INTERFACES
// ============================================

/**
 * Classification result for an error
 */
export interface ErrorClassification {
  isRetryable: boolean;
  errorType: 'network' | 'permission' | 'validation' | 'abort' | 'rate_limit' | 'unknown';
  statusCode?: number;
  message: string;
  metadata?: Record<string, any>;
}

/**
 * Interface for error classification middleware
 */
export interface IErrorClassifier {
  /**
   * Classify an error and provide detailed information
   */
  classify(error: any): ErrorClassification;

  /**
   * Determine if an error is retryable
   */
  isRetryable(error: any): boolean;

  /**
   * Get the type of error
   */
  getErrorType(error: any): ErrorClassification['errorType'];
}

// ============================================
// RETRY INTERFACES
// ============================================

/**
 * Options for retry middleware
 */
export interface RetryOptions {
  maxRetries: number;           // Default: 3
  baseDelayMs: number;          // Default: 1000
  maxDelayMs: number;           // Default: 30000
  backoffMultiplier: number;    // Default: 2
  jitterFactor: number;        // Default: 0.1
  /** Separate, lower attempt cap for rate-limit (429) errors — a 429 that
   *  survives two waits usually survives a third; burning the full backoff
   *  ladder wastes wall-clock (grok-build port, 2026-08-01). Default: 2. */
  rateLimitMaxRetries?: number;
  /** R150 (2026-09-14): wall-clock BUDGET (ms) for network-class faults (connection error / terminated / 5xx). While
   *  the cumulative retry delay stays inside the budget the ladder keeps going past maxRetries — a transport blip of
   *  minutes must not end an hours-long agent turn. 0/unset = legacy attempt-capped behavior. Env: CORTEX_API_NETWORK_RETRY_MS. */
  networkRetryBudgetMs?: number;
  /** Per-wait cap (ms) on the network-class ladder (default 60000). */
  networkMaxDelayMs?: number;
}

/**
 * Result of a retry operation
 */
export interface RetryResult<T> {
  result: T;
  attemptCount: number;
  totalDelayMs: number;
  errors: ErrorClassification[];
}

/**
 * Interface for retry middleware
 */
export interface IRetryExecutor {
  /**
   * Execute an operation with retry logic
   */
  executeWithRetry<T>(
    operation: () => Promise<T>,
    context: string,
    onRetry?: (notice: import('../../orchestrator/retryNotice.js').RetryNotice | null) => void
  ): Promise<RetryResult<T>>;

  /**
   * Calculate delay for a given attempt number
   */
  calculateDelay(attempt: number): number;
}

// ============================================
// PERMISSIONS INTERFACES
// ============================================

/**
 * Permission decision result
 */
export type PermissionDecision =
  | { allowed: true; tier?: 'whitelist' } // Tier indicates explicit approval (whitelist) vs pass-through
  | {
      allowed: false;
      reason: string;
      /**
       * 2026-12-16: the short sentence for the PERSON ("<path> is outside <project dir>"). `reason` is what the model reads in the tool
       * result (it may be a long instruction block); the approval dialog shows this one. Absent = the dialog shows the first line of `reason`.
       */
      personReason?: string;
      /**
       * 2026-12-16: set on the decision returned after an approval was ASKED and a person answered no. A policy hard-deny, a headless
       * auto-refusal and a missing handler never set it (nobody refused anything). The orchestrator words the tool result from it.
       */
      refusedByPerson?: boolean;
      canApprove: boolean;
      tier?: 'graylist' | 'blacklist'; // Approval tier for auto-approve logic
      /**
       * 2026-11-14 (vault T3, D2): a refusal that carries its OWN dialog spec. The middleware copies kind/site/choices into the
       * ApprovalRequest, so the one question the user answers is the question this policy needs answered — not a generic
       * yes/no that the tool then has to ask again.
       */
      approval?: ApprovalDialogSpec;
      /** Called with the normalised answer after a positive one. The policy (not the middleware) decides what to record. */
      onApproved?: (answer: NormalizedApproval) => void;
    };

/**
 * Context for permission evaluation
 */
export interface PermissionContext {
  toolName: string;
  toolInput: any;
  sessionId: string;
  userId?: string;
  timestamp: Date;
}

/**
 * Base permission policy interface
 */
export interface PermissionPolicy {
  name: string;
  priority: number;
  enabled: boolean;

  /**
   * Evaluate whether an operation should be allowed
   */
  evaluate(context: PermissionContext): Promise<PermissionDecision>;
}

/**
 * Approval request for dangerous operations
 */
/** How long an approval applies. 'always' is the only scope that reaches the disk (the release path writes the grant). */
export type ApprovalScope = 'once' | 'session' | 'always';

/** One selectable choice in a multi-choice approval dialog. 'no' is a refusal, not a scope. */
export interface ApprovalChoice {
  value: ApprovalScope | 'no';
  label: string;
}

/**
 * 2026-11-14 (vault T3, D1): the four-way question a policy can put in front of the user. Carried by the decision and copied
 * into the ApprovalRequest, so the dialog a handler shows is the one the policy asked for.
 */
export interface ApprovalDialogSpec {
  kind: 'load_session';
  site: string;
  choices: ReadonlyArray<ApprovalChoice>;
}

/** What a handler may return. A bare boolean is the legacy shape and means 'once' when true. */
export type ApprovalAnswer = boolean | { approved: boolean; scope?: ApprovalScope };

/** The single shape the rest of the code works with. */
export interface NormalizedApproval {
  approved: boolean;
  scope?: ApprovalScope;
}

/**
 * THE one place a raw handler answer becomes a decision. Every caller that treats an answer as a boolean goes through this.
 * `{ approved: true }` with no scope is 'once'; a missing or unrecognised answer is a refusal.
 */
export function normalizeApprovalAnswer(answer: ApprovalAnswer | null | undefined): NormalizedApproval {
  if (answer === true) return { approved: true, scope: 'once' };
  if (answer === false || answer === null || answer === undefined) return { approved: false };
  if (typeof answer === 'object') {
    if (answer.approved !== true) return { approved: false };
    const scope = answer.scope;
    if (scope === 'session' || scope === 'always' || scope === 'once') return { approved: true, scope };
    return { approved: true, scope: 'once' };
  }
  return { approved: false };
}

export interface ApprovalRequest {
  toolName: string;
  toolInput: any;
  reason: string;
  /** 2026-12-16: the short person-facing reason (see PermissionDecision.personReason); dialogs prefer it over `reason`. */
  personReason?: string;
  timestamp: Date;
  /** 2026-11-14: the policy tier that asked (blacklist = always asks, even with auto-approve on) — UIs explain the prompt with it */
  tier?: 'whitelist' | 'graylist' | 'blacklist';
  /** true when session auto-approve is already ON (so the UI can say why it still asks) */
  autoApproveOn?: boolean;
  /** 2026-11-14 (vault T3): set when the policy wants its own multi-choice dialog rather than the generic yes/no prompt. */
  kind?: 'load_session';
  /** the site the question is about (kind === 'load_session') */
  site?: string;
  /** the choices to render; a handler that understands `kind` must offer exactly these */
  choices?: ReadonlyArray<ApprovalChoice>;
}

/**
 * Handler for approval requests
 */
export interface ApprovalHandler {
  /**
   * Request approval for a dangerous operation.
   *
   * @param request - The approval request to evaluate
   * @param signal - Optional AbortSignal. When aborted (e.g., by tool timeout), the handler
   *                 should reject the returned promise promptly. Interactive handlers MUST honor
   *                 this to avoid hanging tool-execution timeouts. Non-interactive handlers
   *                 (auto-approve, deny-all) can ignore it since they return immediately.
   */
  requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalAnswer>;
}

/**
 * Audit log entry for permission decisions
 */
export interface PermissionAuditEntry {
  timestamp: Date;
  sessionId: string;
  toolName: string;
  toolInput: any;
  decision: PermissionDecision;
  approvalRequested: boolean;
  approvalGranted?: boolean;
  userId?: string;
  policyName?: string;
}

/**
 * Interface for permissions middleware
 */
export interface IPermissionsChecker {
  /**
   * Check if a tool execution is permitted.
   *
   * @param signal - Optional AbortSignal. Forwarded to approval handlers so tool-execution
   *                 timeout can abort an interactive approval prompt instead of hanging.
   */
  checkPermission(
    toolName: string,
    toolInput: any,
    context: MiddlewareContext,
    signal?: AbortSignal
  ): Promise<PermissionDecision>;

  /**
   * Request approval for a denied operation.
   *
   * @param signal - Optional AbortSignal forwarded to the approval handler.
   */
  requestApproval(
    context: PermissionContext,
    reason: string,
    signal?: AbortSignal
  ): Promise<boolean>;

  /**
   * Get audit log entries for a session
   */
  getAuditLog(sessionId: string): PermissionAuditEntry[];
}

// ============================================
// SYSTEM MESSAGE INTERFACES
// ============================================

/**
 * Context for system message injection
 */
export interface InjectionContext {
  turnNumber: number;
  sessionPhase: 'start' | 'ongoing' | 'end';
  hasTools: boolean;
  toolCount: number;
  modelCapabilities: Array<'reasoning' | 'vision' | 'tools' | 'streaming'>;
  apiPattern: string;
  sessionId: string;
}

/**
 * Template variables for system messages
 */
export interface TemplateVariables {
  projectPath?: string;
  workspacePath?: string;
  currentDate: string;
  currentTime: string;
  toolCount: number;
  toolNames: string[];
  sandboxEnabled: boolean;
  modelId?: string;
  platform?: string;
}

/**
 * Interface for system message injection middleware
 */
export interface ISystemMessageInjector {
  /**
   * Inject system messages into user content
   */
  injectSystemMessages(
    userContent: string | any[],
    model: ModelConfig,
    hasTools: boolean,
    context: MiddlewareContext
  ): Promise<any[]>;

  /**
   * Build injection context from session state
   */
  buildInjectionContext(
    model: ModelConfig,
    hasTools: boolean,
    context: MiddlewareContext
  ): InjectionContext;

  /**
   * Build template variables for system messages
   */
  buildTemplateVariables(
    toolCount: number,
    context: MiddlewareContext
  ): TemplateVariables;
}

// ============================================
// MENTORSHIP INTERFACES
// ============================================

/**
 * Error pattern tracked by mentorship system
 */
export interface ErrorPattern {
  pattern: string;
  count: number;
  firstSeen: Date;
  lastSeen: Date;
}

/**
 * Tool result for mentorship evaluation
 */
export interface MentorshipToolResult {
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

/**
 * Interface for mentorship middleware
 */
export interface IMentorshipProvider {
  /**
   * Check if a tool result should trigger mentorship
   */
  shouldTriggerMentorship(
    toolResult: MentorshipToolResult,
    context: MiddlewareContext
  ): boolean;

  /**
   * Track an error pattern
   */
  trackErrorPattern(error: any, toolName: string): void;

  /**
   * Handle detected error pattern
   */
  handlePatternDetection(
    pattern: string,
    context: MiddlewareContext
  ): Promise<void>;

  /**
   * Inject thinking block into response
   */
  injectThinkingBlock(response: any, guidance: string): any;

  /**
   * Get error patterns for a session
   */
  getErrorPatterns(sessionId: string): ErrorPattern[];

  /**
   * Clear patterns for a session
   */
  clearPatterns(sessionId: string): void;
}

// ============================================
// CONFIGURATION INTERFACES
// ============================================

/**
 * Configuration for all middleware components
 */
export interface MiddlewareConfig {
  errorClassifier?: IErrorClassifier;
  retryExecutor?: IRetryExecutor;
  permissionsChecker?: IPermissionsChecker;
  systemMessageInjector?: ISystemMessageInjector;
  mentorshipProvider?: IMentorshipProvider;
}

/**
 * Middleware registry for dependency injection
 */
export interface IMiddlewareRegistry {
  register<T>(name: string, implementation: T): void;
  get<T>(name: string): T | undefined;
  has(name: string): boolean;
}
