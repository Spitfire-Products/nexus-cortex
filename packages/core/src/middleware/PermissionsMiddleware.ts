/**
 * Permissions Middleware
 *
 * Central authorization layer for tool execution. Evaluates permission
 * policies before allowing tools to execute, handles approval requests,
 * and maintains audit logs.
 *
 * Features:
 * - Policy-based authorization
 * - Priority-ordered policy evaluation
 * - Approval flow for dangerous operations
 * - Comprehensive audit logging
 * - Session-based permission tracking
 *
 * @module middleware/PermissionsMiddleware
 */

import type {
  IPermissionsChecker,
  PermissionDecision,
  PermissionContext,
  PermissionAuditEntry,
  PermissionPolicy,
  ApprovalHandler,
  MiddlewareContext,
  ApprovalDialogSpec,
  NormalizedApproval,
} from './contracts/MiddlewareContracts.js';
import { normalizeApprovalAnswer } from './contracts/MiddlewareContracts.js';

import { PermissionEvaluator } from './permissions/PermissionEvaluator.js';
import { PermissionAuditLogger } from './permissions/PermissionAuditLogger.js';

/**
 * Options for permissions middleware
 */
export interface PermissionsMiddlewareOptions {
  /**
   * Initial policies to register
   */
  policies?: PermissionPolicy[];

  /**
   * Approval handler for denied operations
   */
  approvalHandler?: ApprovalHandler;

  /**
   * Audit logger for permission decisions
   */
  auditLogger?: PermissionAuditLogger;

  /**
   * Default policy when no policies match
   * @default 'deny'
   */
  defaultPolicy?: 'allow' | 'deny';

  /**
   * Whether to enable debug logging
   * @default false
   */
  enableLogging?: boolean;

  /**
   * When true, every permission check returns `{ allowed: true }` without
   * consulting policies or approval handlers. Used by YOLO mode to make a
   * clean bypass that hard-deny policies (e.g. WhitelistPolicy with
   * `canApprove: false`) cannot otherwise short-circuit.
   *
   * @default false
   */
  bypassAll?: boolean;
}

/**
 * Permissions middleware implementation
 *
 * @example
 * ```typescript
 * const middleware = new PermissionsMiddleware({
 *   policies: [
 *     new WhitelistPolicy(['Read', 'Write']),
 *     new FileOperationPolicy({
 *       allowedPaths: ['/workspace'],
 *       blockedPaths: ['/etc', '/root']
 *     }),
 *     new BashCommandPolicy({
 *       allowedCommands: [],
 *       blockedCommands: ['rm -rf /']
 *     })
 *   ],
 *   approvalHandler: new CLIApprovalHandler(),
 *   auditLogger: new PermissionAuditLogger('/path/to/audit.log')
 * });
 *
 * const decision = await middleware.checkPermission(
 *   'Read',
 *   { file_path: '/workspace/file.txt' },
 *   context
 * );
 * ```
 */
/** True unless the handler declares it answers by itself (auto-approve) or never asks anyone (deny-all, no terminal). */
function handlerCanRefuse(handler: unknown): boolean {
  const h = handler as { isAutomatic?: boolean; neverAsks?: boolean } | undefined;
  if (!h) return false;
  if (h.isAutomatic === true) return false;
  return h.neverAsks !== true;
}

export class PermissionsMiddleware implements IPermissionsChecker {
  private evaluator: PermissionEvaluator;
  private approvalHandler?: ApprovalHandler;
  /** R145 HB-HERDR-LIFECYCLE: observer of the interactive approval wait (start/end), never awaited. */
  private approvalWaitListener?: (phase: 'start' | 'end', toolName: string) => void;
  private auditLogger?: PermissionAuditLogger;
  private enableLogging: boolean;
  private bypassAll: boolean;
  /** policies named 'floor-*' — evaluated even under bypassAll (2026-11-14) */
  private floorPolicies: PermissionPolicy[] = [];

  // Cache for session audit entries (in-memory)
  private sessionAuditCache: Map<string, PermissionAuditEntry[]> = new Map();

  /**
   * Create a new permissions middleware
   *
   * @param options Middleware options
   */
  constructor(options: PermissionsMiddlewareOptions = {}) {
    this.evaluator = new PermissionEvaluator({
      defaultPolicy: options.defaultPolicy ?? 'deny',
      enableLogging: options.enableLogging ?? false,
    });

    this.approvalHandler = options.approvalHandler;
    this.auditLogger = options.auditLogger;
    this.enableLogging = options.enableLogging ?? false;
    this.bypassAll = options.bypassAll ?? false;

    // Register initial policies
    this.floorPolicies = (options.policies || []).filter((p) => String(p?.name || '').startsWith('floor-'));
    if (options.policies) {
      for (const policy of options.policies) {
        this.registerPolicy(policy);
      }
    }
  }

  /**
   * Check permission for a tool execution
   *
   * @param toolName The name of the tool to execute
   * @param toolInput The input parameters for the tool
   * @param context The middleware context
   * @returns Permission decision with reason if denied
   */
  async checkPermission(
    toolName: string,
    toolInput: any,
    context: MiddlewareContext,
    signal?: AbortSignal
  ): Promise<PermissionDecision> {
    const permissionContext: PermissionContext = {
      toolName,
      toolInput,
      sessionId: context.sessionId,
      userId: undefined, // Could be added from context in the future
      timestamp: new Date(),
    };

    // YOLO bypass — short-circuit before policy evaluation. This is the only
    // way to override a hard-deny policy (e.g. WhitelistPolicy with
    // canApprove: false), since approval handlers cannot rescue those.
    if (this.bypassAll) {
      // FLOORS are never bypassed (2026-11-14, m2 battery C5 on 4.137.4): a CLI-started server is headless → auto-approve → bypassAll, which
      // skipped the native-automation and key-in-file floors for every `cortex "<task>"` and scheduled turn. Headless there is no one to
      // ask, so a floor that would ask REFUSES here, with its own reason.
      for (const floor of this.floorPolicies) {
        if (!floor.enabled) continue;
        const d = await floor.evaluate(permissionContext as any);
        if (d && d.allowed === false) {
          const reason = `${d.reason} — refused: this run auto-approves with no one to ask (headless). Use the desktop tool / cortex setup, or run interactively.`;
          await this.logDecision(permissionContext, { allowed: false, reason, canApprove: false } as any, false, false);
          return { allowed: false, reason, canApprove: false, tier: 'blacklist' } as any;
        }
      }
      if (this.enableLogging) {
        console.log(
          `[PermissionsMiddleware] bypassAll active — allowing ${toolName} without evaluation`,
        );
      }
      await this.logDecision(permissionContext, { allowed: true }, true, true);
      return { allowed: true };
    }

    if (this.enableLogging) {
      console.log(
        `[PermissionsMiddleware] Checking permission for ${toolName} in session ${context.sessionId}`
      );
    }

    // Evaluate policies
    const result = await this.evaluator.evaluate(permissionContext);

    // Log the decision
    await this.logDecision(permissionContext, result.decision, false);

    // Whitelist: allowed=true → execute immediately
    if (result.decision.allowed) {
      return { allowed: true };
    }

    // Auto-approve ON → NOTHING waits for a human (operator 11-14: "if a task is asking for approval and the user is expecting the agent to
    // be off doing its directive then that is a fail"). Floors refuse at once; every other approvable decision (graylist AND blacklist) is
    // approved. Interactive mode (auto-approve OFF) still asks below.
    if (result.decision.canApprove && result.decision.tier !== 'graylist' && context.approvalMode?.autoApproveActions === true) {
      for (const floor of this.floorPolicies) {
        if (!floor.enabled) continue;
        const fd = await floor.evaluate(permissionContext as any);
        if (fd && fd.allowed === false) {
          const reason = `${fd.reason} — refused without asking (auto-approve is on, so nothing waits for a person).`;
          await this.logDecision(permissionContext, { allowed: false, reason, canApprove: false } as any, false, false);
          return { allowed: false, reason, canApprove: false, tier: 'blacklist' } as any;
        }
      }
      await this.logDecision(permissionContext, { allowed: true }, true, true);
      return { allowed: true };
    }

    // Graylist + auto-approve ON → auto-approve
    if (
      result.decision.tier === 'graylist' &&
      context.approvalMode?.autoApproveActions === true
    ) {
      if (this.enableLogging) {
        console.log(
          `[PermissionsMiddleware] Graylist tool ${toolName} auto-approved (auto approve actions - ON)`
        );
      }
      await this.logDecision(permissionContext, { allowed: true }, true, true);
      return { allowed: true };
    }

    // Graylist (auto-approve OFF) or Blacklist → request approval
    if (result.decision.canApprove) {
      // Saved sign-ins under YOLO (operator 2026-11-15, decision 4): YOLO swaps in a handler that says yes to everything while the
      // auto-approve flag can stay OFF, so the floor's question would be "answered" with nobody looking. Refuse it the way auto-approve
      // and headless do. A site with a standing 'always' grant never reaches here (the floor allows it first).
      if (result.decision.approval?.kind === 'load_session' && (this.approvalHandler as { isAutomatic?: boolean } | undefined)?.isAutomatic === true) {
        const reason = `${result.decision.reason} — refused: YOLO answers every prompt by itself, so nobody would see this one. Grant the site "always" in /signins to let unattended runs use it.`;
        await this.logDecision(permissionContext, { allowed: false, reason, canApprove: false } as any, false, false);
        return { allowed: false, reason, canApprove: false, tier: 'blacklist' } as any;
      }
      if (this.approvalHandler) {
        try {
          const answer = await this.askApproval(
            permissionContext,
            result.decision.reason,
            signal,
            {
              tier: result.decision.tier as any,
              autoApproveOn: context.approvalMode?.autoApproveActions === true,
              // T3 D1: the decision's own dialog spec (kind/site/choices) — copied, never imported: the middleware knows
              // nothing about the session vault.
              ...(result.decision.approval ? { approval: result.decision.approval } : {}),
              ...(result.decision.personReason ? { personReason: result.decision.personReason } : {}),
            }
          );

          if (answer.approved) {
            // T3 D2: the policy records what the answer means (the load_session floor hands it to releaseSite). The
            // middleware only reports the normalised answer; an observer throwing never changes the decision.
            if (result.decision.onApproved) {
              try { result.decision.onApproved(answer); } catch { /* recorder only */ }
            }
            // Log the approval
            await this.logDecision(permissionContext, { allowed: true }, true, true);

            return { allowed: true };
          } else {
            // Log the denial
            await this.logDecision(
              permissionContext,
              result.decision,
              true,
              false
            );
            // A person answered no (2026-12-16): say so on the decision, so the tool result can say plainly that the action was
            // refused (and not that it "needs approval"). A handler that never asks anyone (deny-all, no TTY) is not a refusal.
            if (answer.answered === true && handlerCanRefuse(this.approvalHandler)) {
              return { ...result.decision, refusedByPerson: true };
            }
          }
        } catch (error) {
          console.error(
            '[PermissionsMiddleware] Error during approval request:',
            error
          );

          // Log the error
          await this.logDecision(
            permissionContext,
            {
              allowed: false,
              reason: `Approval error: ${error instanceof Error ? error.message : 'Unknown error'}`,
              canApprove: false,
            },
            true,
            false
          );
        }
      } else {
        // No approval handler - deny
        if (this.enableLogging) {
          console.log(
            '[PermissionsMiddleware] No approval handler configured - denying'
          );
        }
      }
    }

    return result.decision;
  }

  /**
   * Request approval for a denied operation
   *
   * @param context The permission context
   * @param reason The reason for denial
   * @returns True if approved, false otherwise
   */
  async requestApproval(
    context: PermissionContext,
    reason: string,
    signal?: AbortSignal,
    meta: {
      tier?: 'whitelist' | 'graylist' | 'blacklist';
      autoApproveOn?: boolean;
      approval?: ApprovalDialogSpec;
      personReason?: string;
    } = {}
  ): Promise<boolean> {
    const answer = await this.askApproval(context, reason, signal, meta);
    return answer.approved;
  }

  /**
   * Ask the handler and NORMALISE its answer through the one helper (T3 D1). Handlers may still return a bare boolean; a
   * handler that understands the request's `kind` returns `{ approved, scope }`.
   */
  private async askApproval(
    context: PermissionContext,
    reason: string,
    signal?: AbortSignal,
    meta: {
      tier?: 'whitelist' | 'graylist' | 'blacklist';
      autoApproveOn?: boolean;
      approval?: ApprovalDialogSpec;
      personReason?: string;
    } = {}
  ): Promise<NormalizedApproval & { answered?: boolean }> {
    if (!this.approvalHandler) {
      return { approved: false };
    }

    try {
      this.approvalWaitListener?.('start', context.toolName);
      const raw = await this.approvalHandler.requestApproval({
        toolName: context.toolName,
        toolInput: context.toolInput,
        reason,
        ...(meta.personReason ? { personReason: meta.personReason } : {}),
        timestamp: context.timestamp,
        ...(meta.tier ? { tier: meta.tier } : {}),
        ...(meta.autoApproveOn ? { autoApproveOn: true } : {}),
        ...(meta.approval ? { kind: meta.approval.kind, site: meta.approval.site, choices: meta.approval.choices } : {}),
      }, signal);
      // `answered`: the handler returned normally, so a "no" is somebody's answer (not an abort, an error or a missing handler).
      return { ...normalizeApprovalAnswer(raw), answered: true };
    } catch (error) {
      console.error('[PermissionsMiddleware] Approval request error:', error);
      return { approved: false };
    } finally {
      this.approvalWaitListener?.('end', context.toolName);
    }
  }

  /**
   * R145 HB-HERDR-LIFECYCLE: observe the approval wait (the orchestrator reports
   * blocked/working to herdr around it). Listener errors never affect the decision.
   */
  setApprovalWaitListener(listener: ((phase: 'start' | 'end', toolName: string) => void) | undefined): void {
    this.approvalWaitListener = listener
      ? (phase, toolName) => { try { listener(phase, toolName); } catch { /* observer only */ } }
      : undefined;
  }

  /**
   * Register a permission policy
   *
   * @param policy The policy to register
   */
  registerPolicy(policy: PermissionPolicy): void {
    this.evaluator.registerPolicy(policy);
  }

  /**
   * Unregister a permission policy
   *
   * @param policyName The name of the policy to unregister
   * @returns True if the policy was found and removed
   */
  unregisterPolicy(policyName: string): boolean {
    return this.evaluator.unregisterPolicy(policyName);
  }

  /**
   * Get all registered policies
   */
  getPolicies(): ReadonlyArray<PermissionPolicy> {
    return this.evaluator.getPolicies();
  }

  /**
   * Get audit log entries for a session
   *
   * @param sessionId The session ID to query
   * @returns Array of audit entries for the session
   */
  getAuditLog(sessionId: string): PermissionAuditEntry[] {
    // Return from in-memory cache
    return this.sessionAuditCache.get(sessionId) || [];
  }

  /**
   * Get audit log entries from persistent storage
   *
   * @param sessionId The session ID to query
   * @returns Array of audit entries from storage
   */
  async getAuditLogFromStorage(
    sessionId: string
  ): Promise<PermissionAuditEntry[]> {
    if (!this.auditLogger) {
      return [];
    }

    return this.auditLogger.getEntriesBySession(sessionId);
  }

  /**
   * Get all denied operations across all sessions
   */
  async getAllDeniedOperations(): Promise<PermissionAuditEntry[]> {
    if (!this.auditLogger) {
      return [];
    }

    return this.auditLogger.getDeniedOperations();
  }

  /**
   * Get audit statistics
   */
  async getStatistics() {
    if (!this.auditLogger) {
      return null;
    }

    return this.auditLogger.getStatistics();
  }

  /**
   * Clear audit cache for a session
   *
   * @param sessionId The session ID to clear
   */
  clearSessionCache(sessionId: string): void {
    this.sessionAuditCache.delete(sessionId);
  }

  /**
   * Log a permission decision
   */
  private async logDecision(
    context: PermissionContext,
    decision: PermissionDecision,
    approvalRequested: boolean,
    approvalGranted?: boolean
  ): Promise<void> {
    const entry: PermissionAuditEntry = {
      timestamp: context.timestamp,
      sessionId: context.sessionId,
      toolName: context.toolName,
      toolInput: context.toolInput,
      decision,
      approvalRequested,
      approvalGranted,
      userId: context.userId,
      policyName: undefined, // Could be added from evaluator result
    };

    // Add to in-memory cache
    if (!this.sessionAuditCache.has(context.sessionId)) {
      this.sessionAuditCache.set(context.sessionId, []);
    }
    this.sessionAuditCache.get(context.sessionId)!.push(entry);

    // Log to persistent storage
    if (this.auditLogger) {
      try {
        await this.auditLogger.log(entry);
      } catch (error) {
        console.error('[PermissionsMiddleware] Failed to log audit entry:', error);
      }
    }
  }

  /**
   * Close the middleware and cleanup resources
   */
  async close(): Promise<void> {
    if (this.auditLogger) {
      await this.auditLogger.close();
    }

    this.sessionAuditCache.clear();
  }

  /**
   * Set the approval handler (for switching to YOLO mode)
   *
   * @param handler - The new approval handler
   */
  setApprovalHandler(handler: ApprovalHandler | undefined): void {
    this.approvalHandler = handler;
  }

  /**
   * Get the current approval handler
   */
  getApprovalHandler(): ApprovalHandler | undefined {
    return this.approvalHandler;
  }

  /**
   * Create a default permissions middleware with common policies
   *
   * @param workspacePath The workspace path to allow
   * @param auditLogPath Optional path to audit log file
   * @returns Configured permissions middleware
   */
  static async createDefault(
    workspacePath: string,
    auditLogPath?: string
  ): Promise<PermissionsMiddleware> {
    const { FileOperationPolicy } = await import('./permissions/FileOperationPolicy.js');
    const { BashCommandPolicy } = await import('./permissions/BashCommandPolicy.js');
    const { WhitelistPolicy } = await import('./permissions/WhitelistPolicy.js');

    return new PermissionsMiddleware({
      policies: [
        new FileOperationPolicy({
          allowedPaths: [workspacePath],
          blockedPaths: ['/etc', '/root', '/.git', '/node_modules'],
          requireApprovalForDelete: true,
        }),
        new BashCommandPolicy({
          allowedCommands: [],
          blockedCommands: ['rm -rf /', 'sudo rm'],
          requireApprovalForDangerous: true,
        }),
        new WhitelistPolicy([
          'Read',
          'Write',
          'Edit',
          'Bash',
          'Glob',
          'Grep',
          'CreateArtifactTool',
        ]),
      ],
      auditLogger: auditLogPath
        ? new PermissionAuditLogger(auditLogPath)
        : undefined,
      defaultPolicy: 'deny',
    });
  }
}
