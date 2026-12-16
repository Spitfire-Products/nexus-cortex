/**
 * React/Ink-compatible Approval Handler
 *
 * This hook creates an ApprovalHandler that integrates with Ink's React-based UI
 * instead of using raw stdin like CLIApprovalHandler.
 *
 * The handler uses a callback pattern:
 * 1. When approval is needed, it sets pending approval state
 * 2. The UI renders a confirmation dialog
 * 3. When user responds, the handler resolves/rejects the pending promise
 */

import { useState, useCallback, useRef } from 'react';
import { answerFor, isLoadSessionRequest, type ApprovalAnswer, type ApprovalChoice } from '../approvalChoices.js';

/**
 * Request for tool approval (matches core's ApprovalRequest)
 */
export interface ApprovalRequest {
  toolName: string;
  toolInput: any;
  reason: string;
  /** the short person-facing reason (the dialog shows it instead of `reason`, which a tool may have written for the model) */
  personReason?: string;
  timestamp: Date;
  /** policy tier that asked; 'blacklist' always asks, even with auto-approve on (2026-11-14) */
  tier?: 'whitelist' | 'graylist' | 'blacklist';
  /** session auto-approve already ON */
  autoApproveOn?: boolean;
  /** 2026-11-14 (vault T3, D1): the policy wants its own four-way dialog (once / session / always / no) */
  kind?: 'load_session';
  /** the site the question is about (kind === 'load_session') */
  site?: string;
  /** the choices to render */
  choices?: ReadonlyArray<ApprovalChoice>;
}

/**
 * Handler interface for tool approval (matches core's ApprovalHandler). A bare boolean is the legacy answer; a
 * load_session request answers with { approved, scope }.
 */
export interface ApprovalHandler {
  requestApproval(request: ApprovalRequest): Promise<ApprovalAnswer>;
}

/**
 * Pending approval request with resolve/reject callbacks
 */
export interface PendingApproval {
  request: ApprovalRequest;
  resolve: (answer: ApprovalAnswer) => void;
}

/**
 * Return type for the useReactApprovalHandler hook
 */
export interface UseReactApprovalHandlerReturn {
  /** The ApprovalHandler to pass to the orchestrator */
  handler: ApprovalHandler;
  /** Current pending approval request (null if none) */
  pendingApproval: PendingApproval | null;
  /** Call to approve the pending request */
  approve: () => void;
  /** Call to deny the pending request */
  deny: () => void;
  /** Call to approve and enable auto-approve for the session */
  approveAndEnableYolo: () => void;
  /** Call to answer with a specific choice (the four-way load_session dialog) */
  choose: (choice: ApprovalChoice) => void;
}

/**
 * Hook that creates a React-compatible ApprovalHandler
 *
 * @param onYoloToggle - Callback when user wants to enable YOLO mode
 * @returns Handler and UI state for rendering approval dialogs
 *
 * @example
 * ```tsx
 * const { handler, pendingApproval, approve, deny } = useReactApprovalHandler();
 *
 * // Pass handler to orchestrator
 * orchestrator.setApprovalHandler(handler);
 *
 * // Render approval dialog when pendingApproval is not null
 * {pendingApproval && (
 *   <ApprovalDialog
 *     request={pendingApproval.request}
 *     onApprove={approve}
 *     onDeny={deny}
 *   />
 * )}
 * ```
 */
export function useReactApprovalHandler(
  onYoloToggle?: () => void
): UseReactApprovalHandlerReturn {
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const pendingRef = useRef<PendingApproval | null>(null);

  // Keep ref in sync for handler closure
  const updatePending = useCallback((pending: PendingApproval | null) => {
    pendingRef.current = pending;
    setPendingApproval(pending);
  }, []);

  // Approve the pending request ('once' for a load_session question, `true` for a plain one)
  const approve = useCallback(() => {
    if (pendingRef.current) {
      const { request, resolve } = pendingRef.current;
      resolve(isLoadSessionRequest(request) ? { approved: true, scope: 'once' } : true);
      updatePending(null);
    }
  }, [updatePending]);

  // Deny the pending request
  const deny = useCallback(() => {
    if (pendingRef.current) {
      pendingRef.current.resolve(false);
      updatePending(null);
    }
  }, [updatePending]);

  // Answer with a specific choice (the four-way load_session dialog)
  const choose = useCallback((choice: ApprovalChoice) => {
    if (pendingRef.current) {
      pendingRef.current.resolve(answerFor(choice));
      updatePending(null);
    }
  }, [updatePending]);

  // Approve and enable YOLO mode
  const approveAndEnableYolo = useCallback(() => {
    if (pendingRef.current) {
      const { request, resolve } = pendingRef.current;
      resolve(isLoadSessionRequest(request) ? { approved: true, scope: 'once' } : true);
      updatePending(null);
      onYoloToggle?.();
    }
  }, [updatePending, onYoloToggle]);

  // Create the handler object (stable reference)
  const handler = useRef<ApprovalHandler>({
    requestApproval: async (request: ApprovalRequest): Promise<ApprovalAnswer> => {
      return new Promise((resolve) => {
        updatePending({ request, resolve });
      });
    }
  }).current;

  return {
    handler,
    pendingApproval,
    approve,
    deny,
    approveAndEnableYolo,
    choose,
  };
}

export default useReactApprovalHandler;
