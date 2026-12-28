/**
 * Interactive chat mode with enhanced formatting
 */
import chalk from 'chalk';
import * as fs from 'fs';
import * as path from 'path';
import { OrchestratorClient, type ReasoningEffort } from '@nexus-cortex/cli/dist/orchestrator/OrchestratorClient.js';
import { ThemeManager } from '@nexus-cortex/cli/dist/themes/ThemeManager.js';
import { ToolFormatter, generateAndParseDiff, parseUnifiedDiff } from '@nexus-cortex/cli/dist/utils/ToolFormatter.js';
import type { DiffContent, FileContent } from '@nexus-cortex/cli/dist/utils/ToolFormatter.js';
import { MarkdownRenderer } from '@nexus-cortex/cli/dist/utils/MarkdownRenderer.js';
import { parseSlashCommand } from '@nexus-cortex/cli/dist/commands/slash/SlashCommandParser.js';
import { commandPalette } from '@nexus-cortex/cli/dist/commands/slash/CommandPalette.js';
import { slashCommandRegistry } from '@nexus-cortex/cli/dist/commands/slash/SlashCommandRegistry.js';
import { createSystemMessageCommand } from '../system-message/index.js';
import { createAgentCommand, listAgents, showAgentInfo } from '../agent/index.js';
import { renderCompactHeader, type StatusLineState } from '../../ui/SplashScreen.js';
import { runningVersionLabel } from '../../ui/runningVersion.js';
import { rawQuestion, activeRawQuestion } from '../../ui/RawInput.js';
import { startEarlyKeys, takeEarlyKeys } from '../../ui/earlyKeys.js';
import { keepOutOfBackground } from '../../ui/noSuspend.js';
import { aboutLines } from '../../ui/aboutLines.js';
import { createPersistentInput } from '../../ui/PersistentInput.js';
import { drainAfterTurn } from '../../ui/turnQueue.js';
import { runThemePicker } from '../../ui/ChalkThemePicker.js';
import { inOverlayScreen as rawOverlayScreen } from '../../ui/overlayScreen.js';
import { showModelPicker } from '../../ui/InkModelPicker.js';
import { showHelpOverlay } from '../../ui/InkHelpOverlay.js';
import type { ModelDisplayInfo, RetryNotice } from '@nexus-cortex/core';
import { formatRetryLine } from '@nexus-cortex/core';
import { MentorshipConfigService, onboardingLines, shouldShowOnboarding, markOnboardingShown, takeSecretReminderLines } from '@nexus-cortex/core';
import { InSessionScheduler, installInternalLogFilter, INTERRUPTED_LINE, restoreDraftAfterTurn, type ComposerDraft } from '@nexus-cortex/core';
import { isModelFacingTool, modelFacingToolLine, modelFacingToolUseIds, askAnything, askDataFromText } from '@nexus-cortex/core';
import { resolveSessionModel, type Platform } from '@nexus-cortex/cli/dist/themes/colors.js';
import { showInteractiveMenu } from '../../ui/InkMenuPicker.js';
import { showCommandPalette } from '../../ui/InkCommandPalette.js';
import { showApprovalDialog } from '../../ui/InkApprovalDialog.js';
import * as readline from 'readline';
import { StreamWrap } from '../../ui/streamWrap.js';

// Platform identifier for fuzzycortex CLI
const PLATFORM: Platform = 'fuzzycortex';

export interface ChatOptions {
  serverUrl?: string;
  model?: string;
  system?: string;
  maxTokens?: number;
  temperature?: number;
}

export interface Message {
  role: 'user' | 'assistant';
  content: string | any[];
}

/**
 * Generate diff preview from Edit tool parameters
 * Uses the shared DiffParser from core
 */
function generateDiffPreview(oldString: string, newString: string, filePath: string): DiffContent | null {
  return generateAndParseDiff(oldString, newString, filePath);
}

export async function interactiveChat(options: ChatOptions): Promise<void> {
  // Keys typed from now until the first composer exists are kept (raw mode: no echo into the banner) and replayed into it.
  keepOutOfBackground();   // Ctrl+Z is undo in the composer, never a suspend (also in the cooked-mode moments)
  const keepingEarlyKeys = startEarlyKeys();
  // Internal log lines ("[INIT] ...", a failed optional auto-connect) stay off the screen in a terminal; full text with DEBUG=true.
  installInternalLogFilter();
  /**
   * Startup cleanup - reset terminal in case previous session crashed
   * This ensures we start with a clean terminal state
   */
  // (Not while the early-key capture runs: raw mode is what keeps the typed keys from being echoed into the banner.)
  if (!keepingEarlyKeys && process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false);
    } catch {
      // Ignore - stdin may already be in normal mode
    }
  }
  process.stdout.write(
    '\x1b[?25h' +  // Show cursor (may have been hidden)
    '\x1b[0m' +    // Reset text attributes
    '\x1b[r' // Reset scroll region to full screen
  );

  /**
   * Reset terminal to clean state
   * Called on exit, crash, or signal to prevent terminal pollution
   */
  const resetTerminal = () => {
    // Reset to normal mode (not raw)
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore errors if stdin is already closed
      }
    }
    // Show cursor
    process.stdout.write('\x1b[?25h');
    // Reset all attributes
    process.stdout.write('\x1b[0m');
    // Reset scroll region
    process.stdout.write('\x1b[r');
    // Move to new line
    process.stdout.write('\n');
  };

  // ESC abort tracking - declared early so handlers can access them
  let escPressed = false;
  let isAborting = false;

  // Register cleanup handlers for various exit scenarios
  process.on('exit', resetTerminal);
  process.on('SIGINT', () => {
    resetTerminal();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    resetTerminal();
    process.exit(143);
  });
  process.on('uncaughtException', (err) => {
    // If we're in the middle of an ESC abort, don't crash - this is expected
    if (isAborting || escPressed) {
      // Log but don't exit during intentional abort
      if (process.env.DEBUG === 'true') {
        console.error('[DEBUG] Suppressed uncaught exception during ESC abort:', err.message);
      }
      return;
    }
    resetTerminal();
    console.error('Uncaught exception:', err);
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    // If we're in the middle of an ESC abort, don't crash - this is expected
    // The SDK may reject promises after we've aborted the stream
    if (isAborting || escPressed) {
      // Log but don't exit during intentional abort
      if (process.env.DEBUG === 'true') {
        console.error('[DEBUG] Suppressed unhandled rejection during ESC abort:', reason);
      }
      return;
    }
    resetTerminal();
    console.error('Unhandled rejection:', reason);
    process.exit(1);
  });

  const theme = ThemeManager.getExtendedTheme();
  const toolFormatter = new ToolFormatter();
  const markdownRenderer = new MarkdownRenderer();

  // Determine mode: Check environment variable set by launcher
  const envMode = (process.env.CORTEX_MODE);
  const mode = envMode === 'server' ? 'server' : 'direct';
  const serverUrl = options.serverUrl;

  // Create orchestrator client (don't initialize yet - need to set callbacks first)
  // projectPath = user's cwd (where tools resolve files). CORTEX_ROOT is for config only.
  // Priority: CLI arg > persisted model (fuzzycortex) > env var > fallback
  const effectiveModelId = resolveSessionModel(options.model, PLATFORM);   // library resolver (shared with neoncortex)

  const client = new OrchestratorClient({
    mode,
    serverUrl,
    defaultModelId: effectiveModelId,
    projectPath: process.env.PROJECT_PATH || process.cwd(),
    debug: process.env.DEBUG === 'true',
    surface: PLATFORM, // selects fuzzycortex.autoApprove in ~/.cortex/config.json (decided in the library)
  });

  // Note: client.initialize() is called after persistentInput is created
  //       so we can wire up the input handler callbacks for approval dialogs

  // DEBUG Mode: Show/hide debug logs
  // Initialize from .env DEBUG setting
  let showDebug = process.env.DEBUG === 'true';

  // PHASE 2.8: Extended Thinking Display
  // Track thinking display state (Tab key toggle)
  let showThinking = false;

  // Track if we're in tool execution mode (for interleaved thinking)
  // Interleaved thinking (during tool calls) is ALWAYS shown
  // Extended thinking (front/rear loaded) respects Tab toggle
  let isInToolExecution = false;

  // Track reasoning effort for OpenAI GPT-5 models
  // Tab toggle switches between 'none' and 'high' for models that support reasoning
  // The effort is the LIBRARY's (model card + CORTEX_PROFILE levers) unless the user explicitly asks for more with Tab — undefined
  // sends nothing, so a TUI turn runs exactly like a headless one (operator 11-14: the TUIs are thin wrappers; logic lives in core).
  // It used to start at 'none' and send it on every request, which overrode the card/profile for every TUI turn.
  let reasoningEffort: ReasoningEffort | undefined = undefined;

  // Track auto-approve and YOLO mode states for status line
  let autoApproveEnabled = false;
  let yoloModeEnabled = false;

  /**
   * Get current status line state for rendering
   */
  const getStatusState = (): StatusLineState => {
    const currentModel = client.getCurrentModel();
    return {
      model: currentModel?.id || options.model || process.env.DEFAULT_MODEL_ID || 'default',
      showThinking,
      reasoningEffort,
      supportsReasoning: currentModel?.reasoning?.supported === true,
      autoApprove: autoApproveEnabled,
      yoloMode: yoloModeEnabled,
    };
  };

  // Display compact header on startup (full splash available via /about)
  console.clear();
  console.log(renderCompactHeader({
    // The model this session will actually run (2026-11-02: the header showed DEFAULT_MODEL_ID while the status line — and the session —
    // used the persisted last-used model, e.g. deepseek-flash above the input, grok-4-1-fast-non-reasoning below it).
    model: effectiveModelId,
    cwd: process.cwd(),
    version: runningVersionLabel(),
  }));

  // L-05 first-run onboarding: one-time orientation block (core-owned content,
  // key hints from TUI_KEYMAP — L-08 rule). Shown once per machine; the full
  // splash stays reachable via /about.
  if (shouldShowOnboarding()) {
    console.log('');
    for (const line of onboardingLines('chalk')) {
      console.log(theme.dimmed(line ? `  ${line}` : ''));
    }
    console.log('');
    markOnboardingShown();
  }

  // Secrets about to expire: one line each, each step once (core decides). Screen only, never part of the conversation.
  for (const line of takeSecretReminderLines()) console.log(theme.colors.warning(`🔐 ${line}`));

  // Show debug status inline if enabled
  if (showDebug) {
    console.log(theme.colors.warning(' DEBUG ON') + theme.dimmed(' - use /debug to toggle'));
  }

  // Create readline interface for sub-prompts (e.g., /continue session selection)
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  // readline also reads the early keys and would echo them into the screen being built; the first composer takes its output over (`prompt`).
  if (keepingEarlyKeys) (rl as any).output = { write: () => true };
  // An overlay (config, model, theme, secrets, palette) reads the keyboard itself, but readline still sees every key and would echo it onto the
  // overlay's screen (typing in /config printed the letter after the hint line): its output is switched off while an overlay is open.
  const inOverlayScreen = <T,>(run: () => Promise<T>): Promise<T> => {
    (rl as any).output = { write: () => true };
    return rawOverlayScreen(run).finally(() => { (rl as any).output = process.stdout; });
  };
  // readline sees the same Ctrl+C byte as the prompt. With no 'SIGINT' listener it CLOSES itself, which paused stdin and ended the whole REPL
  // on the first press even at a prompt that holds text (the prompt's own rule: clear the line first). While the raw prompt or the turn
  // composer is up they decide; a sub-prompt that only readline owns (session pick) keeps the old behaviour: Ctrl+C exits.
  rl.on('SIGINT', () => {
    if (activeRawQuestion() || persistentInput.isCapturing()) return;
    process.kill(process.pid, 'SIGINT');
  });

  // Abort controller for cancelling streaming/tool execution (ESC key)
  let currentAbortController: AbortController | null = null;

  // Document expansion state for collapsible document previews
  const expandedDocuments = new Set<string>();
  let documentsExpanded = false; // Global toggle for all documents
  let loadedSessionMessages: any[] = []; // Store loaded session messages for re-rendering

  /**
   * Toggle handlers for raw input mode
   */
  const onToggleThinking = () => {
    showThinking = !showThinking;

    // Also toggle reasoning effort for models that support it (GPT-5, o-series)
    const currentModel = client.getCurrentModel();
    const supportsReasoning = currentModel?.reasoning?.supported === true;
    if (supportsReasoning) {
      reasoningEffort = showThinking ? 'high' : undefined;   // Tab OFF = back to the library default, never a forced 'none'
    }
  };

  const onToggleAutoApprove = async () => {
    try {
      const isYoloActive = client.isYoloModeActive();

      if (isYoloActive) {
        // If YOLO is active, disable YOLO AND auto-approve (double off)
        await client.disableYoloMode();
        await client.setApprovalMode(false);
        yoloModeEnabled = false;
        autoApproveEnabled = false;
      } else {
        // Normal toggle of auto-approve mode
        const currentMode = await client.getApprovalMode();
        const newMode = !currentMode.autoApproveActions;
        await client.setApprovalMode(newMode);
        autoApproveEnabled = newMode;
      }
    } catch {
      // Silently ignore errors during toggle
    }
  };

  const onEscape = () => {
    escPressed = true;
    isAborting = true; // Mark that we're intentionally aborting
    // Abort any ongoing operations (tool execution, API calls)
    if (currentAbortController) {
      currentAbortController.abort();
    }
    // Unconditionally clear the busy spinner so ESC visibly returns the UI to
    // idle even if the stream already errored out (P0-1: leaked spinner timer).
    // Safe: persistentInput is created before any prompt/stream can fire this.
    persistentInput.clearThinking();
  };

  // Ctrl+C mid-turn: the first press aborts only the running turn (the ESC path: AbortController -> core abort) and prints one "Interrupted"
  // line; a second press within ~1 s exits as before. At an idle prompt the raw prompt decides (core decideIdleCtrlC).
  let lastCtrlCMs = 0;
  let interruptedByCtrlC = false;
  const onInterrupt = (): boolean => {
    const now = Date.now();
    if (now - lastCtrlCMs < 1000) return false;
    lastCtrlCMs = now;
    interruptedByCtrlC = true;
    onEscape();
    return true;
  };

  const onToggleDocuments = () => {
    documentsExpanded = !documentsExpanded;
    // Toggle all document IDs in or out of the expanded set
    const orchestratorHistory = client.getMessageHistory();
    const allMessages = [...loadedSessionMessages, ...orchestratorHistory];

    if (documentsExpanded) {
      // Collect all document IDs from loaded session messages AND orchestrator history
      for (const msg of allMessages) {
        const content = (msg as any).message?.content;
        if (Array.isArray(content)) {
          content.forEach((block: any, i: number) => {
            if (block.type === 'tool_result' && block.metadata?.documentPreview) {
              expandedDocuments.add(`${(msg as any).uuid}-doc-${i}`);
            }
          });
        }
      }
    } else {
      // Collapse all
      expandedDocuments.clear();
    }

    // Clear screen and re-render if we have any messages to show
    if (allMessages.length > 0) {
      // Clear terminal
      process.stdout.write('\x1b[2J\x1b[H');
      console.log(theme.dimmed(`Document previews: ${documentsExpanded ? 'expanded' : 'collapsed'}`));
      console.log();
      // Re-render all messages (loaded session + current conversation)
      renderSessionHistory(allMessages);
    }
  };

  /**
   * Render session history messages with document previews
   */
  const renderSessionHistory = (messages: any[]) => {
    const replayFacingIds = new Set<string>(); // ids of EndTurn calls seen so far: their results print as one muted line
    for (const msg of messages) {
      const msgAny = msg as any;
      const actualMsg = msgAny.message || msgAny;
      const role = actualMsg.role;

      // Skip system messages
      if (role === 'system') continue;

      if (role === 'user') {
        // Check if this message contains ONLY tool results
        const hasOnlyToolResults = Array.isArray(actualMsg.content) &&
          actualMsg.content.every((c: any) => c.type === 'tool_result') &&
          actualMsg.content.length > 0;

        if (!hasOnlyToolResults) {
          console.log(theme.colors.info('> You: '));
        }

        if (typeof actualMsg.content === 'string') {
          console.log(actualMsg.content);
        } else if (Array.isArray(actualMsg.content)) {
          actualMsg.content.forEach((c: any, contentIdx: number) => {
            if (c.type === 'text') {
              console.log(c.text);
            } else if (c.type === 'tool_result' && replayFacingIds.has(c.tool_use_id)) {
              // EndTurn's result is an instruction to the model: one muted line (core tools/toolDisplay.ts), never its first 100 characters
              console.log(theme.dimmed(`  · ${modelFacingToolLine('EndTurn', Boolean(c.is_error))}`));
            } else if (c.type === 'tool_result') {
              if (c.is_error) {
                const result = toolFormatter.formatToolResult({ error: c.content });
                process.stdout.write(result);
              } else {
                const hasDiff = c.metadata?.diff && c.tool_name?.toLowerCase() === 'edit';
                const hasWritePreview = c.metadata?.writePreview && c.tool_name?.toLowerCase() === 'write';
                const hasDocumentPreview = c.metadata?.documentPreview && c.tool_name?.toLowerCase() === 'write';

                if (hasDiff) {
                  const parsedDiff = parseUnifiedDiff(c.metadata.diff);
                  if (parsedDiff) {
                    const fileStats = c.metadata.fileStats;
                    const filePath = fileStats?.path || parsedDiff.file;
                    let additions = 0, deletions = 0;
                    for (const chunk of parsedDiff.chunks) {
                      for (const line of chunk.changes) {
                        if (line.type === 'added') additions++;
                        if (line.type === 'removed') deletions++;
                      }
                    }
                    const summary = `${filePath} +${additions}/-${deletions}`;
                    const result = toolFormatter.formatToolResult({
                      summary: theme.colors.success('✓ ') + summary,
                      diff: parsedDiff
                    });
                    process.stdout.write(result);
                  }
                } else if (hasDocumentPreview) {
                  // Document preview with expand/collapse
                  const docPreview = c.metadata.documentPreview;
                  const docId = `${msgAny.uuid}-doc-${contentIdx}`;
                  const isExpanded = expandedDocuments.has(docId);

                  if (!isExpanded) {
                    // Collapsed view
                    console.log(
                      theme.colors.success('+ ') + chalk.bold(docPreview.filePath) +
                      theme.dimmed(` (${docPreview.lineCount} lines, ${docPreview.wordCount} words)`) +
                      theme.colors.info(' [Ctrl+O to expand]')
                    );
                  } else {
                    // Expanded view
                    console.log(
                      theme.colors.success('- ') + chalk.bold(docPreview.filePath) +
                      theme.dimmed(` (${docPreview.lineCount} lines, ${docPreview.wordCount} words)`) +
                      theme.colors.info(' [Ctrl+O to collapse]')
                    );
                    const absolutePath = path.isAbsolute(docPreview.filePath)
                      ? docPreview.filePath
                      : path.resolve(process.cwd(), docPreview.filePath);
                    try {
                      const content = fs.readFileSync(absolutePath, 'utf-8');
                      const termWidth = process.stdout.columns || 80;
                      const contentWidth = Math.max(termWidth - 6, 40);
                      for (const line of content.split('\n')) {
                        if (line.length <= contentWidth) {
                          console.log(' ' + line);
                        } else {
                          let remaining = line;
                          while (remaining.length > contentWidth) {
                            const bp = remaining.lastIndexOf(' ', contentWidth);
                            const breakPoint = bp > contentWidth * 0.4 ? bp : contentWidth;
                            console.log(' ' + remaining.slice(0, breakPoint));
                            remaining = remaining.slice(breakPoint).trimStart();
                          }
                          if (remaining) console.log(' ' + remaining);
                        }
                      }
                      console.log(theme.dimmed(' ───────────────────────────────────────'));
                    } catch {
                      console.log(theme.colors.error(' [File not found]'));
                    }
                  }
                } else if (hasWritePreview) {
                  // Code file preview with line numbers
                  const preview = c.metadata.writePreview;
                  const formatBytes = (bytes: number) => {
                    if (bytes < 1024) return `${bytes} B`;
                    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
                    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
                  };
                  console.log(
                    theme.colors.success('+ Created ') + preview.filePath +
                    theme.dimmed(` (${preview.lineCount} lines, ${formatBytes(preview.byteSize)})`)
                  );
                  const lines = preview.content.split('\n').slice(0, 50);
                  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
                    const lineNum = String(lineIdx + 1).padStart(4, ' ');
                    console.log(theme.dimmed(`${lineNum} │ `) + lines[lineIdx]);
                  }
                  if (preview.lineCount > 50) {
                    console.log(theme.dimmed(` ... ${preview.lineCount - 50} more lines`));
                  }
                } else {
                  const result = toolFormatter.formatToolResult({
                    summary: typeof c.content === 'string'
                      ? c.content.substring(0, 100) + (c.content.length > 100 ? '...' : '')
                      : 'Tool completed successfully'
                  });
                  process.stdout.write(result);
                }
              }
            }
          });
        }
        console.log();
      } else if (role === 'assistant') {
        const modelName = msgAny.model?.id || 'Assistant';
        console.log(theme.colors.primary(`\n ${modelName}:`));
        console.log();
        markdownRenderer.reset();
        if (typeof actualMsg.content === 'string') {
          const rendered = markdownRenderer.processChunk(actualMsg.content);
          const flushed = markdownRenderer.flush();
          process.stdout.write(rendered);
          if (flushed) process.stdout.write(flushed);
        } else if (Array.isArray(actualMsg.content)) {
          for (const block of actualMsg.content) {
            if (block.type === 'text') {
              const rendered = markdownRenderer.processChunk(block.text);
              const flushed = markdownRenderer.flush();
              process.stdout.write(rendered);
              if (flushed) process.stdout.write(flushed);
            } else if (block.type === 'tool_use' && modelFacingToolUseIds([block]).length > 0) {
              // EndTurn: the model's attestation is not replayed; its result line (above, by id) says how the check ended
              replayFacingIds.add(block.toolUse?.id ?? block.id);
              continue;
            } else if (block.type === 'tool_use') {
              // Handle both nested (block.toolUse) and direct (block.name/block.input) structures
              const toolName = block.toolUse?.name || block.name || 'Unknown';
              const toolInput = block.toolUse?.input || block.input || {};
              const result = toolFormatter.formatToolCall({
                name: toolName,
                params: toolInput
              });
              process.stdout.write(result);
            } else if (block.type === 'thinking') {
              // Skip thinking blocks in display
              continue;
            }
          }
        } else {
          // Fallback for unexpected content format
          console.log(JSON.stringify(actualMsg.content));
        }
        console.log();
      }
    }
  };

  // The in-session scheduler (created at the end of this function) is told when the session choice is settled: a /resume or /continue pick
  // completed, or the user sent a prompt. Until then it starts no job (core start-up grace).
  let settleSession: (how: 'resumed' | 'prompt') => void = () => {};

  /**
   * Show a stored session and make it the live one: the SAME steps for `/continue` + pick and for `/resume <id>` — load the messages,
   * print the transcript, then resume it in the orchestrator and confirm with the "Session resumed" line.
   */
  const showAndResumeSession = async (historyStore: any, sessionId: string): Promise<void> => {
    console.log();
    console.log(theme.dimmed(`Resuming session ${sessionId.slice(0, 8)}...`));
    console.log();
    try {
      const messages = await historyStore.loadSession(sessionId);
      console.log(theme.dimmed(`Loaded ${messages.length} messages`));
      console.log();
      loadedSessionMessages = messages;
      renderSessionHistory(messages);
      console.log(theme.dimmed('─'.repeat(process.stdout.columns || 80)));
      console.log();
      console.log(theme.dimmed('Initializing session state... (keys you type now are kept)'));
      // Keys typed while the session loads wait in the terminal's own buffer (the input stream is paused) and are read in order when it is
      // ready; before this they went to a prompt that was not on screen and were lost (field list 12-15, item h).
      // The terminal itself echoes keys while the program is not reading (cooked mode): that echo landed glued to the next banner line. Raw mode
      // switches the echo off; the keys stay in the terminal's buffer for the prompt.
      rl.pause();
      if (process.stdin.isTTY) { try { process.stdin.setRawMode(true); } catch { /* not switchable */ } }
      try {
        await client.resumeSession(sessionId);
      } finally {
        if (process.stdin.isTTY) { try { process.stdin.setRawMode(false); } catch { /* closed */ } }
        rl.resume();
      }
      console.log(theme.successMessage(`Session resumed (${sessionId.slice(0, 8)}) - Continue your conversation below`));
      console.log();
      settleSession('resumed');
    } catch (error: any) {
      console.log();
      console.log(theme.errorMessage(`Failed to resume session ${sessionId.slice(0, 8)}: ${error.message}`));
      console.log();
    }
  };

  // Create persistent input handler for streaming mode
  // resolves the in-session scheduler's pending job when its turn ends (see the scheduler at the end of this function)
  let scheduledTurnDone: (() => void) | null = null;
  const persistentInput = createPersistentInput({
    getStatusState,
    theme,
    onToggleThinking,
    onToggleAutoApprove,
    onToggleDocuments,
    onEscape,
    onInterrupt,
    // A display-only slash command typed mid-turn (core policy `run-now`) runs at once through the idle command handler; its re-prompt is a no-op.
    onRunNow: (line) => handleSlashCommand(parseSlashCommand(line), theme, rl, () => {}),
    // readline shares stdin and would echo every key into the streamed text; the composer shows the typed line instead.
    onEchoMute: (muted) => { (rl as any).output = muted ? { write: () => true } : process.stdout; },
  });

  // Now initialize the client
  if (process.env.DEBUG === 'true') {
    console.log(theme.dimmed(`\n... Initializing ${mode} mode...`));
  }
  await client.initialize();

  // The starting auto-approve mode is the LIBRARY's (core config/approvalSettings.ts); this TUI only shows it.
  try {
    autoApproveEnabled = (await client.getApprovalMode()).autoApproveActions === true;
    const { describeInitialApprovalMode } = await import('@nexus-cortex/core');
    const line = describeInitialApprovalMode(await client.getInitialApprovalMode(), PLATFORM);
    if (line) console.log(theme.dimmed(line));
  } catch { /* status line keeps its default */ }

  // One-line notices from the library (the automatic project library, NEXUS_LIBRARIAN=auto, says once that it built a library for this folder).
  try { client.setNoticeCallback((text: string) => { if (persistentInput.isCapturing()) persistentInput.printLine(theme.dimmed(text)); else console.log(theme.dimmed(text)); }); } catch { /* a notice is never worth a failed start */ }
  // the retry line: a rate limit / transient error being retried shows on the spinner row until the retry starts (core formatRetryLine)
  try { client.setRetryCallback((n: RetryNotice | null) => persistentInput.setRetryNotice(n ? formatRetryLine(n) : null)); } catch { /* the line is never worth a failed start */ }

  // Inject Ink-based approval handler (same React component as neoncortex)
  client.setApprovalHandler({
    requestApproval: async (request: { toolName: string; toolInput: any; reason: string; personReason?: string; tier?: 'whitelist' | 'graylist' | 'blacklist'; autoApproveOn?: boolean; timestamp: Date }) => {
      // Pause PersistentInput so Ink owns stdin
      if (persistentInput.isCapturing()) {
        persistentInput.clearThinking();
        persistentInput.pause();
      }

      try {
        // Render diff/file preview before the dialog
        if (request.toolName === 'Edit' && request.toolInput?.old_string && request.toolInput?.new_string) {
          const diffPreview = generateDiffPreview(
            request.toolInput.old_string,
            request.toolInput.new_string,
            request.toolInput.file_path || 'file'
          );
          if (diffPreview) {
            process.stdout.write(toolFormatter.formatDiff(diffPreview, true));
          }
        }
        if (request.toolName === 'Write' && request.toolInput?.content) {
          const content = String(request.toolInput.content);
          const filePath = request.toolInput.file_path || 'file';
          const lines = content.split('\n');
          const fileContent: FileContent = {
            file: filePath,
            content: content,
            lineCount: lines.length,
            preview: lines.length > 50
          };
          process.stdout.write(toolFormatter.formatFileContent(fileContent));
        }

        const result = await showApprovalDialog(request);

        if (result === 'yolo') {
          await client.setApprovalMode(true);
          autoApproveEnabled = true; // the status line follows the library's mode (was left OFF here)
          console.log('[OK] Operation approved (auto-approve: ON)');
          return true;
        }
        if (result === 'approve') {
          console.log('[OK] Operation approved');
          return true;
        }
        console.log('[--] Operation skipped');
        return false;
      } finally {
        // Resume PersistentInput
        if (persistentInput.isCapturing()) {
          persistentInput.resume();
        }
      }
    }
  });

  /**
   * Handle slash commands
   */
  async function handleSlashCommand(
    parsed: ReturnType<typeof parseSlashCommand>,
    theme: any,
    rl: readline.Interface,
    prompt: () => void
  ): Promise<void> {
    // Empty command - show interactive command palette
    if (!parsed.command) {
      try {
        const result = await inOverlayScreen(() => showCommandPalette('/'));

        if (result.selected && result.fullPath) {
          // Execute the selected command
          const selectedParsed = parseSlashCommand(result.fullPath);
          await handleSlashCommand(selectedParsed, theme, rl, prompt);
          return;
        }
      } catch (error: any) {
        console.log();
        console.log(theme.errorMessage(`Command palette error: ${error.message}`));
        console.log();
      }
      prompt();
      return;
    }

    // Handle built-in commands
    switch (parsed.command) {
      case '?':
      case 'help':
        if (parsed.subcommand) {
          // Show help for specific command (chalk-based for quick inline display)
          console.log();
          console.log(commandPalette.renderHelp(parsed.subcommand));
          console.log();
          prompt();
        } else {
          // Full help printed INLINE to scrollback (TUI_UX_BACKLOG_2026-08-16
          // L-01): the old showHelp() mounted a SECOND Ink render() root over
          // the live readline session — closing it tore down stdin raw mode
          // and ended the session ("/help was a trapdoor"). Inline output also
          // scrolls natively in the terminal (L-06) and can't swallow keys (L-07).
          // 2026-12-16: on a terminal, an idle /help is a scrollable overlay on the alternate screen like /config and /model (the scrollback is not
          // touched, Esc leaves the conversation as it was). The earlier overlay was a SECOND Ink root over the live prompt; now it runs
          // through inOverlayScreen like every other menu. Mid-turn (the composer owns the keys) and without a terminal it stays inline.
          if (process.stdout.isTTY && !persistentInput.isCapturing()) {
            await inOverlayScreen(() => showHelpOverlay());
            prompt();
            return;
          }
          console.log();
          console.log(commandPalette.renderFullHelp());
          console.log();
          prompt();
        }
        return;

      case 'clear':
        console.log();
        console.log(theme.warningMessage('Note: History clearing not yet implemented'));
        console.log(theme.dimmed('[i] In direct mode, restart the CLI to start a fresh session'));
        console.log();
        prompt();
        return;

      case 'exit':
      case 'quit':
      case 'q':
        console.log();
        console.log(theme.roundedBox(
          'Thank you for using Nexus Cortex!\n' +
          'Your session has been saved.',
          'Goodbye'
        ));
        console.log();
        rl.close();
        process.exit(0);
        return;

      case 'debug':
        showDebug = !showDebug;
        client.setDebug(showDebug);
        console.log();
        if (showDebug) {
          console.log(theme.colors.warning('[DEBUG] ON'));
        } else {
          console.log(theme.dimmed('[DEBUG] OFF'));
        }
        console.log();
        prompt();
        return;

      case 'yolo':
        try {
          // Check if explicitly disabling with /yolo off
          const isDisabling = parsed.args[0] === 'off';
          const isYoloActive = client.isYoloModeActive();

          if (isDisabling || isYoloActive) {
            // Disable YOLO mode
            await client.disableYoloMode();
            yoloModeEnabled = false;
            autoApproveEnabled = false;
            console.log();
            console.log(theme.successMessage('✓ YOLO mode disabled'));
            console.log(theme.dimmed('Interactive approval restored. Blacklist items will prompt for approval.'));
            console.log();
          } else {
            // Enable TRUE YOLO mode - auto-approves ALL (white/gray/blacklist)
            await client.enableYoloMode();
            yoloModeEnabled = true;
            autoApproveEnabled = true;
            console.log();
            console.log(theme.roundedBox(
              ' YOLO MODE ACTIVATED \n\n' +
              'TRUE auto-approve is now ENABLED.\n' +
              'ALL tool executions will be auto-approved!\n' +
              '(Bypasses whitelist/graylist/blacklist)\n\n' +
              'Type /yolo or /yolo off to disable.\n' +
              'Shift+Tab also disables YOLO mode.',
              '⚠  WARNING ⚠'
            ));
            console.log();
          }
        } catch (error: any) {
          console.log();
          console.log(theme.errorMessage(`Error: ${error.message}`));
          console.log();
        }
        prompt();
        return;

      case 'thinking':
        showThinking = !showThinking;
        console.log();
        console.log(theme.infoMessage(`Show thinking: ${showThinking ? 'ON' : 'OFF'}`));
        console.log();
        prompt();
        return;

      case 'about':
        console.log();
        for (const l of aboutLines({ version: runningVersionLabel(true), model: client.getCurrentModel()?.id, sessionId: client.getSessionId?.() ?? undefined, cwd: process.cwd() })) console.log(theme.dimmed(l));
        console.log();
        prompt();
        return;

      case 'm':  // Alias for /model
      case 'model':
        // Handle /model picker command - opens directly without subcommand menu
        if (parsed.subcommand === 'picker' || !parsed.subcommand) {
          try {
            console.log();
            console.log(theme.dimmed('... Loading models...'));
            const models = await client.listModels();

            // Clear loading message
            process.stdout.write('\r' + ' '.repeat(30) + '\r');

            if (!models || models.length === 0) {
              console.log(theme.errorMessage('No models available'));
              prompt();
              return;
            }

            // Convert to ModelDisplayInfo format (matching neoncortex mapping)
            const modelInfos: ModelDisplayInfo[] = models.map((m: any) => ({
              id: m.id,
              displayName: m.displayName || m.name || m.id,
              provider: m.owned_by || m.provider || 'Unknown',
              contextWindow: m.contextWindow,
              inputCost: m.inputCostPer1M ?? m.pricing?.input,
              outputCost: m.outputCostPer1M ?? m.pricing?.output,
              supportsReasoning: m.reasoning?.supported === true,
              supportsVision: m.capabilities?.vision,
              supportsStreaming: m.capabilities?.streaming,
            }));

            const currentModel = client.getCurrentModel();
            const currentModelId = currentModel?.id || '';

            const result = await inOverlayScreen(() => showModelPicker(modelInfos, currentModelId));

            if (result.selected && result.modelId) {
              console.log();
              console.log(theme.dimmed(`... Switching to ${result.modelId}...`));
              await client.switchModel(result.modelId);

              // Persist is already done in the picker
              console.log(theme.successMessage(`✓ Switched to model: ${theme.colors.highlight(result.modelId)}`));
              console.log(theme.dimmed('[i] New messages will use this model'));
              console.log();
            } else {
              console.log(theme.dimmed('\nModel picker cancelled'));
              console.log();
            }
          } catch (error: any) {
            console.log();
            console.log(theme.errorMessage(`Error: ${error.message}`));
            console.log();
          }
        } else {
          console.log();
          console.log(theme.warningMessage(`Unknown subcommand: /model ${parsed.subcommand || ''}`));
          console.log(theme.dimmed('[i] Available:'));
          console.log(theme.dimmed(' /model picker   - Open interactive model picker'));
          console.log(theme.dimmed(' /model          - Open interactive model picker'));
          console.log();
        }
        prompt();
        return;

      case 'session':
        if (parsed.subcommand === 'checkpoint') {
          const checkpointName = parsed.args.join(' ') || `Checkpoint ${new Date().toLocaleString()}`;
          try {
            console.log();
            console.log(theme.dimmed('... Creating checkpoint...'));
            const checkpoint = await client.createCheckpoint(checkpointName);

            // Clear loading message
            process.stdout.write('\r' + ' '.repeat(40) + '\r');

            console.log(theme.dimmed('━'.repeat(60)));
            console.log(`${theme.colors.info('▸')} ${theme.colors.primary('Checkpoint Created')}`);
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();
            console.log(` ${theme.colors.secondary('ID:')} ${theme.colors.highlight(checkpoint.id)}`);
            if (checkpoint.name) {
              console.log(` ${theme.colors.secondary('Name:')} ${theme.text(checkpoint.name)}`);
            }
            console.log(` ${theme.colors.secondary('Messages:')} ${theme.dimmed(checkpoint.messageCount || 0)}`);
            console.log();
            console.log(theme.dimmed('━'.repeat(60)));
            console.log(theme.dimmed('[i] Use /session resume <id> to restore this checkpoint'));
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();
          } catch (error: any) {
            console.log();
            console.log(theme.errorMessage(`Error creating checkpoint: ${error.message}`));
            console.log();
          }
        } else if (parsed.subcommand === 'list') {
          try {
            console.log();
            console.log(theme.dimmed('... Loading sessions...'));
            const result = await client.listSessions();
            const sessions = result.sessions;

            // Clear loading message
            process.stdout.write('\r' + ' '.repeat(40) + '\r');

            console.log(theme.dimmed('━'.repeat(60)));
            console.log(`${theme.colors.info('▸')} ${theme.colors.primary('Sessions')}`);
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();

            if (sessions && sessions.length > 0) {
              sessions.slice(0, 10).forEach((session: any) => {
                const id = theme.colors.highlight(session.id);
                const name = session.name ? theme.text(session.name) : theme.dimmed('(unnamed)');
                const messages = theme.dimmed(`${session.messageCount || 0} messages`);
                console.log(` ${id} - ${name} ${messages}`);
              });

              if (sessions.length > 10) {
                console.log();
                console.log(theme.dimmed(` ... and ${sessions.length - 10} more`));
              }
            } else {
              console.log(theme.dimmed(' No sessions found'));
            }

            console.log();
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();
          } catch (error: any) {
            console.log();
            console.log(theme.errorMessage(`Error loading sessions: ${error.message}`));
            console.log();
          }
        } else if (parsed.subcommand === 'resume' && parsed.args[0]) {
          // a stored session by id: the same path and display as /resume <id> and /continue
          return handleSlashCommand(parseSlashCommand(`/resume ${parsed.args[0]}`), theme, rl, prompt);
        } else {
          console.log();
          console.log(theme.warningMessage(`Unknown subcommand: /session ${parsed.subcommand || ''}`));
          console.log(theme.dimmed('[i] Available: /session checkpoint [name], /session list'));
          console.log();
        }
        prompt();
        return;

      case 'cache':
        if (parsed.subcommand === 'metrics') {
          try {
            console.log();
            console.log(theme.dimmed('... Loading cache metrics...'));
            const metrics = await client.getCacheMetrics();

            // Clear loading message
            process.stdout.write('\r' + ' '.repeat(40) + '\r');

            console.log(theme.dimmed('━'.repeat(60)));
            console.log(`${theme.colors.info('▸')} ${theme.colors.primary('Cache Metrics')}`);
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();

            // Display metrics
            if (metrics?.metrics) {
              const m = metrics.metrics;
              const hitRate = m.overallCacheHitRate ? `${(m.overallCacheHitRate * 100).toFixed(1)}%` : '0%';
              const costSavings = m.overallCostSavingsRatio ? `${(m.overallCostSavingsRatio * 100).toFixed(1)}%` : '0%';

              console.log(` ${theme.colors.secondary('Total Requests:')} ${theme.dimmed(m.requestCount || 0)}`);
              console.log(` ${theme.colors.secondary('Requests with Cache Hits:')} ${theme.dimmed(m.requestsWithCacheHits || 0)}`);
              console.log();
              console.log(` ${theme.colors.secondary('Total Input Tokens:')} ${theme.dimmed((m.totalInputTokens || 0).toLocaleString())}`);
              console.log(` ${theme.colors.secondary(' Cache Creation:')} ${theme.dimmed((m.totalCacheCreationTokens || 0).toLocaleString())}`);
              console.log(` ${theme.colors.secondary(' Cache Reads:')} ${theme.colors.success((m.totalCacheReadTokens || 0).toLocaleString())}`);
              console.log(` ${theme.colors.secondary(' Uncached:')} ${theme.dimmed((m.totalUncachedInputTokens || 0).toLocaleString())}`);
              console.log();
              console.log(` ${theme.colors.secondary('Cache Hit Rate:')} ${theme.colors.highlight(hitRate)}`);
              console.log(` ${theme.colors.secondary('Est. Cost Savings:')} ${theme.colors.success(costSavings)}`);

              // Show provider breakdown if available
              if (Object.keys(m.byProvider || {}).length > 0) {
                console.log();
                console.log(` ${theme.colors.secondary('By Provider:')}`);
                for (const [provider, pm] of Object.entries(m.byProvider) as [string, any][]) {
                  const providerHitRate = pm.cacheHitRate ? `${(pm.cacheHitRate * 100).toFixed(1)}%` : '0%';
                  console.log(` ${theme.dimmed(provider)}: ${pm.cacheReadTokens.toLocaleString()} cached (${providerHitRate})`);
                }
              }
            } else {
              console.log(theme.dimmed(' No cache metrics available'));
              console.log(theme.dimmed(' [i] Make some API requests with caching enabled'));
            }

            console.log();
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();
          } catch (error: any) {
            console.log();
            console.log(theme.errorMessage(`Error loading cache metrics: ${error.message}`));
            console.log();
          }
        } else if (parsed.subcommand === 'report') {
          try {
            console.log();
            console.log(theme.dimmed('... Generating cache report...'));
            const report = await client.getCacheReport();

            // Clear loading message
            process.stdout.write('\r' + ' '.repeat(40) + '\r');

            console.log(theme.dimmed('━'.repeat(60)));
            console.log(`${theme.colors.info('▸')} ${theme.colors.primary('Cache Report')}`);
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();

            if (report) {
              console.log(theme.text(report));
            } else {
              console.log(theme.dimmed(' No report available'));
            }

            console.log();
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();
          } catch (error: any) {
            console.log();
            console.log(theme.errorMessage(`Error generating cache report: ${error.message}`));
            console.log();
          }
        } else {
          console.log();
          console.log(theme.warningMessage(`Unknown subcommand: /cache ${parsed.subcommand || ''}`));
          console.log(theme.dimmed('[i] Available: /cache metrics, /cache report'));
          console.log();
        }
        prompt();
        return;

      case 'mcp':
        if (parsed.subcommand === 'list') {
          try {
            console.log();
            console.log(theme.dimmed('... Loading MCP servers...'));
            const result = await client.listMcpServers();
            const servers = result.servers;

            // Clear loading message
            process.stdout.write('\r' + ' '.repeat(40) + '\r');

            console.log(theme.dimmed('━'.repeat(60)));
            console.log(`${theme.colors.info('▸')} ${theme.colors.primary('MCP Servers')}`);
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();

            if (servers && servers.length > 0) {
              servers.forEach((server: any) => {
                const name = theme.colors.highlight(server.name);
                const status = server.enabled
                  ? theme.colors.success('enabled')
                  : theme.dimmed('disabled');
                const description = server.description
                  ? theme.dimmed(` - ${server.description}`)
                  : '';
                console.log(` ${name} ${status}${description}`);
              });
            } else {
              console.log(theme.dimmed(' No MCP servers configured'));
            }

            console.log();
            console.log(theme.dimmed('━'.repeat(60)));
            console.log(theme.dimmed('[i] Use /mcp enable/disable <name> to toggle servers'));
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();
          } catch (error: any) {
            console.log();
            console.log(theme.errorMessage(`Error loading MCP servers: ${error.message}`));
            console.log();
          }
        } else if (parsed.subcommand === 'enable') {
          const serverName = parsed.args[0];
          if (!serverName) {
            console.log();
            console.log(theme.errorMessage('Error: Server name required'));
            console.log(theme.dimmed('[i] Usage: /mcp enable <server-name>'));
            console.log(theme.dimmed('[i] Use /mcp list to see available servers'));
            console.log();
          } else {
            try {
              console.log();
              console.log(theme.dimmed(`... Enabling ${serverName}...`));
              await client.enableMCPServer(serverName);

              // Clear loading message
              process.stdout.write('\r' + ' '.repeat(50) + '\r');

              console.log(theme.successMessage(`✓ Enabled MCP server: ${theme.colors.highlight(serverName)}`));
              console.log();
            } catch (error: any) {
              console.log();
              console.log(theme.errorMessage(`Error enabling MCP server: ${error.message}`));
              console.log(theme.dimmed('[i] Use /mcp list to see available servers'));
              console.log();
            }
          }
        } else if (parsed.subcommand === 'disable') {
          const serverName = parsed.args[0];
          if (!serverName) {
            console.log();
            console.log(theme.errorMessage('Error: Server name required'));
            console.log(theme.dimmed('[i] Usage: /mcp disable <server-name>'));
            console.log(theme.dimmed('[i] Use /mcp list to see available servers'));
            console.log();
          } else {
            try {
              console.log();
              console.log(theme.dimmed(`... Disabling ${serverName}...`));
              await client.disableMCPServer(serverName);

              // Clear loading message
              process.stdout.write('\r' + ' '.repeat(50) + '\r');

              console.log(theme.successMessage(`✓ Disabled MCP server: ${theme.colors.highlight(serverName)}`));
              console.log();
            } catch (error: any) {
              console.log();
              console.log(theme.errorMessage(`Error disabling MCP server: ${error.message}`));
              console.log(theme.dimmed('[i] Use /mcp list to see available servers'));
              console.log();
            }
          }
        } else {
          console.log();
          console.log(theme.warningMessage(`Unknown subcommand: /mcp ${parsed.subcommand || ''}`));
          console.log(theme.dimmed('[i] Available: /mcp list, /mcp enable <name>, /mcp disable <name>'));
          console.log();
        }
        prompt();
        return;

      case 'tools':
        if (parsed.subcommand === 'list') {
          const grouped = parsed.args.includes('--grouped');
          try {
            console.log();
            console.log(theme.dimmed('... Loading tools...'));
            const tools = await client.listTools();

            // Clear loading message
            process.stdout.write('\r' + ' '.repeat(40) + '\r');

            console.log(theme.dimmed('━'.repeat(60)));
            console.log(`${theme.colors.info('▸')} ${theme.colors.primary('Available Tools')}`);
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();

            if (tools && tools.length > 0) {
              if (grouped) {
                // Group by category
                const categories = new Map<string, any[]>();
                tools.forEach((tool: any) => {
                  const category = tool.category || 'Other';
                  if (!categories.has(category)) {
                    categories.set(category, []);
                  }
                  categories.get(category)!.push(tool);
                });

                categories.forEach((toolList, category) => {
                  console.log(` ${theme.colors.secondary(category)}:`);
                  toolList.forEach((tool: any) => {
                    const name = theme.colors.highlight(tool.name);
                    const description = tool.description
                      ? theme.dimmed(` - ${tool.description}`)
                      : '';
                    console.log(` ${name}${description}`);
                  });
                  console.log();
                });
              } else {
                // Flat list
                tools.forEach((tool: any) => {
                  const name = theme.colors.highlight(tool.name);
                  const description = tool.description
                    ? theme.dimmed(` - ${tool.description}`)
                    : '';
                  console.log(` ${name}${description}`);
                });
              }
            } else {
              console.log(theme.dimmed(' No tools available'));
            }

            console.log();
            console.log(theme.dimmed('━'.repeat(60)));
            console.log(theme.dimmed('[i] Use /tools info <tool-name> for details'));
            console.log(theme.dimmed('━'.repeat(60)));
            console.log();
          } catch (error: any) {
            console.log();
            console.log(theme.errorMessage(`Error loading tools: ${error.message}`));
            console.log();
          }
        } else if (parsed.subcommand === 'info') {
          const toolName = parsed.args[0];
          if (!toolName) {
            console.log();
            console.log(theme.errorMessage('Error: Tool name required'));
            console.log(theme.dimmed('[i] Usage: /tools info <tool-name>'));
            console.log(theme.dimmed('[i] Use /tools list to see available tools'));
            console.log();
          } else {
            try {
              console.log();
              console.log(theme.dimmed(`... Loading tool info...`));
              const toolInfo = await client.getToolInfo(toolName);

              // Clear loading message
              process.stdout.write('\r' + ' '.repeat(40) + '\r');

              console.log(theme.dimmed('━'.repeat(60)));
              console.log(`${theme.colors.info('▸')} ${theme.colors.primary('Tool Information')}`);
              console.log(theme.dimmed('━'.repeat(60)));
              console.log();

              if (toolInfo) {
                console.log(` ${theme.colors.secondary('Name:')} ${theme.colors.highlight(toolInfo.name)}`);
                if (toolInfo.description) {
                  console.log(` ${theme.colors.secondary('Description:')} ${theme.text(toolInfo.description)}`);
                }
                if (toolInfo.category) {
                  console.log(` ${theme.colors.secondary('Category:')} ${theme.dimmed(toolInfo.category)}`);
                }
                if (toolInfo.parameters) {
                  console.log();
                  console.log(` ${theme.colors.secondary('Parameters:')}`);
                  console.log(` ${theme.dimmed(JSON.stringify(toolInfo.parameters, null, 2))}`);
                }
              } else {
                console.log(theme.dimmed(' Tool not found'));
              }

              console.log();
              console.log(theme.dimmed('━'.repeat(60)));
              console.log();
            } catch (error: any) {
              console.log();
              console.log(theme.errorMessage(`Error loading tool info: ${error.message}`));
              console.log(theme.dimmed('[i] Use /tools list to see available tools'));
              console.log();
            }
          }
        } else {
          console.log();
          console.log(theme.warningMessage(`Unknown subcommand: /tools ${parsed.subcommand || ''}`));
          console.log(theme.dimmed('[i] Available: /tools list [--grouped], /tools info <name>'));
          console.log();
        }
        prompt();
        return;

      case 'secrets': {
        // 2026-11-02 secrets vault: the shared Ink dialog (same component as neoncortex); only value-free notices are printed.
        rl.pause();
        const { showSecretsDialog } = await import('../../ui/InkSecretsDialog.js');
        const notices = await inOverlayScreen(() => showSecretsDialog());
        await new Promise<void>(resolve => setImmediate(resolve));   // let Ink's cleanup finish before readline takes stdin back
        if (process.stdin.isTTY) { process.stdin.setRawMode(false); process.stdin.ref(); process.stdin.resume(); }
        rl.resume();
        for (const n of notices) console.log(theme.dimmed(`🔐 ${n}`));
        prompt();
        return;
      }

      case 'signins': {
        // vault T4: the shared Ink dialog (same component as neoncortex); metadata only, never a cookie value.
        rl.pause();
        const { showSigninsDialog } = await import('../../ui/InkSigninsDialog.js');
        const notices = await inOverlayScreen(() => showSigninsDialog(client.getSessionId() ?? undefined));
        await new Promise<void>(resolve => setImmediate(resolve));
        if (process.stdin.isTTY) { process.stdin.setRawMode(false); process.stdin.ref(); process.stdin.resume(); }
        rl.resume();
        for (const n of notices) console.log(theme.dimmed(`🔑 ${n}`));
        prompt();
        return;
      }

      case 'ask': {
        // /ask [--search] [--corpus <id>] [-k <n>] <question> — one entry point for documents and data: core `askAnything` routes a plain question to the
        // optional @nexus-cortex/ontology package first (only when its binary AND a config file exist; 20 s), else / on "unanswerable" to the optional
        // @nexus-cortex/librarian package. Same core function as `cortex ask`: async, argv-array spawn, output CAPTURED and printed here (the child never
        // writes to the terminal), 60 s / 200 KB limits. Handled here, so the question is not a model turn and never enters the conversation history.
        const askText = parsed.rawInput.trim().replace(/^\/\S+\s*/, '');
        if (askText) console.log(theme.dimmed(`... Asking...`));
        const asked = await askAnything(askText);
        console.log();
        console.log(asked.ok || asked.source === 'data' ? (asked.text || theme.dimmed('No output.')) : theme.errorMessage(asked.text));
        console.log();
        prompt();
        return;
      }

      case 'data': {
        // /data [--source <name>] [--choose key=value] <question> — ask your databases in plain language through the optional
        // @nexus-cortex/ontology package (core `askDataFromText`, same function as `cortex data`). ONLY the ontology: no fallback to the library.
        // An ambiguous / unanswerable / refused answer is an answer (printed plainly), not an error. Not a model turn; never enters the history.
        const dataText = parsed.rawInput.trim().replace(/^\/\S+\s*/, '');
        if (dataText) console.log(theme.dimmed(`... Asking your data...`));
        const answered = await askDataFromText(dataText);
        console.log();
        console.log(answered.ok || answered.status ? (answered.text || theme.dimmed('No output.')) : theme.errorMessage(answered.text));
        console.log();
        prompt();
        return;
      }

      case 'config':
        if (!parsed.subcommand || (parsed.subcommand === 'set' && !parsed.args[0])) {
          // /config or /config set (no args) — open interactive menu
          rl.pause();
          const { showConfigMenu } = await import('../../ui/InkConfigMenu.js');
          await inOverlayScreen(() => showConfigMenu(
            process.cwd(),
            (updates) => client.updateRuntimeConfig(updates),
          ));
          rl.resume();
        } else if (parsed.subcommand === 'get') {
          const key = parsed.args[0];
          if (!key) {
            console.log();
            console.log(theme.errorMessage('Error: Configuration key required'));
            console.log(theme.dimmed('[i] Usage: /config get <key>'));
            console.log(theme.dimmed('[i] Example: /config get ANTHROPIC_API_KEY'));
            console.log();
          } else {
            try {
              console.log();
              console.log(theme.dimmed(`... Loading configuration...`));
              const value = await client.getConfig(key);

              // Clear loading message
              process.stdout.write('\r' + ' '.repeat(40) + '\r');

              console.log(theme.dimmed('━'.repeat(60)));
              console.log(`${theme.colors.info('▸')} ${theme.colors.primary('Configuration')}`);
              console.log(theme.dimmed('━'.repeat(60)));
              console.log();

              console.log(` ${theme.colors.secondary('Key:')} ${theme.colors.highlight(key)}`);
              const isSensitive = key.toLowerCase().includes('key') ||
                                 key.toLowerCase().includes('token') ||
                                 key.toLowerCase().includes('secret');
              const displayValue = isSensitive && value.length > 10
                ? `${value.substring(0, 10)}...` + theme.dimmed('[masked]')
                : value;
              console.log(` ${theme.colors.secondary('Value:')} ${theme.text(displayValue)}`);

              console.log();
              console.log(theme.dimmed('━'.repeat(60)));
              console.log(theme.dimmed('[i] Use /config set <key> <value> to update'));
              console.log(theme.dimmed('━'.repeat(60)));
              console.log();
            } catch (error: any) {
              console.log();
              console.log(theme.errorMessage(`Error: ${error.message}`));
              console.log(theme.dimmed('[i] In direct mode, use environment variables'));
              console.log();
            }
          }
        } else if (parsed.subcommand === 'set') {
          const key = parsed.args[0];
          const value = parsed.args[1];
          if (!value) {
            console.log();
            console.log(theme.errorMessage('Error: Value required'));
            console.log(theme.dimmed('[i] Usage: /config set <key> <value>'));
            console.log();
          } else {
            try {
              console.log();
              console.log(theme.dimmed(`... Updating configuration...`));
              await client.setConfig(key, value);

              // Clear loading message
              process.stdout.write('\r' + ' '.repeat(40) + '\r');

              const { getRuntimeConfigEntry, isLiveToggleable } = await import('@nexus-cortex/core');
              const entry = getRuntimeConfigEntry(key);
              if (entry?.tier === 'config' && entry.mapper) {
                client.updateRuntimeConfig(entry.mapper(value));
              }

              const label = isLiveToggleable(key) ? '(live)' : '(restart required)';
              console.log(theme.successMessage(`[OK] ${theme.colors.highlight(key)} updated ${label}`));
              console.log();
            } catch (error: any) {
              console.log();
              console.log(theme.errorMessage(`Error: ${error.message}`));
              console.log(theme.dimmed('[i] In direct mode, restart with updated environment variables'));
              console.log();
            }
          }
        } else if (parsed.subcommand === 'list') {
          // /config list — show all keys
          try {
            const keys = await client.listConfigKeys();
            console.log();
            console.log(theme.dimmed('━'.repeat(60)));
            console.log(`${theme.colors.info('▸')} ${theme.colors.primary('All Configuration Keys')}`);
            console.log(theme.dimmed('━'.repeat(60)));
            for (const k of keys) {
              console.log(` ${k}`);
            }
            console.log();
            console.log(theme.dimmed('[i] /config to open interactive settings browser'));
            console.log();
          } catch (error: any) {
            console.log();
            console.log(theme.errorMessage(`Error: ${error.message}`));
            console.log();
          }
        } else {
          console.log();
          console.log(theme.warningMessage(`Unknown subcommand: /config ${parsed.subcommand || ''}`));
          console.log(theme.dimmed('[i] Available: /config, /config get <key>, /config set <key> <value>, /config list'));
          console.log();
        }
        prompt();
        return;

      case 'system-message':
        try {
          console.log();
          console.log(theme.dimmed('Opening system message manager...'));
          console.log(theme.dimmed('[i] Press Q to return to chat'));
          console.log();

          // Pause readline to allow Ink to take over
          rl.pause();

          // Use current working directory as context root
          // createSystemMessageCommand will determine if it's a project or global context
          const contextRoot = process.cwd();

          // Launch interactive system message manager with orchestrator for AI generation
          await createSystemMessageCommand(contextRoot, {
            debug: false,
            orchestratorClient: client,
          });

          // Restore stdin state after Ink unmounts
          // Ink may have unref'd or altered stdin state - we need to fully restore it
          // Use setImmediate to ensure Ink's cleanup callbacks have completed
          await new Promise<void>(resolve => setImmediate(resolve));

          if (process.stdin.isTTY) {
            // Reset to a known state before rawQuestion takes over
            process.stdin.setRawMode(false);
            process.stdin.ref();
            process.stdin.resume();
          }

          // Resume readline after Ink exits
          rl.resume();
          console.log();
          console.log(theme.dimmed('Returned to chat'));
          console.log();
        } catch (error: any) {
          console.log();
          console.log(theme.errorMessage(`Error: ${error.message}`));
          console.log();
        }
        prompt();
        return;

      case 'agent':
        try {
          const args = parsed.args || [];
          const subcommand = parsed.subcommand;

          // Determine project root (go up from packages/cli/dist/commands/chat)
          const { fileURLToPath: fileURLToPathAgent } = await import('url');
          const { dirname: dirnameAgent, join: joinAgent } = await import('path');
          const currentFileAgent = fileURLToPathAgent(import.meta.url);
          const projectRootAgent = joinAgent(dirnameAgent(currentFileAgent), '..', '..', '..', '..', '..');

          if (subcommand === 'list') {
            // List agents non-interactively
            console.log();
            await listAgents(projectRootAgent);
            console.log();
          } else if (subcommand === 'info' && args.length > 0) {
            // Show agent info
            console.log();
            await showAgentInfo(projectRootAgent, args[0] as string);
            console.log();
          } else {
            // Open interactive agent manager
            console.log();
            console.log(theme.dimmed('Opening agent manager...'));
            console.log(theme.dimmed('[i] Press Q to return to chat'));
            console.log();

            // Pause readline to allow Ink to take over
            rl.pause();

            // Get current model for inheritance option
            const currentModelInfo = client.getCurrentModel();
            const currentModelId = currentModelInfo?.id || options.model || process.env.DEFAULT_MODEL_ID || 'sonnet';

            // Launch interactive agent manager with orchestrator for AI generation
            await createAgentCommand(projectRootAgent, {
              debug: false,
              initialAgentName: subcommand || undefined,
              currentModel: currentModelId,
              orchestratorClient: client,
            });

            // Restore stdin state after Ink unmounts
            // Ink may have unref'd or altered stdin state - we need to fully restore it
            // Use setImmediate to ensure Ink's cleanup callbacks have completed
            await new Promise<void>(resolve => setImmediate(resolve));

            if (process.stdin.isTTY) {
              // Reset to a known state before rawQuestion takes over
              process.stdin.setRawMode(false);
              process.stdin.ref();
              process.stdin.resume();
            }

            // Resume readline after Ink exits
            rl.resume();
            console.log();
            console.log(theme.dimmed('Returned to chat'));
            console.log();
          }
        } catch (error: any) {
          console.log();
          console.log(theme.errorMessage(`Error: ${error.message}`));
          console.log();
        }
        prompt();
        return;

      case 'init':
        try {
          console.log();
          console.log(theme.dimmed('[INIT] Scanning project...'));

          const { InitCortexContext } = await import('@nexus-cortex/core');
          const initArgs = parsed.args || [];
          const isGlobal = initArgs.includes('--global');
          const depthIndex = initArgs.indexOf('--depth');
          const depthArg = depthIndex >= 0 ? initArgs[depthIndex + 1] : undefined;

          const scan = await InitCortexContext.scan(
            process.cwd(),
            {
              scope: isGlobal ? 'global' : 'auto',
              max_depth: depthArg ? parseInt(depthArg, 10) : undefined,
            }
          );
          const initPrompt = InitCortexContext.formatScanAsPrompt(scan);
          console.log(theme.dimmed('[INIT] Scan complete. Generating CORTEX.md...'));
          console.log();

          await processMessage(initPrompt);
        } catch (error: any) {
          console.log();
          console.log(theme.errorMessage(`Error: ${error.message}`));
          console.log();
          prompt();
        }
        return;

      case 'theme':
        try {
          console.log();
          console.log(theme.dimmed('Opening theme picker...'));
          console.log(theme.dimmed('[i] Use ↑/↓ to navigate, Enter to select, Esc to exit'));
          console.log();

          // Pause readline to allow ChalkThemePicker to take over
          rl.pause();

          // Run the theme picker
          await inOverlayScreen(() => runThemePicker());

          // Resume readline after theme picker exits
          rl.resume();

          console.log();
        } catch (error: any) {
          // Resume readline if there was an error
          rl.resume();

          console.log();
          console.log(theme.errorMessage(`Error: ${error.message}`));
          console.log();
        }
        prompt();
        return;

      case 'continue':
        try {
          const { resolveContext, JSONLHistoryStore } = await import('@nexus-cortex/core');

          console.log();
          console.log(theme.dimmed(' Loading previous sessions...'));
          console.log();

          // Use ContextResolver to find the correct storage directory
          const context = resolveContext({ cwd: process.cwd() });

          // Create history store
          const historyStore = new JSONLHistoryStore({
            baseDir: context.sessionsDir
          });

          // The list is decided in core (session/sessionListing.ts): which one this window is in, which a scheduled job created, the folder and the
          // first prompt where the record has them, and pages of 20 (`/continue 2`).
          const { loadSessionPage, formatSessionRowLines, sessionPageFooter, sessionListHeader } = await import('@nexus-cortex/core');
          const wantedPage = parseInt(String(parsed.subcommand || parsed.args[0] || '1'), 10);
          const pageData = await loadSessionPage(historyStore, { currentSessionId: client.getSessionId?.() ?? undefined, page: Number.isFinite(wantedPage) ? wantedPage : 1, home: process.env.HOME });

          if (pageData.total === 0) {
            console.log(theme.warningMessage('No previous sessions found'));
            console.log(theme.dimmed('[i] Start chatting to create a session'));
            console.log();
            prompt();
            return;
          }

          console.log();
          console.log(theme.colors.primary('Available Sessions:'));
          const windowNote = sessionListHeader(pageData);   // "this window: new session, nothing saved yet" while this window's own session has no row
          if (windowNote) console.log(theme.dimmed(` ${windowNote}`));
          console.log(theme.dimmed('─'.repeat(80)));
          const displaySessions = pageData.rows;
          for (const row of displaySessions) {
            const lines = formatSessionRowLines(row, Math.max(40, (process.stdout.columns || 80) - 2));
            console.log(` ${theme.colors.info(lines[0]!.slice(0, 4))}${lines[0]!.slice(4)}`);
            for (const extra of lines.slice(1)) console.log(theme.dimmed(extra));
          }
          console.log(theme.dimmed('─'.repeat(80)));
          console.log(theme.dimmed(sessionPageFooter(pageData)));
          console.log();

          // Use existing readline to avoid breaking it
          rl.question(theme.colors.info('Select session number (or press Enter to cancel): '), async (input) => {
            const choice = input.trim();

            if (!choice) {
              console.log();
              prompt();
              return;
            }

            const num = parseInt(choice, 10);
            if (isNaN(num) || !displaySessions.some((r) => r.n === num)) {
              console.log();
              console.log(theme.errorMessage('Invalid selection'));
              console.log();
              prompt();
              return;
            }

            const selectedSession = displaySessions.find((r) => r.n === num);
            if (!selectedSession) {
              console.log();
              console.log(theme.errorMessage('Invalid selection'));
              console.log();
              prompt();
              return;
            }

            const selectedSessionId = selectedSession.sessionId;

            await showAndResumeSession(historyStore, selectedSessionId);

            prompt();
          });
        } catch (error: any) {
          console.log();
          console.log(theme.errorMessage(`Failed to load sessions: ${error.message}`));
          console.log();
          prompt();
        }
        return;

      case 'resume': {
        const selector = parsed.subcommand || parsed.args[0];
        if (!selector) {
          console.log();
          console.log(theme.errorMessage('Usage: /resume <session-id>'));
          console.log(theme.dimmed('[i] Use /continue to browse sessions interactively'));
          console.log();
          prompt();
          return;
        }
        try {
          const { JSONLHistoryStore, resolveContext, resolveSessionSelector } = await import('@nexus-cortex/core');
          const context = resolveContext({ cwd: process.cwd() });
          const historyStore = new JSONLHistoryStore({ baseDir: context.sessionsDir });
          const stored = (await historyStore.listSessions()).sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime());
          const picked = resolveSessionSelector(selector, stored.map((x) => x.sessionId));
          if (picked.kind === 'ok') {
            await showAndResumeSession(historyStore, picked.id);
          } else {
            const shown = picked.kind === 'ambiguous' ? picked.candidates : stored.slice(0, 5).map((x) => x.sessionId);
            console.log();
            console.log(theme.errorMessage(picked.kind === 'ambiguous'
              ? `More than one session starts with "${selector}": ${shown.map((i) => i.slice(0, 12)).join(', ')}. Type more of the id.`
              : `No session matches "${selector}".${shown.length ? ` Most recent: ${shown.map((i) => i.slice(0, 8)).join(', ')}.` : ''} /continue lists them.`));
            console.log();
          }
        } catch (error: any) {
          console.log();
          console.log(theme.errorMessage(`Failed to resume session: ${error.message}`));
          console.log();
        }
        prompt();
        return;
      }

      case 'mentorship': {
        // Direct mentorship commands - no multi-step menu BS
        const projectPath = client.getProjectPath();
        const mentorshipService = new MentorshipConfigService(projectPath);

        // /mentorship or /mentorship status - show status immediately
        if (!parsed.subcommand || parsed.subcommand === 'status') {
          const summary = mentorshipService.getSummary();
          const statusColor = summary.status === 'enabled' ? chalk.green : chalk.red;
          console.log();
          console.log(` Mentorship: ${statusColor(summary.status.toUpperCase())}`);
          console.log(` Helper:     ${chalk.cyan(summary.helperModel)}`);
          console.log(` Triggers:   ${chalk.dim(summary.triggers.join(', '))}`);
          console.log();
          console.log(theme.dimmed(' /mentorship enable|disable|config'));
          console.log();
          prompt();
          return;
        }

        if (parsed.subcommand === 'enable') {
          await mentorshipService.quickEnable();
          client.updateRuntimeConfig({
            reactiveMentorship: {
              enabled: true,
              triggerOnError: true,
              errorSeverityThreshold: 'medium',
              enableKeywords: false,
              patternDetection: true,
            },
          });
          console.log();
          console.log(theme.successMessage('Mentorship enabled'));
          console.log();
          prompt();
          return;
        }

        if (parsed.subcommand === 'disable') {
          await mentorshipService.quickDisable();
          client.updateRuntimeConfig({
            reactiveMentorship: { enabled: false, triggerOnError: false, errorSeverityThreshold: 'medium', enableKeywords: false },
          });
          console.log();
          console.log(theme.dimmed('Mentorship disabled'));
          console.log();
          prompt();
          return;
        }

        // /mentorship config - open interactive menu for power users
        if (parsed.subcommand === 'config') {
          try {
            const menuDef = mentorshipService.getMenuDefinition();
            const initialValues: Record<string, unknown> = {};
            const config = mentorshipService.getConfig();

            for (const section of menuDef.sections) {
              for (const item of section.items) {
                if (item.key in config) {
                  initialValues[item.key] = config[item.key as keyof typeof config];
                }
              }
            }

            console.log();
            const result = await inOverlayScreen(() => showInteractiveMenu(
              menuDef,
              initialValues,
              async (key, value) => {
                const configKey = key.replace('MENTORSHIP_', '').toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase());
                await mentorshipService.setConfig({ [configKey]: value } as any);
              }
            ));

            if (result.action === 'save' && result.hasChanges) {
              const updates: Record<string, unknown> = {};
              for (const [key, value] of Object.entries(result.changes)) {
                const configKey = key.replace('MENTORSHIP_', '').toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase());
                updates[configKey] = value;
              }
              await mentorshipService.setConfig(updates as any);
              console.log();
              console.log(theme.successMessage('Configuration saved'));
            } else if (result.action === 'reset') {
              await mentorshipService.resetToDefaults();
              console.log();
              console.log(theme.successMessage('Reset to defaults'));
            }
            console.log();
          } catch (error: any) {
            console.log();
            console.log(theme.errorMessage(`Error: ${error.message}`));
            console.log();
          }
          prompt();
          return;
        }

        // Unknown subcommand
        console.log();
        console.log(theme.errorMessage(`Unknown: /mentorship ${parsed.subcommand}`));
        console.log(theme.dimmed(' /mentorship [status|enable|disable|config]'));
        console.log();
        prompt();
        return;
      }

      default:
        // Check if command exists in registry
        const command = slashCommandRegistry.getCommand(parsed.command);
        if (command) {
          console.log();
          console.log(theme.warningMessage(`Command /${parsed.command} is registered but not yet implemented`));
          console.log(theme.dimmed(`[i] Coming soon! For now, use the command palette (/) to explore available commands`));
          console.log();
        } else {
          console.log();
          console.log(theme.errorMessage(`Unknown command: /${parsed.command}`));
          console.log(theme.dimmed(`[i] Type / to see available commands or /help for more information`));
          console.log();
        }
        prompt();
        return;
    }
  }

  // Text typed in the composer during a turn and not sent: the next prompt opens with it (cursor at the end).
  let carriedInput = '';
  // ... and the draft a scheduled job ran over (core scheduleDraft.ts): the next box opens with it, cursor where it was, and keeps counting the
  // person's quiet time from their last real keystroke (the job's own turn is not a keystroke).
  let carriedCursor: number | undefined;
  let carriedLastKeyMs: number | undefined;
  let scheduledDraft: (ComposerDraft & { lastKeyMs: number }) | null = null;
  const prompt = async () => {
    // Use raw terminal input with persistent status line below
    // readline shares stdin with the raw prompt and echoed the Enter key as a line break BEFORE the prompt erased its frame: the cursor sat one row
    // too low, and the row the "/" menu's top border had occupied stayed above the echoed command (B05). Its output is off while the prompt reads.
    (rl as any).output = { write: () => true };
    let rawText: string;
    try {
      rawText = await rawQuestion({
        getStatusState,
        theme,
        onToggleThinking,
        onToggleAutoApprove,
        onToggleDocuments,
        onEscape,
        initialValue: carriedInput,
        initialCursor: carriedCursor,
        initialLastKeyMs: carriedLastKeyMs,
        initialKeys: takeEarlyKeys(),   // '' after the first prompt
      });
    } finally {
      (rl as any).output = process.stdout;
    }
    const userInput = rawText.trim();
    carriedInput = ''; carriedCursor = undefined; carriedLastKeyMs = undefined;

    // Handle empty input - just reprompt
    if (!userInput) {
      prompt();
      return;
    }

    if (process.env.DEBUG === 'true') {
      console.log('[DEBUG] Received input:', userInput);
    }

    // Parse slash commands
    const parsed = parseSlashCommand(userInput);

    if (process.env.DEBUG === 'true') {
      console.log('[DEBUG] Is command:', parsed.isCommand);
    }

    if (parsed.isCommand) {
      // Handle slash commands
      await handleSlashCommand(parsed, theme, rl, prompt);
      return;
    }

    if (process.env.DEBUG === 'true') {
      console.log('[DEBUG] Not a slash command, proceeding to message handling');
    }

    // Handle legacy text commands for backwards compatibility
    if (userInput.toLowerCase() === 'exit') {
      console.log();
      console.log(theme.roundedBox(
        'Thank you for using Nexus Cortex!\n' +
        'Your session has been saved.',
        'Goodbye'
      ));
      console.log();
      rl.close();
      process.exit(0);
      return;
    }

    if (userInput.toLowerCase() === 'clear') {
      // Note: In direct mode, the orchestrator maintains its own history
      // This command doesn't actually clear it yet - that would require a new session
      console.log();
      console.log(theme.warningMessage('Note: History clearing not yet implemented'));
      console.log(theme.dimmed('[i] In direct mode, restart the CLI to start a fresh session'));
      console.log();
      prompt();
      return;
    }

    if (process.env.DEBUG === 'true') {
      console.log('[DEBUG] About to enter streaming try block');
    }

    // Process the message with persistent input box
    if (!userInput.startsWith('[scheduled ')) settleSession('prompt');
    await processMessage(userInput);
    if (scheduledTurnDone) { const done = scheduledTurnDone; scheduledTurnDone = null; done(); }

    // Check for queued messages and process them
    // A slash command typed during the turn runs here, through the same handler as at an idle prompt — never as chat.
    // handleSlashCommand re-enters prompt() when it finishes; the drain owns the next prompt, so it gets a no-op.
    await drainAfterTurn(persistentInput, {
      processMessage,
      runCommand: (line) => handleSlashCommand(parseSlashCommand(line), theme, rl, async () => {}),
    });

    const typedDuringTurn = persistentInput.takeUnsubmitted();
    if (scheduledDraft) {
      // a scheduled job ran while a draft waited in the box: the draft comes back (text + cursor), then what was typed meanwhile
      const back = restoreDraftAfterTurn(scheduledDraft, typedDuringTurn);
      carriedInput = back.text; carriedCursor = back.cursor; carriedLastKeyMs = scheduledDraft.lastKeyMs;
      scheduledDraft = null;
    } else carriedInput = typedDuringTurn;
    prompt();
  };

  /**
   * Process a single message with streaming and persistent input
   */
  async function processMessage(messageText: string): Promise<void> {
    // Start capturing input during streaming
    persistentInput.startCapture();

    try {
      // Note: User input was already echoed by rawQuestion's clearInputFrame()
      // so we don't need to echo it again here

      // Show thinking indicator
      persistentInput.showThinking();
      let thinkingCleared = false;

      // Create abort controller for this request (allows ESC to interrupt tool execution)
      currentAbortController = new AbortController();

      // Stream the message with real-time display
      const stream = client.streamMessage(messageText, {
        model: options.model,
        system: options.system,
        max_tokens: options.maxTokens,
        temperature: options.temperature,
        tools: [], // Enable all tools (empty array = use all default tools)
        reasoningEffort, // Pass GPT-5 reasoning effort (none, low, medium, high)
        abortSignal: currentAbortController.signal, // Allow ESC to abort tool execution
      });

      // Accumulate response for final display
      let fullTextContent = '';
      const toolsUsed: any[] = [];
      let hasStartedThinking = false;  // Track if we've shown thinking header
      // Reasoning text is word-wrapped at the window width as it streams (it was written raw: the terminal cut lines inside words)
      const thinkWrap = new StreamWrap(() => process.stdout.columns || 80);
      const writeThinking = (t: string) => { const w = thinkWrap.push(t); if (w) persistentInput.writeOutput(chalk.dim(chalk.italic(w))); };
      const endThinkingText = () => { const rest = thinkWrap.flush(); if (rest) persistentInput.writeOutput(chalk.dim(chalk.italic(rest))); };
      let turnUsageData: { inputTokens: number; outputTokens: number } | null = null;
      let turnDurationMs: number | null = null;

      // Reset markdown renderer for new message
      markdownRenderer.reset();

      // Reset ESC/abort flags before streaming
      escPressed = false;
      isAborting = false;

      // Process streaming chunks with inner try-catch to handle abort errors
      // The stream iteration can throw when abort() is called, even if the
      // underlying SDK doesn't properly support AbortSignal
      let streamingAborted = false;
      try {
        for await (const chunk of stream) {
          // Check if user pressed ESC to abort FIRST (before processing chunk)
          if (escPressed) {
            if (!interruptedByCtrlC) {
              persistentInput.printLine(); // New line after abort message
              persistentInput.printLine(theme.colors.warning('⏸  Operation halted by user (ESC pressed)'));
            }
            streamingAborted = true;
            break; // Exit streaming loop immediately
          }

          if (showDebug) {
            persistentInput.printLine(`[CLI] Received chunk type: ${chunk.type}, delta length: ${chunk.delta?.length || 0}`);
          }

        // PHASE 2.8: Interleaved reasoning (Grok, Claude, OpenAI)
        // content_block_delta with reasoning=true is the model's natural reasoning output.
        // ALWAYS shown — matches neoncortex behavior. Tab toggle only controls
        // front/rear-loaded extended thinking (thinking_delta chunks below).
        if (chunk.type === 'content_block_delta') {
          const data = chunk.data as any;

          // Tool-input JSON streaming — never display as answer text
          // (mirror neoncortex useCortexStream: input_json_delta is skipped).
          const cbDeltaType = data?.delta?.type || data?.type;
          if (cbDeltaType === 'input_json_delta') {
            continue;
          }

          if (data.reasoning === true) {
            if (!thinkingCleared) {
              persistentInput.clearThinking();
              thinkingCleared = true;
            }
            const thinkingText = chunk.delta || '';
            if (thinkingText) {
              // P1-1: label the reasoning block so it never reads as part of
              // the answer (neoncortex renders thinking as a separate labeled
              // block — mirror that separation here)
              if (!hasStartedThinking) {
                { const pending = markdownRenderer.flush(); if (pending) persistentInput.writeOutput(pending); } // narration before thinking
                persistentInput.printLine();
                persistentInput.printLine(chalk.dim('[Thinking]'));
                hasStartedThinking = true;
              }
              writeThinking(thinkingText);
            }
            continue;
          }
          // A non-reasoning content_block_delta carries ANSWER text — this is
          // how deepseek/OpenAI stream the reply. Fall through to the text
          // renderer below by NOT continuing here, mirroring neoncortex's
          // `else if (!data?.reasoning && chunk.delta)` answer branch. Without
          // this, the answer was silently dropped (no output after thinking).
        }

        // Extended thinking blocks (Gemini <thinking>, Claude <thinking>)
        // Controlled by Tab toggle — these are front/rear-loaded, not interleaved.
        if (chunk.type === 'thinking_delta') {
          if (!thinkingCleared) {
            persistentInput.clearThinking();
            thinkingCleared = true;
          }

          if (showThinking || isInToolExecution) {
            if (!hasStartedThinking) {
              persistentInput.printLine();
              hasStartedThinking = true;
            }
            const thinkingText = chunk.delta || '';
            if (thinkingText) {
              writeThinking(thinkingText);
            }
          }
          continue;
        }

        // Regular text content (may include mentorship thinking).
        // Also handles non-reasoning content_block_delta (deepseek/OpenAI
        // answer text), which fell through the block above without `continue`.
        if (chunk.type === 'text_delta' || chunk.type === 'content_block_delta') {
          // Clear thinking indicator on first content
          if (!thinkingCleared && chunk.delta) {
            persistentInput.clearThinking();
            thinkingCleared = true;
          }

          // Reset thinking header flag when text starts (allows multiple thinking blocks)
          if (hasStartedThinking && chunk.delta) {
            endThinkingText();
            persistentInput.printLine();  // Add newline after thinking
            hasStartedThinking = false;
          }

          // When we get substantive text after tool execution, mark tool execution as complete
          // This means any further thinking is extended thinking (respects Tab toggle)
          if (isInToolExecution && chunk.delta && chunk.delta.trim().length > 0) {
            isInToolExecution = false;
          }

          let text = chunk.delta || '';

          // DEBUG Mode: Filter out debug/log messages unless showDebug is enabled
          // Skip chunks that are debug logs (start with [ or contain system markers)
          const isDebugLog = text.startsWith('[') ||
                             text.includes('[Gateway]') ||
                             text.includes('[Orchestrator') ||
                             text.includes('[XAI Messages API]') ||
                             text.includes('[Phase ') ||
                             text.includes('Validated tool format:') ||
                             text.includes('"name":') && text.includes('"description":') && text.includes('"input_schema":');

          if (isDebugLog && !showDebug) {
            continue; // Skip debug output - don't display or accumulate
          }

          // If debug mode is ON and this is a debug log, colorize it
          if (isDebugLog && showDebug) {
            text = theme.dimmed(text);
          }

          // PHASE 2.8: Mentorship Thinking (from @ultrathink)
          // Parse <thinking> tags in text content
          if (text.includes('<thinking>') || text.includes('</thinking>')) {
            if (showThinking) {
              // Show mentorship thinking with blue bold (emoji optional based on USE_EMOJI setting)
              const useEmoji = process.env.USE_EMOJI === 'true';
              const prefix = useEmoji ? ' ' : '[Thinking] ';
              text = text.replace(
                /<thinking>([\s\S]*?)<\/thinking>/g,
                (_match: string, content: string) => theme.colors.info(`\n${prefix}${content.trim()}\n`)
              );
              persistentInput.writeOutput(text);
            } else {
              // Hide mentorship thinking if toggle is OFF
              text = text.replace(/<thinking>[\s\S]*?<\/thinking>/g, '');
              if (text) {
                // Process through markdown renderer
                const formatted = markdownRenderer.processChunk(text);
                persistentInput.writeOutput(formatted);
              }
            }
          } else {
            // Regular text with no thinking tags - render as markdown
            const formatted = markdownRenderer.processChunk(text);
            persistentInput.writeOutput(formatted);
          }

          fullTextContent += chunk.delta || '';
        }

        // Tool execution complete
        if (chunk.type === 'tool_use_complete') {
          // Mark that we're in tool execution mode (for interleaved thinking)
          isInToolExecution = true;

          const toolUse = chunk.toolUse;
          // EndTurn (any naming form) is written for the MODEL — its attestation input and its instruction result are never
          // printed; tool_result below shows one dim line (core tools/toolDisplay.ts decides which tools these are).
          if (toolUse && isModelFacingTool(toolUse.name)) {
            persistentInput.setPhase('Checking the answer');
            continue;
          }
          if (toolUse) {
            // Narration the model wrote before this call is still in the markdown buffer (it flushes on newlines) — print it NOW, in its
            // round, instead of letting it pile up and come out glued to the final answer (operator 11-14 "squashed … at the end").
            { const pending = markdownRenderer.flush(); if (pending) persistentInput.writeOutput(pending); }
            // A tool call ends the current thinking block: the NEXT reasoning gets its own [Thinking] header (it ran on unlabelled).
            if (hasStartedThinking) endThinkingText();
            hasStartedThinking = false;
            persistentInput.setPhase(`Running ${toolUse.name}`);
            // Store for summary (backward compat)
            toolsUsed.push({
              name: toolUse.name,
              args: toolUse.input,
              status: 'success' as const,
              result: '',
              duration: 0
            });

            // Display tool call with new formatter
            // Note: Diff/file previews are shown via previewRenderer callback BEFORE
            // the approval prompt, so we don't need to show them here
            persistentInput.printLine();
            const toolCall = toolFormatter.formatToolCall({
              name: toolUse.name,
              params: toolUse.input
            });
            persistentInput.writeOutput(toolCall);
          }
        }

        // Tool result received (emitted after tool execution)
        if (chunk.type === 'tool_result') {
          const toolResult = chunk.toolResult;
          const facingLine = toolResult ? modelFacingToolLine(toolResult.tool_name, Boolean(toolResult.is_error)) : undefined;
          if (facingLine) {
            if (hasStartedThinking) { endThinkingText(); persistentInput.printLine(); hasStartedThinking = false; } // end the thinking line first
            persistentInput.printLine(theme.dimmed(`  · ${facingLine}`));
            continue;
          }
          if (toolResult) {
            const MAX_RESULT_DISPLAY = 20000;

            if (toolResult.tool_name === 'Edit') {
              if (toolResult.is_error) {
                const result = toolFormatter.formatToolResult({
                  error: toolResult.content
                });
                persistentInput.writeOutput(result);
              } else {
                const stats = toolResult.metadata?.fileStats;
                const occurrences = stats?.occurrences || 1;
                const rawDiff = toolResult.metadata?.diff;

                if (rawDiff && typeof rawDiff === 'string') {
                  const parsed = parseUnifiedDiff(rawDiff);
                  if (parsed && parsed.chunks.length > 0) {
                    const diffOutput = toolFormatter.formatDiff(parsed);
                    persistentInput.writeOutput(diffOutput);
                  }
                }

                const result = toolFormatter.formatToolResult({
                  summary: `Applied (${occurrences} replacement${occurrences > 1 ? 's' : ''})`
                });
                persistentInput.writeOutput(result);
              }
            } else if (toolResult.tool_name?.toLowerCase() === 'write') {
              if (toolResult.is_error) {
                const result = toolFormatter.formatToolResult({
                  error: toolResult.content
                });
                persistentInput.writeOutput(result);
              } else {
                const writePreview = toolResult.metadata?.writePreview;
                const docPreview = toolResult.metadata?.documentPreview;

                if (writePreview?.content) {
                  const filePreview = toolFormatter.formatFileContent({
                    file: writePreview.filePath || 'file',
                    content: writePreview.content,
                    lineCount: writePreview.lineCount || writePreview.content.split('\n').length,
                    preview: writePreview.content.length > MAX_RESULT_DISPLAY,
                  });
                  persistentInput.writeOutput(filePreview);
                } else if (docPreview) {
                  const wordInfo = docPreview.wordCount ? `, ${docPreview.wordCount} words` : '';
                  const result = toolFormatter.formatToolResult({
                    summary: `Created ${docPreview.filePath} (${docPreview.lineCount} lines${wordInfo})`
                  });
                  persistentInput.writeOutput(result);
                } else {
                  const stats = toolResult.metadata?.fileStats;
                  const sizeInfo = stats?.size ? ` (${stats.size} bytes)` : '';
                  const result = toolFormatter.formatToolResult({
                    summary: `File created successfully${sizeInfo}`
                  });
                  persistentInput.writeOutput(result);
                }
              }
            } else if (toolResult.tool_name === 'Bash') {
              if (toolResult.is_error) {
                const result = toolFormatter.formatToolResult({
                  error: toolResult.content
                });
                persistentInput.writeOutput(result);
              } else {
                const content = toolResult.content.trim();
                if (content && content !== '(command completed successfully)') {
                  let displayContent = content;
                  let truncatedNote = '';
                  if (displayContent.length > MAX_RESULT_DISPLAY) {
                    const lines = displayContent.split('\n');
                    const totalLines = lines.length;
                    displayContent = displayContent.substring(0, MAX_RESULT_DISPLAY);
                    const keptLines = displayContent.split('\n').length;
                    truncatedNote = `\n... (${totalLines - keptLines} lines truncated)`;
                  }
                  const result = toolFormatter.formatToolResult({
                    summary: displayContent + truncatedNote
                  });
                  persistentInput.writeOutput(result);
                } else {
                  const result = toolFormatter.formatToolResult({
                    summary: '(success)'
                  });
                  persistentInput.writeOutput(result);
                }
              }
            } else if (toolResult.tool_name === 'Read' && toolResult.metadata?.fileStats) {
              const stats = toolResult.metadata.fileStats;
              const lineInfo = stats.lines ? ` (${stats.lines} lines)` : '';
              const result = toolFormatter.formatToolResult({
                summary: `Read ${stats.path}${lineInfo}`
              });
              persistentInput.writeOutput(result);
            } else if (toolResult.is_error) {
              const result = toolFormatter.formatToolResult({
                error: toolResult.content
              });
              persistentInput.writeOutput(result);
            } else {
              let content = toolResult.content;
              if (content.length > MAX_RESULT_DISPLAY) {
                const totalLines = content.split('\n').length;
                content = content.substring(0, MAX_RESULT_DISPLAY);
                const keptLines = content.split('\n').length;
                content += `\n... (${totalLines - keptLines} lines truncated)`;
              }
              const result = toolFormatter.formatToolResult({
                summary: content.split('\n')[0] || 'Success',
                details: content.split('\n').slice(1).join('\n')
              });
              persistentInput.writeOutput(result);
            }
          }
        }

        // Message complete
        if (chunk.type === 'message_stop') {
          // Flush any remaining markdown content
          const flushed = markdownRenderer.flush();
          if (flushed) {
            persistentInput.writeOutput(flushed);
          }
          persistentInput.printLine(); // Final newline

          // Capture usage data for turn summary
          if (chunk.data?.usage) {
            turnUsageData = chunk.data.usage;
          }
          if (chunk.data?.durationMs) {
            turnDurationMs = chunk.data.durationMs;
          }
        }
      }
      } catch (streamError) {
        // Catch errors from the streaming loop (including abort-related errors)
        // If ESC was pressed, this is expected - handle gracefully
        if (escPressed || isAborting) {
          streamingAborted = true;
          if (process.env.DEBUG === 'true') {
            console.error('[DEBUG] Stream error during ESC abort (expected):', streamError);
          }
        } else {
          // Re-throw non-abort errors to be handled by outer catch
          throw streamError;
        }
      }

      // Check if user aborted with ESC key
      if (escPressed || streamingAborted) {
        // Clear the busy spinner BEFORE printing, so the feedback lines don't
        // re-render a duplicate spinner row (P0-1)
        persistentInput.clearThinking();
        // One line for both Esc and Ctrl+C (core INTERRUPTED_LINE; was five lines of questions for Esc and a bare word for Ctrl+C)
        persistentInput.printLine(theme.colors.warning(INTERRUPTED_LINE));
        interruptedByCtrlC = false;
        escPressed = false;
        isAborting = false;
      }

      if (hasStartedThinking) endThinkingText();   // a reasoning block that ended the turn: its held last word
      // Turn summary line — CC-style: "duration · input/output tokens · tools"
      const elapsedMs = turnDurationMs || persistentInput.getElapsed();
      const parts: string[] = [];
      if (elapsedMs > 0) {
        const s = elapsedMs / 1000;
        parts.push(s < 10 ? `${s.toFixed(1)}s` : s < 60 ? `${Math.floor(s)}s` : `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`);
      }
      if (turnUsageData && (turnUsageData.inputTokens > 0 || turnUsageData.outputTokens > 0)) {
        parts.push(`${turnUsageData.inputTokens.toLocaleString()} in / ${turnUsageData.outputTokens.toLocaleString()} out`);
      }
      if (toolsUsed.length > 0) {
        parts.push(`${toolsUsed.length} tool${toolsUsed.length !== 1 ? 's' : ''}`);
      }
      if (parts.length > 0) {
        persistentInput.printLine();
        persistentInput.printLine(theme.dimmed(parts.join(' · ')));
      }

    } catch (error: any) {
      // P0-1: the stream failed — transition the turn state machine to idle.
      // Clear the spinner FIRST so the error prints cleanly instead of leaving
      // a frozen duplicate spinner row + a forever-counting timer.
      persistentInput.clearThinking();

      // Show error (but be aware it might be abort-related)
      persistentInput.printLine();

      // If this is an abort error, show a gentler message
      if (escPressed || isAborting) {
        // Abort-related errors - show minimal info
        persistentInput.printLine(theme.dimmed('(Operation interrupted)'));
      } else {
        // Regular error - show full details
        persistentInput.printLine(theme.errorMessage(error.message));
        persistentInput.printLine();

        // Show help for common errors
        if (error.message?.includes('ECONNREFUSED')) {
          persistentInput.printLine(theme.infoMessage('Hint: Make sure the server is running'));
          persistentInput.printLine(theme.dimmed(` Start server: cortex-dev or npm run dev:full`));
        } else if (error.message?.includes('Streaming not yet supported')) {
          persistentInput.printLine(theme.infoMessage('Hint: Use direct mode (default) for streaming'));
          persistentInput.printLine(theme.dimmed(` Remove --server flag to use direct mode`));
        } else if (error.message?.includes('API key')) {
          persistentInput.printLine(theme.infoMessage('Hint: Set the missing API key in your environment/.env, or switch models with /model'));
        }
      }
    } finally {
      // Clean up abort state
      currentAbortController = null;
      isAborting = false;
      // Always stop the busy spinner — no code path may leave the timer
      // running once the turn is over (P0-1)
      persistentInput.clearThinking();
      // Stop capturing and restore normal terminal
      persistentInput.stopCapture();
    }
  }

  // In-session scheduler (2026-11-14, operator: a first-class team member works through its TUI): while this window is open it OWNS
  // ~/.cortex/schedules.json — a due job (mail poll, loops) is submitted as a turn in THIS session when the user has been quiet (an input box
  // holding a draft waits for the long grace, then the draft is put back: core scheduleDraft.ts); the OS ticker stands down meanwhile. Core: @nexus-cortex/core config/schedule.ts. Off: CORTEX_TUI_SCHEDULER=off.
  const scheduler = new InSessionScheduler({
    isIdle: () => { const q = activeRawQuestion(); return !!q && !persistentInput.isCapturing() && !scheduledTurnDone; },
    // a draft in the box no longer blocks a job forever: core (scheduleDraft.ts) lets it run after CORTEX_SCHEDULE_DRAFT_GRACE_MIN of no keystrokes
    draftPresent: () => { const q = activeRawQuestion(); return !!q && !q.isEmpty(); },
    lastUserActivityMs: () => activeRawQuestion()?.lastKeyMs ?? Date.now(),
    sessionId: () => client.getSessionId?.() ?? undefined,
    notify: (line) => { if (!activeRawQuestion()) console.log(theme.dimmed(`[i] ${line}`)); },
    runTurn: (text, _job, ctx) => new Promise<void>((resolve) => {
      const q = activeRawQuestion();
      if (!q) { resolve(); return; }
      // over a draft: keep it BEFORE inject() resolves the box with the job's prompt (that would drop the text); prompt() puts it back
      if (ctx?.overDraft) scheduledDraft = { ...q.draft(), lastKeyMs: q.lastKeyMs };
      scheduledTurnDone = resolve;
      q.inject(text);
    }),
  }, { ui: 'fuzzycortex' });
  settleSession = (how) => scheduler.settleSession(how);
  scheduler.start();
  process.on('exit', () => scheduler.stop());

  // A stable terminal title (fuzzycortex <session8>) and the state file `cortex sessions tui` reads (core session/tuiPresence.ts).
  {
    const { TuiPresence } = await import('@nexus-cortex/core');
    const presence = new TuiPresence({ bin: 'fuzzycortex', version: String((globalThis as any)[Symbol.for('nexus-cortex.runningVersion')] ?? (await import('@nexus-cortex/cli/dist/lifecycle/version.js').then((m) => m.getCurrentVersion()).catch(() => null)) ?? 'unknown') });
    presence.update(client.getSessionId?.() ?? null);
    const tick = setInterval(() => presence.update(client.getSessionId?.() ?? null), 1500);
    tick.unref?.();
    process.on('exit', () => presence.stop());
  }

  prompt();
}
