/**
 * Approval Dialog Component
 *
 * Renders a permission confirmation dialog for tool operations.
 * Shows tool name, file path, and action buttons.
 * For Edit tools, shows a diff preview before the approval options.
 */

import React from 'react';
import { Box, Text, useInput } from 'ink';
import type { PendingApproval } from '../hooks/useReactApprovalHandler.js';
import { choicesForRequest, isLoadSessionRequest } from '../approvalChoices.js';
import { decideApprovalKey, initialApprovalInputState, approvalStrayHint, type ApprovalInputState } from '@nexus-cortex/core';
import { Colors } from '@nexus-cortex/cli/dist/themes/colors.js';

export interface ApprovalDialogProps {
  pendingApproval: PendingApproval;
  onApprove: () => void;
  onDeny: () => void;
  onApproveAndYolo: () => void;
  /** Answer with a specific choice (the four-way load_session dialog). Omitted → the three legacy buttons only. */
  onChoose?: (choice: import('../approvalChoices.js').ApprovalChoice) => void;
}

/**
 * Extract a display-friendly file name from tool input
 */
function extractFileName(toolInput: any): string {
  if (toolInput?.file_path) {
    const parts = toolInput.file_path.split('/');
    return parts[parts.length - 1] || toolInput.file_path;
  }
  if (toolInput?.path) {
    const parts = toolInput.path.split('/');
    return parts[parts.length - 1] || toolInput.path;
  }
  if (toolInput?.command) {
    // For bash commands, show first part
    const cmd = toolInput.command.split(' ')[0];
    return cmd || 'command';
  }
  return 'operation';
}

/**
 * Get action verb based on tool name
 */
function getActionVerb(toolName: string): string {
  switch (toolName) {
    case 'Write':
      return 'create';
    case 'Edit':
      return 'edit';
    case 'Read':
      return 'read';
    case 'Bash':
      return 'run';
    case 'Glob':
    case 'Grep':
      return 'search';
    default:
      return 'execute';
  }
}

/**
 * Approval Dialog Component
 */
export const ApprovalDialog: React.FC<ApprovalDialogProps> = ({
  pendingApproval,
  onApprove,
  onDeny,
  onApproveAndYolo,
  onChoose,
}) => {
  const { request } = pendingApproval;
  const fileName = extractFileName(request.toolInput);
  const actionVerb = getActionVerb(request.toolName);

  // A load_session request asks the four-way question (once / session / always / no); everything else keeps the legacy three.
  const loadSession = isLoadSessionRequest(request);
  const choices = choicesForRequest(request);
  // Key policy: the one pure decision in core (commands/approvalInput.ts). Only the dialog's own keys answer; text typed into it and a Return
  // after that text decide nothing; keys in the first moments are type-ahead for the composer and are dropped; Esc / Ctrl+C always deny.
  const mode = React.useMemo(() => (loadSession ? { listCount: choices.length } : {}), [loadSession, choices.length]);
  const keyState = React.useRef<ApprovalInputState>(initialApprovalInputState(Date.now()));
  const [view, setView] = React.useState<ApprovalInputState>(keyState.current);
  const answered = React.useRef(false);
  // A NEW request replaces this one without unmounting (React batches the null and the next request): it gets its own type-ahead window.
  React.useEffect(() => {
    keyState.current = initialApprovalInputState(Date.now());
    answered.current = false;
    setView(keyState.current);
  }, [pendingApproval]);

  const pick = (index: number) => {
    const choice = choices[index];
    if (!choice) return;
    if (onChoose) { onChoose(choice); return; }
    // No onChoose wired: fall back to the legacy callbacks, which answer 'once' / 'no'.
    if (choice.value === 'no') onDeny(); else onApprove();
  };
  /** A refusal in a list dialog: the entry that refuses, never the highlighted one. */
  const refuse = () => {
    const no = choices.findIndex((c) => c.value === 'no');
    if (no >= 0 && onChoose) { onChoose(choices[no]!); return; }
    onDeny();
  };

  useInput((input, key) => {
    if (answered.current) return; // one answer per dialog, even if more keys arrive before it unmounts
    const r = decideApprovalKey(keyState.current, input, key, Date.now(), mode);
    keyState.current = r.state;
    setView((v) => (v.typed === r.state.typed && v.strayed === r.state.strayed && v.index === r.state.index ? v : r.state));
    switch (r.decision) {
      case 'approve': answered.current = true; onApprove(); return;
      case 'yolo': answered.current = true; onApproveAndYolo(); return;
      case 'deny': answered.current = true; if (loadSession) refuse(); else onDeny(); return;
      case 'choose': answered.current = true; pick(r.index ?? 0); return;
      default: return;
    }
  });
  const stray = view.strayed;
  const hint = stray ? approvalStrayHint(mode, view.typed.length > 0) : '';
  const cursor = loadSession ? view.index : stray ? 2 : 0;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={Colors.AccentYellow}
      paddingX={2}
      paddingY={1}
      marginY={1}
    >
      {/* Header */}
      <Box marginBottom={1}>
        <Text color={Colors.AccentYellow} bold>
          ⚠ Permission Required
        </Text>
      </Box>

      {/* Question */}
      <Box marginBottom={1}>
        <Text>
          Do you want to{' '}
          <Text color={Colors.AccentCyan}>{actionVerb}</Text>
          {' '}
          <Text color={Colors.White} bold>{fileName}</Text>
          ?
        </Text>
      </Box>

      {/* Tool details */}
      <Box marginBottom={1} flexDirection="column">
        <Text dimColor>Tool: {request.toolName}</Text>
        {request.toolInput?.file_path && (
          <Text dimColor>Path: {request.toolInput.file_path}</Text>
        )}
        {request.toolInput?.command && (
          <Text dimColor>Command: {request.toolInput.command.substring(0, 80)}{request.toolInput.command.length > 80 ? '...' : ''}</Text>
        )}
        {request.reason && (
          <Text dimColor>Reason: {request.reason}</Text>
        )}
        {request.tier === 'blacklist' && (
          <Text color={Colors.AccentYellow}>
            {request.autoApproveOn ? 'Asks even with auto-approve ON: ' : ''}this kind of action (dangerous command, screen/app automation) is always confirmed by you.
          </Text>
        )}
      </Box>

      {/* Options */}
      {loadSession ? (
        <Box flexDirection="column">
          <Text>
            {request.reason}
          </Text>
          {choices.map((c, i) => (
            <Text key={`${c.value}-${i}`}>
              <Text color={i === cursor ? Colors.AccentGreen : undefined} dimColor={i !== cursor}>
                {i === cursor ? '❯ ' : '  '}{i + 1}.
              </Text>
              {' '}{c.label}
            </Text>
          ))}
        </Box>
      ) : (
        <Box flexDirection="column">
          <Text>
            <Text color={cursor === 0 ? Colors.AccentGreen : undefined} dimColor={cursor !== 0}>{cursor === 0 ? '❯ ' : '  '}1.</Text> Yes
          </Text>
          <Text>
            <Text dimColor>  2.</Text> {request.autoApproveOn ? 'Yes (auto-approve is already ON)' : 'Yes, and auto-approve this session (shift+tab)'}
          </Text>
          <Text>
            <Text color={cursor === 2 ? Colors.AccentRed : undefined} dimColor={cursor !== 2}>{cursor === 2 ? '❯ ' : '  '}3.</Text> No, skip (esc)
          </Text>
        </Box>
      )}

      {/* Hint */}
      <Box marginTop={1}>
        <Text dimColor italic={!stray} color={stray ? Colors.AccentYellow : undefined}>
          {stray ? hint : loadSession ? 'Press 1-4, ↑/↓ + Enter, or Esc' : 'Press 1/2/3, y/n, Enter, or Esc'}
        </Text>
      </Box>
    </Box>
  );
};

export default ApprovalDialog;
