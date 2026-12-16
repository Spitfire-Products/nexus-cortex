/**
 * Approval Dialog Component
 *
 * Renders a permission confirmation dialog for tool operations.
 * Shows tool name, file path, and action buttons.
 * For Edit tools, shows a diff preview before the approval options.
 */

import React from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import type { PendingApproval } from '../hooks/useReactApprovalHandler.js';
import { choicesForRequest, isLoadSessionRequest } from '../approvalChoices.js';
import { decideApprovalKey, initialApprovalInputState, approvalStrayHint, describeApproval, COMMAND_LINE_CAP, type ApprovalInputState } from '@nexus-cortex/core';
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
  // What the dialog says is decided in core (commands/approvalPresentation.ts): the question names the WHOLE action, the command text is shown
  // in full (wrapped, capped to the terminal), plain flags name what it could write / delete / reach, the reason is the short person sentence.
  const { stdout } = useStdout();
  const cols = stdout?.columns ?? 80;
  const rows = stdout?.rows ?? 24;
  const [expanded, setExpanded] = React.useState(false);
  const cap = Math.max(4, Math.min(COMMAND_LINE_CAP, rows - 20));
  const present = React.useMemo(
    () => describeApproval(request, { width: Math.max(20, cols - 8), expanded, maxLines: cap }),
    [request, cols, expanded, cap],
  );
  const expandable = !expanded && (present.hiddenLines > 0 || present.hiddenFlags > 0);

  // A load_session request asks the four-way question (once / session / always / no); everything else keeps the legacy three.
  const loadSession = isLoadSessionRequest(request);
  const choices = choicesForRequest(request);
  // Key policy: the one pure decision in core (commands/approvalInput.ts). Only the dialog's own keys answer; text typed into it and a Return
  // after that text decide nothing; keys in the first moments are type-ahead for the composer and are dropped; Esc / Ctrl+C always deny.
  const mode = React.useMemo(() => (loadSession ? { listCount: choices.length } : { expandable }), [loadSession, choices.length, expandable]);
  const keyState = React.useRef<ApprovalInputState>(initialApprovalInputState(Date.now()));
  const [view, setView] = React.useState<ApprovalInputState>(keyState.current);
  const answered = React.useRef(false);
  // A NEW request replaces this one without unmounting (React batches the null and the next request): it gets its own type-ahead window.
  React.useEffect(() => {
    keyState.current = initialApprovalInputState(Date.now());
    answered.current = false;
    setExpanded(false);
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
      case 'expand': setExpanded(true); return;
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
          <Text color={Colors.White} bold>{present.question}</Text>
        </Text>
      </Box>

      {/* Tool details */}
      <Box marginBottom={1} flexDirection="column">
        <Text dimColor>Tool: {request.toolName}</Text>
        {present.path !== '' && (
          <Text dimColor wrap="wrap">Path: {present.path}</Text>
        )}
        {present.commandText !== '' && (
          <Box flexDirection="column">
            <Text dimColor>Command:</Text>
            {present.commandLines.map((line, i) => (
              <Text key={`cmd-${i}`} dimColor={false} wrap="truncate-end">{'  ' + line}</Text>
            ))}
            {present.hiddenLines > 0 && (
              <Text color={Colors.AccentYellow}>{`  … ${present.hiddenLines} more line${present.hiddenLines === 1 ? '' : 's'} (press e to show all)`}</Text>
            )}
          </Box>
        )}
        {present.flagLine !== '' && (
          <Text color={Colors.AccentYellow} wrap="wrap">{present.flagLine}</Text>
        )}
        {present.reason !== '' && (
          <Text dimColor wrap="wrap">Reason: {present.reason}</Text>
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
            {present.reason || request.reason}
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
          {stray ? hint : loadSession ? 'Press 1-4, ↑/↓ + Enter, or Esc' : `Press 1/2/3, y/n, Enter, or Esc${expandable ? (present.hiddenLines > 0 ? ' · e shows the whole command' : ' · e lists every flag') : ''}`}
        </Text>
      </Box>
    </Box>
  );
};

export default ApprovalDialog;
