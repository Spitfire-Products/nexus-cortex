/**
 * @nexus-cortex/core - Core orchestration library implementing Claude CLI architecture
 *
 * This package provides:
 * - Conversation compaction with 9-section summaries
 * - Content-addressable file checkpoints
 * - Deterministic system-reminder injection
 * - JSONL-based session storage
 * - Multi-provider LLM orchestration
 * - Helper model middleware with automatic fallback
 * - Timeline-based conversation tracking
 * - Historical context retrieval tools
 */

// Phase 1.5 Week 1: Multi-Provider Architecture
// Adapter exports
export * from './adapters/index.js';
// EXPERIMENTAL: raw-prompt renderers for local small models + per-record digest chain (no caller yet).
export * as localRaw from './adapters/localRaw/index.js';
export * from './canon/index.js';

// Model registry exports
export * from './models/index.js';

// Phase 1.5 Week 2: Context Management & Helper Models
// Conversation compaction exports
// Note: CompactionResult conflict with middleware - use explicit import from needed module
export { ContextBudgetManager, StoredCompactionManager } from './conversation/index.js';

// Middleware exports (selective to avoid conflicts)
export {
  HelperModelMiddleware,
  ErrorClassificationMiddleware,
  RetryMiddleware,
  PermissionsMiddleware,
  SystemMessageMiddleware,
  MentorshipMiddleware,
  // Permissions system
  WhitelistPolicy,
  BlacklistPolicy,
  FileOperationPolicy,
  BashCommandPolicy,
  CLIApprovalHandler,
  AutoApproveHandler,
  DenyAllHandler,
  IPCApprovalHandler, // For sub-agent permission forwarding
  PermissionAuditLogger,
  PermissionEvaluator,
  PermissionConfigLoader,
  PermissionPresets,
  // File-backed permission profile editing (headless CLI persistence)
  resolvePermissionProfilePath,
  grantToolInProfile,
  revokeToolInProfile,
  listProfilePolicies,
  getApprovalHandlerFromProfile,
  setApprovalHandlerInProfile,
  readPermissionProfile,
  resolvePermissionWriteTarget
} from './middleware/index.js';
export type {
  CostTracking,
  PermissionPolicy,
  PermissionDecision,
  PermissionContext,
  PermissionAuditEntry,
  ApprovalHandler,
  FileOperationPolicyConfig,
  BashCommandPolicyConfig,
  PermissionsMiddlewareOptions
} from './middleware/index.js';

// Phase 1.5 Week 3: Timeline & Historical Retrieval
// Session management exports
// Note: CheckpointOptions, ResumeOptions conflict with orchestrator
// Note: CanonicalMessage conflict with adapters - both define it
export { SessionTimeline, CheckpointManager, JSONLHistoryStore, isValidSessionId, InvalidSessionIdError, SESSION_ID_PATTERN } from './session/index.js';
export type { Message, UserMessage, AssistantMessage, SystemMessage } from './session/index.js';
// The /continue list and the "which TUI is running" record (decided once, shared by both TUIs and `cortex sessions tui`)
export * from './session/sessionListing.js';
export * from './session/tuiPresence.js';

// Tool definitions exports
export * from './tools/index.js';

// MCP infrastructure exports
export * from './mcp/index.js';

// Configuration system exports
export * from './config/index.js';

// Lifecycle hooks (SessionStart / UserPromptSubmit / Pre+PostToolUse / Stop / Pre+PostCompact / ContextPressure / SessionEnd) — docs/hooks.md
export * from './hooks/index.js';

// Phase 2: Orchestrator
// Orchestrator exports
export * from './orchestrator/index.js';

// Phase 1: Core Components (if integrated)
// File checkpoint exports
export * from './file-tracking/index.js';

// System-reminder exports
export * from './system-messages/index.js';

// Agent management exports
export * from './agents/index.js';

// Slash command system exports
export * from './commands/index.js';
export { UNATTENDED_ENV, UNATTENDED_MARK_ENV, userUnattendedValue, harnessUnattendedEnv, desktopChildEnv } from './config/desktopUnattended.js';

// Utility exports
export * from './utils/index.js';

// Shared UI types (for model pickers, session pickers, etc.)
export * from './ui/index.js';

// Training / routing
export { ModelRouterMatrix, estimateCost as estimateModelCost, resolveMaxMatrixBytes } from './training/ModelRouterMatrix.js';
export { priceLedgerForCard, type SessionUsage } from './training/usageAccounting.js';
export { predictionMatchScore, flattenUserContent, scoreAndRecordTurnPrediction } from './training/TurnPredictionStore.js';
export type { TurnPredictionRecord, PendingTurnPrediction } from './training/TurnPredictionStore.js';
export type { BenchmarkRecord, ModelScore, CostEfficiencyProfile, ScoringMatrix } from './training/ModelRouterMatrix.js';
export { classifyTask } from './training/TaskClassifier.js';
export type { TaskType } from './training/TaskClassifier.js';
export { ResearchBacklog, computePriority as computeDeficiencyPriority } from './training/ResearchBacklog.js';
export type { DeficiencyRecord, DeficiencyStatus, Severity, NewDeficiency } from './training/ResearchBacklog.js';
export { ExperimentLedger } from './training/ExperimentLedger.js';
export type { ExperimentRecord, ExperimentTaskResult, ExperimentDecision, NewExperiment, DecisionUpdate } from './training/ExperimentLedger.js';
export { compareVersions, regressionScan, toTaskResult } from './training/VersionComparison.js';
export type { TaskComparison, CompareOptions, RegressionReport } from './training/VersionComparison.js';
export {
  decideExperiment, bootstrapCI, permutationPValue, sidakThreshold, mcFwerThreshold,
  aggregateEffect, mulberry32,
} from './training/AutoResearchStats.js';
export type { RNG, TaskArms, GateOptions, ExperimentVerdict } from './training/AutoResearchStats.js';
export { evaluateExperiment as evaluateAutoResearchExperiment, verifyOnHoldout } from './training/AutoResearchGate.js';
export type { EvaluateInput, EvaluateResult } from './training/AutoResearchGate.js';
export { thompsonSelect } from './training/ThompsonRouter.js';
export type { ThompsonOptions } from './training/ThompsonRouter.js';
export { gradeRun, runBench, parseTaskSet } from './training/BenchRunner.js';
export type {
  Verifier, TaskSpec, JudgeFn, GradeResult, HarnessRunner, HarnessRunResult,
  RunBenchOptions, BenchSummary, BenchTaskSummary,
} from './training/BenchRunner.js';
export { runExperiment } from './training/ExperimentRunner.js';
export { runBenchPaired } from './training/BenchRunner.js';
export type { PairedBenchArm } from './training/BenchRunner.js';
export {
  decideConfirmation, planRuns, gateZ, normalCdf, normalQuantile, sampleSd,
} from './training/AutoResearchConfirm.js';
export type {
  ConfirmMode, ConfirmOptions, ConfirmDecision, RunPlan, RunPlanOptions, RunPlanTask,
} from './training/AutoResearchConfirm.js';
export {
  checkCandidateChanges, describeViolations, globToRegExp, hashPath, matchesAny, protectGlobFor,
  repoRelative, sealTaskSet, taskIdsIn,
} from './training/EvalGuard.js';
export type { GuardPolicy, GuardViolation, SealedSet } from './training/EvalGuard.js';
export {
  familyEffects, stepGuards, totalGuards, recordDrift, describeGuardBlocks,
} from './training/AutoResearchGuards.js';
export type { FamilyEffect, GuardVerdict, GuardOptions, DriftLedger } from './training/AutoResearchGuards.js';
export type {
  ExperimentArms, RunExperimentOptions, ExperimentResult, ExperimentBenchSummaries,
} from './training/ExperimentRunner.js';

// Runtime-agnostic interfaces (Phase 0 — I/O boundary abstraction)
// Namespaced to avoid conflicts with existing middleware PermissionDecision/PermissionPolicy exports
export * as RuntimeInterfaces from './interfaces/index.js';

// Node.js runtime adapters (wraps existing services behind runtime-agnostic interfaces)
export { NodeConfigProvider, NodeHistoryStoreAdapter, NodeToolExecutorAdapter, NodePermissionAdapter, GitHistoryStore } from './adapters/node/index.js';
export type { GitHistoryStoreConfig } from './adapters/node/index.js';

export { TUI_KEYMAP, keymapFooterHint, keymapHelpRows, keymapKey, type TuiSurface, type KeyBinding } from './config/tuiKeymap.js';
export { KEY_HELP, keyHelpFor, type KeyHelpRow, type KeyHelpEntry } from './config/tuiKeyHelp.js';
export { onboardingLines, shouldShowOnboarding, markOnboardingShown } from './config/tuiOnboarding.js';
export { applyAllowlistKeepingCore, mergeExtraTools, ALLOWLIST_CORE_TOOLS } from './orchestrator/toolAllowlist.js';
export { anchorAppliesToProcess, delegateAnchorEnv, delegateMcpEnv, DELEGATE_ANCHOR_VALUES } from './tools/ToolProfile.js';

export { resolveDesktop, localDesktopPackageDir } from './config/localDesktop.js';
export type { DesktopSurface } from './config/localDesktop.js';
export { resolveLibrarian, localLibrarianPackageDir, LIBRARIAN_PACKAGE, librarianMode } from './config/localLibrarian.js';
export type { LibrarianSurface, LibrarianMode } from './config/localLibrarian.js';
export { forgetLibraryDir, libraryStateFor, libraryStatePath, scopedLibraryCorpora, projectLibrarySection } from './config/projectLibrary.js';
export type { DirLibraryRecord, DirLibraryState } from './config/projectLibrary.js';
export { resolveOntology, localOntologyPackageDir, ONTOLOGY_PACKAGE } from './config/localOntology.js';
export type { OntologySurface } from './config/localOntology.js';
export { activeOptionalSurfaceServers } from './config/optionalSurfaces.js';
export { SURFACE_SPECS, resolveSurface, surfaceStatusLines } from './config/surfaceAdmin.js';
export type { SurfaceKind, SurfaceSpec } from './config/surfaceAdmin.js';
export { HOME_NOT_SCANNED, planScan, isHomeOrAbove, findPruneArgs, findPruneShell, scanHomeAllowed, type ScanPlan } from './utils/scanExclusions.js';
export { runBoundedSync, type BoundedResult } from './utils/boundedExec.js';
