/**
 * Slash Command System
 *
 * Unified slash command infrastructure for Nexus Cortex CLIs.
 * Shared between fuzzycortex (chalk) and neoncortex (ink) interfaces.
 *
 * @module commands
 */

// Types
export type {
  CommandContext,
  CommandResult,
  SubcommandDefinition,
  CommandDefinition,
  CommandCategory,
  CategoryMetadata,
  ParsedCommand,
  CompletionSuggestion,
  CompletionState,
  CommandTreeNode,
} from './types.js';

// Registry
export { SlashCommandRegistry, slashCommandRegistry } from './SlashCommandRegistry.js';

// Mid-turn input policy: a slash command typed while a turn runs is never chat (run now / queue until idle / refuse) — shared by every TUI
export {
  classifySubmittedLine,
  decideMidTurn,
  midTurnHint,
  decideIdleCtrlC,
  decideIdleExit,
  idleExitHint,
  CTRL_C_EXIT_WINDOW_MS,
  type IdleExitArm,
  drainQueuedInput,
  MID_TURN_POLICY,
  type MidTurnPolicy,
  type MidTurnDecision,
  type MidTurnOptions,
  type SubmittedLine,
  type DrainHandlers,
} from './midTurnInput.js';

// Approval dialog key policy: only the dialog's own keys answer; stray text + Return decides nothing — shared by every TUI
export {
  decideApprovalKey,
  initialApprovalInputState,
  approvalStrayHint,
  approvalHighlight,
  APPROVAL_TYPEAHEAD_MS,
  type ApprovalDecision,
  type ApprovalKeyFlags,
  type ApprovalInputState,
  type ApprovalDialogMode,
  type ApprovalKeyResult,
} from './approvalInput.js';

// What a permission dialog says: whole-command question, full wrapped command text, plain flags, short person-facing reason — shared by every TUI
export {
  describeShellCommand, firstPartAndMore, wrapCommandText,
  type ShellFlag, type ShellFlagKind, type ShellPart, type ShellCommandInfo, type WrappedCommand,
} from './shellCommandFlags.js';
export {
  describeApproval, personFacingReason, COMMAND_LINE_CAP,
  type ApprovalPresentation, type ApprovalPresentationInput,
} from './approvalPresentation.js';

// Running vs installed version label ("nexus-cortex 4.141.40 (installed 4.141.41 — restart to update)") — shared by every TUI
export { describeRunningVersion, createRunningVersionReporter, type RunningVersionReporter, type RunningVersionOptions } from './runningVersion.js';

export { resolveSessionSelector, type SessionSelection } from './resolveSessionSelector.js';

// Parser
export { SlashCommandParser, parseSlashCommand } from './SlashCommandParser.js';

// Completer
export {
  SlashCommandCompleter,
  createCompleter,
  type CompleterConfig,
} from './SlashCommandCompleter.js';

// Ask the library (`cortex ask` + TUI `/ask`): spawns the optional nexus-librarian binary, captures its output
export {
  askLibrary,
  askLibraryFromText,
  parseAskInput,
  buildLibrarianArgs,
  librarianAvailable,
  findOnPath,
  sanitizeForTerminal,
  LIBRARIAN_NOT_INSTALLED,
  LIBRARIAN_NO_COMMAND,
  ASK_USAGE,
  type AskRequest,
  type AskResult,
  type AskRunOptions,
  type ParsedAskInput,
} from './askLibrary.js';

// Set up the library (`cortex librarian add|remove|refresh|scope`): a pass-through to the optional nexus-librarian binary
export {
  runLibrarianSetup,
  buildLibrarianSetupArgs,
  isLibrarianSetupVerb,
  LIBRARIAN_SETUP_VERBS,
  LIBRARIAN_SETUP_LIMITS,
  type LibrarianSetupVerb,
} from './librarianSetup.js';
// The same pass-through for both optional surfaces (`cortex ontology detect|connect|approve|remove|sources` too)
export {
  runSurfaceSetup,
  librarianMissingText,
  buildSurfaceSetupArgs,
  isSurfaceSetupVerb,
  SURFACE_SETUP_VERBS,
  SURFACE_SETUP_LIMITS,
  type SetupSurface,
} from './surfaceSetup.js';
export { type BinaryRun } from './runOptionalBinary.js';
// `cortex genie <args…>`: a pass-through to an optional, separately licensed package (never imported, never a dependency)
export {
  runGenie, resolveGenie, genieAvailable, GENIE_PACKAGE, GENIE_NOT_INSTALLED, GENIE_PASSTHROUGH_NOTE, GENIE_EXIT_NOT_INSTALLED,
  type GenieTarget, type GenieResolveOptions, type RunGenieOptions,
} from './genieSurface.js';

// Ask your data (`cortex data` + TUI `/data`) and the one `/ask` router over documents + data: spawn the optional nexus-ontology / nexus-librarian binaries
export {
  askData,
  askDataFromText,
  parseDataInput,
  parseDataAnswer,
  buildOntologyArgs,
  renderDataAnswer,
  ontologyAvailable,
  ontologyConfigured,
  ontologyConfigFiles,
  namedOntologyConfig,
  ONTOLOGY_BIN,
  ONTOLOGY_NOT_INSTALLED,
  DATA_USAGE,
  DATA_MAX_ROWS_SHOWN,
  type DataAnswer,
  type DataRequest,
  type DataResult,
  type DataStatus,
  type ParsedDataInput,
} from './askData.js';
export {
  askAnything,
  askAnythingRequest,
  DATA_ROUTE_TIMEOUT_MS,
  type AskAnythingOptions,
  type AskAnythingResult,
} from './askAnything.js';

// Terminal input tokenizer (bytes -> keys / text / paste), the composer's line editor, the idle Esc rule, long-paste collapse and the "/" menu ranking — shared by every TUI
export {
  KeyTokenizer, tokenizeKeys, BRACKETED_PASTE_ON, BRACKETED_PASTE_OFF,
  type InputEvent, type KeyEvent, type TextEvent, type PasteEvent, type KeyTokenizerOptions,
} from './keyTokenizer.js';
export {
  applyEditKey, insertAt, moveVertical, wordLeft, wordRight, prevIndex, nextIndex,
  type EditState, type EditOptions, type EditResult as LineEditResult,
} from './lineEditor.js';
export {
  ComposerUndo, undoInit, undoReset, undoBreak, undoRecord, undoUndo, undoRedo, undoKeyAction, editKindFor, UNDO_CAP, UNDO_PAUSE_MS, MAC_OPTION_Z_CHAR,
  type UndoSnapshot, type UndoKind, type UndoOptions, type UndoState, type UndoStep,
} from './undoHistory.js';
export { decideIdleEsc, rightAlignedHint, ESC_CLEAR_WINDOW_MS, ESC_CLEAR_HINT, INTERRUPTED_LINE, type IdleEscAction, type IdleEscState } from './idleKeys.js';
export { PasteStore, shouldCollapsePaste, pasteAtoms, ctrlOLabel, PASTE_COLLAPSE_LINES, PASTE_COLLAPSE_CHARS, type CtrlOTarget } from './pasteCollapse.js';
export { rankSlashEntries, scoreSlashEntry, noSlashMatchLine, ellipsize, type SlashEntry } from './slashRanking.js';
export { filterModels, isPickable } from './modelFilter.js';
export { buildHelpDocument, helpWindow, helpScrollTarget, wrapWords, type HelpRow, type HelpRowKind, type HelpDocumentOptions } from './helpDocument.js';
// Prompt history across restarts + the Ctrl+R reverse search (both TUIs)
export {
  HISTORY_MAX_ENTRIES, HISTORY_MAX_CHARS, HISTORY_LEVER, HISTORY_FILE, historyFileEnabled, historyFilePath, maskPromptForHistory,
  isExitCommand, parseHistory, pushHistory, historyLine, loadPromptHistory, appendPromptHistory, recordPrompt,
  searchPromptHistory, reverseSearchOpen, reverseSearchType, reverseSearchBackspace, reverseSearchOlder, reverseSearchCurrent, reverseSearchLabel,
  type ReverseSearch,
} from './promptHistory.js';
export { filterConfigItems, type ConfigFilterItem } from './configFilter.js';
