/**
 * Nexus Cortex - Main Application Component
 *
 * This is the entry point for the Ink-based UI, adapted from Gemini CLI
 * but wired to our @nexus-cortex/core orchestrator.
 *
 * Architecture:
 * - CortexApp (this file) - Application shell and state management
 * - useCortexStream - Bridge hook to orchestrator
 * - Gemini UI components - Rendering (DiffRenderer, InputPrompt, etc.)
 */

import React, {
  useState,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from 'react';
import fs, { realpathSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  Box,
  Text,
  useApp,
  useInput,
  useStdout,
  useStdin,
} from 'ink';
import { createInputBuffer, type InputBuffer } from './SimpleInputBuffer.js';
import { OrchestratorClient, type ReasoningEffort } from '@nexus-cortex/cli/dist/orchestrator/OrchestratorClient.js';
import { runningVersionLabel } from '../ui/runningVersion.js';
import { useCortexStream } from './hooks/useCortexStream.js';
import { useTerminalSize } from './hooks/useTerminalSize.js';
// useHistory hook removed - using orchestrator history directly
// import { useHistory } from './hooks/useHistoryManager.js';
import { useReactApprovalHandler } from './hooks/useReactApprovalHandler.js';
import { StreamingState, MessageType, type HistoryItem, type HistoryItemWithoutId } from './cortex-types.js';
import { Colors, setTheme, getThemeNames, getThemeDefinition, initializeTheme, persistModel, resolveSessionModel, type ThemeName } from '@nexus-cortex/cli/dist/themes/colors.js';
import { ApprovalDialog } from './components/ApprovalDialog.js';
import { InlineThinkingDisplay } from './components/ThinkingDisplay.js';
import { StreamDisplay } from './components/StreamDisplay.js';
import { UnifiedDiffDisplay } from './components/DiffPreview.js';
import { WritePreview } from './components/WritePreview.js';
import { DocumentPreview } from './components/DocumentPreview.js';
import { SimpleMarkdown } from './components/SimpleMarkdown.js';
import { CommandSuggestions } from './components/CommandSuggestions.js';
import { getSuggestions, type FlatCommand } from './commands/slashCommands.js';
import { InteractiveMenu } from '../commands/system-message/InteractiveMenu.js';
import { SystemMessageStore } from '@nexus-cortex/core/system-messages/SystemMessageStore.js';
import type { ModelDisplayInfo, InteractiveMenuDefinition, MenuResult } from '@nexus-cortex/core';
import { isModelFacingTool, modelFacingToolLine, TuiPresence } from '@nexus-cortex/core';
import { formatRetryLine, takeSecretReminderLines } from '@nexus-cortex/core';
import { loadPromptHistory, appendPromptHistory, pushHistory, reverseSearchOpen, reverseSearchType, reverseSearchBackspace, reverseSearchOlder, reverseSearchCurrent, reverseSearchLabel, type ReverseSearch } from '@nexus-cortex/core';
import { MentorshipConfigService, slashCommandRegistry, keymapFooterHint, askAnything, askDataFromText, ctrlOLabel, keyHelpFor, sessionModelText } from '@nexus-cortex/core';
import { InSessionScheduler } from '@nexus-cortex/core';
import { decideMidTurn, midTurnHint, decideIdleExit, idleExitHint, CTRL_C_EXIT_WINDOW_MS, installInternalLogFilter, type IdleExitArm } from '@nexus-cortex/core';
import {
  KeyTokenizer, applyEditKey, moveVertical, PasteStore, shouldCollapsePaste, pasteAtoms, decideIdleEsc,
  ESC_CLEAR_HINT, ESC_CLEAR_WINDOW_MS, INTERRUPTED_LINE, BRACKETED_PASTE_ON, BRACKETED_PASTE_OFF, noSlashMatchLine, ComposerUndo,
  type InputEvent, type KeyEvent, type EditState, type UndoKind,
} from '@nexus-cortex/core';
import { mergeAppendOnly, type PrintedLedger } from './appendOnly.js';
import { HistoryStatic } from './HistoryStatic.js';
import { takeEarlyInput } from './earlyInput.js';
import { clipCells } from '../ui/cellWidth.js';
import { ModelPickerDialog } from './components/ModelPickerDialog.js';
import { SigninsDialog } from './components/SigninsDialog.js';
import { SecretsDialog } from './components/SecretsDialog.js';
import { MenuRenderer } from './components/MenuRenderer.js';
import { SubAgentPanel, createSubAgentStateManager, type SubAgentState } from './components/SubAgentPanel.js';
import type { SubAgentEvent } from '@nexus-cortex/core';
import { ConfigMenu, configMenuFilter } from '../ui/InkConfigMenu.js';

// Get installation root from this file's location
// Use realpathSync to resolve symlinks (important for npm link)
// Compiled file is at: packages/cli/dist/ink-ui/CortexApp.js
// Installation root is 4 levels up: ink-ui -> dist -> cli -> packages -> root
const __filename = realpathSync(fileURLToPath(import.meta.url));
const __dirname = path.dirname(__filename);
const CLI_INSTALLATION_ROOT = path.join(__dirname, '..', '..', '..', '..');

// Import UI components (these come from Gemini CLI)
// We'll start with basics and add more as needed
// import { Header } from './components/Header.js';
// import { Footer } from './components/Footer.js';
// import { InputPrompt } from './components/InputPrompt.js';
// import { LoadingIndicator } from './components/LoadingIndicator.js';
// import { HistoryItemDisplay } from './components/HistoryItemDisplay.js';
// import { Help } from './components/Help.js';
// import { ThemeDialog } from './components/ThemeDialog.js';

/**
 * App configuration passed from entry point
 */
export interface CortexAppProps {
  modelId?: string;
  debug?: boolean;
  projectPath?: string;
  autoApprove?: boolean;
  initialPrompt?: string;
}

/** True while the "/" command menu is open: Tab belongs to the menu (complete), never to the reasoning toggle. */
const slashMenuOpen = { current: false };
/** The input box tells the app whether it holds text (Ctrl+C at an idle prompt clears it first) and how to clear it. */
export const composerBridge: { hasText: boolean; hasDraft: boolean; clear: () => void; showHint: (text: string | null) => void; togglePaste: () => boolean } = { hasText: false, hasDraft: false, clear: () => {}, showHint: () => {}, togglePaste: () => false };
/** Ink paints at most every 50 ms (20 fps) and a throttled frame can still be queued: wait this long so a frame drawn after a state change has reached the terminal. */
const FRAME_SETTLE_MS = 110;
const settleFrame = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, FRAME_SETTLE_MS));

/**
 * Compact header - CC-style 3-line display: name + model + cwd
 */
const CompactHeader: React.FC<{ model: string; cwd: string; version?: string }> = ({ model, cwd, version }) => {
  const home = process.env.HOME || '';
  const displayCwd = home && cwd.startsWith(home) ? '~' + cwd.slice(home.length) : cwd;

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box>
        <Text color={Colors.primary} bold>CORTEX</Text>
        <Text dimColor> · </Text>
        <Text color={Colors.AccentGreen}>{model}</Text>
        {version ? <Text dimColor> · {version}</Text> : null}
        <Text dimColor> · </Text>
        <Text color={Colors.AccentBlue}>{displayCwd}</Text>
      </Box>
      <Text dimColor>Tab: thinking | Shift+Tab: auto-approve | /help: commands | ESC: abort</Text>
    </Box>
  );
};

/**
 * Status Line component - displays at bottom below input
 * Shows model, status indicators, and keyboard shortcuts
 */
const StatusLine: React.FC<{
  model: string;
  autoApprove: boolean;
  showThinking: boolean;
  reasoningEffort?: ReasoningEffort;
  supportsReasoning?: boolean;
}> = ({ model, autoApprove, showThinking, reasoningEffort, supportsReasoning }) => {
  return (
    <Box marginTop={1}>
      <Text color={Colors.AccentGreen}>{model}</Text>
      {showThinking && <Text color={Colors.AccentBlue}> [Think]</Text>}
      {supportsReasoning && reasoningEffort && reasoningEffort !== 'none' && (
        <Text color={Colors.AccentPurple}> [R:{reasoningEffort}]</Text>
      )}
      {autoApprove && <Text color={Colors.AccentYellow}> [Auto-Approve]</Text>}
    </Box>
  );
};

/**
 * Format tool input for display (compact summary)
 */
function formatToolInputForDisplay(name: string, input: Record<string, any>): string {
  if (!input) return '';
  switch (name) {
    case 'Read':
    case 'Write':
    case 'Edit':
      return input.file_path || '';
    case 'Glob':
    case 'Grep':
      return input.pattern || '';
    case 'Bash':
      const cmd = input.command || '';
      return cmd.length > 50 ? cmd.slice(0, 50) + '...' : cmd;
    default:
      const first = Object.values(input).find(v => typeof v === 'string');
      if (first) {
        const s = String(first);
        return s.length > 50 ? s.slice(0, 50) + '...' : s;
      }
      return '';
  }
}

/**
 * Message display component - memoized to prevent re-renders on input changes
 */
const MessageDisplay: React.FC<{
  item: HistoryItem;
  terminalWidth: number;
  showThinking?: boolean;
  expandedDocuments?: Set<string>;
  documentContents?: Map<string, string | null>;
}> = React.memo(({ item, terminalWidth, showThinking = false, expandedDocuments = new Set(), documentContents = new Map() }) => {
  // Calculate content width accounting for prefix characters
  const contentWidth = Math.max(terminalWidth - 2, 40); // "◆ " or "❯ " = 2 chars

  switch (item.type) {
    case MessageType.User:
      return (
        <Box marginY={1}>
          <Text color={Colors.AccentBlue}>❯ </Text>
          <Text>{typeof item.userContent === 'string' ? item.userContent : item.userContent?.text}</Text>
        </Box>
      );

    case MessageType.Model:
      const modelItem = item as any;
      return (
        <Box marginY={1} flexDirection="column">
          {/* Show stored thinking if available - Claude Code bullet style */}
          {showThinking && modelItem.thought && (
            <InlineThinkingDisplay
              text={modelItem.thought}
              isComplete={true}
              width={terminalWidth}
            />
          )}
          <Box>
            <Text color={Colors.AccentGreen}>◆ </Text>
            <Box flexDirection="column" flexGrow={1} flexShrink={1}>
              <SimpleMarkdown text={modelItem.modelContent || ''} width={contentWidth} />
            </Box>
          </Box>
        </Box>
      );

    case MessageType.Error:
      return (
        <Box marginY={1}>
          <Text color={Colors.AccentRed}>✗ Error: </Text>
          <Text color={Colors.AccentRed}>{item.errorContent}</Text>
        </Box>
      );

    case MessageType.Info:
      return (
        <Box marginY={1} flexDirection="column">
          {item.markdown
            ? <SimpleMarkdown text={item.infoContent} width={contentWidth} />
            : <Text dimColor>ℹ {item.infoContent}</Text>}
        </Box>
      );

    case 'orchestrator': {
      // Render orchestrator message from core library
      const orchestratorItem = item as any;
      const msg = orchestratorItem.message;
      if (!msg) return null;

      const role = msg.message?.role || msg.type;
      const content = msg.message?.content;

      // User message - check for tool_result with Edit diff or Write preview first
      if (role === 'user') {
        // Check if this is a tool_result message with Edit diffs or Write previews
        if (Array.isArray(content)) {
          const editResults = content.filter((b: any) =>
            b.type === 'tool_result' &&
            b.tool_name?.toLowerCase() === 'edit' &&
            b.metadata?.diff &&
            !b.is_error
          );

          const writeResults = content.filter((b: any) =>
            b.type === 'tool_result' &&
            b.tool_name?.toLowerCase() === 'write' &&
            b.metadata?.writePreview &&
            !b.is_error
          );

          const documentResults = content.filter((b: any) =>
            b.type === 'tool_result' &&
            b.tool_name?.toLowerCase() === 'write' &&
            b.metadata?.documentPreview &&
            !b.is_error
          );

          if (editResults.length > 0 || writeResults.length > 0 || documentResults.length > 0) {
            // Render Edit tool results with diffs, Write tool results with previews, and Document previews
            return (
              <Box marginY={1} flexDirection="column">
                {editResults.map((block: any, i: number) => (
                  <Box key={`${msg.uuid}-edit-result-${i}`} marginLeft={2}>
                    <UnifiedDiffDisplay
                      diffString={block.metadata.diff}
                      filePath={block.metadata?.fileStats?.path || ''}
                      compact={false}
                      fileStats={block.metadata?.fileStats}
                    />
                  </Box>
                ))}
                {writeResults.map((block: any, i: number) => (
                  <Box key={`${msg.uuid}-write-result-${i}`} marginLeft={2}>
                    <WritePreview
                      filePath={block.metadata.writePreview.filePath}
                      content={block.metadata.writePreview.content}
                      lineCount={block.metadata.writePreview.lineCount}
                      byteSize={block.metadata.writePreview.byteSize}
                      language={block.metadata.writePreview.language}
                      terminalWidth={terminalWidth - 4}
                    />
                  </Box>
                ))}
                {documentResults.map((block: any, i: number) => {
                  const docId = `${msg.uuid}-doc-${i}`;
                  const isExpanded = expandedDocuments.has(docId);
                  const docContent = documentContents.get(docId);
                  return (
                    <Box key={docId} marginLeft={2}>
                      <DocumentPreview
                        docId={docId}
                        filePath={block.metadata.documentPreview.filePath}
                        lineCount={block.metadata.documentPreview.lineCount}
                        wordCount={block.metadata.documentPreview.wordCount}
                        isMarkdown={block.metadata.documentPreview.isMarkdown}
                        isExpanded={isExpanded}
                        content={docContent ?? undefined}
                        isLoading={isExpanded && !documentContents.has(docId)}
                        terminalWidth={terminalWidth - 2}
                      />
                    </Box>
                  );
                })}
              </Box>
            );
          }
        }

        // Regular user text message
        const text = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.find((b: any) => b.type === 'text')?.text || ''
            : '';
        if (!text) return null; // Skip empty tool_result messages
        return (
          <Box marginY={1}>
            <Text color={Colors.AccentBlue}>❯ </Text>
            <Text>{text}</Text>
          </Box>
        );
      }

      // Assistant message - render content blocks in order
      if (role === 'assistant' && Array.isArray(content)) {
        return (
          <Box marginY={1} flexDirection="column">
            {content.map((block: any, i: number) => {
              if (block.type === 'text' && block.text) {
                return (
                  <Box key={`${msg.uuid}-text-${i}`}>
                    <Text color={Colors.AccentGreen}>◆ </Text>
                    <Box flexDirection="column" flexGrow={1} flexShrink={1}>
                      <SimpleMarkdown text={block.text} width={contentWidth} />
                    </Box>
                  </Box>
                );
              }
              // Interleaved thinking - ALWAYS show (it's natural model output)
              // This is NOT controlled by Tab toggle - that's for extended thinking only
              if (block.type === 'thinking' && block.thinking) {
                // Determine thinking type for visual distinction
                const thinkingBlock = block as any;
                let thinkingType: 'native' | 'extended' | 'mentorship' = 'native';
                
                // Check metadata first (explicitly set during conversion)
                if (thinkingBlock.thinkingMetadata?.source) {
                  thinkingType = thinkingBlock.thinkingMetadata.source;
                } else if (thinkingBlock.signature) {
                  // Has signature = extended thinking (Opus + Tab)
                  thinkingType = 'extended';
                }
                
                return (
                  <InlineThinkingDisplay
                    key={`${msg.uuid}-thinking-${i}`}
                    text={block.thinking}
                    isComplete={true}
                    width={terminalWidth}
                    thinkingType={thinkingType}
                  />
                );
              }
              if (block.type === 'tool_use' && block.toolUse && isModelFacingTool(block.toolUse.name)) {
                // EndTurn: the model's attestation — one dim line, never the payload (core tools/toolDisplay.ts)
                return (
                  <Box key={`${msg.uuid}-tool-${i}`}>
                    <Text dimColor>  · {modelFacingToolLine(block.toolUse.name)}</Text>
                  </Box>
                );
              }
              if (block.type === 'tool_use' && block.toolUse) {
                const toolName = block.toolUse.name;
                const input = block.toolUse.input || {};
                const inputStr = formatToolInputForDisplay(toolName, input);
                return (
                  <Box key={`${msg.uuid}-tool-${i}`}>
                    <Text color={Colors.AccentCyan}>● </Text>
                    <Text bold>{toolName}</Text>
                    {inputStr && <Text dimColor> ({inputStr})</Text>}
                  </Box>
                );
              }
              if (block.type === 'tool_result' && isModelFacingTool(block.tool_name)) return null;
              if (block.type === 'tool_result') {
                const isError = block.is_error;
                const isEdit = block.tool_name?.toLowerCase() === 'edit';
                const isWrite = block.tool_name?.toLowerCase() === 'write';
                const hasDiff = block.metadata?.diff;
                const hasWritePreview = block.metadata?.writePreview;
                const filePath = block.metadata?.fileStats?.path || '';

                // For Edit tools with diff, show the diff inline
                if (isEdit && hasDiff && !isError) {
                  return (
                    <Box key={`${msg.uuid}-result-${i}`} flexDirection="column" marginLeft={2}>
                      <UnifiedDiffDisplay
                        diffString={block.metadata.diff}
                        filePath={filePath}
                        compact={false}
                        fileStats={block.metadata.fileStats}
                      />
                    </Box>
                  );
                }

                // For Write tools with preview, show the file content
                if (isWrite && hasWritePreview && !isError) {
                  return (
                    <Box key={`${msg.uuid}-result-${i}`} flexDirection="column" marginLeft={2}>
                      <WritePreview
                        filePath={block.metadata.writePreview.filePath}
                        content={block.metadata.writePreview.content}
                        lineCount={block.metadata.writePreview.lineCount}
                        byteSize={block.metadata.writePreview.byteSize}
                        language={block.metadata.writePreview.language}
                        terminalWidth={terminalWidth - 4}
                      />
                    </Box>
                  );
                }

                // For Write tools with document preview (markdown/txt), show collapsible preview
                const hasDocumentPreview = block.metadata?.documentPreview;
                if (isWrite && hasDocumentPreview && !isError) {
                  const docId = `${msg.uuid}-doc-${i}`;
                  const isExpanded = expandedDocuments.has(docId);
                  const docContent = documentContents.get(docId);
                  return (
                    <Box key={`${msg.uuid}-result-${i}`} flexDirection="column" marginLeft={2}>
                      <DocumentPreview
                        docId={docId}
                        filePath={block.metadata.documentPreview.filePath}
                        lineCount={block.metadata.documentPreview.lineCount}
                        wordCount={block.metadata.documentPreview.wordCount}
                        isMarkdown={block.metadata.documentPreview.isMarkdown}
                        isExpanded={isExpanded}
                        content={docContent ?? undefined}
                        isLoading={isExpanded && !documentContents.has(docId)}
                        terminalWidth={terminalWidth - 2}
                      />
                    </Box>
                  );
                }

                // For other tools or Edit without diff, show simple status
                return (
                  <Box key={`${msg.uuid}-result-${i}`} marginLeft={2}>
                    <Text dimColor>⎿ </Text>
                    <Text color={isError ? Colors.AccentRed : Colors.AccentGreen}>
                      {isError ? 'Error' : 'Done'}
                    </Text>
                  </Box>
                );
              }
              return null;
            })}
          </Box>
        );
      }

      return null;
    }

    case MessageType.ToolGroup: {
      // Render tool group with diffs for Edit tools and previews for Write tools
      const tools = (item as any).tools || [];
      return (
        <Box marginY={1} flexDirection="column">
          {tools.map((tool: any, i: number) => {
            const isEdit = tool.name?.toLowerCase() === 'edit';
            const isWrite = tool.name?.toLowerCase() === 'write';
            const hasDiff = tool.resultDisplay?.metadata?.diff;
            const hasWritePreview = tool.resultDisplay?.metadata?.writePreview;
            const isSuccess = tool.status === 'Success';
            const filePath = tool.resultDisplay?.metadata?.fileStats?.path || '';

            if (isEdit && isSuccess && hasDiff) {
              // Show full diff for Edit tools
              return (
                <Box key={`tool-${i}`} flexDirection="column">
                  <UnifiedDiffDisplay
                    diffString={tool.resultDisplay.metadata.diff}
                    filePath={filePath}
                    compact={false}
                    fileStats={tool.resultDisplay.metadata.fileStats}
                  />
                </Box>
              );
            }

            if (isWrite && isSuccess && hasWritePreview) {
              // Show file content preview for Write tools
              return (
                <Box key={`tool-${i}`} flexDirection="column">
                  <WritePreview
                    filePath={tool.resultDisplay.metadata.writePreview.filePath}
                    content={tool.resultDisplay.metadata.writePreview.content}
                    lineCount={tool.resultDisplay.metadata.writePreview.lineCount}
                    byteSize={tool.resultDisplay.metadata.writePreview.byteSize}
                    language={tool.resultDisplay.metadata.writePreview.language}
                    terminalWidth={terminalWidth}
                  />
                </Box>
              );
            }

            // Show document preview for markdown/text files
            const hasDocumentPreview = tool.resultDisplay?.metadata?.documentPreview;
            if (isWrite && isSuccess && hasDocumentPreview) {
              const docId = `${item.id}-tool-doc-${i}`;
              const isExpanded = expandedDocuments.has(docId);
              const docContent = documentContents.get(docId);
              return (
                <Box key={`tool-${i}`} flexDirection="column">
                  <DocumentPreview
                    docId={docId}
                    filePath={tool.resultDisplay.metadata.documentPreview.filePath}
                    lineCount={tool.resultDisplay.metadata.documentPreview.lineCount}
                    wordCount={tool.resultDisplay.metadata.documentPreview.wordCount}
                    isMarkdown={tool.resultDisplay.metadata.documentPreview.isMarkdown}
                    isExpanded={isExpanded}
                    content={docContent ?? undefined}
                    isLoading={isExpanded && !documentContents.has(docId)}
                    terminalWidth={terminalWidth}
                  />
                </Box>
              );
            }

            // Show simple tool result for non-Edit/Write tools
            return (
              <Box key={`tool-${i}`}>
                <Text color={isSuccess ? Colors.AccentGreen : Colors.AccentRed}>
                  {isSuccess ? '✓' : '✗'}{' '}
                </Text>
                <Text bold>{tool.name}</Text>
                {filePath && <Text dimColor> ({filePath})</Text>}
              </Box>
            );
          })}
        </Box>
      );
    }

    default:
      return null;
  }
});

// Display name for debugging
MessageDisplay.displayName = 'MessageDisplay';

/**
 * Enhanced Input component with proper cursor control and paste support
 *
 * Uses our SimpleInputBuffer for standalone input handling:
 * - Full cursor control: Left/Right for chars, Up/Down for lines
 * - Multi-line input: Ctrl+J adds new line, Enter submits
 * - Input history: Up/Down arrows navigate previous messages (when single-line)
 * - Slash command autocomplete: Shows suggestions when typing /
 * - Paste support via bracketed paste mode (raw stdin parsing)
 * - Visual cursor with inverse highlight
 *
 * Wrapped in React.memo to prevent re-renders from parent state changes
 */
export const EnhancedInput: React.FC<{
  /** prefillProvenance (§5.1): how this submission relates to the ghost prefill —
   *  'none' (never rendered since last submit) | 'shown' (rendered, typed
   *  independently) | 'inserted' (Tab/→-accepted, with or without edits). */
  onSubmit: (text: string, prefillProvenance: 'none' | 'shown' | 'inserted') => void;
  disabled: boolean;
  placeholder?: string;
  userMessages: readonly string[];
  prefillValue?: string | null;
  /** Text typed before the box existed (start-up): put into the box once, cursor at its end. */
  initialText?: string;
  /** A turn is running: Esc belongs to the app (it cancels the turn), not to this box. */
  streaming?: boolean;
}> = React.memo(({ onSubmit, disabled, placeholder = 'Type your message...', userMessages, prefillValue, initialText, streaming = false }) => {
  const { width: terminalWidth, height: terminalHeight } = useTerminalSize();
  const { stdin } = useStdin();
  // The box grows with the text up to this many lines, then scrolls inside (the cursor line stays in view)
  const capLines = Math.max(3, Math.min(10, terminalHeight - 10));
  const topLineRef = useRef(0);

  // Use our simple input buffer (state is managed internally)
  const bufferRef = useRef<InputBuffer | null>(null);
  if (!bufferRef.current) {
    bufferRef.current = createInputBuffer();
    if (initialText) bufferRef.current.setText(initialText);
  }
  const buffer = bufferRef.current;
  // Ctrl+Z / Alt+Z: the core undo history (the model fuzzycortex and the mid-turn composer use too). Every handled key / text / paste is observed
  // (handleKey / handleText below); the buffer keeps no history of its own.
  const undoRef = useRef<ComposerUndo | null>(null);
  if (!undoRef.current) undoRef.current = new ComposerUndo({ text: buffer.text, cursor: buffer.cursorIndex() });
  const undo = undoRef.current;
  const observe = (how: InputEvent | UndoKind) => undo.observe({ text: buffer.text, cursor: buffer.cursorIndex() }, how);

  // Force re-render when buffer changes
  const [, forceUpdate] = useState({});
  const triggerUpdate = useCallback(() => forceUpdate({}), []);

  // Ghost text (prediction autocomplete shown as dim text after cursor)
  const [ghostText, setGhostText] = useState<string | null>(null);
  const lastPrefillRef = useRef<string | null>(null);
  // §5.1 prefill provenance for the CURRENT composition (reset on submit):
  // ghostSeenRef — a ghost was rendered at any point since the last submit
  // (even if later dismissed by typing/Escape): submission = 'shown'.
  // ghostInsertedRef — the user Tab/→-accepted the ghost (edits after
  // insertion don't clear it — anchoring already happened): 'inserted'.
  const ghostSeenRef = useRef(false);
  const ghostInsertedRef = useRef(false);
  useEffect(() => {
    if (prefillValue && prefillValue !== lastPrefillRef.current) {
      setGhostText(prefillValue);
      ghostSeenRef.current = true;
      lastPrefillRef.current = prefillValue;
    } else if (!prefillValue) {
      setGhostText(null);
      lastPrefillRef.current = null;
    }
  }, [prefillValue]);

  // Input history state
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [originalValue, setOriginalValue] = useState('');

  // Command suggestions state
  const [suggestions, setSuggestions] = useState<FlatCommand[]>([]);
  const [suggestionIndex, setSuggestionIndex] = useState(0);

  // Derived state
  const text = buffer.text;
  const lines = buffer.lines;
  const lineCount = lines.length;
  const isMultiLine = lineCount > 1;
  const [cursorRow, cursorCol] = buffer.cursor;
  const showSuggestions = suggestions.length > 0 && text.startsWith('/');
  composerBridge.hasText = text.length > 0;
  composerBridge.hasDraft = text.trim().length > 0;   // the in-session scheduler: a draft holds a due job back until the person has been quiet for the long grace
  composerBridge.showHint = (t) => setExitHintText(t);
  composerBridge.clear = () => { buffer.setText(''); pastes.clear(); undo.reset(); setSuggestions([]); setSuggestionIndex(0); setHistoryIndex(-1); setOriginalValue(''); triggerUpdate(); };
  // Ctrl+O (app-level key handler): a collapsed paste in the box is expanded (an expanded one collapsed again) before the key means documents (core PasteStore.toggleAt)
  composerBridge.togglePaste = () => {
    const r = pastes.toggleAt(buffer.text, buffer.cursorIndex());
    if (!r) return false;
    buffer.replace(r.text, r.cursor);
    observe('replace');
    triggerUpdate();
    return true;
  };
  const noMatchLine = !isMultiLine && text.startsWith('/') && text.length > 1 && !/\s/.test(text) && suggestions.length === 0 ? noSlashMatchLine(text) : null;
  slashMenuOpen.current = showSuggestions; // the app-level Tab (extended reasoning) must not fire while Tab completes a command here

  // Update suggestions when text changes
  useEffect(() => {
    if (text.startsWith('/') && !isMultiLine) {
      const newSuggestions = getSuggestions(text); // No limit - allow scrolling through all commands
      setSuggestions(newSuggestions);
      setSuggestionIndex(prev =>
        prev >= newSuggestions.length ? Math.max(0, newSuggestions.length - 1) : prev
      );
    } else {
      setSuggestions([]);
      setSuggestionIndex(0);
    }
  }, [text, isMultiLine]);

  // Refs for current state in event handler
  const stateRef = useRef({ historyIndex, originalValue, suggestions, suggestionIndex, text, cursorRow, lineCount });
  stateRef.current = { historyIndex, originalValue, suggestions, suggestionIndex, text, cursorRow, lineCount };

  // ---- keyboard ------------------------------------------------------------------------------------------------------------------------
  // Bytes -> keys in the core tokenizer (several keys in one read, a paste of any size, a key cut across reads, UTF-8 cut across reads) and
  // every editing key through the core line editor, exactly as fuzzycortex does. Ink's own useInput stays for the other components; this
  // composer reads the stream itself (Ink delivers one chunk as one key, which is what broke batched keys and pastes).
  const tokenizer = useRef(new KeyTokenizer()).current;
  const pastes = useRef(new PasteStore()).current;
  const killRef = useRef('');
  const lastEscHintRef = useRef(0);
  const escHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [escHint, setEscHint] = useState(false);
  const [exitHintText, setExitHintText] = useState<string | null>(null);   // "Press Ctrl+C again to exit" (set from the app-level key handler)
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const editOpts = useMemo(() => ({ atoms: pasteAtoms }), []);

  // Enable bracketed paste mode when component mounts
  useEffect(() => {
    if (disabled) return;
    process.stdout.write(BRACKETED_PASTE_ON);
    return () => { process.stdout.write(BRACKETED_PASTE_OFF); };
  }, [disabled]);

  const showEscHint = useCallback((on: boolean) => {
    setEscHint(on);
    if (escHintTimer.current) { clearTimeout(escHintTimer.current); escHintTimer.current = null; }
    if (on) escHintTimer.current = setTimeout(() => { escHintTimer.current = null; lastEscHintRef.current = 0; setEscHint(false); }, ESC_CLEAR_WINDOW_MS);
  }, []);

  const resetComposition = useCallback((forgetPastes: boolean = true) => {
    if (forgetPastes) pastes.clear();   // a cleared box keeps its pasted blocks known: Ctrl+Z may bring a placeholder back
    setHistoryIndex(-1);
    setOriginalValue('');
    setSuggestions([]);
    setSuggestionIndex(0);
  }, [pastes]);

  // Ctrl+R (core promptHistory reducer, the same one fuzzycortex uses): the box shows the match, the footer row the search line. Enter ACCEPTS the match
  // into the box (it is not sent); Esc puts back what was typed; Ctrl+R again = the next older match; any other key accepts the match and is not otherwise handled.
  const rsearchRef = useRef<ReverseSearch | null>(null);
  const [searchLine, setSearchLine] = useState<string | null>(null);
  const userMessagesRef = useRef(userMessages);
  userMessagesRef.current = userMessages;
  const showSearch = useCallback(() => {
    const rs = rsearchRef.current;
    if (!rs) { setSearchLine(null); return; }
    const cur = reverseSearchCurrent(rs) ?? '';
    buffer.replace(cur, cur.length);
    setSearchLine(reverseSearchLabel(rs, Math.max(20, (process.stdout.columns || 80) - 4)));
    triggerUpdate();
  }, [buffer, triggerUpdate]);
  const endSearch = useCallback((accept: boolean) => {
    const rs = rsearchRef.current;
    if (!rs) return;
    const cur = reverseSearchCurrent(rs);
    const next = accept && cur !== null ? cur : rs.draft;
    rsearchRef.current = null;
    buffer.replace(next, next.length);
    setSearchLine(null);
    setHistoryIndex(-1);
    triggerUpdate();
  }, [buffer, triggerUpdate]);

  const handleKeyCore = useCallback((ev: KeyEvent) => {
    const state = stateRef.current;
    const k = ev.key;
    if (rsearchRef.current) {
      if (k === 'escape' || (ev.ctrl && (k === 'c' || k === 'g'))) { endSearch(false); return; }
      if (ev.ctrl && !ev.alt && k === 'r') { rsearchRef.current = reverseSearchOlder(rsearchRef.current); showSearch(); return; }
      if (k === 'backspace' && !ev.alt && !ev.ctrl) { rsearchRef.current = reverseSearchBackspace(rsearchRef.current); showSearch(); return; }
      endSearch(true);   // Enter and every other key
      return;
    }
    if (ev.ctrl && !ev.alt && !ev.shift && k === 'r') {
      if (userMessagesRef.current.length === 0) return;
      rsearchRef.current = reverseSearchOpen(userMessagesRef.current, buffer.text);
      setSuggestions([]); setSuggestionIndex(0);
      showSearch();
      return;
    }
    const showingSuggestions = state.suggestions.length > 0 && buffer.text.startsWith('/');
    const edited = () => { if (state.historyIndex !== -1) setHistoryIndex(-1); triggerUpdate(); };

    // Esc ends the "esc again" window for every other key
    if (k !== 'escape' && lastEscHintRef.current) { lastEscHintRef.current = 0; showEscHint(false); }

    // Submit on Enter (a backslash right before the cursor makes it a line break instead)
    if (k === 'enter' && !ev.alt && !ev.shift && !ev.ctrl) {
      if (showingSuggestions) {
        const selected = state.suggestions[state.suggestionIndex];
        if (selected) {
          // Slash-command pick: control action, not a conversational turn —
          // provenance 'none'; ghost refs deliberately NOT reset (a seen ghost
          // can still anchor the next real message after e.g. /model).
          onSubmit(selected.fullPath, 'none');
          buffer.setText('');
          undo.reset();
          resetComposition();
        }
      } else if (buffer.text.slice(0, buffer.cursorIndex()).endsWith('\\')) {
        const idx = buffer.cursorIndex();
        buffer.replace(buffer.text.slice(0, idx - 1) + '\n' + buffer.text.slice(idx), idx);
        edited();
        return;
      } else if (buffer.text.trim()) {
        // §5.1 provenance of this submission relative to the ghost prefill
        const provenance: 'none' | 'shown' | 'inserted' = ghostInsertedRef.current
          ? 'inserted'
          : ghostSeenRef.current ? 'shown' : 'none';
        ghostSeenRef.current = false;
        ghostInsertedRef.current = false;
        const sent = pastes.expand(buffer.text);   // a collapsed paste is sent in full
        onSubmit(sent, provenance);
        buffer.setText('');
        undo.reset();   // sent: nothing of it can be undone back into the box
        resetComposition();
        if (ghostText) setGhostText(null);
      }
      triggerUpdate();
      return;
    }

    // Tab: complete the command / accept the prediction. (Shift+Tab and plain Tab with nothing to complete are the app's: reasoning /
    // auto-approve live in the app-level handler.)
    if (k === 'tab') {
      if (ev.shift) return;
      if (showingSuggestions) {
        const selected = state.suggestions[state.suggestionIndex];
        if (selected) {
          buffer.setText(selected.fullPath + ' ');
          setSuggestions([]);
          setSuggestionIndex(0);
        }
        triggerUpdate();
      } else if (ghostText) {
        buffer.setText(buffer.text + ghostText);
        ghostInsertedRef.current = true;
        setGhostText(null);
        triggerUpdate();
      }
      return;
    }

    // Esc (core decideIdleEsc, same rule as fuzzycortex). A running turn is cancelled by the app-level handler; this composer only closes what
    // is open here: the prediction, the "/" menu, a history walk — and otherwise asks for a second Esc before it throws text away.
    if (k === 'escape') {
      if (ghostText) { setGhostText(null); triggerUpdate(); return; }
      if (showingSuggestions) { setSuggestions([]); setSuggestionIndex(0); triggerUpdate(); return; }
      if (state.historyIndex !== -1) { setHistoryIndex(-1); buffer.setText(state.originalValue); triggerUpdate(); return; }
      if (streamingRef.current) return;
      const now = Date.now();
      const action = decideIdleEsc({ hasText: buffer.text.length > 0, menuOpen: false, lastHintMs: lastEscHintRef.current, nowMs: now });
      if (action === 'hint') { lastEscHintRef.current = now; showEscHint(true); }
      else if (action === 'clear') { buffer.setText(''); lastEscHintRef.current = 0; showEscHint(false); resetComposition(false); triggerUpdate(); }
      return;
    }

    // Up / Down: the menu, then the text (line by line), then the history
    if ((k === 'up' || k === 'down') && !ev.alt && !ev.ctrl && !ev.shift) {
      if (showingSuggestions) {
        if (k === 'up') setSuggestionIndex(i => Math.max(0, i - 1));
        else setSuggestionIndex(i => Math.min(state.suggestions.length - 1, i + 1));
        return;
      }
      const r = applyEditKey({ text: buffer.text, cursor: buffer.cursorIndex() }, ev, editOpts);
      if (r.handled) { buffer.replace(r.state.text, r.state.cursor); triggerUpdate(); return; }
      if (k === 'up') {
        if (userMessages.length === 0) return;
        if (state.historyIndex === -1) {
          setOriginalValue(buffer.text);
          setHistoryIndex(0);
          buffer.replace(userMessages[userMessages.length - 1] || '', 0);   // cursor at the start: the next Up walks on to the older entry (as in fuzzycortex)
        } else if (state.historyIndex < userMessages.length - 1) {
          const newIndex = state.historyIndex + 1;
          setHistoryIndex(newIndex);
          buffer.replace(userMessages[userMessages.length - 1 - newIndex] || '', 0);
        }
        triggerUpdate();
        return;
      }
      // Down at the very end: newer history, then what was being typed
      if (state.historyIndex === -1) return;
      if (state.historyIndex === 0) { setHistoryIndex(-1); buffer.setText(state.originalValue); }
      else { const newIndex = state.historyIndex - 1; setHistoryIndex(newIndex); buffer.setText(userMessages[userMessages.length - 1 - newIndex] || ''); }
      triggerUpdate();
      return;
    }

    // The right arrow at the end of the text accepts the prediction
    if (k === 'right' && !ev.alt && !ev.ctrl) {
      const atEnd = buffer.cursorIndex() >= buffer.text.length;
      if (atEnd && ghostText) {
        buffer.setText(buffer.text + ghostText);
        ghostInsertedRef.current = true;
        setGhostText(null);
        triggerUpdate();
        return;
      }
    }

    // Alt/Ctrl + Up/Down: five lines
    if ((k === 'up' || k === 'down') && (ev.alt || ev.ctrl)) {
      let st: EditState = { text: buffer.text, cursor: buffer.cursorIndex() };
      for (let n = 0; n < 5; n++) { const r = moveVertical(st, k); if (!r.moved) break; st = r.state; }
      buffer.replace(st.text, st.cursor);
      triggerUpdate();
      return;
    }

    // Every other key: the shared line editor (moves, deletes, kills, Ctrl+J, Alt+Enter, Home/End, word moves)
    const r = applyEditKey({ text: buffer.text, cursor: buffer.cursorIndex(), kill: killRef.current }, ev, editOpts);
    if (!r.handled) return;
    killRef.current = r.state.kill ?? killRef.current;
    if (r.state.text !== buffer.text) { ghostText && setGhostText(null); buffer.replace(r.state.text, r.state.cursor); edited(); }
    else { buffer.replace(r.state.text, r.state.cursor); triggerUpdate(); }
  }, [buffer, undo, ghostText, onSubmit, userMessages, triggerUpdate, resetComposition, showEscHint, editOpts, endSearch, showSearch]);

  // The one entry for a key: Ctrl+Z / Alt+Z (Ctrl+Shift+Z where the terminal sends it apart) are the undo history's; every other key goes to
  // handleKeyCore and the box as it is afterwards is observed (core undoHistory decides what is a step). While Ctrl+R is open the box shows
  // a match, not an edit: nothing is recorded until the search ends, then the result is one step against the draft.
  const applyUndoAction = useCallback((act: 'undo' | 'redo') => {
    if (lastEscHintRef.current) { lastEscHintRef.current = 0; showEscHint(false); }
    const snap = act === 'undo' ? undo.undo() : undo.redo();
    if (snap) { setGhostText(null); buffer.replace(snap.text, snap.cursor); setHistoryIndex(-1); }
    triggerUpdate();
  }, [buffer, undo, showEscHint, triggerUpdate]);
  const handleKey = useCallback((ev: KeyEvent) => {
    if (!rsearchRef.current) {
      const act = undo.keyAction(ev);
      if (act) { applyUndoAction(act); return; }
    }
    const wasSearching = rsearchRef.current !== null;
    handleKeyCore(ev);
    if (rsearchRef.current) return;
    observe(wasSearching ? 'replace' : ev);
  }, [buffer, undo, handleKeyCore, applyUndoAction]);

  const handleText = useCallback((text: string, isPaste: boolean) => {
    // Option+Z typed as the character Ω (a terminal that does not send Option as Escape): core says it is redo while there is something to redo
    if (!isPaste && !rsearchRef.current) {
      const act = undo.keyAction({ kind: 'text', text });
      if (act) { applyUndoAction(act); return; }
    }
    if (lastEscHintRef.current) { lastEscHintRef.current = 0; showEscHint(false); }
    let clean = '';
    for (const ch of text.replace(/\t/g, '  ')) { const c = ch.codePointAt(0) ?? 0; if ((c >= 0x20 && c !== 0x7f && !(c >= 0x80 && c <= 0x9f)) || c === 0x0a) clean += ch; }
    if (isPaste) clean = clean.replace(/\n+$/, '');
    if (!clean) return;
    if (rsearchRef.current) {
      if (!isPaste) { rsearchRef.current = reverseSearchType(rsearchRef.current, clean.replace(/\n/g, ' ')); showSearch(); return; }
      endSearch(true);
    }
    if (ghostText) setGhostText(null);
    const ins = isPaste && shouldCollapsePaste(clean) ? pastes.add(clean) : clean;
    buffer.insert(ins, { isPaste });
    observe(isPaste ? 'paste' : 'type');
    if (stateRef.current.historyIndex !== -1) setHistoryIndex(-1);
    triggerUpdate();
  }, [buffer, undo, ghostText, pastes, triggerUpdate, showEscHint, endSearch, showSearch, applyUndoAction]);

  useEffect(() => {
    if (!stdin || disabled) return;
    const dispatch = (ev: InputEvent) => {
      if (ev.kind === 'key') handleKey(ev);
      else handleText(ev.text, ev.kind === 'paste');
    };
    const onData = (data: string | Buffer) => {
      if (holdTimer.current) { clearTimeout(holdTimer.current); holdTimer.current = null; }
      for (const ev of tokenizer.push(data)) dispatch(ev);
      const pend = tokenizer.pending();
      if (pend !== 'none') {
        holdTimer.current = setTimeout(() => {
          holdTimer.current = null;
          for (const ev of tokenizer.flush()) dispatch(ev);
        }, pend === 'escape' ? 30 : 1000);
      }
    };
    stdin.on('data', onData);
    return () => {
      stdin.removeListener('data', onData);
      if (holdTimer.current) { clearTimeout(holdTimer.current); holdTimer.current = null; }
    };
  }, [stdin, disabled, tokenizer, handleKey, handleText]);

  // Render text with cursor highlighting
  const renderContent = () => {
    if (!text) {
      if (ghostText && !disabled) {
        // Empty buffer with ghost text: show cursor then dim prediction
        return (
          <Text>
            <Text inverse>{ghostText.charAt(0)}</Text>
            <Text dimColor>{ghostText.slice(1)}</Text>
          </Text>
        );
      }
      // When showing placeholder: show cursor position with first char highlighted
      // one row: a longer hint would wrap and change the height of the box under a narrow window
      const displayPlaceholder = clipCells(placeholder || 'Type your message...', Math.max(8, terminalWidth - 6));
      return (
        <Text>
          {!disabled && <Text inverse>{displayPlaceholder.charAt(0) || ' '}</Text>}
          <Text dimColor>{disabled ? displayPlaceholder : displayPlaceholder.slice(1)}</Text>
        </Text>
      );
    }

    // scroll window over the lines (stable while the cursor stays inside it)
    let windowTop = Math.min(topLineRef.current, Math.max(0, lines.length - capLines));
    if (cursorRow < windowTop) windowTop = cursorRow;
    if (cursorRow >= windowTop + capLines) windowTop = cursorRow - capLines + 1;
    topLineRef.current = windowTop;
    const isLastLine = (idx: number) => idx === lines.length - 1;
    const showGhostOnLine = (idx: number) =>
      ghostText && !disabled && isLastLine(idx) && idx === cursorRow
      && cursorCol >= (lines[idx] || '').length;

    return (
      <Box flexDirection="column">
        {lines.map((line, lineIdx) => {
          if (lineIdx < windowTop || lineIdx >= windowTop + capLines) return null;
          const isOnCursorLine = lineIdx === cursorRow;

          if (!isOnCursorLine || disabled) {
            return (
              <Text key={lineIdx} color={disabled ? Colors.Gray : undefined}>
                {line || ' '}
              </Text>
            );
          }

          // Render line with cursor
          const lineLen = line.length;
          const before = line.slice(0, cursorCol);
          const cursorChar = cursorCol < lineLen ? line.slice(cursorCol, cursorCol + 1) : ' ';
          const after = cursorCol < lineLen ? line.slice(cursorCol + 1) : '';

          return (
            <Text key={lineIdx}>
              {before}
              <Text inverse>{cursorChar}</Text>
              {after}
              {showGhostOnLine(lineIdx) && <Text dimColor>{ghostText}</Text>}
            </Text>
          );
        })}
      </Box>
    );
  };

  // Determine border color based on mode
  const getBorderColor = () => {
    if (disabled) return Colors.Gray;
    if (showSuggestions) return Colors.AccentGreen;
    if (historyIndex !== -1 || searchLine !== null) return Colors.AccentYellow;
    return Colors.AccentCyan;
  };

  return (
    <Box flexDirection="column">
      {/* Command suggestions dropdown (shown above input) */}
      {showSuggestions && (
        <CommandSuggestions
          suggestions={suggestions}
          selectedIndex={suggestionIndex}
          maxVisible={8}
        />
      )}

      {/* Input box with horizontal borders only */}
      <Box flexDirection="column">
        {/* Top border */}
        <Text color={getBorderColor()}>{'─'.repeat(Math.max(terminalWidth - 2, 40))}</Text>

        {/* Content area */}
        <Box paddingX={1} minHeight={1}>
          {renderContent()}
        </Box>

        {/* Bottom border */}
        <Text color={getBorderColor()}>{'─'.repeat(Math.max(terminalWidth - 2, 40))}</Text>
      </Box>

      {/* Status hints */}
      <Box paddingX={1}>
        {searchLine !== null && <Text dimColor color={Colors.AccentYellow}>{searchLine}</Text>}
        {searchLine === null && showSuggestions && (
          <Text dimColor color={Colors.AccentGreen}>
            ↑↓ select • Tab complete • Enter execute • Esc close
          </Text>
        )}
        {searchLine === null && !showSuggestions && historyIndex !== -1 && (
          <Text dimColor color={Colors.AccentYellow}>
            History [{historyIndex + 1}/{userMessages.length}] • ↓ newer • Esc cancel
          </Text>
        )}
        {searchLine === null && !showSuggestions && noMatchLine && (
          <Text dimColor>{noMatchLine}</Text>
        )}
        {searchLine === null && !showSuggestions && exitHintText && (
          <Box flexGrow={1} justifyContent="flex-end"><Text dimColor>{exitHintText}</Text></Box>
        )}
        {searchLine === null && !showSuggestions && !exitHintText && !noMatchLine && escHint && historyIndex === -1 && (
          <Box flexGrow={1} justifyContent="flex-end"><Text dimColor>{ESC_CLEAR_HINT}</Text></Box>
        )}
        {searchLine === null && !showSuggestions && !exitHintText && !noMatchLine && !escHint && isMultiLine && historyIndex === -1 && (
          <Text dimColor>
            {lineCount} lines • line {cursorRow + 1}{lineCount > capLines ? ` (showing ${topLineRef.current + 1}-${Math.min(lineCount, topLineRef.current + capLines)})` : ''} • {pastes.ctrlOTarget(text) === 'documents' ? '←→↑↓ cursor • Ctrl+A/E start/end' : `Ctrl+O ${ctrlOLabel(pastes.ctrlOTarget(text))}`} • Enter send
          </Text>
        )}
        {searchLine === null && !showSuggestions && !exitHintText && !noMatchLine && !escHint && !isMultiLine && historyIndex === -1 && !ghostText && (
          <Text dimColor>
            {keymapFooterHint('ink-app', { ctrlO: ctrlOLabel(pastes.ctrlOTarget(text)) })}
          </Text>
        )}
        {searchLine === null && ghostText && !showSuggestions && historyIndex === -1 && (
          <Text dimColor>
            Tab or → accept prediction • Esc dismiss • type to replace
          </Text>
        )}
      </Box>
    </Box>
  );
});

// Display name for debugging
EnhancedInput.displayName = 'EnhancedInput';

/**
 * Loading spinner component
 */
const LoadingSpinner: React.FC<{ text?: string }> = ({ text = 'Thinking...' }) => {
  const [frame, setFrame] = useState(0);
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

  useEffect(() => {
    const timer = setInterval(() => {
      setFrame(f => (f + 1) % frames.length);
    }, 80);
    return () => clearInterval(timer);
  }, []);

  return (
    <Text color={Colors.AccentCyan}>
      {frames[frame]} {text}
    </Text>
  );
};

/**
 * Theme Picker Dialog Component
 *
 * Interactive theme selection with live preview colors
 */
const ThemePickerDialog: React.FC<{
  themes: ThemeName[];
  currentTheme: ThemeName;
  onSelect: (theme: ThemeName) => void;
  onCancel: () => void;
}> = ({ themes, currentTheme, onSelect, onCancel }) => {
  const [selectedIndex, setSelectedIndex] = useState(() =>
    Math.max(0, themes.indexOf(currentTheme))
  );

  const selectedTheme = themes[selectedIndex] || themes[0];
  const themeDef = selectedTheme ? getThemeDefinition(selectedTheme) : null;

  useInput((input, key) => {
    // Up/Down to navigate
    if (key.upArrow) {
      setSelectedIndex(i => Math.max(0, i - 1));
      return;
    }
    if (key.downArrow) {
      setSelectedIndex(i => Math.min(themes.length - 1, i + 1));
      return;
    }

    // Number keys for quick selection (1-9)
    const num = parseInt(input, 10);
    if (num >= 1 && num <= 9 && num <= themes.length) {
      setSelectedIndex(num - 1);
      return;
    }

    // Enter to select
    if (key.return && selectedTheme) {
      onSelect(selectedTheme);
      return;
    }

    // Escape to cancel
    if (key.escape) {
      onCancel();
      return;
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={Colors.AccentPurple}
      paddingX={2}
      paddingY={1}
      marginY={1}
    >
      {/* Header */}
      <Box marginBottom={1}>
        <Text color={Colors.AccentPurple} bold>
           Select Theme
        </Text>
      </Box>

      {/* Theme list */}
      <Box flexDirection="row">
        {/* Left: Theme list */}
        <Box flexDirection="column" width="50%">
          {themes.map((theme, index) => {
            const def = getThemeDefinition(theme);
            const isSelected = index === selectedIndex;
            const isCurrent = theme === currentTheme;
            return (
              <Box key={theme}>
                <Text
                  color={isSelected ? Colors.AccentCyan : undefined}
                  bold={isSelected}
                >
                  {isSelected ? '❯' : ' '} {index < 9 ? `${index + 1}.` : ' '}
                  {' '}
                  <Text color={isSelected ? Colors.AccentCyan : (isCurrent ? Colors.AccentGreen : undefined)}>
                    {def?.name || theme}
                  </Text>
                  {isCurrent && <Text dimColor> (current)</Text>}
                </Text>
              </Box>
            );
          })}
        </Box>

        {/* Right: Preview */}
        {themeDef && (
          <Box flexDirection="column" width="50%" paddingLeft={2}>
            <Text bold color={Colors.AccentPurple}>Preview</Text>
            <Box
              borderStyle="single"
              borderColor={themeDef.dimmed}
              flexDirection="column"
              paddingX={1}
              marginTop={1}
            >
              <Text color={themeDef.primary}>● Primary</Text>
              <Text color={themeDef.secondary}>● Secondary</Text>
              <Text color={themeDef.success}>● Success</Text>
              <Text color={themeDef.warning}>● Warning</Text>
              <Text color={themeDef.error}>● Error</Text>
              <Text color={themeDef.info}>● Info</Text>
              <Text color={themeDef.text}>● Text</Text>
              <Text color={themeDef.dimmed}>● Dimmed</Text>
            </Box>
          </Box>
        )}
      </Box>

      {/* Footer hint */}
      <Box marginTop={1}>
        <Text dimColor>
          ↑↓ navigate • 1-9 quick select • Enter apply • Esc cancel
        </Text>
      </Box>
    </Box>
  );
};

/**
 * ModelDisplayInfo and ModelPickerDialog now imported from:
 * - @nexus-cortex/core (types)
 * - ./components/ModelPickerDialog.js (component)
 */

/**
 * Session display info for the picker
 */
interface SessionDisplayInfo {
  sessionId: string;
  shortId: string;
  lastModified: Date;
  messageCount: number;
  model?: string;
  firstUserMessage?: string;
  title?: string;
  age: string;
  /** Number across all pages (the one `/resume <n>` means). */
  n?: number;
  /** This window is in it. */
  current?: boolean;
  /** A scheduled job created it. */
  scheduled?: boolean;
  /** The folder it was started in (new sessions record it). */
  folder?: string;
}

/**
 * Session Picker Dialog Component
 *
 * Interactive session selection with details panel, similar to ModelPickerDialog.
 */
const SessionPickerDialog: React.FC<{
  sessions: SessionDisplayInfo[];
  onSelect: (sessionId: string) => void;
  onCancel: () => void;
  loading?: boolean;
  /** "page 1 of 3 · /continue 2 for the next" (empty for a single page). */
  sessionPageHint?: string;
}> = ({ sessions, onSelect, onCancel, loading = false, sessionPageHint }) => {
  const [selectedIndex, setSelectedIndex] = useState(0);

  // Memoize to prevent recalculation
  const selectedSession = useMemo(() => sessions[selectedIndex] || sessions[0], [sessions, selectedIndex]);

  useInput((input, key) => {
    if (loading) return;

    if (key.upArrow) {
      setSelectedIndex(i => Math.max(0, i - 1));
      return;
    }
    if (key.downArrow) {
      setSelectedIndex(i => Math.min(sessions.length - 1, i + 1));
      return;
    }

    const num = parseInt(input, 10);
    if (num >= 1 && num <= 9 && num <= sessions.length) {
      setSelectedIndex(num - 1);
      return;
    }

    if (key.return && selectedSession) {
      onSelect(selectedSession.sessionId);
      return;
    }

    if (key.escape) {
      onCancel();
      return;
    }
  });

  // Fixed window size - always show exactly this many rows
  const VISIBLE_ROWS = 10;

  // Calculate scroll window with stable bounds
  const scrollWindow = useMemo(() => {
    const total = sessions.length;
    if (total <= VISIBLE_ROWS) {
      return { start: 0, end: total };
    }

    // Keep selection centered when possible
    const halfWindow = Math.floor(VISIBLE_ROWS / 2);
    let start = selectedIndex - halfWindow;
    let end = selectedIndex + halfWindow + (VISIBLE_ROWS % 2);

    // Clamp to bounds
    if (start < 0) {
      start = 0;
      end = VISIBLE_ROWS;
    } else if (end > total) {
      end = total;
      start = total - VISIBLE_ROWS;
    }

    return { start, end };
  }, [sessions.length, selectedIndex]);

  // Build display rows - memoized
  const displayRows = useMemo(() => {
    const rows: Array<{
      key: string;
      session: SessionDisplayInfo;
      index: number;
      isSelected: boolean;
    }> = [];

    for (let i = scrollWindow.start; i < scrollWindow.end; i++) {
      const session = sessions[i];
      if (session) {
        rows.push({
          key: `row-${i}-${session.sessionId}`,
          session,
          index: i,
          isSelected: i === selectedIndex,
        });
      }
    }

    return rows;
  }, [sessions, scrollWindow, selectedIndex]);

  const aboveCount = scrollWindow.start;
  const belowCount = sessions.length - scrollWindow.end;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={Colors.AccentPurple}
      paddingX={2}
      paddingY={1}
      marginY={1}
    >
      <Box marginBottom={1}>
        <Text color={Colors.AccentPurple} bold>
           Resume Session ({sessions.length} available)
        </Text>
        {loading && <Text dimColor> loading...</Text>}
      </Box>

      {loading ? (
        <Box height={VISIBLE_ROWS + 2}>
          <Text dimColor>Loading sessions...</Text>
        </Box>
      ) : sessions.length === 0 ? (
        <Box height={3}>
          <Text dimColor>No previous sessions found.</Text>
        </Box>
      ) : (
        <Box flexDirection="row">
          {/* Left: Session list - fixed height */}
          <Box flexDirection="column" width={44}>
            {aboveCount > 0 && (
              <Text dimColor>    ↑ {aboveCount} more</Text>
            )}
            {aboveCount === 0 && <Text> </Text>}

            {displayRows.map((row) => (
              <Text key={row.key}>
                <Text color={row.isSelected ? Colors.AccentCyan : undefined} bold={row.isSelected}>
                  {row.isSelected ? '❯ ' : ' '}
                </Text>
                <Text dimColor>{row.index + 1}. </Text>
                <Text color={row.isSelected ? Colors.AccentCyan : Colors.AccentBlue}>
                  {row.session.title
                    ? row.session.title.slice(0, 22).padEnd(22)
                    : row.session.shortId.padEnd(22)}
                </Text>
                <Text dimColor> │ </Text>
                <Text color={row.isSelected ? Colors.AccentCyan : undefined}>
                  {row.session.age.padEnd(9)}
                </Text>
                {row.session.current && <Text color={Colors.AccentGreen}> ●</Text>}
                {row.session.scheduled && <Text color={Colors.AccentYellow}> ⏱</Text>}
              </Text>
            ))}

            {belowCount > 0 && (
              <Text dimColor>    ↓ {belowCount} more</Text>
            )}
            {belowCount === 0 && <Text> </Text>}
          </Box>

          {/* Right: Details panel - matches list height */}
          <Box flexDirection="column" width={38} paddingLeft={1}>
            <Text bold color={Colors.AccentPurple}>Session Details</Text>
            <Box
              borderStyle="single"
              borderColor={Colors.Gray}
              flexDirection="column"
              paddingX={1}
              height={13}
            >
              {selectedSession && (
                <>
                  {selectedSession.title && (
                    <Text bold color={Colors.AccentCyan}>{selectedSession.title.slice(0, 34)}</Text>
                  )}
                  <Text><Text color={Colors.AccentCyan}>ID:</Text> {selectedSession.shortId}</Text>
                  <Text><Text color={Colors.AccentCyan}>Messages:</Text> {selectedSession.messageCount}</Text>
                  <Text><Text color={Colors.AccentCyan}>Last Active:</Text> {selectedSession.age}</Text>
                  <Text><Text color={Colors.AccentCyan}>Model:</Text> {sessionModelText(selectedSession.model, 24)}</Text>
                  <Text><Text color={Colors.AccentCyan}>Date:</Text> {selectedSession.lastModified.toLocaleDateString()}</Text>
                  {selectedSession.folder && <Text wrap="truncate-start"><Text color={Colors.AccentCyan}>Folder:</Text> {selectedSession.folder}</Text>}
                  {(selectedSession.current || selectedSession.scheduled) && (
                    <Text color={Colors.AccentYellow}>{selectedSession.current ? '● this window is in this session' : ''}{selectedSession.current && selectedSession.scheduled ? ' · ' : ''}{selectedSession.scheduled ? '⏱ created by a scheduled job' : ''}</Text>
                  )}
                  <Box marginTop={1} flexDirection="column">
                    <Text color={Colors.AccentCyan}>First Prompt:</Text>
                    <Text dimColor wrap="wrap">
                      {selectedSession.firstUserMessage
                        ? selectedSession.firstUserMessage.slice(0, 250)
                        : '(No preview available)'}
                    </Text>
                  </Box>
                </>
              )}
            </Box>
          </Box>
        </Box>
      )}

      <Box marginTop={1}>
        <Text dimColor>↑↓ navigate • 1-9 quick select • Enter resume • Esc cancel{sessionPageHint ? ` • ${sessionPageHint}` : ''}</Text>
      </Box>
    </Box>
  );
};

/**
 * Main Cortex Application
 */
export const CortexApp: React.FC<CortexAppProps> = ({
  modelId,
  debug = false,
  projectPath,
  autoApprove: initialAutoApprove = false,
  initialPrompt,
}) => {
  const { exit } = useApp();
  useStdout(); // Keep for potential future use
  const { width: terminalWidth, height: terminalHeight } = useTerminalSize();
  // Internal log lines ("[INIT] ...", a failed optional auto-connect) stay off the screen in a terminal; full text with DEBUG=true. Installed
  // here, after Ink has patched the console (it replaces the methods when it renders).
  useEffect(() => installInternalLogFilter(), []);

  // Application state
  const [client, setClient] = useState<OrchestratorClient | null>(null);
  const [initialized, setInitialized] = useState(false);
  // Text typed before the input box existed (start-up): collected here, handed to the box once.
  const startupTextRef = useRef<string>(takeEarlyInput());
  useEffect(() => { if (initialized) startupTextRef.current = ''; }, [initialized]);
  // Leaving: the app first draws an EMPTY frame (the menu / input box must not stay on screen above the shell prompt), waits for that
  // frame to reach the terminal, then exits.
  const [exiting, setExiting] = useState(false);
  const requestExit = useCallback(() => setExiting(true), []);
  useEffect(() => {
    if (!exiting) return;
    const t = setTimeout(() => exit(), FRAME_SETTLE_MS);
    return () => clearTimeout(t);
  }, [exiting, exit]);
  const [initError, setInitError] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [showConfigMenu, setShowConfigMenu] = useState(false);
  const [showThinking, setShowThinking] = useState(false);
  const [retryLine, setRetryLine] = useState<string | null>(null);   // a provider call is waiting to be retried (cleared when the retry starts / the turn ends)
  const [autoApprove, setAutoApprove] = useState(initialAutoApprove);
  const [currentModel, setCurrentModel] = useState(modelId || 'loading...');
  // undefined = the LIBRARY decides (model card + CORTEX_PROFILE levers), exactly as a headless turn; Tab asks for 'high' explicitly
  // (operator 11-14: thin wrappers). It used to start at 'none', which every request sent and which overrode the card/profile.
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | undefined>(undefined);
  const [supportsReasoning, setSupportsReasoning] = useState(false);
  const [reasoningToggleable, setReasoningToggleable] = useState(false);
  // Initialize theme from .cortex/config.json or use default
  const [currentTheme, setCurrentTheme] = useState<ThemeName>(() => initializeTheme());
  const [showThemePicker, setShowThemePicker] = useState(false);

  // Model picker state
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showSignins, setShowSignins] = useState(false);   // /signins — saved browser sign-ins (vault T4; metadata only)
  const [showSecrets, setShowSecrets] = useState(false);   // /secrets — the vault dialog (values never enter the transcript)
  const [availableModels, setAvailableModels] = useState<ModelDisplayInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);

  // Session picker state
  const [showSessionPicker, setShowSessionPicker] = useState(false);
  const [availableSessions, setAvailableSessions] = useState<SessionDisplayInfo[]>([]);
  const [sessionPageHint, setSessionPageHint] = useState('');
  const [sessionsLoading, setSessionsLoading] = useState(false);

  // System message manager state
  const [showSystemMessageManager, setShowSystemMessageManager] = useState(false);
  const [systemMessageStore, setSystemMessageStore] = useState<SystemMessageStore | null>(null);

  // Mentorship config menu state
  const [showMentorshipConfig, setShowMentorshipConfig] = useState(false);
  const [mentorshipMenuDef, setMentorshipMenuDef] = useState<InteractiveMenuDefinition | null>(null);
  const [mentorshipInitialValues, setMentorshipInitialValues] = useState<Record<string, unknown>>({});
  const [mentorshipService, setMentorshipService] = useState<MentorshipConfigService | null>(null);

  // Sub-agent tracking state for parallel agent display
  const subAgentStateManagerRef = useRef(createSubAgentStateManager());
  const [subAgents, setSubAgents] = useState<Map<string, SubAgentState>>(new Map());

  // Sub-agent event handler callback - updates state for UI
  const handleSubAgentEvent = useCallback((event: SubAgentEvent) => {
    const manager = subAgentStateManagerRef.current;

    switch (event.type) {
      case 'started':
        manager.handleStarted({
          agentId: event.agentId,
          agentName: event.agentName,
          model: event.data.model || 'unknown',
        });
        break;
      case 'progress':
        manager.handleProgress({
          agentId: event.agentId,
          turnNumber: event.data.turnNumber || 0,
          totalTokens: event.data.totalTokens || 0,
          elapsedMs: event.data.elapsedMs || 0,
        });
        break;
      case 'tool_call':
        manager.handleToolCall({
          agentId: event.agentId,
          toolName: event.data.toolName || 'unknown',
          toolInput: {},
        });
        break;
      case 'text':
        manager.handleText({
          agentId: event.agentId,
          text: event.data.text || '',
          isFinal: event.data.isFinal || false,
        });
        break;
      case 'completed':
        manager.handleCompleted({
          agentId: event.agentId,
          result: {
            status: event.data.status || 'completed',
            durationMs: event.data.elapsedMs || 0,
            turnCount: event.data.turnNumber || 0,
          },
        });
        // Clear completed agent from display after brief delay
        // This allows the completion status to show briefly, then it scrolls away
        setTimeout(() => {
          manager.agents.delete(event.agentId);
          setSubAgents(new Map(manager.agents));
        }, 2000);
        break;
      case 'error':
        manager.handleError({
          agentId: event.agentId,
          agentName: event.agentName,
          error: new Error(event.data.error || 'Unknown error'),
        });
        // Clear errored agent from display after delay
        setTimeout(() => {
          manager.agents.delete(event.agentId);
          setSubAgents(new Map(manager.agents));
        }, 3000);
        break;
    }

    // Trigger re-render with updated agents
    setSubAgents(new Map(manager.agents));
  }, []);

  // Queued/staged message - submitted while streaming, will auto-send when ready
  const [queuedMessage, setQueuedMessage] = useState<{ text: string; prefillProvenance: 'none' | 'shown' | 'inserted' } | null>(null);

  // Slash commands typed while a turn runs: never chat. They wait here and run through the idle command path when the turn ends
  // (policy: core commands/midTurnInput.ts).
  const [queuedCommands, setQueuedCommands] = useState<string[]>([]);

  // History management - read directly from orchestrator (single source of truth)
  const [orchestratorHistory, setOrchestratorHistory] = useState<any[]>([]);

  // Sync history from orchestrator (used for real-time updates during streaming)
  // TODO: Wire this into streaming to show real-time tool execution
  const refreshOrchestratorHistory = useCallback(() => {
    if (client) {
      const messages = client.getMessageHistory();
      setOrchestratorHistory([...messages]);
    }
  }, [client]);

  // Initialize orchestrator history on client ready
  useEffect(() => {
    if (client) {
      refreshOrchestratorHistory();
    }
  }, [client, refreshOrchestratorHistory]);

  // Legacy addItem for slash commands that add info/error messages
  // These are UI-only messages, not part of the conversation
  const [uiMessages, setUiMessages] = useState<HistoryItem[]>([]);
  const addItem = useCallback((item: HistoryItemWithoutId, timestamp: number, _isResuming?: boolean): string => {
    const id = `ui-${timestamp}-${Math.random().toString(36).substr(2, 5)}`;
    setUiMessages(prev => [...prev, { ...item, id, timestamp } as HistoryItem]);
    return id;
  }, []);

  // The in-window scheduler (created once initialized) starts no job until the session choice is settled: a /resume or /continue pick
  // completed, or the user sent a prompt (core start-up grace).
  const schedulerRef = useRef<InSessionScheduler | null>(null);
  /** Resume a stored session — the one path for /resume <id|prefix|number> and the /continue picker. */
  const resumeStoredSession = useCallback(async (sessionId: string): Promise<boolean> => {
    if (!client) { addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now()); return false; }
    try {
      addItem({ type: MessageType.Info, infoContent: `Resuming session ${sessionId.slice(0, 8)}...` }, Date.now());
      await client.resumeSession(sessionId);
      // Refresh history to display the loaded session's messages
      refreshOrchestratorHistory();
      addItem({ type: MessageType.Info, infoContent: `✓ Session resumed (${sessionId.slice(0, 8)}) - Continue your conversation below` }, Date.now());
      schedulerRef.current?.settleSession('resumed');
      return true;
    } catch (error: any) {
      addItem({ type: MessageType.Error, errorContent: `Failed to resume session ${sessionId.slice(0, 8)}: ${error.message}` }, Date.now());
      return false;
    }
  }, [client, addItem, refreshOrchestratorHistory]);

  // Document preview expansion state (for collapsible document previews)
  const [expandedDocuments, setExpandedDocuments] = useState<Set<string>>(new Set());
  // Ctrl+L: bumping this changes the transcript's <Static> key, which prints the whole transcript again after the screen was cleared
  const [redrawNonce, setRedrawNonce] = useState(0);
  const [documentContents, setDocumentContents] = useState<Map<string, string | null>>(new Map());

  const clearHistory = useCallback(() => {
    setUiMessages([]);
    // Note: This doesn't clear orchestrator history - that's persistent
  }, []);

  // Combined history: orchestrator messages + UI messages, sorted by timestamp
  const history = useMemo(() => {
    const orchestratorItems = orchestratorHistory.map(msg => ({
      id: msg.uuid,
      timestamp: new Date(msg.timestamp).getTime(),
      type: 'orchestrator' as const,
      message: msg,
    }));
    return [...orchestratorItems, ...uiMessages].sort((a, b) => a.timestamp - b.timestamp);
  }, [orchestratorHistory, uiMessages]);

  // What <Static> prints: the same items in an append-only order (a late item with an older timestamp must not shift the ones printed).
  const staticOrderRef = useRef<typeof history>([]);
  const staticItems = useMemo(() => {
    staticOrderRef.current = mergeAppendOnly(staticOrderRef.current, history);
    return staticOrderRef.current;
  }, [history]);
  const printedLedgerRef = useRef<PrintedLedger | null>(null);

  // What was sent, for the Up / Down history of the box. (It used to be read from `history` items of type User, but a sent prompt lives there
  // as an 'orchestrator' item, so the list was always empty and Up never recalled anything.)
  // The list starts from the history file (core promptHistory, newest last; CORTEX_TUI_HISTORY=off = this session only) and grows with every prompt sent.
  const sentRef = useRef<string[] | null>(null);
  if (sentRef.current === null) sentRef.current = loadPromptHistory();
  const [sentHistory, setSentHistory] = useState<string[]>(sentRef.current);
  const userMessages: readonly string[] = sentHistory;


  // Option 2 in the approval dialog ENABLES auto-approve — it must never toggle it off (2026-11-14 operator: "I was having to continue to
  // approve actions after every option 2"; a second '2' flipped it back OFF). Shift+Tab elsewhere keeps the toggle.
  const handleYoloEnable = useCallback(() => {
    setAutoApprove(prev => {
      if (!prev && client) client.enableYoloMode();
      return true;
    });
  }, [client]);

  // React-compatible approval handler
  const {
    handler: approvalHandler,
    pendingApproval,
    approve,
    deny,
    approveAndEnableYolo,
  } = useReactApprovalHandler(handleYoloEnable);

  // Initialize orchestrator client
  useEffect(() => {
    const initClient = async () => {
      try {
        // Priority: CLI arg > persisted model > env var > fallback
        const effectiveModelId = resolveSessionModel(modelId, 'neoncortex');   // library resolver (shared with fuzzycortex)

        const orchestratorClient = new OrchestratorClient({
          mode: 'direct',
          defaultModelId: effectiveModelId,
          projectPath: projectPath || process.cwd(),
          debug,
          surface: 'neoncortex', // selects neoncortex.autoApprove in ~/.cortex/config.json (decided in the library)
        });

        await orchestratorClient.initialize();

        // Set our React-compatible approval handler
        orchestratorClient.setApprovalHandler(approvalHandler);

        // Set sub-agent event callback for parallel agent display
        orchestratorClient.setSubAgentEventCallback(handleSubAgentEvent);

        // One-line notices from the library (e.g. the automatic project library says once that it built a library for this folder).
        orchestratorClient.setNoticeCallback((text) => addItem({ type: MessageType.Info, infoContent: text }, Date.now()));

        // The retry line: a rate limit / transient error being retried shows on the spinner row until the retry starts (core formatRetryLine).
        orchestratorClient.setRetryCallback((n) => setRetryLine(n ? formatRetryLine(n) : null));

        setClient(orchestratorClient);
        setInitialized(true);

        // Secrets about to expire: one line each, each step once (core decides). UI-only lines, never part of the conversation.
        for (const line of takeSecretReminderLines()) addItem({ type: MessageType.Info, infoContent: `🔐 ${line}` }, Date.now());

        // Get actual model name and capabilities
        const model = orchestratorClient.getCurrentModel();
        if (model) {
          setCurrentModel(model.name || model.id);
          // Check if model supports reasoning
          setSupportsReasoning(model.reasoning?.supported === true);
          setReasoningToggleable(model.reasoning?.toggleable === true);
        }

        // Set initial YOLO mode if requested
        if (initialAutoApprove) {
          orchestratorClient.enableYoloMode();
        }
        // The status line shows the LIBRARY's starting mode (core config/approvalSettings.ts), not a local guess.
        try {
          const mode = await orchestratorClient.getApprovalMode();
          if (mode.autoApproveActions === true) setAutoApprove(true);
        } catch { /* keep the default */ }
      } catch (err) {
        setInitError(err instanceof Error ? err.message : 'Failed to initialize');
      }
    };

    initClient();
  }, [modelId, projectPath, debug, approvalHandler, initialAutoApprove, handleSubAgentEvent, addItem]);

  // Debug message handler
  const handleDebugMessage = useCallback((message: string) => {
    if (debug) {
      console.log(`[Debug] ${message}`);
    }
  }, [debug]);

  // Parse slash command into parts
  const parseSlashCommand = useCallback((cmd: string) => {
    const withoutSlash = cmd.slice(1).trim();
    const parts = withoutSlash.split(/\s+/);
    const command = parts[0]?.toLowerCase() || '';
    const subcommand = parts[1]?.toLowerCase();
    const args = parts.slice(2);
    return { command, subcommand, args, raw: withoutSlash };
  }, []);

  // Slash command handler - expanded with all chalk CLI commands
  const handleSlashCommand = useCallback(async (cmd: string): Promise<any> => {
    const { command, subcommand, args, raw } = parseSlashCommand(cmd);

    switch (command) {
      case 'help':
      case '?':
        setShowHelp(true);
        return { handled: true };

      case 'clear':
        clearHistory();
        addItem({ type: MessageType.Info, infoContent: 'History cleared' }, Date.now());
        return { handled: true };

      case 'exit':
      case 'quit':
      case 'q':
        requestExit();
        return { handled: true };

      case 'yolo': {
        const isDisabling = args[0] === 'off';
        const isYoloActive = client?.isYoloModeActive() || false;

        if (isDisabling || isYoloActive) {
          client?.disableYoloMode();
          setAutoApprove(false);
          addItem({ type: MessageType.Info, infoContent: 'YOLO mode disabled. Interactive approval restored.' }, Date.now());
        } else {
          client?.enableYoloMode();
          setAutoApprove(true);
          addItem({ type: MessageType.Info, infoContent: ' YOLO MODE ACTIVATED - All tools auto-approved!' }, Date.now());
        }
        return { handled: true };
      }

      case 'thinking':
        setShowThinking(prev => !prev);
        addItem({
          type: MessageType.Info,
          infoContent: `Show thinking: ${!showThinking ? 'ON' : 'OFF'}`,
        }, Date.now());
        return { handled: true };

      case 'theme': {
        // /theme - show current theme
        // /theme list - list all themes
        // /theme set <name> - set theme
        // /theme picker - open interactive theme picker
        if (!subcommand) {
          const themeDef = getThemeDefinition(currentTheme);
          addItem({
            type: MessageType.Info,
            infoContent: `Current theme: ${themeDef?.name || currentTheme}\nTip: Use /theme picker for interactive selection`,
          }, Date.now());
          return { handled: true };
        }

        if (subcommand === 'picker' || subcommand === 'pick') {
          setShowThemePicker(true);
          return { handled: true };
        }

        if (subcommand === 'list') {
          const themes = getThemeNames();
          const themeList = themes.map(name => {
            const def = getThemeDefinition(name);
            const marker = name === currentTheme ? '●' : '○';
            return ` ${marker} ${name} - ${def?.name || name}`;
          }).join('\n');
          addItem({
            type: MessageType.Info,
            infoContent: `Available themes:\n${themeList}`,
          }, Date.now());
          return { handled: true };
        }

        if (subcommand === 'set') {
          const themeName = args[0] as ThemeName;
          if (!themeName) {
            addItem({
              type: MessageType.Error,
              errorContent: 'Usage: /theme set <theme-name>',
            }, Date.now());
            return { handled: true };
          }

          if (setTheme(themeName)) {
            setCurrentTheme(themeName);
            const themeDef = getThemeDefinition(themeName);
            addItem({
              type: MessageType.Info,
              infoContent: `✓ Theme set to: ${themeDef?.name || themeName}`,
            }, Date.now());
          } else {
            const available = getThemeNames().join(', ');
            addItem({
              type: MessageType.Error,
              errorContent: `Unknown theme: ${themeName}\nAvailable: ${available}`,
            }, Date.now());
          }
          return { handled: true };
        }

        addItem({
          type: MessageType.Error,
          errorContent: 'Usage: /theme [list | set <name> | picker]',
        }, Date.now());
        return { handled: true };
      }

      case 'm':
      case 'secrets': {
        setShowSecrets(true);
        return { handled: true };
      }

      case 'signins': {
        setShowSignins(true);
        return { handled: true };
      }

      case 'ask': {
        // /ask [--search] [--corpus <id>] [-k <n>] <question> — one entry point for documents and data: core `askAnything` routes a plain question to the
        // optional @nexus-cortex/ontology package first (only when its binary AND a config file exist; 20 s), else / on "unanswerable" to the optional
        // @nexus-cortex/librarian package. Same core function as `cortex ask`: async, argv-array spawn, output CAPTURED (never written to the Ink screen).
        // Handled here, so the question is not a model turn and never enters the conversation history.
        const askText = raw.replace(/^\S+\s*/, '');
        if (askText) addItem({ type: MessageType.Info, infoContent: `Asking: ${askText}` }, Date.now());
        const asked = await askAnything(askText);
        addItem(asked.ok || asked.source === 'data'
          ? { type: MessageType.Info, infoContent: asked.text || 'No output.', ...(asked.ok && asked.source !== 'data' ? { markdown: true } : {}) }
          : { type: MessageType.Error, errorContent: asked.text }, Date.now());
        return { handled: true };
      }

      case 'data': {
        // /data [--source <name>] [--choose key=value] <question> — ask your databases in plain language through the optional
        // @nexus-cortex/ontology package (core `askDataFromText`, same function as `cortex data`). ONLY the ontology: no fallback to the library.
        // An ambiguous / unanswerable / refused answer is an answer (info), not an error. Not a model turn; never enters the conversation history.
        const dataText = raw.replace(/^\S+\s*/, '');
        if (dataText) addItem({ type: MessageType.Info, infoContent: `Asking your data: ${dataText}` }, Date.now());
        const answered = await askDataFromText(dataText);
        addItem(answered.ok || answered.status
          ? { type: MessageType.Info, infoContent: answered.text || 'No output.' }
          : { type: MessageType.Error, errorContent: answered.text }, Date.now());
        return { handled: true };
      }

      case 'model': {
        // /model picker - open interactive model picker
        if (subcommand === 'picker' || subcommand === 'pick') {
          if (!client) {
            addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
            return { handled: true };
          }

          // Load models and open picker
          setModelsLoading(true);
          setShowModelPicker(true);

          try {
            const models = await client.listModels();
            const modelDisplayInfos: ModelDisplayInfo[] = models.map((m: any) => ({
              id: m.id,
              displayName: m.displayName || m.id,
              provider: m.owned_by || m.provider || 'Unknown',
              contextWindow: m.contextWindow,
              supportsReasoning: m.reasoning?.supported === true,
              reasoningToggleable: m.reasoning?.toggleable === true,
              inputCost: m.inputCostPer1M,
              outputCost: m.outputCostPer1M,
            }));
            setAvailableModels(modelDisplayInfos);
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error loading models: ${error.message}` }, Date.now());
            setShowModelPicker(false);
          } finally {
            setModelsLoading(false);
          }
          return { handled: true };
        }

        // /model alone shows current model
        addItem({
          type: MessageType.Info,
          infoContent: `Current model: ${currentModel}\nTip: Use /model picker for interactive selection`,
        }, Date.now());
        return { handled: true };
      }

      case 'session':
        if (subcommand === 'list') {
          // /session list
          if (!client) {
            addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
            return { handled: true };
          }
          try {
            const result = await client.listSessions();
            const sessions = result.sessions;
            if (sessions && sessions.length > 0) {
              const sessionList = sessions.slice(0, 10).map((s: any) =>
                ` ${s.sessionId?.slice(0, 8) || s.id?.slice(0, 8)} - ${s.messageCount || 0} messages`
              ).join('\n');
              addItem({
                type: MessageType.Info,
                infoContent: `Sessions:\n${sessionList}${sessions.length > 10 ? `\n  ... and ${sessions.length - 10} more` : ''}`,
              }, Date.now());
            } else {
              addItem({ type: MessageType.Info, infoContent: 'No sessions found' }, Date.now());
            }
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        if (subcommand === 'checkpoint') {
          // /session checkpoint [name]
          const checkpointName = args.join(' ') || `Checkpoint ${new Date().toLocaleString()}`;
          if (!client) {
            addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
            return { handled: true };
          }
          try {
            const checkpoint = await client.createCheckpoint(checkpointName);
            addItem({
              type: MessageType.Info,
              infoContent: `✓ Checkpoint created: ${checkpoint.id?.slice(0, 8) || 'unknown'} - "${checkpointName}"`,
            }, Date.now());
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        addItem({ type: MessageType.Info, infoContent: 'Available: /session list, /session checkpoint [name]' }, Date.now());
        return { handled: true };

      case 'cache':
        if (subcommand === 'metrics') {
          // /cache metrics
          if (!client) {
            addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
            return { handled: true };
          }
          try {
            const result = await client.getCacheMetrics();
            if (result?.metrics) {
              const m = result.metrics;
              const hitRate = m.overallCacheHitRate ? `${(m.overallCacheHitRate * 100).toFixed(1)}%` : '0%';
              const costSavings = m.overallCostSavingsRatio ? `${(m.overallCostSavingsRatio * 100).toFixed(1)}%` : '0%';

              const lines = [
                `Cache Metrics:`,
                ` Total Requests: ${m.requestCount || 0}`,
                ` Requests with Cache Hits: ${m.requestsWithCacheHits || 0}`,
                '',
                ` Total Input Tokens: ${(m.totalInputTokens || 0).toLocaleString()}`,
                ` Cache Creation: ${(m.totalCacheCreationTokens || 0).toLocaleString()}`,
                ` Cache Reads: ${(m.totalCacheReadTokens || 0).toLocaleString()}`,
                ` Uncached: ${(m.totalUncachedInputTokens || 0).toLocaleString()}`,
                '',
                ` Cache Hit Rate: ${hitRate}`,
                ` Est. Cost Savings: ${costSavings}`
              ];

              // Show provider breakdown if available
              if (Object.keys(m.byProvider || {}).length > 0) {
                lines.push('');
                lines.push(' By Provider:');
                for (const [provider, pm] of Object.entries(m.byProvider) as [string, any][]) {
                  const providerHitRate = pm.cacheHitRate ? `${(pm.cacheHitRate * 100).toFixed(1)}%` : '0%';
                  lines.push(` ${provider}: ${pm.cacheReadTokens.toLocaleString()} cached (${providerHitRate})`);
                }
              }

              addItem({ type: MessageType.Info, infoContent: lines.join('\n') }, Date.now());
            } else {
              addItem({
                type: MessageType.Info,
                infoContent: 'No cache metrics available\n[i] Make some API requests with caching enabled'
              }, Date.now());
            }
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        if (subcommand === 'report') {
          // /cache report
          if (!client) {
            addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
            return { handled: true };
          }
          try {
            const report = await client.getCacheReport();
            addItem({ type: MessageType.Info, infoContent: report || 'No cache report available' }, Date.now());
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        addItem({ type: MessageType.Info, infoContent: 'Available: /cache metrics, /cache report' }, Date.now());
        return { handled: true };

      case 'mcp':
        if (subcommand === 'list') {
          // /mcp list
          if (!client) {
            addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
            return { handled: true };
          }
          try {
            const result = await client.listMcpServers();
            if (!result.enabled) {
              addItem({ type: MessageType.Info, infoContent: 'MCP is not enabled' }, Date.now());
              return { handled: true };
            }
            const servers = result.servers;
            if (servers && servers.length > 0) {
              const serverList = servers.map((s: any) =>
                ` ${s.name} [${s.enabled ? 'enabled' : 'disabled'}]${s.description ? ` - ${s.description}` : ''}`
              ).join('\n');
              addItem({ type: MessageType.Info, infoContent: `MCP Servers:\n${serverList}` }, Date.now());
            } else {
              addItem({ type: MessageType.Info, infoContent: 'No MCP servers configured' }, Date.now());
            }
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        if (subcommand === 'enable') {
          const serverName = args[0];
          if (!serverName) {
            addItem({ type: MessageType.Error, errorContent: 'Usage: /mcp enable <server-name>' }, Date.now());
            return { handled: true };
          }
          if (!client) {
            addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
            return { handled: true };
          }
          try {
            await client.enableMCPServer(serverName);
            addItem({ type: MessageType.Info, infoContent: `✓ Enabled MCP server: ${serverName}` }, Date.now());
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        if (subcommand === 'disable') {
          const serverName = args[0];
          if (!serverName) {
            addItem({ type: MessageType.Error, errorContent: 'Usage: /mcp disable <server-name>' }, Date.now());
            return { handled: true };
          }
          if (!client) {
            addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
            return { handled: true };
          }
          try {
            await client.disableMCPServer(serverName);
            addItem({ type: MessageType.Info, infoContent: `✓ Disabled MCP server: ${serverName}` }, Date.now());
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        addItem({ type: MessageType.Info, infoContent: 'Available: /mcp list, /mcp enable <name>, /mcp disable <name>' }, Date.now());
        return { handled: true };

      case 'tools':
        if (subcommand === 'list') {
          // /tools list [--grouped]
          const grouped = args.includes('--grouped');
          if (!client) {
            addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
            return { handled: true };
          }
          try {
            const result = await client.listTools(grouped);
            if (grouped && result.grouped) {
              let output = 'Available Tools:\n';
              for (const [category, tools] of Object.entries(result.grouped as Record<string, any[]>)) {
                output += `\n  ${category}:\n`;
                for (const tool of tools) {
                  output += ` ${tool.name}${tool.description ? ` - ${tool.description.slice(0, 50)}...` : ''}\n`;
                }
              }
              addItem({ type: MessageType.Info, infoContent: output }, Date.now());
            } else if (result.tools) {
              const toolList = result.tools.slice(0, 20).map((t: any) =>
                ` ${t.name}${t.description ? ` - ${t.description.slice(0, 40)}...` : ''}`
              ).join('\n');
              addItem({
                type: MessageType.Info,
                infoContent: `Available Tools (${result.totalCount}):\n${toolList}${result.tools.length > 20 ? '\n  ...' : ''}`,
              }, Date.now());
            }
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        if (subcommand === 'info') {
          const toolName = args[0];
          if (!toolName) {
            addItem({ type: MessageType.Error, errorContent: 'Usage: /tools info <tool-name>' }, Date.now());
            return { handled: true };
          }
          if (!client) {
            addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
            return { handled: true };
          }
          try {
            const toolInfo = await client.getToolInfo(toolName);
            if (toolInfo) {
              const info = [
                `Tool: ${toolInfo.name}`,
                toolInfo.description ? `Description: ${toolInfo.description}` : '',
                toolInfo.category ? `Category: ${toolInfo.category}` : '',
              ].filter(Boolean).join('\n  ');
              addItem({ type: MessageType.Info, infoContent: info }, Date.now());
            }
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        addItem({ type: MessageType.Info, infoContent: 'Available: /tools list [--grouped], /tools info <name>' }, Date.now());
        return { handled: true };

      case 'init':
        // /init - Scan project, then let the model write CORTEX.md
        if (!client) {
          addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
          return { handled: true };
        }
        try {
          addItem({ type: MessageType.Info, infoContent: '[INIT] Scanning project...' }, Date.now());
          const { InitCortexContext } = await import('@nexus-cortex/core');
          const isGlobal = args.includes('--global');
          const depthIndex = args.indexOf('--depth');
          const depthArg = depthIndex >= 0 ? args[depthIndex + 1] : undefined;

          const scan = await InitCortexContext.scan(
            projectPath || process.cwd(),
            {
              scope: isGlobal ? 'global' : 'auto',
              max_depth: depthArg ? parseInt(depthArg, 10) : undefined,
            }
          );
          const prompt = InitCortexContext.formatScanAsPrompt(scan);
          addItem({ type: MessageType.Info, infoContent: `[INIT] Scan complete. Generating CORTEX.md...` }, Date.now());
          return { type: 'submit_prompt' as const, content: prompt };
        } catch (error: any) {
          addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
        }
        return { handled: true };

      case 'continue':
        // /continue - Interactive session picker
        if (!client) {
          addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
          return { handled: true };
        }
        try {
          setSessionsLoading(true);
          setShowSessionPicker(true);

          // The list is decided in core (session/sessionListing.ts): this window's session and scheduled-job sessions are marked, the folder and
          // first prompt come from the record when it has them, and `/continue 2` shows the next page of 20.
          const { resolveContext, JSONLHistoryStore, loadSessionPage, sessionPageFooter, sessionListHeader } = await import('@nexus-cortex/core');
          const context = resolveContext({ cwd: projectPath || process.cwd() });
          const historyStore = new JSONLHistoryStore({ baseDir: context.sessionsDir });
          const wantedPage = parseInt(String(raw.split(/\s+/)[1] ?? '1'), 10);
          const pageData = await loadSessionPage(historyStore, { currentSessionId: client.getSessionId?.() ?? undefined, page: Number.isFinite(wantedPage) ? wantedPage : 1, home: process.env.HOME });
          const sessionDisplayInfos: SessionDisplayInfo[] = pageData.rows.map((r) => ({
            sessionId: r.sessionId,
            shortId: r.shortId,
            lastModified: r.lastModified,
            messageCount: r.messages,
            model: r.model,
            title: r.title,
            firstUserMessage: r.firstPrompt,
            age: r.age,
            n: r.n,
            current: r.current,
            scheduled: r.scheduled,
            folder: r.folder,
          }));
          setSessionPageHint([sessionListHeader(pageData), pageData.pageCount > 1 ? sessionPageFooter(pageData) : ''].filter(Boolean).join(' • '));

          setAvailableSessions(sessionDisplayInfos);
          setSessionsLoading(false);

          // Store sessions for /resume command (backwards compatibility)
          (client as any)._cachedSessions = pageData.ids.map((sessionId) => ({ sessionId }));
        } catch (error: any) {
          setShowSessionPicker(false);
          setSessionsLoading(false);
          addItem({ type: MessageType.Error, errorContent: `Error loading sessions: ${error.message}` }, Date.now());
        }
        return { handled: true };

      case 'resume': {
        // /resume <number|session-id>
        const selector = raw.split(/\s+/)[1];
        if (!selector) {
          addItem({ type: MessageType.Error, errorContent: 'Usage: /resume <number> or /resume <session-id>' }, Date.now());
          return { handled: true };
        }
        if (!client) {
          addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
          return { handled: true };
        }
        try {
          let sessionId: string;
          const cachedSessions = (client as any)._cachedSessions as any[] | undefined;

          // A number picks from the last /continue list; anything else is a full id or a unique prefix, resolved against the stored sessions
          const num = /^\d+$/.test(selector) ? parseInt(selector, 10) : NaN;
          if (!isNaN(num) && cachedSessions && num >= 1 && num <= cachedSessions.length) {
            sessionId = cachedSessions[num - 1].sessionId;
          } else {
            const { resolveContext, JSONLHistoryStore, resolveSessionSelector } = await import('@nexus-cortex/core');
            const context = resolveContext({ cwd: projectPath || process.cwd() });
            const stored = (await new JSONLHistoryStore({ baseDir: context.sessionsDir }).listSessions()).sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime());
            const picked = resolveSessionSelector(selector, stored.map((x) => x.sessionId));
            if (picked.kind !== 'ok') {
              addItem({
                type: MessageType.Error,
                errorContent: picked.kind === 'ambiguous'
                  ? `More than one session starts with "${selector}": ${picked.candidates.map((i) => i.slice(0, 12)).join(', ')}. Type more of the id.`
                  : `No session matches "${selector}".${stored.length ? ` Most recent: ${stored.slice(0, 5).map((x) => x.sessionId.slice(0, 8)).join(', ')}.` : ''} /continue lists them.`,
              }, Date.now());
              return { handled: true };
            }
            sessionId = picked.id;
          }

          await resumeStoredSession(sessionId);
        } catch (error: any) {
          addItem({ type: MessageType.Error, errorContent: `Failed to resume session: ${error.message}` }, Date.now());
        }
        return { handled: true };
      }

      case 'debug': {
        const newDebugState = !(client?.isDebugActive() ?? process.env.DEBUG === 'true');
        if (client) {
          client.setDebug(newDebugState);
        } else {
          process.env.DEBUG = newDebugState ? 'true' : 'false';
        }
        addItem({
          type: MessageType.Info,
          infoContent: `Debug mode: ${newDebugState ? 'ON' : 'OFF'}`,
        }, Date.now());
        return { handled: true };
      }

      case 'config': {
        // /config - show summary
        // /config list - list all config keys
        // /config get <key> - get specific value
        // /config set <key> <value> - set value
        if (!client) {
          addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
          return { handled: true };
        }

        if (!subcommand) {
          setShowConfigMenu(true);
          return { handled: true };
        }

        if (subcommand === 'list') {
          try {
            const keys = await client.listConfigKeys();
            const keyList = keys.map(k => ` ${k}`).join('\n');
            addItem({
              type: MessageType.Info,
              infoContent: `Configuration Keys:\n${keyList}`,
            }, Date.now());
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        if (subcommand === 'get') {
          const key = args[0];
          if (!key) {
            addItem({ type: MessageType.Error, errorContent: 'Usage: /config get <key>' }, Date.now());
            return { handled: true };
          }
          try {
            const value = await client.getConfig(key);
            // Mask API keys
            const displayValue = key.includes('API_KEY') && value ? '***configured***' : value;
            addItem({
              type: MessageType.Info,
              infoContent: `${key} = ${displayValue}`,
            }, Date.now());
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        if (subcommand === 'set') {
          const key = args[0];
          const value = args.slice(1).join(' ');
          if (!key || !value) {
            setShowConfigMenu(true);
            return { handled: true };
          }
          try {
            await client.setConfig(key, value);
            const { getRuntimeConfigEntry, isLiveToggleable } = await import('@nexus-cortex/core');
            const entry = getRuntimeConfigEntry(key);
            if (entry?.tier === 'config' && entry.mapper) {
              client.updateRuntimeConfig(entry.mapper(value));
            }
            addItem({
              type: MessageType.Info,
              infoContent: isLiveToggleable(key)
                ? `[OK] ${key} updated (live)`
                : `[OK] ${key} updated (restart required)`,
            }, Date.now());
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        if (subcommand === 'reset') {
          try {
            const { configReset } = await import('@nexus-cortex/cli/dist/commands/config/reset.js');
            await configReset();
            addItem({
              type: MessageType.Info,
              infoContent: '[OK] Configuration reset to benchmark-proven optimal defaults (API keys preserved). Restart recommended.',
            }, Date.now());
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        addItem({
          type: MessageType.Info,
          infoContent: 'Available: /config, /config list, /config get <key>, /config set <key> <value>, /config reset',
        }, Date.now());
        return { handled: true };
      }

      case 'system-message':
      case 'sysmsg': {
        // /system-message - open interactive manager (default)
        // /system-message list - quick list of system messages
        // /system-message view <filename> - view content
        if (!client) {
          addItem({ type: MessageType.Error, errorContent: 'Client not initialized' }, Date.now());
          return { handled: true };
        }

        // Interactive manager mode (default or 'manage' subcommand)
        if (!subcommand || subcommand === 'manage') {
          try {
            // Get context-aware paths using ContextResolver
            const { resolveContext } = await import('@nexus-cortex/core/utils/ContextResolver.js');
            const context = resolveContext({ cwd: projectPath, debug });

            // Builtin directory: relative to package location
            const { fileURLToPath } = await import('url');
            const { dirname, join } = await import('path');
            // packages/cli/dist/ink-ui/CortexApp.js -> packages/core/dist/system-messages
            const currentDir = dirname(fileURLToPath(import.meta.url));
            const cliDistDir = dirname(currentDir); // packages/cli/dist
            const packagesDir = dirname(dirname(cliDistDir)); // packages/
            const builtinDir = join(packagesDir, 'core', 'dist', 'system-messages');

            // Initialize store
            const store = new SystemMessageStore({
              builtinDir,
              runtimeDir: context.systemMessagesDir,
              enableWatching: false, // Don't watch in dialog mode
              debug: debug || false,
            });

            await store.initialize();
            setSystemMessageStore(store);
            setShowSystemMessageManager(true);

            addItem({
              type: MessageType.Info,
              infoContent: ' Opening System Message Manager...',
            }, Date.now());
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error opening manager: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        if (subcommand === 'list') {
          try {
            const messages = await client.listSystemMessages();
            if (messages.length === 0) {
              addItem({
                type: MessageType.Info,
                infoContent: 'No system messages found.\nCreate files in .cortex/system-messages/ (e.g., 01-base.md)\n\nUse /system-message to open interactive manager',
              }, Date.now());
            } else {
              const msgList = messages.map(m =>
                ` [${String(m.priority).padStart(2, '0')}] ${m.filename}`
              ).join('\n');
              addItem({
                type: MessageType.Info,
                infoContent: `System Messages:\n${msgList}\n\nUse /system-message to manage interactively`,
              }, Date.now());
            }
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        if (subcommand === 'view') {
          const filename = args[0];
          if (!filename) {
            addItem({ type: MessageType.Error, errorContent: 'Usage: /system-message view <filename>' }, Date.now());
            return { handled: true };
          }
          try {
            const content = await client.getSystemMessageContent(filename);
            // Truncate if too long
            const maxLength = 2000;
            const displayContent = content.length > maxLength
              ? content.slice(0, maxLength) + '\n... (truncated)'
              : content;
            addItem({
              type: MessageType.Info,
              infoContent: `─── ${filename} ───\n${displayContent}`,
            }, Date.now());
          } catch (error: any) {
            addItem({ type: MessageType.Error, errorContent: `Error: ${error.message}` }, Date.now());
          }
          return { handled: true };
        }

        addItem({
          type: MessageType.Info,
          infoContent: 'Available:\n  /system-message       - Interactive manager\n  /system-message list  - Quick list\n  /system-message view <filename>',
        }, Date.now());
        return { handled: true };
      }

      case 'mentorship': {
        // Direct mentorship commands
        // Find installation root - prefer env var, then use module location
        const getInstallationRoot = (): string => {
          const root = process.env.CORTEX_ROOT;
          if (root) return root;
          return CLI_INSTALLATION_ROOT;
        };

        const mentorshipSvc = new MentorshipConfigService(getInstallationRoot());

        // /mentorship or /mentorship status - show status immediately
        if (!subcommand || subcommand === 'status') {
          const summary = mentorshipSvc.getSummary();
          const statusIcon = summary.status === 'enabled' ? '[ON]' : '[OFF]';
          addItem({
            type: MessageType.Info,
            infoContent: [
              `Mentorship: ${statusIcon} ${summary.status.toUpperCase()}`,
              `Helper:     ${summary.helperModel}`,
              `Triggers:   ${summary.triggers.join(', ')}`,
              '',
              '/mentorship enable|disable|config',
            ].join('\n'),
          }, Date.now());
          return { handled: true };
        }

        if (subcommand === 'enable') {
          await mentorshipSvc.quickEnable();
          client?.updateRuntimeConfig({
            reactiveMentorship: {
              enabled: true,
              triggerOnError: true,
              errorSeverityThreshold: 'medium',
              enableKeywords: false,
              patternDetection: true,
            },
          });
          addItem({
            type: MessageType.Info,
            infoContent: '[OK] Mentorship enabled',
          }, Date.now());
          return { handled: true };
        }

        if (subcommand === 'disable') {
          await mentorshipSvc.quickDisable();
          client?.updateRuntimeConfig({
            reactiveMentorship: { enabled: false, triggerOnError: false, errorSeverityThreshold: 'medium', enableKeywords: false },
          });
          addItem({
            type: MessageType.Info,
            infoContent: 'Mentorship disabled',
          }, Date.now());
          return { handled: true };
        }

        // /mentorship config - show interactive config menu
        if (subcommand === 'config') {
          const menuDef = mentorshipSvc.getMenuDefinition();
          const config = mentorshipSvc.getConfig();

          // Extract initial values from config matching menu item keys
          const initialValues: Record<string, unknown> = {};
          for (const section of menuDef.sections) {
            for (const item of section.items) {
              // Map menu item keys (ENV var names) to config values
              const configKeyMap: Record<string, keyof typeof config> = {
                'MENTORSHIP_ENABLED': 'enabled',
                'MENTORSHIP_TRIGGER_ON_ERROR': 'triggerOnError',
                'MENTORSHIP_ERROR_THRESHOLD': 'errorThreshold',
                'MENTORSHIP_KEYWORDS_ENABLED': 'keywordsEnabled',
                'MENTORSHIP_CUSTOM_KEYWORDS': 'customKeywords',
                'MENTORSHIP_HELPER_MODEL': 'helperModel',
                'MENTORSHIP_TURN_BASED_ENABLED': 'turnBasedEnabled',
                'MENTORSHIP_TURN_INTERVAL': 'turnInterval',
                'MENTORSHIP_INTERLEAVED_THINKING': 'interleavedThinking',
                'MENTORSHIP_PATTERN_DETECTION': 'patternDetection',
                'MENTORSHIP_PATTERN_THRESHOLD': 'patternThreshold',
              };
              const configKey = configKeyMap[item.key];
              if (configKey) {
                initialValues[item.key] = config[configKey];
              }
            }
          }

          // Store service and show menu
          setMentorshipService(mentorshipSvc);
          setMentorshipMenuDef(menuDef);
          setMentorshipInitialValues(initialValues);
          setShowMentorshipConfig(true);
          return { handled: true };
        }

        addItem({
          type: MessageType.Error,
          errorContent: 'Usage: /mentorship [status|enable|disable|config]',
        }, Date.now());
        return { handled: true };
      }

      case 'about': {
        const { aboutLines } = await import('../ui/aboutLines.js');
        addItem({ type: MessageType.Info, infoContent: aboutLines({ version: runningVersionLabel(true), model: currentModel, sessionId: client?.getSessionId?.() ?? undefined, cwd: projectPath || process.cwd() }).join('\n') }, Date.now());
        return { handled: true };
      }

      case 'agent': {
        const { AgentStore } = await import('@nexus-cortex/core');
        const agentDir = path.join(projectPath || process.cwd(), '.cortex', 'agents');
        const agentStore = new AgentStore({ projectDir: agentDir, enableWatching: false });
        await agentStore.initialize();
        try {
          const agents = agentStore.getAll();
          if (subcommand === 'list' || !subcommand) {
            if (agents.length === 0) {
              addItem({ type: MessageType.Info, infoContent: 'No agents found. Create one in .cortex/agents/' }, Date.now());
            } else {
              const lines = agents.map((a: { name: string; description?: string; model?: string; tools?: string[] | string }) => {
                const loc = 'location' in a ? (a as any).location === 'project' ? '[P]' : '[G]' : '';
                const toolsInfo = a.tools === 'all' ? 'all' : Array.isArray(a.tools) ? `${a.tools.length} tools` : '';
                return ` ${loc} ${a.name} — ${a.description || '(no description)'} (${a.model || 'default'}, ${toolsInfo})`;
              });
              addItem({ type: MessageType.Info, infoContent: `Agents (${agents.length}):\n${lines.join('\n')}` }, Date.now());
            }
          } else if (subcommand === 'info' && args.length > 0) {
            const agent = agentStore.getAgent(args[0] as string);
            if (agent) {
              const toolsList = agent.tools === 'all' ? 'all' : Array.isArray(agent.tools) ? agent.tools.join(', ') : '';
              const details = [
                `Name: ${agent.name}`,
                `Description: ${agent.description || '(none)'}`,
                `Model: ${agent.model || '(default)'}`,
                `Tools: ${toolsList}`,
                'location' in agent ? `Location: ${(agent as any).location}` : null,
                'filePath' in agent ? `File: ${(agent as any).filePath}` : null,
              ].filter(Boolean).join('\n');
              addItem({ type: MessageType.Info, infoContent: details }, Date.now());
            } else {
              addItem({ type: MessageType.Error, errorContent: `Agent "${args[0]}" not found` }, Date.now());
            }
          } else {
            addItem({ type: MessageType.Info, infoContent: 'Usage: /agent [list|info <name>]' }, Date.now());
          }
        } finally {
          await agentStore.destroy();
        }
        return { handled: true };
      }

      default:
        addItem({
          type: MessageType.Error,
          errorContent: `Unknown command: /${command}. Type /help for available commands.`,
        }, Date.now());
        return { handled: true };
    }
  }, [parseSlashCommand, clearHistory, addItem, requestExit, resumeStoredSession, autoApprove, showThinking, currentModel, debug, client, projectPath]);

  // Cancel handler
  const handleCancelSubmit = useCallback((_shouldRestorePrompt?: boolean) => {
    handleDebugMessage('Request cancelled');
  }, [handleDebugMessage]);

  // Streaming hook
  const {
    streamingState,
    submitQuery,
    initError: _streamInitError,
    pendingHistoryItems: _pendingHistoryItems,
    thought: _thought,
    cancelOngoingRequest,
    pendingToolCalls: _pendingToolCalls,
    pendingToolInputArgs: _pendingToolInputArgs,
    handleApprovalModeChange,
    streamEvents,
    turnSummary,
    turnUsage: _turnUsage,
    nextActionPrediction,
    streamStartTime,
  } = useCortexStream(
    client,
    history,
    addItem,
    { debug, projectPath, autoApprove },
    { showThinking },
    handleDebugMessage,
    handleSlashCommand,
    false, // shellModeActive
    handleCancelSubmit,
    terminalWidth,
    terminalHeight,
    refreshOrchestratorHistory, // Refresh history after streaming completes
  );

  const exitArmRef = useRef<IdleExitArm | null>(null);   // a first Ctrl+C / Ctrl+D on an empty box: the hint is up
  const exitHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const armExit = useCallback((k: 'c' | 'd', now: number) => {
    exitArmRef.current = { key: k, ms: now };
    composerBridge.showHint(idleExitHint(k));
    if (exitHintTimer.current) clearTimeout(exitHintTimer.current);
    exitHintTimer.current = setTimeout(() => { exitHintTimer.current = null; exitArmRef.current = null; composerBridge.showHint(null); }, CTRL_C_EXIT_WINDOW_MS);
  }, []);
  const lastCtrlCRef = useRef(0); // Ctrl+C mid-turn: first press interrupts, a second within 1 s exits
  const lastKeystrokeRef = useRef(Date.now());
  // Keyboard shortcuts
  useInput((input, key) => {
    lastKeystrokeRef.current = Date.now();   // the in-session scheduler never starts a job while someone is typing
    // Start-up: no input box yet. Keep what is typed (the box shows it when it appears); Ctrl+C still quits.
    if (!initialized) {
      if (key.ctrl && input === 'c') { requestExit(); return; }
      if (key.backspace || key.delete) startupTextRef.current = Array.from(startupTextRef.current).slice(0, -1).join('');
      else if (input && !key.ctrl && !key.meta && !key.escape) startupTextRef.current += input.replace(/[\r\n]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
      return;
    }
    // any key other than Ctrl+C / Ctrl+D cancels a pending exit
    if (exitArmRef.current && !(key.ctrl && (input === 'c' || input === 'd'))) { exitArmRef.current = null; composerBridge.showHint(null); }
    // Tab - toggle extended reasoning (only for toggleable models); with the "/" menu open Tab completes the command instead
    if (key.tab && !key.shift) {
      if (slashMenuOpen.current) return;
      if (reasoningToggleable) {
        // Toggle extended reasoning baseline <-> high. Honest labeling: on
        // Anthropic interleaved models 'none' maps to the same 10K thinking
        // budget as the default — thinking never fully disables there, so
        // "OFF" would be a lie (audit 2026-07-28).
        setReasoningEffort(prev => {
          const newEffort: ReasoningEffort | undefined = prev === 'high' ? undefined : 'high';
          addItem({
            type: MessageType.Info,
            infoContent: `Extended reasoning: ${newEffort === 'high' ? 'HIGH' : 'model default (card + profile)'}`,
          }, Date.now());
          return newEffort;
        });
      } else {
        // Model has native interleaved thinking or no reasoning support
        addItem({
          type: MessageType.Info,
          infoContent: supportsReasoning
            ? `${currentModel} has native interleaved thinking (always visible)`
            : `${currentModel} does not support extended reasoning`,
        }, Date.now());
      }
      return;
    }

    // Shift+Tab - toggle auto-approve
    if (key.tab && key.shift) {
      setAutoApprove(prev => {
        const newValue = !prev;
        handleApprovalModeChange(newValue);
        return newValue;
      });
      return;
    }

    // ESC - cancel streaming or close dialogs
    if (key.escape) {
      if (showHelp) {
        setShowHelp(false);
        return;
      }
      if (showConfigMenu) {
        if (configMenuFilter.open) return;   // the menu's filter box takes this Esc (clears the filter); the next one closes the menu
        setShowConfigMenu(false);
        return;
      }
      if (streamingState === StreamingState.Streaming) {
        cancelOngoingRequest();
        addItem({ type: MessageType.Info, infoContent: INTERRUPTED_LINE }, Date.now());   // Esc said nothing at all before; the same one line as Ctrl+C
        return;
      }
    }

    // Ctrl+C - mid-turn: the first press cancels only the running turn (same path as ESC) and prints one "Interrupted" line; a second press
    // within ~1 s, or Ctrl+C at an idle prompt, exits as before.
    if (key.ctrl && input === 'c') {
      const now = Date.now();
      if (streamingState === StreamingState.Streaming && now - lastCtrlCRef.current >= 1000) {
        lastCtrlCRef.current = now;
        cancelOngoingRequest();
        addItem({ type: MessageType.Info, infoContent: INTERRUPTED_LINE }, Date.now());
        return;
      }
      // Idle prompt (core decideIdleExit, same rule as fuzzycortex; owner decision 12-16 "double Ctrl+C"): text in the box -> the first press clears it
      // and stays; on an EMPTY box the first press shows "Press Ctrl+C again to exit" for 2 s and a second press inside that window exits.
      if (streamingState !== StreamingState.Streaming) {
        const what = decideIdleExit('c', composerBridge.hasText, exitArmRef.current, now);
        if (what === 'clear') { exitArmRef.current = null; composerBridge.showHint(null); composerBridge.clear(); return; }
        if (what === 'arm') { armExit('c', now); return; }
      }
      requestExit();
      return;
    }

    // Ctrl+D on an EMPTY box: the same two-press exit (with text the composer deletes forward, as in a shell)
    if (key.ctrl && input === 'd' && streamingState !== StreamingState.Streaming) {
      const now = Date.now();
      const what = decideIdleExit('d', composerBridge.hasText, exitArmRef.current, now);
      if (what === 'arm') { armExit('d', now); return; }
      if (what === 'exit') { requestExit(); return; }
      return;
    }

    // Ctrl+L - clear the screen and draw the conversation and the box again (as Claude Code does; it was a no-op). Idle only: a streaming
    // turn owns the screen. The transcript is printed again by bumping the <Static> key; Ink paints the live region on the next frame.
    if (key.ctrl && input === 'l' && streamingState === StreamingState.Idle) {
      process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
      setRedrawNonce((n) => n + 1);
      return;
    }

    // Ctrl+O - toggle document previews (expand/collapse). Was Ctrl+E, which is "end of line" in the composer (and in fuzzycortex) now.
    if (key.ctrl && input === 'o' && streamingState === StreamingState.Idle) {
      // One key, one rule (core PasteStore.ctrlOTarget): a pasted block in the box first; the document previews only when the box holds none
      if (composerBridge.togglePaste()) return;
      // Collect all document IDs from history
      const allDocIds: Array<{id: string, filePath: string}> = [];
      orchestratorHistory.forEach((msg: any) => {
        const content = msg.message?.content;
        if (Array.isArray(content)) {
          content.forEach((block: any, i: number) => {
            if (block.type === 'tool_result' && block.metadata?.documentPreview) {
              allDocIds.push({
                id: `${msg.uuid}-doc-${i}`,
                filePath: block.metadata.documentPreview.filePath,
              });
            }
          });
        }
      });

      if (allDocIds.length === 0) {
        // No documents to toggle
        return;
      }

      // Toggle all documents: if any expanded, collapse all; otherwise expand all
      setExpandedDocuments(prev => {
        if (prev.size > 0) {
          // Collapse all
          return new Set();
        } else {
          // Expand all and lazy-load content
          const newSet = new Set(allDocIds.map(d => d.id));
          // Trigger lazy loading for all documents
          allDocIds.forEach(({id, filePath}) => {
            if (!documentContents.has(id)) {
              // Resolve the file path (it's relative, need to make absolute)
              const absolutePath = path.isAbsolute(filePath)
                ? filePath
                : path.resolve(process.cwd(), filePath);

              // Read file content asynchronously
              fs.promises.readFile(absolutePath, 'utf-8').then((content: string) => {
                setDocumentContents(prev => new Map(prev).set(id, content));
              }).catch(() => {
                setDocumentContents(prev => new Map(prev).set(id, null));
              });
            }
          });
          return newSet;
        }
      });

      addItem({
        type: MessageType.Info,
        infoContent: `Document previews: ${expandedDocuments.size > 0 ? 'collapsed' : 'expanded'}`,
      }, Date.now());
      return;
    }
  });

  // Use refs for values that change during streaming to avoid invalidating memo
  const streamingStateRef = useRef(streamingState);
  const reasoningEffortRef = useRef(reasoningEffort);
  const supportsReasoningRef = useRef(supportsReasoning);
  useEffect(() => {
    streamingStateRef.current = streamingState;
    reasoningEffortRef.current = reasoningEffort;
    supportsReasoningRef.current = supportsReasoning;
  }, [streamingState, reasoningEffort, supportsReasoning]);
  useEffect(() => { if (streamingState !== StreamingState.Streaming) setRetryLine(null); }, [streamingState]);   // the retry line never outlives its turn

  const handleSlashCommandRef = useRef(handleSlashCommand);
  useEffect(() => { handleSlashCommandRef.current = handleSlashCommand; }, [handleSlashCommand]);

  // Handle message submission - stable callback for EnhancedInput memo
  const handleSubmit = useCallback(async (text: string, prefillProvenance: 'none' | 'shown' | 'inserted' = 'none') => {
    if (text.trim()) { sentRef.current = pushHistory(sentRef.current ?? [], text); setSentHistory(sentRef.current); }
    // If currently streaming, queue the message for later (provenance rides
    // the queue — though ghosts only render at Idle, so it's near-always 'none')
    if (streamingStateRef.current === StreamingState.Streaming) {
      // A slash command is never steering text: run it now (display-only commands), queue it for the end of the turn, or refuse it.
      const decision = decideMidTurn(text, { supportsRunNow: true });
      if (decision.action !== 'chat') {
        if (decision.action === 'run-now') {
          await handleSlashCommandRef.current(text.trim());
        } else {
          addItem({ type: MessageType.Info, infoContent: ` ${decision.notice}` }, Date.now());
          if (decision.action === 'queue') setQueuedCommands(prev => [...prev, text]);
        }
        return;
      }
      setQueuedMessage({ text, prefillProvenance });
      addItem({
        type: MessageType.Info,
        infoContent: ` Message queued: "${text.slice(0, 50)}${text.length > 50 ? '...' : ''}"`,
      }, Date.now());
      return;
    }

    // A slash command prints its own lines (or opens a dialog): first let the frame that closes the "/" menu and clears the box reach the
    // terminal, so the command's output is not drawn over a menu frame Ink is about to erase.
    if (text.trim().startsWith('/')) await settleFrame();

    if (!text.trim().startsWith('/')) schedulerRef.current?.settleSession('prompt');

    // Pass reasoning effort for models that support it
    await submitQuery(text, {
      reasoningEffort: supportsReasoningRef.current ? reasoningEffortRef.current : undefined,
      prefillProvenance,
    });
  }, [submitQuery, addItem]); // Minimal dependencies for stable reference

  // What a PERSON sent from the box: written to the history file once (core promptHistory: masked, capped, owner-only; not for the --prompt argument, a
  // scheduled prompt or any other injected text, which never come through here), then handled as always.
  const handleSubmitFromBox = useCallback((text: string, prefillProvenance: 'none' | 'shown' | 'inserted') => {
    const list = sentRef.current ?? [];
    if (text.trim() && list[list.length - 1] !== text) appendPromptHistory(text);
    return handleSubmit(text, prefillProvenance);
  }, [handleSubmit]);

  // Auto-send initial prompt (from --prompt flag) once initialized
  const hasSentInitialPrompt = useRef(false);
  useEffect(() => {
    if (initialPrompt && initialized && !hasSentInitialPrompt.current) {
      hasSentInitialPrompt.current = true;
      handleSubmit(initialPrompt);
    }
  }, [initialPrompt, initialized, handleSubmit]);

  // Run queued slash commands (in typed order) when the turn ends, before any queued chat message
  useEffect(() => {
    if (streamingState === StreamingState.Idle && queuedCommands.length > 0) {
      const [next, ...rest] = queuedCommands;
      setQueuedCommands(rest);
      submitQuery(next!, { prefillProvenance: 'none' });
    }
  }, [streamingState, queuedCommands, submitQuery]);

  // Process queued message when streaming completes
  useEffect(() => {
    if (streamingState === StreamingState.Idle && queuedMessage && queuedCommands.length === 0) {
      const message = queuedMessage;
      setQueuedMessage(null);

      addItem({
        type: MessageType.Info,
        infoContent: `▶ Sending queued message...`,
      }, Date.now());

      // Submit directly - the state is already Idle
      submitQuery(message.text, {
        reasoningEffort: supportsReasoning ? reasoningEffort : undefined,
        prefillProvenance: message.prefillProvenance,
      });
    }
  }, [streamingState, queuedMessage, queuedCommands, submitQuery, supportsReasoning, reasoningEffort, addItem]);

  // In-session scheduler (2026-11-14, operator: a first-class team member works through its TUI): while this window is open it OWNS
  // ~/.cortex/schedules.json — due jobs (mail poll, loops) run as turns in THIS session when idle, and the OS ticker stands down.
  // Core: @nexus-cortex/core config/schedule.ts. Off with CORTEX_TUI_SCHEDULER=off.
  const schedIdleRef = useRef(false);
  useEffect(() => {
    schedIdleRef.current = streamingState === StreamingState.Idle && !pendingApproval && !queuedMessage && queuedCommands.length === 0
      && !showThemePicker && !showModelPicker && !showSecrets && !showSignins && !showSessionPicker && !showSystemMessageManager;
  }, [streamingState, pendingApproval, queuedMessage, queuedCommands, showThemePicker, showModelPicker, showSecrets, showSignins, showSessionPicker, showSystemMessageManager]);
  const submitQueryRef = useRef(submitQuery);
  useEffect(() => { submitQueryRef.current = submitQuery; }, [submitQuery]);
  const clientRef = useRef(client);
  useEffect(() => { clientRef.current = client; }, [client]);
  // A stable terminal title (neoncortex <session8>) and a state file `cortex sessions tui` reads: written at start and when the session changes,
  // restored / removed on exit (core session/tuiPresence.ts decides everything; this only feeds it the session id).
  useEffect(() => {
    const presence = new TuiPresence({ bin: 'neoncortex', version: String((globalThis as any)[Symbol.for('nexus-cortex.runningVersion')] ?? 'unknown'), cwd: projectPath || process.cwd() });
    presence.update(null);
    const tick = setInterval(() => presence.update(clientRef.current?.getSessionId?.() ?? null), 1500);
    tick.unref?.();
    const onExit = () => presence.stop();
    process.once('exit', onExit);
    return () => { clearInterval(tick); presence.stop(); process.off('exit', onExit); };
  }, [projectPath]);
  useEffect(() => {
    if (!initialized) return;
    const sched = new InSessionScheduler({
      isIdle: () => schedIdleRef.current && streamingStateRef.current === StreamingState.Idle,
      // a draft in the box no longer blocks a job forever: core (scheduleDraft.ts) lets it run after CORTEX_SCHEDULE_DRAFT_GRACE_MIN of no keystrokes;
      // the box is not touched by the scheduled turn (it is submitted straight to the session), so the draft is still there when the turn ends
      draftPresent: () => composerBridge.hasDraft,
      lastUserActivityMs: () => lastKeystrokeRef.current,
      sessionId: () => clientRef.current?.getSessionId?.() ?? undefined,
      notify: (line) => addItem({ type: MessageType.Info, infoContent: ` ${line}` }, Date.now()),
      runTurn: (prompt) => submitQueryRef.current(prompt, { reasoningEffort: supportsReasoningRef.current ? reasoningEffortRef.current : undefined }),
    }, { ui: 'neoncortex' });
    schedulerRef.current = sched;
    sched.start();
    return () => { sched.stop(); schedulerRef.current = null; };
  }, [initialized, addItem]);

  // Leaving: an empty frame (the menu and input box are removed from the screen), then the exit effect above runs.
  if (exiting) return null;

  // Loading state - one line, replaced in place; the keys typed meanwhile are kept (startupTextRef)
  if (!initialized) {
    return (
      <Box flexDirection="column">
        {initError
          ? <Text color={Colors.AccentRed}>Error: {initError}</Text>
          : <LoadingSpinner text="Initializing..." />}
      </Box>
    );
  }

  // Help screen - shows all commands from unified registry
  if (showHelp) {
    const allCommands = slashCommandRegistry.getAllCommands();
    const categories = slashCommandRegistry.getCategories();

    // Group commands by category
    const grouped: Record<string, typeof allCommands> = {};
    for (const cmd of allCommands) {
      if (!grouped[cmd.category]) grouped[cmd.category] = [];
      grouped[cmd.category].push(cmd);
    }

    return (
      <Box flexDirection="column" padding={1}>
        <Text bold color={Colors.AccentCyan}>━━━ CORTEX Help ({allCommands.length} commands) ━━━</Text>
        <Text></Text>

        {categories.map((category) => {
          const cmds = grouped[category.name];
          if (!cmds || cmds.length === 0) return null;

          return (
            <Box key={category.name} flexDirection="column">
              <Text bold color={Colors.AccentGreen}>{category.icon} {category.label}:</Text>
              {cmds.map((cmd) => (
                <Box key={cmd.name} flexDirection="column">
                  <Text>
                    <Text color={Colors.AccentCyan}>  /{cmd.name}</Text>
                    {cmd.altName && <Text dimColor> (/{cmd.altName})</Text>}
                    <Text dimColor>  {cmd.description}</Text>
                  </Text>
                  {cmd.subcommands && cmd.subcommands.map((sub) => (
                    <Text key={sub.name}>
                      <Text color={Colors.Gray}>    {sub.name}</Text>
                      {sub.altName && <Text dimColor> ({sub.altName})</Text>}
                      <Text dimColor>  {sub.description}</Text>
                    </Text>
                  ))}
                </Box>
              ))}
              <Text></Text>
            </Box>
          );
        })}

        <Text bold color={Colors.AccentYellow}>Keyboard Shortcuts:</Text>
        {/* the one key list (core config/tuiKeyHelp.ts): the same words in every TUI */}
        {keyHelpFor('ink-app').map((e, i) => e === null
          ? <Text key={i}> </Text>
          : <Box key={i}><Box width={18} flexShrink={0}><Text color={Colors.AccentCyan}>  {e.key}</Text></Box><Box flexGrow={1} flexShrink={1}><Text>{e.desc}</Text></Box></Box>)}
        <Text></Text>
        <Text dimColor>Press ESC to close</Text>
      </Box>
    );
  }

  if (showConfigMenu) {
    return (
      <ConfigMenu
        projectPath={projectPath || process.cwd()}
        onUpdateRuntimeConfig={client ? (updates) => client.updateRuntimeConfig(updates) : undefined}
        onClose={() => setShowConfigMenu(false)}
      />
    );
  }

  // Main UI - Using Static for history to prevent re-renders on input
  return (
    <Box flexDirection="column" width={terminalWidth}>
      {/* Compact header on first launch (full splash via /about) */}
      {history.length === 0 && streamingState === StreamingState.Idle && (
        <CompactHeader model={currentModel} cwd={projectPath || process.cwd()} version={runningVersionLabel()} />
      )}

      {/* Debug: show history count */}
      {debug && (
        <Text dimColor>[Debug: {history.length} messages in history]</Text>
      )}

      {/* Message history - Static renders completed messages */}
      {/* Note: Static only renders items once and won't re-render on state changes.
          By giving Static a key that includes both expandedDocuments.size AND documentContents.size,
          we force React to unmount and remount when:
          1. Document expansion toggles (expandedDocuments changes)
          2. Document content finishes loading (documentContents changes)
          This causes a full re-render of history, but these events are infrequent. */}
      <HistoryStatic key={`history-exp-${expandedDocuments.size}-content-${documentContents.size}-r${redrawNonce}`} ledgerKey={`history-exp-${expandedDocuments.size}-content-${documentContents.size}-r${redrawNonce}`} ledgerRef={printedLedgerRef} items={staticItems}>
        {(item) => (
          <MessageDisplay
            key={item.id}
            item={item}
            terminalWidth={terminalWidth}
            showThinking={showThinking}
            expandedDocuments={expandedDocuments}
            documentContents={documentContents}
          />
        )}
      </HistoryStatic>

      {/* Dynamic content area */}
      <Box flexDirection="column">

        {/* Streaming content display - renders current turn's content */}
        {streamingState === StreamingState.Streaming && (
          <StreamDisplay
            events={streamEvents}
            isStreaming={true}
            showThinking={showThinking}
            streamStartTime={streamStartTime}
            retryLine={retryLine}
            siblingRows={(pendingApproval ? 18 : 0) + (subAgents.size > 0 ? subAgents.size + 4 : 0)}
          />
        )}

        {/* Sub-Agent Panel - shows parallel agent activity */}
        {subAgents.size > 0 && (
          <SubAgentPanel
            agents={subAgents}
            terminalWidth={terminalWidth}
          />
        )}

        {/* Approval Dialog */}
        {pendingApproval && (
          <ApprovalDialog
            pendingApproval={pendingApproval}
            onApprove={approve}
            onDeny={deny}
            onApproveAndYolo={approveAndEnableYolo}
          />
        )}

        {/* Theme Picker Dialog */}
        {showThemePicker && (
          <ThemePickerDialog
            themes={getThemeNames()}
            currentTheme={currentTheme}
            onSelect={(theme) => {
              if (setTheme(theme)) {
                setCurrentTheme(theme);
                const themeDef = getThemeDefinition(theme);
                addItem({
                  type: MessageType.Info,
                  infoContent: `✓ Theme set to: ${themeDef?.name || theme}`,
                }, Date.now());
              }
              setShowThemePicker(false);
            }}
            onCancel={() => setShowThemePicker(false)}
          />
        )}

        {/* Secrets Dialog (/secrets) — only value-free notices reach the transcript */}
        {showSignins && (
          <SigninsDialog
            sessionId={client?.getSessionId() ?? undefined}
            onNotice={(t) => addItem({ type: MessageType.Info, infoContent: `🔑 ${t}` }, Date.now())}
            onClose={() => setShowSignins(false)}
          />
        )}
        {showSecrets && (
          <SecretsDialog
            onClose={() => setShowSecrets(false)}
            onNotice={(text) => addItem({ type: MessageType.Info, infoContent: `🔐 ${text}` }, Date.now())}
          />
        )}

        {/* Model Picker Dialog */}
        {showModelPicker && (
          <ModelPickerDialog
            models={availableModels}
            currentModelId={client?.getCurrentModel()?.id || currentModel}
            loading={modelsLoading}
            onSelect={async (selectedModelId) => {
              if (client) {
                try {
                  await client.switchModel(selectedModelId);
                  const newModel = client.getCurrentModel();
                  const modelSupportsReasoning = newModel?.reasoning?.supported === true;
                  const modelReasoningToggleable = newModel?.reasoning?.toggleable === true;

                  setCurrentModel(newModel?.name || newModel?.id || selectedModelId);
                  setSupportsReasoning(modelSupportsReasoning);
                  setReasoningToggleable(modelReasoningToggleable);

                  // Reset reasoning effort when switching models
                  if (modelSupportsReasoning && modelReasoningToggleable) {
                    setReasoningEffort(showThinking ? 'high' : undefined);
                  } else {
                    setReasoningEffort(undefined);   // the new model's card decides
                  }

                  // Persist model choice to .cortex/config.json
                  persistModel(selectedModelId);

                  addItem({
                    type: MessageType.Info,
                    infoContent: `✓ Switched to model: ${newModel?.name || selectedModelId}${modelSupportsReasoning ? ' (supports reasoning)' : ''}\n  (saved as default)`,
                  }, Date.now());
                } catch (error: any) {
                  addItem({
                    type: MessageType.Error,
                    errorContent: `Error switching model: ${error.message}`,
                  }, Date.now());
                }
              }
              setShowModelPicker(false);
            }}
            onCancel={() => setShowModelPicker(false)}
          />
        )}

        {/* Session Picker Dialog */}
        {showSessionPicker && (
          <SessionPickerDialog
            sessions={availableSessions}
            sessionPageHint={sessionPageHint}
            loading={sessionsLoading}
            onSelect={async (sessionId) => {
              await resumeStoredSession(sessionId);
              setShowSessionPicker(false);
            }}
            onCancel={() => setShowSessionPicker(false)}
          />
        )}

        {/* System Message Manager Dialog */}
        {showSystemMessageManager && systemMessageStore && (
          <InteractiveMenu
            store={systemMessageStore}
            runtimeDir={systemMessageStore.getRuntimeDir()}
            builtinDir={systemMessageStore.getBuiltinDir()}
            onExit={async () => {
              setShowSystemMessageManager(false);
              // Cleanup store
              if (systemMessageStore) {
                await systemMessageStore.destroy();
                setSystemMessageStore(null);
              }
              addItem({
                type: MessageType.Info,
                infoContent: '✓ System Message Manager closed',
              }, Date.now());
            }}
          />
        )}

        {/* Mentorship Config Menu */}
        {showMentorshipConfig && mentorshipMenuDef && mentorshipService && (
          <MenuRenderer
            definition={mentorshipMenuDef}
            initialValues={mentorshipInitialValues}
            isActive={showMentorshipConfig}
            onComplete={async (result: MenuResult) => {
              setShowMentorshipConfig(false);

              if (result.action === 'save' && result.hasChanges) {
                // Map menu keys back to config keys and save
                const configKeyMap: Record<string, string> = {
                  'MENTORSHIP_ENABLED': 'enabled',
                  'MENTORSHIP_TRIGGER_ON_ERROR': 'triggerOnError',
                  'MENTORSHIP_ERROR_THRESHOLD': 'errorThreshold',
                  'MENTORSHIP_KEYWORDS_ENABLED': 'keywordsEnabled',
                  'MENTORSHIP_CUSTOM_KEYWORDS': 'customKeywords',
                  'MENTORSHIP_HELPER_MODEL': 'helperModel',
                  'MENTORSHIP_TURN_BASED_ENABLED': 'turnBasedEnabled',
                  'MENTORSHIP_TURN_INTERVAL': 'turnInterval',
                  'MENTORSHIP_INTERLEAVED_THINKING': 'interleavedThinking',
                  'MENTORSHIP_PATTERN_DETECTION': 'patternDetection',
                  'MENTORSHIP_PATTERN_THRESHOLD': 'patternThreshold',
                };

                const configChanges: Record<string, unknown> = {};
                for (const [menuKey, value] of Object.entries(result.changes)) {
                  const configKey = configKeyMap[menuKey];
                  if (configKey) {
                    configChanges[configKey] = value;
                  }
                }

                try {
                  await mentorshipService.setConfig(configChanges as any);
                  addItem({
                    type: MessageType.Info,
                    infoContent: `✓ Mentorship config saved (${Object.keys(result.changes).length} changes)`,
                  }, Date.now());
                } catch (error: any) {
                  addItem({
                    type: MessageType.Error,
                    errorContent: `Error saving config: ${error.message}`,
                  }, Date.now());
                }
              } else if (result.action === 'reset') {
                try {
                  await mentorshipService.resetToDefaults();
                  addItem({
                    type: MessageType.Info,
                    infoContent: '✓ Mentorship config reset to defaults',
                  }, Date.now());
                } catch (error: any) {
                  addItem({
                    type: MessageType.Error,
                    errorContent: `Error resetting config: ${error.message}`,
                  }, Date.now());
                }
              } else if (result.action === 'cancel') {
                addItem({
                  type: MessageType.Info,
                  infoContent: 'Mentorship config cancelled',
                }, Date.now());
              }

              // Cleanup
              setMentorshipService(null);
              setMentorshipMenuDef(null);
              setMentorshipInitialValues({});
            }}
            onLiveUpdate={async (key: string, value: unknown) => {
              // Handle live updates for toggles
              const configKeyMap: Record<string, string> = {
                'MENTORSHIP_ENABLED': 'enabled',
                'MENTORSHIP_TRIGGER_ON_ERROR': 'triggerOnError',
                'MENTORSHIP_ERROR_THRESHOLD': 'errorThreshold',
                'MENTORSHIP_KEYWORDS_ENABLED': 'keywordsEnabled',
                'MENTORSHIP_TURN_BASED_ENABLED': 'turnBasedEnabled',
                'MENTORSHIP_PATTERN_DETECTION': 'patternDetection',
                'MENTORSHIP_INTERLEAVED_THINKING': 'interleavedThinking',
              };
              const configKey = configKeyMap[key];
              if (configKey && mentorshipService) {
                await mentorshipService.setConfig({ [configKey]: value } as any);
              }
            }}
          />
        )}
      </Box>

      {/* Queued message indicator */}
      {queuedMessage && (
        <Box paddingX={1} marginBottom={1}>
          <Text color={Colors.AccentYellow}>
             Queued: "{queuedMessage.text.slice(0, 60)}{queuedMessage.text.length > 60 ? '...' : ''}"
          </Text>
          <Text dimColor> (will send when ready)</Text>
        </Box>
      )}

      {/* Turn summary (shown after streaming completes) */}
      {turnSummary && streamingState === StreamingState.Idle && (
        <Box paddingX={1}>
          <Text dimColor>[Summary] {turnSummary}</Text>
        </Box>
      )}

      {/* Input - enabled during streaming to allow message queuing */}
      <EnhancedInput
        onSubmit={handleSubmitFromBox}
        disabled={!!pendingApproval || showThemePicker || showModelPicker || showSecrets || showSignins || showSessionPicker || showSystemMessageManager}
        placeholder={streamingState === StreamingState.Streaming ? midTurnHint() : undefined}
        initialText={startupTextRef.current}
        streaming={streamingState === StreamingState.Streaming}
        userMessages={userMessages}
        prefillValue={streamingState === StreamingState.Idle ? nextActionPrediction : null}
      />

      {/* Status Line - replaces header and footer, shows all status info */}
      <StatusLine
        model={currentModel}
        autoApprove={autoApprove}
        showThinking={showThinking}
        reasoningEffort={reasoningEffort}
        supportsReasoning={supportsReasoning}
      />
    </Box>
  );
};

export default CortexApp;
