/**
 * Cortex Orchestrator - Phase 2.1
 * Central Coordination Layer with Real API Integration
 *
 * Phase 2.0: Basic structure [OK]
 * Phase 2.1: Real API calls, GatewayTranslationLayer, ModelRegistry ⚙
 *
 * Based on: docs/v4-core_library/Orchestrator_ARCHITECTURE.md
 */

import { resolveInitialApprovalMode, describeInitialApprovalMode, type InitialApprovalMode } from '../config/approvalSettings.js';
import { resolveDesktop } from '../config/localDesktop.js';
import { activeOptionalSurfaceServers } from '../config/optionalSurfaces.js';
import { liftPlanAllowedInSession } from '../config/interactiveProfile.js';
import { featureAppliedKeys } from '../config/featurePayload.js';
import { maskToolResults, maskSecretText } from '../config/secretsVault.js';
import { gateMcpLoadSession } from '../config/sessionTicket.js';
import { mcpWriteToolName } from '../middleware/permissions/mcpWriteTools.js';
import { resolveBrowserBackend } from '../config/localBrowser.js';
import { normalizeMcpSchema } from '../mcp/mcpSchemaCompat.js';
import { v4 as uuidv4 } from 'uuid';

// Phase 1.5 Week 1: Multi-Provider
import { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import { GatewayTranslationLayer } from '../adapters/GatewayTranslationLayer.js';
import type { TokenUsageMetrics } from '../adapters/GatewayTranslationLayer.js';
import { ToolNamingHandler } from '../adapters/ToolNamingHandler.js';
import type { ModelConfig } from '../models/ModelConfig.interface.js';
import type { CanonicalMessage, CanonicalTool } from '../adapters/FormatAdapter.interface.js';

// Phase 2.4: Server-Side Tools Support
import { shouldUseServerSideTools, isServerSideToolsEnabled, modelSupportsServerSideTools, type ServerSideToolDetectionResult } from '../adapters/ServerSideToolDetection.js';
import { shouldAutoInjectMcp } from './mcpAutoInjectPolicy.js';
import { sanitizeHistoryForDisplay } from './displayHistorySanitizer.js';
import { verifyCoordinates, deterministicCoordinateScore } from './coordinateVerification.js';
import { buildRouterSample, appendJsonlRotating } from './cortexTrainingRecord.js';
import { join as pathJoin, resolve as resolvePath } from 'path';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { execSync } from 'node:child_process';
import { runBoundedSync } from '../utils/boundedExec.js';
import { envReconCommand, resolveLiftPlanConfig, parsePlannerResponse, bankPlanText } from '../training/liftPlanner.js';
import { resolveLiftToolSurface, collectLiftToolSurface, buildPlannerToolSection, buildLiftToolNote, planNamesAnyTool, type LiftToolSurface } from '../training/liftToolSurface.js'; // CORTEX_LIFT_TOOL_SURFACE (dark)
import { clipIn, FULL_CAPS, HINTS, resolveInventory, resolveInventoryPath } from '../training/steerInputs.js';
import { resolveEndTurnResolverConfig, parseResolverVerdict, effectiveMaxRejects, budgetFloorActive, applyBudgetFloor, flooredEvidenceCap, budgetedVetoEscalation, decideVetoAction, type VetoAction, shouldFinishConfirm, webTurnEvidenced, webFinishStands, resolverWebRuleEnabled, buildFinishConfirmMessage, buildMeetsConfirmMessage, gapHoldable, parseSpecChecks, groundSpecCheck, specFailFraction, applyVetoFloor, holdProgressed, planSimilarity, specCheckEvidence, specBlockForJudge, dropSpecEchoes, specBlockForWriter, vetoMessageLead, RESOLVER_SCALE_CLAUSE } from '../training/endTurnResolver.js';
import { jevAvailable, jevNoul, buildGapHoldState, GAP_HOLD_QUESTIONS } from '../training/jevGate.js'; // R173b
import { resolveAcceptGateConfig, buildAcceptGateState, decideAcceptGate, decisionNoul, formatAcceptGateHoldMessage, isAcceptClass, ACCEPT_GATE_QUESTIONS } from '../training/acceptGate.js'; // R260
import { resolveFrameConfig, FRAME_CONTRACT, FRAME_TOOL_NAME } from '../frames/frameConfig.js'; // R179
import { FrameRunner } from '../frames/frameRunner.js'; // R179
import { emptySessionUsage, addMainUsage, type SessionUsage, addSubagentUsage } from '../training/usageAccounting.js'; // R190
import { parseRequirementLedger, initLedger, updateLedger, ledgerCounts, ledgerHoldable, formatLedgerForWriter, formatLedgerForJudge, formatLedgerHoldMessage, buildLedgerJevState, buildLedgerJevQuestions, applyLedgerJevAnswers, looksLikeBrokenCheck, ledgerFailVetoable, buildLedgerFailJevState, buildLedgerFailJevQuestions, applyLedgerFailJevAnswers, formatLedgerFailVetoMessage, type LedgerEntry, type CheckOutcome } from '../training/requirementLedger.js'; // R187 / R191 / R192
import { isValueShapedTask, parseDerivationReply, methodsDiffer, parseValueLines, extractNumbers, reconcile, buildDerivationHoldMessage, isDerivationCommandAllowed, checkRunPassed, checkRunBody } from '../training/independentDerivation.js'; // R176
import { resolveDeadlineExitConfig, deadlineExitCallBudget, parseDeadlineExitVerdict } from '../training/deadlineExitMentor.js';
import { isTaskShaped } from './requirementsVerification.js';
import { type ServerSideToolMetadata, extractServerSideMetadata, XAIServerSideTools, OpenAIServerSideTools, toCanonicalTool } from '../tools/ServerSideTools.js';

// Message types
import type { Message } from '../session/MessageTypes.js';

// Phase 2.1: API Client and Model Registry
import { APIClient, type StreamChunk } from './APIClient.js';
import { isGeminiExplicitCacheEnabled } from './geminiExplicitCache.js';
import { ModularModelRegistry } from '../models/registry/ModularModelRegistry.js';
import { ModelAliasResolver } from '../models/registry/ModelAliasResolver.js';

// Phase 2.2.1: Timeline and History Storage
import { SessionTimeline } from '../session/SessionTimeline.js';
import { JSONLHistoryStore } from '../session/JSONLHistoryStore.js';
import { buildCompactBoundaryRecord, buildModelView, isCortexCompactBoundary } from '../session/compactBoundary.js';
import { ErrorDetector } from '../utils/ErrorDetector.js';

// Phase 2.2.4: Checkpoint Management
import { CheckpointManager, type CheckpointOptions, type ResumeOptions } from '../session/CheckpointManager.js';
import type { Checkpoint } from '../session/SessionTimeline.js';
import { FileCheckpointManager } from '../file-tracking/FileCheckpointManager.js';

// Phase 2.2.5: Historical Retrieval
import { HistoricalContextService } from '../tools/historical/HistoricalContextService.js';

// Phase 2.7: Cache Metrics Tracking
import { CacheMetricsAccumulator } from '../session/CacheMetricsAccumulator.js';

// Phase 2: System Messages
import { SystemReminderInjector } from '../system-messages/SystemReminderInjector.js';
import { SystemMessageLoader } from '../system-messages/SystemMessageLoader.js';

// Sub-Agent System (Process-based for true parallelism)
import { SubAgentProcessManager, createSubAgentProcessManager } from './SubAgentProcessManager.js';
import type { AgentDefinition, SubAgentResult, ISubAgentEventEmitter } from './SubAgentTypes.js';

// Phase 1: Tool Architecture Refactor - Unified Tool Registry
import { toolFactory } from '../tools/ToolFactory.js';
import { applyToolProfile, resolveToolProfile, resolveToolAnchor, resolveFrameProfile, resolveLiftNudge, resolveLiftPlan, resolveEndTurnResolver, resolveHeadlessDropAskUser, resolveDeferredLoading, isNarrowProfile, isToolAllowedByProfile, webToolBlocked, resolveVisionHelperModel, resolveVisionHandoffMax, resolveSliceNudge, resolveSliceBlock, resolveSliceBlockAt, resolveSliceBlockMax, anchorAppliesToProcess } from '../tools/ToolProfile.js';
import { sliceReadFile, decideSliceBlock, sliceReadStep } from './sliceBlock.js';
import type { ChunkRead } from '../training/chunkReadProgression.js';
import { normalizeEndTurnInput, TurnEvidence, evaluateEndTurnGates, buildMissingEndTurnReminder, userHaltShortCircuit } from './endTurnGates.js';
import { resolveCompactionResume, pickDropped, buildCompactionResumeReminder, isCompactionResumeMessage, resolveTaskText, resumeMemoryTargetTokens, coversAll, buildRollingSeedMessage, memoryIndexLine, upsertMemoryIndex, scaleEstimateToRequestView, approxCharsOf, anchoredRequestEstimate, findResumeUsageAnchor, hasUnpersistedCompaction, deferUnanchoredFirstPassCompaction, resolveCompactionHandoffQA, resolveHandoffQAMaxQuestions, runHandoffQA, type HandoffQAResult } from './compactionResume.js';
import { resolveCompactionTargetTokens } from './compactionTarget.js'; // R256
import { resolveToolResultPruneGate, pruneGateTokens, CompactionThrashTracker } from './contextPressure.js'; // R258
import { renderResumeMemoryPrompt, buildRebuildInstructions, resolveCheckpointBand, resolveRearmBand, renderPressureNotice, resolveCompactionPct, resolveNoticeRearmBand } from './compactionResumeTemplate.js';
import { resolveTurnStatusMode, turnStatusActive, buildTurnStatusLine, appendStatusToNewestToolResult, type StatusShell } from './turnStatus.js';
import { browseCarryEnabled, browseCarryBlock, browseCarryApplies, lastUrlIn, sawBotWall, sawScriptedBrowser, BROWSER_WALL_LINE, countDirectBrowserCalls, directBrowseLine, directBrowseNudgeThreshold, looksMultiStepBrowseTask, directConfirmEnabled, DIRECT_CONFIRM_TEXT, browseDirectAvailable, withoutBrowseDirect, WEB_TOOL_NAMES, SOURCES_REMINDER_LINE, looksLikeReverification, reverifyGuardEnabled, REVERIFY_TEXT, REVERIFY_MAX, reverifyKey, subAgentEndTurnEnv, looksLikeProbe, probeGuardEnabled, PROBE_TEXT } from './browserWallNudge.js';
import { resolveEndTurnIntegrityMode } from './integrityVerification.js';
import { isEssentialMcpTool } from '../mcp/essentialMcpTools.js';
import { buildMcpAnnouncement, mcpServerOfTool } from './mcpAnnouncement.js';
import { closedRefusal, CLOSING_ANSWER_INSTRUCTION, type ClosedTools } from './embedded.js';
import { resolveCortexStateDir, cortexStatePath, resolveWorkspaceClean, cortexProjectDir } from '../utils/stateDir.js';
import { collectWorkspaceDelta, detectCheckCommand, runCheck, resolveJudgeGroundingConfig, classifyCheckRun, isInvestigateCommandAllowed, specCheckParses, readFileSlice, formatEvidenceRound } from '../training/judgeEvidence.js';
import { resolveMentorRoleConfig, describeMentorWire, describeMentorDelivery, mentorSurfaceTimeoutMs, type MentorCallMeta } from '../training/mentorRole.js';
import { resolveOuterToolDeadlineMs, resolveOuterToolTimeoutFloorMs } from './outerToolTimeout.js';
import { resolveSubAgentTimeoutMs, browseDelegateTimeoutMs } from './subAgentTimeout.js';
import { resolveHerdrReporting, HerdrReporter, sanitizeHerdrAgentName, type HerdrState } from './herdrReporter.js';
import { runDelegateInHerdr, readSubAgentRuntimeLever, resolveSubAgentRuntime, type SubAgentRuntime } from './HerdrSubAgentRunner.js';
import { randomBytes } from 'crypto';
import type { LastResolverDecision } from './attemptController.js';
import { resolveTurnDeadlineMs, timeBudgetState, timeBudgetWarnNudge, resolveBudgetVisibility, resolveBudgetContinueMinRemaining, resolveBudgetContinueMaxNudges, budgetBand, budgetVisibilityLine } from './timeBudget.js';
import { readStagedDoctrine, applyCuratedDoctrine, runOrientForStaging, withTimeout } from './doctrineCuration.js';
import { ExactRepeatTracker, notePollResults } from '../training/loopLadder.js';

// Phase 2.9: MCP Integration
import { McpClientManager } from '../mcp/index.js';
import { slashCommandRegistry } from '../commands/SlashCommandRegistry.js';
import { McpConfigManager } from '../mcp/McpConfigManager.js';
import { McpServerRegistry, type McpServerDefinition } from '../mcp/McpServerRegistry.js';
import type { McpServerConfig, McpTransportType } from '../mcp/McpClient.js';
import { mcpQuotaRefusal } from '../mcp/McpClient.js';
import { prefixMcpToolName, parseMcpToolName } from '../mcp/mcpToolNamespacing.js';
import { DecisionStore, type SteeringEventKind } from '../training/DecisionStore.js';
import { PendingWrites, CLEANUP_DRAIN_MS } from './pendingWrites.js';
import { formatPriorReminder, formatFamilyReminder, formatApproachReminder } from '../training/DecisionPriorInjector.js';
import { applyStandingRules, StandingRuleState, standingRulesCooldown } from '../training/standingRules.js';
import { applyWorkRecall, noteToolCall as noteWorkRecallToolCall, setWorkRecallPrompt, WorkRecallState, workRecallEnabled, workRecallStepText } from '../recall/workRecall.js';
import { recallForPrompt, recallInjectedDetail, recallSkippedDetail, RecallSession, recallMaxInjections, recallMinScore, warmRecall, stripMachineText } from '../recall/promptRecall.js';
import { ResearchGateShadow, researchGateMode, type ShellReadParser } from './researchGate.js';
import { projectLibraryAutoGate, runProjectLibraryAuto, mcpLibraryCaller, librarySlotSearch, librarySlotTimeoutMs, libraryDirHash, projectLibrarySection, dataSourceNames, LIBRARIAN_SERVER, LibrarySlotGuard, type LibraryCaller } from '../config/projectLibrary.js';
import { librarianMode } from '../config/localLibrarian.js';
import { resolveOntology } from '../config/localOntology.js';
import {
  resolveConsultRung,
  resolveMentorConfig,
  bounceMessage,
  TEMPLATE_REFRAME,
  TEMPLATE_INTERVIEW,
  rateLimitedMessage,
} from '../training/mentorConsult.js';
import { resolveThrashState, resolveThrashConfig } from '../training/thrashDetector.js';
import { classifyErrorFamily } from '../training/errorFamily.js';
import { classifyToolOutcome } from '../training/toolOutcome.js';
import { LoopLadder, formatLadderSignal } from '../training/loopLadder.js';
import { detectPollPattern } from '../training/pollPattern.js';
import { decideLoopBlock, isLoopBlockTrigger, shouldArmLoopBlock, hasAlternativeExecutor } from './loopToolBlock.js';
import { resolveLoopExitConfig, parseLoopExitVerdict } from '../training/loopExitPlanner.js';
import { shouldNudgeInaction, formatInactionNudge } from './inactionGuard.js';
import { applyImageTtlForRequest } from './imageTtl.js';
import { repairToolPairing, type ToolPairingStats } from '../adapters/toolPairing.js';
import { decideAnnounceStop, resolveAnnounceStopGuard } from './announceStopGuard.js';
import { isNoOpFinish, noOpEvidence } from './noOpFinish.js';
import { logTurnCheck, logInternal } from './turnCheckLog.js';
import { RefusalCounter, UserRefusalError, isUserRefusalError, buildRefusalToolResult, refusalSynthesisReminder, refusalOwnsFinish, refusalReviewNote, refusalSafeVerdict, refusalAskReminderText } from './refusalPolicy.js';
import { detectSurrenderText, resolveSurrenderNudgeMode, SURRENDER_REMINDER, detectOpenItemsText, buildBudgetContinueReminder } from './turnEndGuards.js';
import { ModelRouterMatrix } from '../training/ModelRouterMatrix.js';
import { classifyTask } from '../training/TaskClassifier.js';
import { closestToolMatches } from './toolNameMatcher.js';
import { classifyApiError } from './apiErrorClassifier.js';
import { pinStaticSystemPrompt } from './staticSystemPromptPin.js';
import { filterAgentTools, isBlockedBaseToolCall, isBrowseAgent, mayNotSpawn, agentDepth, maxAgentDepth, normalizeToolName } from './toolAllowlist.js';
import { hasVisibleAssistantText, shouldForceSynthesis } from './assistantTextPresence.js';
import { resolveTurnContractEnforce, checkTurnFormat, buildFormatRejectMessage, resolveActionPlanFields, ACTION_PLAN_TOOLS, planFieldsMissing, stripPlanFields, buildPlanFieldsRejectMessage } from './turnContractValidator.js'; // HB-TURN-CONTRACT-ENFORCE / R172
import { computeToolBudgetSignal, isToolProgressStalled } from './toolBudgetSignal.js';
import {
  createStructuredOutputTurnState,
  ensureStructuredOutputTool,
  evaluateStructuredOutputCall,
  finalizeStructuredOutput,
  isStructuredOutputToolName,
  type StructuredOutputResult,
  type StructuredOutputTurnState,
} from './structuredOutput.js';

// Phase 2.6: MCP Model Management Tools
import {
  ListAvailableMcpServers,
  SearchMcpServers,
  GetMcpConfig,
  EnableMcpServer,
  DisableMcpServer,
  ReconnectMcpServer,
  ConfigureMcpServer,
  InitMcpConfig
} from '../tools/mcp-management/index.js';

// Context Management Tools
import { InitCortexContext, MemoryWrite, MemoryRecall } from '../tools/context-management/index.js';

// Phase 2.2.1: Context Management
import { ContextBudgetManager } from '../conversation/ContextBudgetManager.js';
import { pruneAgedToolResults } from '../conversation/ToolResultPruner.js';
import { detectTailRepetition, tailLoopGuardEnabled } from './tailRepetitionDetector.js';
import { resolveEffortRamp, rampEffortFor } from './effortRamp.js';
import { firstRequestActionEffort } from './transportEffortFixes.js'; // CORTEX_ACTION_EFFORT_FIRST (dark)
import { resolveWallCacheFix, resolvePersistInjected, resolveAppendOnlyTools, resolveKeepMentorMessages, resolveResponsesSliceAll, chainedSliceStart, tailUnitAfterLastAssistant, isPreviousResponseUnavailable } from './appendOnlyHistory.js'; // R221-R228 append-only history (dark)
import { resolveWallDrop, resolveOutputCap, dropWalledTurn, resolveWallSummary, extractWalledReasoning, clipReasoning, formatWallSummary, type WallDropResult } from './wallGuard.js';
import { resolveWallRetryLadder, ladderCapFor, shouldForceAction } from './wallRetryLadder.js'; // HB-WALL-RETRY-LADDER (dark)
import { resolvePid1Guard, detectPid1Note } from './pid1Guard.js'; // R209
import { PlateauStopTracker, plateauBootInstruction, plateauStatusSegment } from './plateauStop.js'; // R210
import { resolveTaskRules, taskRulesPlanBlock, taskRulesJudgeClause } from '../training/taskRules.js'; // R211–R214
import { resolveComputeNudge, computeNudgeDecision, buildComputeNudgeLine, lastAssistantReasoningTokens } from './computeNudge.js';
import { classifyEmptyResponse, emptyResponseNudge, nudgeForbidsTools, emptyResponseNudgeFor, isReasoningExhaustion, stepDownEffort, effortLadderFor, resolveExhaustLadderMode, resolveReasoningExhaustBackoff, type ReasoningEffortLevel, type EmptyResponseClassification } from './emptyResponseClassifier.js';
import { isImageRejectionError, stripRejectedImages } from './imageRejectionHeal.js'; // R154
import type { PreparedRequest } from '../adapters/GatewayTranslationLayer.js';
import type { APIResponse } from './APIClient.js';

// Phase 2.5: Tool Execution Integration
import type { ExecutorRegistry } from '@nexus-cortex/types';

// Phase 2.2.3: Helper Model Middleware
import { HelperModelMiddleware } from '../middleware/HelperModelMiddleware.js';
import { StoredCompactionManager } from '../conversation/StoredCompactionManager.js';

// Wave 3: Middleware Components
import { ErrorClassificationMiddleware } from '../middleware/ErrorClassificationMiddleware.js';
import { RetryMiddleware } from '../middleware/RetryMiddleware.js';
import { subscribeRetryNotices, type RetryNotice } from './retryNotice.js';
import { PermissionsMiddleware } from '../middleware/PermissionsMiddleware.js';
import { SystemMessageMiddleware } from '../middleware/SystemMessageMiddleware.js';
import { MentorshipMiddleware } from '../middleware/MentorshipMiddleware.js';
import { SessionHooks, truncateForPayload } from '../hooks/SessionHooks.js';
import type { SessionStartSource } from '../hooks/hooksConfig.js';

// PTC: Progressive tool loading for non-PTC providers
import { ClientSideToolFilter } from '../tools/ClientSideToolFilter.js';
import type {

  MiddlewareContext,
  MentorshipToolResult,
  PermissionPolicy,
  PermissionAuditEntry,
  ApprovalHandler
} from '../middleware/contracts/MiddlewareContracts.js';

/** Grace the orchestrator's outer tool-abort waits past the tool's own deadline (ShellTool promote/kill fires first; 4.90.1). */
const OUTER_TIMEOUT_GRACE_MS = 30_000;

/**
 * Orchestrator Configuration
 */
export interface OrchestratorConfig {
  /** Default model to use if not specified */
  defaultModelId: string;

  /** Project path for file operations */
  projectPath: string;

  /** The running surface (fuzzycortex | neoncortex | cortexserver | cli) — selects `<surface>.autoApprove` in ~/.cortex/config.json.
   *  Falls back to env CORTEX_SURFACE. */
  surface?: string;

  /** Lifecycle hooks (docs/hooks.md). false = this orchestrator never runs hooks — for internal single-purpose runs (the autoresearch
   *  judge / fixer) whose prompt must not pick up a user's hook context. Default: on (they still need a hooks.json to do anything). */
  hooks?: boolean;

  /**
   * Path to a file that REPLACES the core `system_prompt` system message
   * (`messages/SYSTEM_PROMPT.md`) — from `--system-prompt-file` / the
   * `CORTEX_SYSTEM_PROMPT_FILE` env. The SystemMessageLoader redirects ONLY the
   * `system_prompt` registry slot to this file; every other system message
   * (tool guides, CORTEX.md, MEMORY.md, templates, system-split caching) is
   * unchanged. This is the existing project-level override mechanism, automated:
   * equivalent to dropping the file at `.cortex/system-messages/messages/SYSTEM_PROMPT.md`.
   * Used for A/B benchmarking an alternate persona/system prompt vs the default.
   */
  systemPromptFile?: string;

  /**
   * Directories OUTSIDE the project root that the user explicitly granted tool
   * access to (the `--add-dir` / CORTEX_ADD_DIRS mechanism, like `claude --add-dir`).
   * Threaded to the executor config so file/shell tools treat a path as in-bounds
   * if it is within workingDirectory OR any of these. Absolute paths.
   */
  additionalDirectories?: string[];

  /** Enable automatic compaction */
  autoCompact?: boolean;

  /** Enable helper model fallback */
  useHelperModels?: boolean;

  /** Enable timeline tracking */
  enableTimeline?: boolean;

  /** Storage directory for sessions */
  storageDir?: string;

  /** R239 / P4 (2026-10-07): per-INSTANCE runtime-state root (decisions.jsonl, …). Unset = the process-wide state dir
   *  (CORTEX_STATE_DIR / <project>/.cortex via resolveCortexStateDir, memoized per project path). The second-attempt chain
   *  gives every extra attempt its own root so its decision trail never mixes with attempt 1's. */
  stateDir?: string;

  /** Enable debug logging */
  debug?: boolean;

  /** Permission profile to use ('dev', 'test', 'prod', or 'custom') */
  permissionProfile?: 'dev' | 'test' | 'prod' | 'custom';

  /** Enable MCP integration (Phase 2.9) */
  enableMcp?: boolean;

  /**
   * Restrict the model-facing BASE/factory tools to this allowlist (case- and
   * separator-insensitive). MCP, management, and context tools are NEVER
   * filtered by this — they're added on top. Used by forked sub-agents to
   * enforce their `tools` whitelist (e.g. the browse-agent gets only its
   * read tools + the injected nexus-browser MCP tools, with no WebFetch/
   * WebSearch/Browse fallback). Undefined = no restriction (all base tools).
   */
  allowedBaseTools?: string[];
  /** Closed tool list (CORTEX_CLOSED_TOOLS when unset): the request lists exactly these tools and every other name is refused. */
  closedTools?: string[];
  /** 'openai': OpenAI Responses without stored state (CORTEX_RESPONSES_STATELESS when unset). */
  responsesStateless?: 'openai' | 'off';

  /** Working directory for tool execution (Phase 2.5) */
  workingDirectory?: string;

  /** Enable sandbox for tool execution (Phase 2.5) */
  enableSandbox?: boolean;

  /** Allowed bash commands for sandbox (Phase 2.5) */
  allowedCommands?: string[];

  /** Reactive mentorship configuration */
  reactiveMentorship?: {
    /** Enable reactive mentorship system */
    enabled: boolean;
    /** Trigger mentorship on tool errors */
    triggerOnError: boolean;
    /** Error severity threshold for triggering mentorship */
    errorSeverityThreshold: 'low' | 'medium' | 'high';
    /** Enable keyword triggers (@ultrathink, @analyze, @rethink) */
    enableKeywords: boolean;
    /** Custom keywords for mentorship triggering */
    customKeywords?: string[];
    /** Helper model ID for mentorship (defaults to 'grok-4-1-fast-non-reasoning') */
    helperModelId?: string;
    /** Enable turn-based periodic mentorship review (Phase 2) */
    turnBasedEnabled?: boolean;
    /** Number of turns between periodic mentorship reviews (Phase 2) */
    turnInterval?: number;
    /** Enable interleaved thinking assistance for non-reasoning models (Phase 2) */
    interleavedThinking?: boolean;
    /** Enable pattern detection for repeated failures (Phase 2) */
    patternDetection?: boolean;
    /** Number of similar errors to trigger pattern detection (Phase 2) */
    patternThreshold?: number;
    /** Enable Active Discovery guidance to encourage thorough file reading */
    activeDiscovery?: boolean;
  };

  /** Loop control configuration (inline detection) */
  loopControl?: {
    /** Maximum tool execution iterations per turn */
    maxToolIterations?: number;
    /** Maximum consecutive tool errors before stopping */
    maxConsecutiveErrors?: number;
    /** Soft tool-call budget per turn (R29b brake): escalating reminders at
     *  1x and 1.5x, hard force-synthesis at 2x. */
    toolBudgetSoft?: number;
    /** Tool execution timeout in milliseconds */
    toolTimeoutMs?: number;
    /** Maximum identical tool call repetitions before detecting loop */
    maxLoopRepetitions?: number;
    /** #2 (2026-09-04): per-turn WALL-CLOCK deadline in ms. 0/undefined = disabled (env
     *  CORTEX_TURN_DEADLINE_MS is the fallback). The bench adapter sets ~90% of the task's
     *  own budget so the harness converges before the external timeout kills it. */
    turnDeadlineMs?: number;
  };

  /** Enable Anthropic Programmatic Tool Calling (PTC) — server-side code execution sandbox. */
  enablePTC?: boolean;

  /** Enable local code execution tool for non-PTC models. */
  enableLocalCodeExecution?: boolean;

  /** Enable deferred tool loading — only essential tools loaded initially. */
  enableDeferredToolLoading?: boolean;

  /** Model router configuration. */
  modelRouter?: {
    enabled: boolean;
    strategy: 'auto' | 'matrix-only';
    autoRecord: boolean;
  };

  /**
   * Sub-agent event callback for UI integration
   * Receives events from parallel sub-agent processes
   */
  onSubAgentEvent?: SubAgentEventCallback;
}

/**
 * Sub-agent event types for UI integration
 */
export type SubAgentEventType =
  | 'started'
  | 'progress'
  | 'tool_call'
  | 'text'
  | 'completed'
  | 'error';

/**
 * Sub-agent event payload
 */
export interface SubAgentEvent {
  type: SubAgentEventType;
  agentId: string;
  agentName: string;
  data: {
    model?: string;
    turnNumber?: number;
    totalTokens?: number;
    elapsedMs?: number;
    toolName?: string;
    toolSummary?: string;
    text?: string;
    isFinal?: boolean;
    status?: string;
    error?: string;
  };
}

/**
 * Callback for sub-agent events
 */
export type SubAgentEventCallback = (event: SubAgentEvent) => void;

/**
 * Send Message Options
 */
export interface SendMessageOptions {
  /** Override current model */
  modelId?: string;

  /** Available tools for this request */
  tools?: any[];

  /**
   * A pure text-in / text-out call (non-streaming `sendMessage` only; a caller that needs one answer in a fixed shape): NO tool is offered (base, MCP, management,
   * server-side), and none of the context that only makes sense with tools or a working copy is added: no deferred-tool / MCP / slash-command announcement, no repository-state
   * note, no background session-title call. Default off: an absent flag changes nothing in the request.
   */
  noTools?: boolean;

  /** Additional system messages */
  systemMessages?: string[];

  /** Model parameters */
  parameters?: {
    temperature?: number;
    maxTokens?: number;
    topP?: number;
    [key: string]: any;
  };

  /** Enable streaming */
  streaming?: boolean;

  /** User metadata */
  metadata?: Record<string, any>;

  /**
   * JSON Schema for schema-constrained structured output (grok-build port).
   * When set, a request-scoped synthetic StructuredOutput tool is injected for
   * every request of the turn; the model's accepted call surfaces as
   * `metadata.structuredOutput` (non-streaming) / `message_stop` chunk data
   * (streaming). Expected to be a top-level `object` JSON Schema.
   */
  jsonSchema?: object;

  /** This request's wall-clock budget (ms). Wins over loopControl / CORTEX_TURN_DEADLINE_MS for this turn, so a client with its own
   *  timeout (cortex agent --timeout) gets the deadline machinery — budget visibility, residual-derived sub-agent limits, forced synthesis
   *  — instead of being cut off with no answer (2026-11-03: DeepSeek CarMax r3/r4 had the right answer in hand and were killed at 30 min). */
  turnDeadlineMs?: number;

  /** Abort signal for cancelling long-running operations (e.g., ESC key in CLI) */
  abortSignal?: AbortSignal;

  /**
   * How THIS message relates to the previously displayed next-action
   * prediction (TUI ghost-text prefill) — spec §5.1 tri-state provenance for
   * the turn-prediction graduation signal: 'none' (prediction never rendered),
   * 'shown' (rendered, user typed independently), 'inserted' (user
   * Tab/→-accepted the ghost, edited or not). Defaults to 'none' for
   * programmatic/headless callers, which never display predictions.
   */
  prefillProvenance?: import('../training/TurnPredictionStore.js').PrefillProvenance;
}

/**
 * Orchestrator Response
 */
export interface OrchestratorResponse {
  /** UUID of response message */
  messageId: string;

  /** Response content */
  content: string | any[];

  /** Tool uses (if any) */
  toolUses?: any[];

  /** Token usage */
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cache?: {
      cacheCreationTokens: number;
      cacheReadTokens: number;
      uncachedInputTokens: number;
      cacheHitRate: number;
      costSavingsRatio: number;
    };
    /** xAI authoritative billed cost for the request (1 USD = 1e10 ticks). */
    costUsdTicks?: number;
    /** costUsdTicks / 1e10. */
    costUsd?: number;
    /** Server-side tool invocations xAI billed for this request. */
    serverSideToolsUsed?: number;
    /** R190: the whole session's cumulative usage (every main request exact + helper calls estimated) */
    session?: SessionUsage;
  };

  /** Model used */
  model: {
    id: string;
    provider: string;
  };

  /** Metadata */
  metadata: {
    conversationId: string;
    usedHelperModel: boolean;
    helperModelCost?: number;
    compactionTriggered: boolean;
    serverSideTools?: ServerSideToolMetadata;
    turnSummary?: string;
    nextActionPrediction?: string;
    /** Structured-output capture — present when options.jsonSchema was set. */
    structuredOutput?: StructuredOutputResult;
    /** Served-model drift: provider served a different backend than requested. */
    servedModel?: string;
    servedModelDrift?: boolean;
    /** Set when a UserPromptSubmit hook blocked the prompt (exit 2): nothing was sent to the model. */
    hookBlocked?: { event: 'UserPromptSubmit'; reason: string };
  };
}

/**
 * Stream Chunk
 */
// StreamChunk now imported from APIClient.ts

/**
 * Session
 */
export interface Session {
  sessionId: string;
  conversationId: string;
  modelId: string;
  projectPath: string;
  createdAt: string;
  lastActivityAt: string;
  messageCount: number;
}

/**
 * Model Switch Options
 */
export interface SwitchModelOptions {
  /** Strategy for context adjustment if needed */
  strategy?: 'sliding-window' | 'preserve-critical' | 'compact-and-fit';
  /** Reason for switching (for timeline) */
  reason?: string;
}

/**
 * Model Switch Result
 */
export interface ModelSwitchResult {
  success: boolean;
  previousModel: string;
  newModel: string;
  contextAdjustment?: {
    strategy: string;
    messagesKept: number;
    messagesDropped: number;
    compactionTriggered: boolean;
  };
  timelineEventId: string;
}

/**
 * Cortex Orchestrator - Phase 2.1
 *
 * Phase 2.0: Basic message flow [OK]
 * Phase 2.1: Real API calls, gateway, model registry ⚙
 * Phase 2.2: Timeline, compaction, checkpoints
 * Phase 2.3: Historical retrieval
 */
/**
 * In an agent that may not spawn (the browse agent, or one at CORTEX_MAX_AGENT_DEPTH), a tool result that asks to start another
 * sub-agent becomes an error and nothing is spawned — the one choke point every spawning tool (Browse, Task, WebSearch interactive,
 * any future one) passes through (operator 2026-11-03).
 */
function refuseSpawnInBrowseAgent<R>(result: R): R {
  const r = result as unknown as { metadata?: Record<string, unknown> } | null;
  if (!mayNotSpawn() || !r?.metadata?.shouldSpawnSubAgent) return result;
  const msg = isBrowseAgent()
    ? 'The browse agent cannot start another sub-agent. Use the nexus-browser__* tools directly.'
    : `Sub-agents may nest at most ${maxAgentDepth()} level(s) deep and this agent is at depth ${agentDepth()}: do the work yourself with the tools you have.`;
  return { ...(result as object), success: false, llmContent: `Error: ${msg}`, returnDisplay: `Error: ${msg}`, error: msg,
    metadata: { ...r.metadata, shouldSpawnSubAgent: false, refusedByAgentPolicy: true } } as unknown as R;
}

/** The user's prompt as plain text for the UserPromptSubmit payload (string, content blocks, or server message arrays). */
export function flattenPromptText(content: string | any[]): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b: any) => {
    if (typeof b === 'string') return b;
    if (b?.type === 'text' && typeof b.text === 'string') return b.text;
    if (b?.role && typeof b.content === 'string') return b.content;
    if (b?.role && Array.isArray(b.content)) return flattenPromptText(b.content);
    return '';
  }).filter(Boolean).join('\n');
}

/** Appends the user's original request to a browse delegate's task (once; trimmed) so its scope rules have the real scope to keep. */
export function withUserRequest(taskPrompt: string, userText: string): string {
  const u = (userText || '').trim();
  if (!u || taskPrompt.includes(u.slice(0, 120))) return taskPrompt;
  return `${taskPrompt}\n\n---\nThe user's original request (your result must satisfy its scope — place, filters, dates — even when the task above does not repeat it):\n${u.slice(0, 1500)}`;
}

export class CortexOrchestrator {
  // ============================================
  // STATE
  // ============================================

  private currentSessionId: string;
  private currentConversationId: string;
  private currentModelId: string;
  private messageHistory: Message[] = [];
  private turnNumber: number = 0;
  /** the optional library / data servers' announcement group was delivered in this process (a resumed session is not at turn 0, so it would otherwise never be announced) */
  private optionalSurfaceAnnounced = false;
  /** HB-COMPACTION-RESUME v2: pressure-rung checkpoint state (once per band; reused at compaction). */
  private lastCheckpointBand = 0;
  /** CORTEX_PRESSURE_NOTICE: highest checkpoint band already announced to the agent (independent of lastCheckpointBand: it must work with the helper checkpoint off). */
  private lastPressureBand = 0;
  private lastResumeMemory: { text: string; tokensAt: number; turn: number; helperModelId?: string; cost: number; covered: WeakSet<object>; handoffQA?: HandoffQAResult } | null = null;
  private pinnedTaskText = '';
  /** 4.108.4: session start — the mtime floor for the non-git workspace delta at compaction. */
  private readonly sessionStartMs = Date.now();

  /** Pending TURN_SUMMARY_PREDICTION awaiting the user's ACTUAL next message —
   *  scored + recorded at the next sendMessage (graduation-signal capture,
   *  Decision Capture Layer §5). In-memory only; lost on restart by design. */
  private pendingTurnPrediction: import('../training/TurnPredictionStore.js').PendingTurnPrediction | null = null;
  /** Lifecycle hooks (docs/hooks.md). Dark without a hooks.json: every call below is a no-op and request bytes are unchanged. */
  private readonly hooks: SessionHooks;

  // Wave 3: Approval mode for auto-approve actions feature
  private approvalMode: { autoApproveActions: boolean };
  /** How the starting approval mode was decided (config/approvalSettings.ts) — for surfaces to show at start. */
  private initialApproval: InitialApprovalMode = { autoApproveActions: false, source: 'default' };
  /** R147: cached herdr-delegate availability probe (HERDR_ENV + herdr terminal backend), once per process. */
  private herdrDelegateAvailable: Promise<boolean> | null = null;

  // Phase 2 Mentorship: Pattern Detection
  private errorPatterns: Map<string, number> = new Map();

  // Actual tool token count for accurate context budget calculations.
  // Set at the start of each turn when tools are gathered. Tool definitions are NOT
  // in messageHistory — they're sent separately to the API — so the budget must
  // reserve space for them. The old hardcoded estimate (2000) was ~4-5x too low.
  private currentToolTokens: number = 0;
  /** Active model's context window, captured by ensureHistoryFitsModel for
   *  the request-build pruning gate (pruneAgedForRequest). */
  private lastKnownContextWindow: number | undefined;
  /** R258: the compaction threshold of the last manageContext pass — the base of the tool-result prune gate */
  private lastCompactionThreshold: number | undefined;
  private lastPruneEventTurn = -1;
  private readonly compactionThrash = new CompactionThrashTracker(); // R258
  // R132 HB-COMPACTION-ESTIMATE: the last REAL prompt_tokens the provider reported + the request-view char size at that moment.
  // ensureHistoryFitsModel anchors its estimate here (anchor + grown chars/4) instead of the ~5-7x over-reading heuristic.
  private lastUsageAnchor: { promptTokens: number; requestChars: number } | null = null;
  // 2026-12-08 (field: every /resume of a long session compacted on the first prompt, on a heuristic estimate): the anchor above lives in memory
  // only, so a resumed session started with none. resumeSession banks the LAST stored assistant record that carries a real usage.inputTokens here;
  // the first compaction pass turns it into lastUsageAnchor (it needs the request-view char size, which depends on lastKnownContextWindow).
  private pendingResumeAnchor: { promptTokens: number; record: object } | null = null;
  /** The resumed file shows a compaction with no persisted boundary (pre-4.141.15 session): its usage records under-read the reloaded history. */
  private resumeUnpersistedCompaction = false;
  /** Resume of a session with a persisted compaction: the FULL stored transcript (boundary records excluded), kept for display only (getMessageHistory). Cleared by any live drop. */
  private resumeDisplayBase: Message[] | null = null;
  // True from resumeSession until the first compaction pass: that pass has made no model call yet, so an UNANCHORED heuristic reading there is not trusted below the hard limit.
  private firstCompactionPassAfterResume = false;
  /** HB-TURN-STATUS: running background shells (executors' BackgroundProcessRegistry, wired by OrchestratorFactory). */
  private backgroundShellsProvider: (() => readonly StatusShell[]) | null = null;
  /** HB-TURN-STATUS: status tails appended this turn (banked once per turn as a turn_status event). */
  private turnStatusLines = 0;
  /** R150: last error message that ended (or interrupted) the tool loop — banked on the abnormal-exit-bypass event. */
  private lastToolLoopError = '';

  // Responses API stateful chaining: track last response ID for XAI/OpenAI
  // When set, continuation requests send previous_response_id instead of full history,
  // letting the server preserve reasoning state and improve coherence.
  // R28: byte-stable static system prompt for the current turn, split out of
  // the moving user-message slot so the provider prompt-cache prefix is stable.
  private currentStaticSystemPrompt?: string;
  // R28f: first non-empty static system prompt per conversation, replayed
  // byte-identically on later turns so xAI's cross-turn prefix cache survives
  // the turn-conditional system-message loader shrinking the system field.
  private staticSystemPromptByConversation = new Map<string, string>();
  private chainedResponseId: string | null = null;
  /** The held response id. Stateless OpenAI (opt-in) has none: nothing is chained, sliced or saved for it. */
  private get lastResponseId(): string | null {
    return this.responsesStateless && this.lastResponseIdProvider === 'openai' ? null : this.chainedResponseId;
  }
  private set lastResponseId(id: string | null) {
    this.chainedResponseId = id;
  }
  /** OpenAI only: a history slice is right only when the chain id of the SAME provider goes with it. (xAI: unchanged.) */
  private chainUsableFor(model: ModelConfig): boolean {
    return this.lastResponseId !== null && (model.provider !== 'openai' || this.lastResponseIdProvider === 'openai');
  }
  /** Embedded use (both off by default): see orchestrator/embedded.ts. */
  private responsesStateless = false;
  private closedTools: ClosedTools | null = null;
  private closedOutputs = new Map<string, { content: string; is_error: boolean }>();

  // R20a: track which provider produced lastResponseId. XAI response IDs are
  // UUIDs (`5f573691-...`); OpenAI's are `resp_*`. Forwarding the wrong format
  // to the other provider yields a 400 "Expected an ID that begins with 'resp'."
  // Reset lastResponseId on provider switch (or use prefix-aware guard at egress).
  private lastResponseIdProvider: string | null = null;

  // messageHistory.length immediately AFTER the assistant message from the response
  // that produced `lastResponseId` was pushed. Items at indices >= this are "new since
  // the server's last checkpoint" and are the only items we should send alongside
  // previous_response_id (per XAI Responses API docs: "send the id of the previous
  // response, and the new messages to append to it").
  private messageCountAtLastResponse: number = 0;

  // Wave 3: Middleware components (will be used in Phases 3-7)
  // @ts-expect-error - Will be used in Phase 4 (retry logic)
  private errorClassifier?: ErrorClassificationMiddleware;
  // Now actively used for retry logic in API calls
  private retryMiddleware?: RetryMiddleware;
  // Wave 3: Now used for permission enforcement
  private permissionsMiddleware?: PermissionsMiddleware;
  // Now actively used for system message injection
  private systemMessageMiddleware?: SystemMessageMiddleware;
  // Now actively used for error-based mentorship triggering
  private mentorshipMiddleware?: MentorshipMiddleware;

  // PTC: Progressive tool filter for non-PTC deferred loading
  private toolFilter = new ClientSideToolFilter();

  // CORTEX_TOOL_ANCHOR (BASH_PLUS_SPEC.md P0): first-turn policy anchoring.
  // Until the first executed tool call, requests present only the anchor
  // profile's schemas; the lift happens at the first tool_result boundary.
  private anchorLifted = false;
  /** The model of the turn in progress (2026-11-02). The server passes the model PER REQUEST (options.modelId) and never sets
   *  currentModelId, so a sub-agent with model 'inherit' (the Browse delegate) fell back to the server default — Sonnet's Browse ran on
   *  deepseek-flash. Inherit resolves to this first. */
  private turnModelId: string | null = null;
  /** The active model card's anchorProfile (captured at request assembly) —
   *  env CORTEX_TOOL_ANCHOR still overrides inside resolveToolAnchor. */
  private cardAnchorProfile: string | null = null;
  /** Card frameProfile ('lifted'|'persist') captured with the anchor — under
   *  'persist' the anchor never lifts (backlog item 5; env
   *  CORTEX_TOOL_ANCHOR_PERSIST overrides in resolveFrameProfile). */
  private cardFrameProfile: string | null = null;
  /** P6 deferral (CORTEX_PROMPT_MASS=defer): the static corpus is delivered
   *  exactly once, at the anchor-lift boundary. One-shot per orchestrator. */
  private deferredCorpusDelivered = false;
  private liftNudgeDelivered = false; // A′ proposal-1: lift-boundary SearchTools/AskForAdvice nudge, one-shot
  private pid1NoteChecked = false; // R209 HB-CONTAINER-PID1: PID 1 inspected once, at the first tool_result boundary
  private plateauInstructionDelivered = false; // R210 HB-PLATEAU-STOP: boot instruction, one-shot at the first tool_result boundary
  private readonly plateauTracker = new PlateauStopTracker(); // R210: per-session PLATEAU_METRIC series
  // CORTEX_LOOP_TOOL_BLOCK (hard loop intervention): when the ladder flags a
  // non-converging same-approach loop, disable the looping tool's EXECUTOR for
  // ONE turn (tools list unchanged → cache-safe); a call to it returns an
  // append-only redirect error. `loopBlockTool` is armed for the NEXT turn;
  // `loopBlockCounts` tracks blocks per tool (escalate to a mentor consult after
  // 2); `loopBlockEscalate` requests the direct-invoke consult.
  private loopBlockTool: string | null = null;
  private readonly loopBlockCounts = new Map<string, number>();
  private loopBlockEscalate = false;
  private liftPlanDelivered = false; // LIFT_MENTOR_PLANNER: bounded mentor-planner at the lift, one-shot
  /** MENTOR ROLE: what the wire carried for a mentor surface (banked on every mentor event; see mentorRole.ts). */
  private mentorWire(surface: 'lift-plan' | 'endturn-resolver' | 'deadline-exit-mentor' | 'loop-exit-planner' | 'mentor-consult', effort?: string, budget?: number) {
    const wire = describeMentorWire(resolveMentorRoleConfig(surface, process.env, { modelId: this.config.reactiveMentorship?.helperModelId, effort, outputBudgetTokens: budget }));
    // HB-MENTOR-BUDGET: the call meta (finishReason/contentChars/reasoningTokens/maxTokensSent/truncated/
    // retriedThinkingOff) proves DELIVERY, not just the intended wire config — a blank mentor is visible per event.
    const meta = (this.helperMiddleware as unknown as { lastMentorCallMeta?: MentorCallMeta } | undefined)?.lastMentorCallMeta;
    return describeMentorDelivery(wire, meta ?? null);
  }
  private cachedEnvReport?: string;  // ENV_RECON_COMMAND output; cached for the lift planner, REFRESHED for the judges (HB-JUDGE-GROUNDING)
  private taskStartMs = 0;            // HB-JUDGE-GROUNDING: the user-turn start — the workspace delta is 'files changed since here'
  private turnLoopStartMs = 0;        // R133 HB-SUBAGENT-TIMEOUT: the tool-loop start of the active turn (mirror of the sendMessage/streamMessage local)
  // R145 HB-HERDR-LIFECYCLE: lazily resolved once per orchestrator (undefined = unresolved, null = disabled).
  private herdrReporter: HerdrReporter | null | undefined = undefined;
  private herdrTurnLabel = 'turn:0';
  private turnDeadlineMsActive = 0;   // R133: the active turn's wall-clock budget (0 = no deadline) — sub-agent timeouts derive from what remains
  private frameRunner: FrameRunner | null = null; // R179 HB-TERMINUS-FRAME: lazy; the tmux session lives across turns
  private endTurnResolverRejects = 0; // endTurnResolver: GAP vetoes so far this task (bounded by maxRejects → fallback-accept)
  // R165 HB-JUDGE-SEMANTIC: per-turn judge state — progress since the last veto, the judge's own named checks and plan,
  // whether the one thinking-on escalation was spent, and whether the judge adjudicated this finish (regex nudges defer).
  private turnToolCallTotal = 0;
  private toolCallsAtLastVeto = 0;
  private judgePriorNamedPassed = 0; // R166a: named checks passing at the last veto
  private finishConfirms = 0; // R167: informed finish confirmations issued this turn
  private judgeAcceptedWithGap = false; // R167: the judge accepted this finish WITH a gap → regex nudges may still fire
  private judgeMeetsUnevidenced = false; // R168: the judge said MEETS but no proving check passed → regex nudges may still fire
  private turnFormatRejects = 0; // HB-TURN-CONTRACT-ENFORCE: format rejections issued this turn
  private pendingFormatReject: { missing: string[]; index: number; max: number } | null = null; // set by the loop, consumed by handleToolCalls (all three execution paths)
  private pendingPlanFieldRejects = new Map<string, string[]>(); // R172: tool_use id → missing fields; consumed by handleToolCalls
  private actionPlanRejects = 0; // R172: per-turn count (observability only; there is no cap)
  private judgeNamedChecks: string[] = [];
  private judgePriorPlan = '';
  private judgeEscalated = false;
  private judgeAdjudicatedThisFinish = false;
  private specChecks: string[] | null = null; // R174: blind spec-derived checks authored for this turn (null = not yet)
  private specChecksMeta: { genLatencyMs: number; refused: number; raw: number; unparsable?: number; ungrounded?: number } = { genLatencyMs: 0, refused: 0, raw: 0 }; // R174 (+R174c counts)
  private specCheckSets: string[][] = []; // R174d: the per-sample check sets (their union is specChecks)
  private specChecksPromise: Promise<string[]> | null = null; // R174b: authored at lift in the background (CORTEX_JUDGE_SPEC_TESTS_AT=lift)
  private reqLedger: LedgerEntry[] | null = null; // R187: the stated-requirement ledger for this turn (null = not yet authored)
  private reqLedgerPromise: Promise<LedgerEntry[]> | null = null; // R187: authored at lift in the background
  private sessionUsage: SessionUsage = emptySessionUsage(); // R190: every main-model request this session (exact) + helper calls (estimated)
  private featureExposureBankedFor: string | null = null; // R262: session id the feature_exposure event was banked for (one per session)
  private lastResolverDecision: LastResolverDecision | null = null; // R239: the LAST endturn_resolver adjudication of the current turn (null = no verdict)
  private reqLedgerHolds = 0; // R187: ledger holds used this turn
  private reqLedgerRetried = false; // R187c: one re-author at the first finish after an empty lift-time result
  private reqLedgerMeta = { genLatencyMs: 0, raw: 0, refused: 0 }; // R187
  private reqLedgerBroken = new Set<string>(); // R191: ids whose check was dropped as malformed
  private reqLedgerFailVetoes = 0; // R192: ledger-failed vetoes used this turn
  private specFailHistory = new Map<string, { streak: number; sig: string }>(); // R174b: consecutive identical spec failures
  private lastHoldMs = 0; // R173c: wall clock of the last hold/veto this turn
  private derivationHolds = 0; // R176: independent-derivation holds this turn (max 1)
  private acceptGateHolds = 0; // R260: typed accept-gate holds this session (cap CORTEX_JUDGE_ACCEPT_GATE_MAX)
  private taskRulePlanRecorded = false; // R211–R214: task_rule_plan is banked once per session
  private liftPlanText = '';          // 4.107.0: the PLAN OF ATTACK delivered at lift — handed to the resolver / deadline-exit / loop-exit judges as an advisory anchor
  private effectiveDeferredLoading = true; // per-turn resolved deferred-loading (card > env > settings); set at assembly

  /**
   * Item 10 — helper-curated doctrine freshness (operator-designed; docs/
   * HARNESS_IMPROVEMENT_BACKLOG.md). SYNCHRONOUS-BY-BOUNDARY: under defer the
   * lift AWAITS the curated doc before corpus assembly; under full mass the
   * session-start call runs orient harness-side then curates BEFORE turn-0
   * assembly. Bounded + fail-open: on timeout/error the previous doc stands
   * and a doctrine_curation_timeout event records the degradation. The MAIN
   * model never sees the diff — zero turn-1 decision surface.
   */
  private doctrineCurationDone = false;
  private async ensureDoctrineFresh(reason: 'lift' | 'session-start'): Promise<void> {
    if (this.doctrineCurationDone) return;
    if ((process.env.CORTEX_DOCTRINE_CURATION ?? '').trim().toLowerCase() !== 'true') return;
    this.doctrineCurationDone = true; // one-shot per session, even on failure
    const projectPath = this.config.projectPath || process.cwd();
    try {
      if (reason === 'session-start') runOrientForStaging(projectPath);
      const staged = readStagedDoctrine(projectPath);
      if (!staged) return;
      if (!this.helperMiddleware?.curateDoctrine) return;
      const timeoutMs = parseInt(process.env.CORTEX_DOCTRINE_CURATION_TIMEOUT_MS ?? '25000', 10);
      const maxBytes = parseInt(process.env.CORTEX_DOCTRINE_MAX_BYTES ?? '16384', 10);
      const curated = await withTimeout(
        this.helperMiddleware.curateDoctrine({
          staleDoc: staged.staleDoc,
          stagedNext: staged.stagedNext,
          diff: staged.diff,
          maxOutputTokens: Math.floor(maxBytes / 4),
        }),
        timeoutMs
      );
      const store = this.getDecisionStore();
      if (curated === null) {
        if (store) void store.recordEvent({
          sessionId: this.currentSessionId ?? 'unknown',
          kind: 'doctrine_curation_timeout',
          detail: { reason, timeoutMs },
        }).catch(() => {});
        return; // fail-open: previous doc stands
      }
      const { bytes } = applyCuratedDoctrine(staged, curated, maxBytes);
      if (store) void store.recordEvent({
        sessionId: this.currentSessionId ?? 'unknown',
        kind: 'doctrine_curation',
        detail: { reason, bytes },
      }).catch(() => {});
      if (this.config.debug) console.log(`[Doctrine] curated CORTEX.md applied (${bytes}B, ${reason})`);
    } catch (e: any) {
      const store = this.getDecisionStore();
      if (store) void store.recordEvent({
        sessionId: this.currentSessionId ?? 'unknown',
        kind: 'doctrine_curation_timeout',
        detail: { reason, error: String(e?.message ?? e) },
      }).catch(() => {});
    }
  }

  /**
   * P6 deferral: at the anchor-lift boundary, append the deferred static
   * corpus (every static doc except the core system_prompt) as an extra
   * TEXT BLOCK on the just-recorded first tool_result message — the corpus
   * arrives as appended conversation content exactly where the full tool
   * catalog appears (act -> observe -> lift). Rides the budget-signal
   * precedent (mutate the last history message's content array); adapters
   * render mixed [tool_result, text] user messages correctly per dialect.
   * No-op unless CORTEX_PROMPT_MASS=defer; fires at most once.
   */
  private async deliverDeferredCorpusAtLift(model: ModelConfig): Promise<void> {
    if (this.deferredCorpusDelivered || this.closedTools) return;
    if ((process.env.CORTEX_PROMPT_MASS ?? '').trim().toLowerCase() !== 'defer') return;
    this.deferredCorpusDelivered = true; // one-shot even if assembly fails
    // Item 10: the lift AWAITS doctrine curation so the lazy corpus read (9c)
    // delivers the CURATED doc — deterministic, never a latency race.
    await this.ensureDoctrineFresh('lift');
    if (!this.systemMessageMiddleware) return;
    try {
      const corpus = await this.systemMessageMiddleware.buildDeferredStaticCorpus(
        model,
        true,
        {
          sessionId: this.currentSessionId,
          conversationId: this.currentConversationId,
          turnNumber: this.turnNumber,
          modelId: model.id,
          config: this.config
        }
      );
      if (!corpus) return;
      const lastMsg = this.messageHistory[this.messageHistory.length - 1] as any;
      if (lastMsg?.message?.content?.[0]?.type === 'tool_result') {
        lastMsg.message.content.push({
          type: 'text',
          text: `<system-reminder>\nFull session context follows (deferred until your first action; applies from here on).\n</system-reminder>\n${corpus}`
        });
        this.invalidateTailUnitConversions(); // R221 safety net (CORTEX_WALL_CACHE_FIX; off = no-op)
        if (this.config.debug) {
          console.log(`[Anchor] deferred static corpus delivered at lift (${corpus.length} chars)`);
        }
      }
    } catch (e: any) {
      console.warn(`[Anchor] deferred corpus delivery failed (continuing without): ${e?.message ?? e}`);
    }
  }

  /** A′ proposal-2: in a NON-INTERACTIVE session (stateless /v1/messages, headless
   *  API, piped oneshot) there is no human to answer AskUserQuestion — it becomes a
   *  stall trap. When CORTEX_HEADLESS_DROP_ASKUSER is truthy AND the session is
   *  non-interactive, strip it at the `allTools` SOURCE so every downstream path
   *  (deferred filter, anchor, lift rebuild, re-filter) excludes it. Kept in
   *  interactive TUIs (a real user can answer). Headless swaps the human-ask for the
   *  model-ask (AskForAdvice, which the lift nudge signposts). Gated + idempotent. */
  private stripHeadlessOnlyTools<T extends { name: string }>(tools: T[], model?: ModelConfig): T[] {
    // ENABLE_WEBTOOLS=false: factory tools are already stripped at the ToolFactory
    // choke point, but MCP tools (nexus-browser__*) join the list HERE, past it —
    // strip them at this seam too so the web surface is gone from every request.
    tools = tools.filter((t) => !webToolBlocked(t.name));
    // Browse mode "direct" is for a person watching; headless sessions get the delegate only (browserWallNudge.ts browseDirectAvailable).
    if (!browseDirectAvailable(this.approvalMode.autoApproveActions)) tools = tools.map((t) => (t.name === 'Browse' ? withoutBrowseDirect(t) : t));
    if (!resolveHeadlessDropAskUser(process.env, model?.headlessDropAskUser)) return tools; // card > env > false
    if (!this.approvalMode.autoApproveActions) return tools; // interactive: keep it
    return tools.filter((t) => t.name !== 'AskUserQuestion');
  }

  /** R209 HB-CONTAINER-PID1 (CORTEX_PID1_GUARD=on, dark): at the first tool_result boundary (the boot observation), when PID 1 is not
   *  the harness, append ONE note naming PID 1 and the services it supervises — killing them stops the container and ends the session.
   *  Independent of the tool anchor. One-shot; Linux-only; fail-safe (no note on any error). Event pid1_guard when the note is added. */
  private deliverPid1NoteAtBoot(): void {
    if (this.pid1NoteChecked || !resolvePid1Guard()) return;
    try {
      const lastMsg = this.messageHistory[this.messageHistory.length - 1] as any;
      if (lastMsg?.message?.content?.[0]?.type !== 'tool_result') return; // not the boundary yet — leave the one-shot open
      this.pid1NoteChecked = true;
      const r = detectPid1Note();
      if (!r) return;
      lastMsg.message.content.push({ type: 'text', text: `<system-reminder>\n${r.note}\n</system-reminder>` });
      this.invalidateTailUnitConversions(); // R221 safety net
      const store = this.getDecisionStore();
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'pid1_guard', detail: { noted: true, pid1Cmd: r.info.pid1Cmd, children: r.info.children, chars: r.note.length } }).catch(() => {});
      if (this.config.debug) console.log(`[Pid1Guard] boot note delivered (PID 1 = ${r.info.pid1Cmd}, ${r.info.children.length} child(ren))`);
    } catch { /* fail-safe: no note */ }
  }

  /** R210 HB-PLATEAU-STOP (CORTEX_PLATEAU_STOP=on, dark): at the first tool_result boundary (same carrier and boundary as the R209
   *  PID 1 note), append ONE system-reminder asking the model to print `PLATEAU_METRIC <name>=<number> dir=<max|min>` after every
   *  evaluation and keep the deliverable at its best result. Off → nothing. One-shot; fail-safe. */
  private deliverPlateauInstructionAtBoot(): void {
    if (this.plateauInstructionDelivered) return;
    try {
      const text = plateauBootInstruction();
      if (!text) return;
      const lastMsg = this.messageHistory[this.messageHistory.length - 1] as any;
      if (lastMsg?.message?.content?.[0]?.type !== 'tool_result') return; // not the boundary yet — leave the one-shot open
      this.plateauInstructionDelivered = true;
      lastMsg.message.content.push({ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` });
      this.invalidateTailUnitConversions(); // R221 safety net
      if (this.config.debug) console.log('[PlateauStop] boot instruction delivered');
    } catch { /* fail-safe: no instruction */ }
  }

  /** R210 HB-PLATEAU-STOP: scan this round's tool results for PLATEAU_METRIC reports and return the plateau reminder (or null) for
   *  the budget-steering signals line. Off → null without scanning. Events: plateau_metric_seen (first report of a metric name),
   *  plateau_stop (each firing, max 2 per session); in `status` mode plateau_detected replaces plateau_stop and no reminder is returned. Never throws. */
  private observePlateau(toolResults: ReadonlyArray<{ content?: unknown }>, iteration: number, streaming: boolean): string | null {
    try {
      const r = this.plateauTracker.step(toolResults); // off → returns before touching the results
      if (!r.newMetrics.length && !r.fire && !r.detected) return null;
      const store = this.getDecisionStore();
      const sessionId = this.currentSessionId ?? 'unknown';
      for (const m of r.newMetrics) {
        if (store) void store.recordEvent({ sessionId, kind: 'plateau_metric_seen', detail: { name: m.name, dir: m.dir, value: m.value, iteration, streaming } }).catch(() => {});
      }
      if (r.fire) {
        if (store) void store.recordEvent({ sessionId, kind: 'plateau_stop', detail: { ...r.fire, iteration, streaming } }).catch(() => {});
        if (this.config.debug) console.log(`[PlateauStop] ${r.fire.name} plateau (${r.fire.improvementPct}% over the window, ${r.fire.points} points) — firing ${r.fire.firing}`);
      }
      if (r.detected) { // CORTEX_PLATEAU_STOP=status: would-have-fired point, nothing steered
        if (store) void store.recordEvent({ sessionId, kind: 'plateau_detected', detail: { ...r.detected, iteration, streaming } }).catch(() => {});
      }
      return r.signal;
    } catch { return null; }
  }

  /** CORTEX_LIFT_TOOL_SURFACE (dark): the direct tools of pinned MCP servers in this turn's canonical tool list (the list the request path
   *  sends — tiers were assigned by getMcpToolsAsCanonical). Callers gate on resolveLiftToolSurface first; pure read, no state change. */
  private collectLiftSurface(allTools: CanonicalTool[]): LiftToolSurface {
    const pinned = new Set([...(process.env.CORTEX_MCP_AUTOCONNECT ?? '').split(',').map((x) => x.trim()).filter(Boolean), ...this.directPinnedServers]);
    return collectLiftToolSurface(allTools, { pinned, deferredLoading: this.effectiveDeferredLoading });
  }

  /** A′ proposal-1: at the anchor-lift boundary, when deferred loading is on and
   *  CORTEX_LIFT_NUDGE is truthy, append a MINIMAL system-reminder pointing the model
   *  at SearchTools (to reach the tools the deferred filter hides — names come from
   *  the otherwise-dead getDeferredToolNames) and, when mentorship is active,
   *  AskForAdvice. Turn 1 stays a pristine ~400B narrow door; the pointer lands only
   *  AFTER the model has committed to acting (post-lift is where prompt mass is safe —
   *  this is a one-line signpost, NOT defer's full corpus). Fires at most once.
   *  Mirrors deliverDeferredCorpusAtLift's append-to-last-tool_result mechanism. */
  private deliverLiftNudge(allTools: CanonicalTool[], model?: ModelConfig): void {
    if (this.liftNudgeDelivered) return;
    if (!resolveLiftNudge(process.env, model?.liftNudge)) return; // card > env > false
    if (!this.effectiveDeferredLoading) return; // deferred off ⇒ no hidden tools to point at
    // NOTE: the one-shot flag is set ONLY on successful delivery (inside the
    // shape-match branch below) — setting it up-front consumed the nudge even
    // when the last-message shape check failed, silently losing it for the
    // whole session (found in the 2026-08-31 nudge-delivery audit).
    try {
      const hidden = this.toolFilter.getDeferredToolNames(allTools);
      const parts: string[] = [];
      if (hidden.length > 0) {
        const sample = hidden.slice(0, 6).join(', ');
        parts.push(`Your tool set has expanded. ${hidden.length} more tools exist beyond your current set — keep acting with what you have, but if you need a capability you don't have, call SearchTools to discover and use them (e.g. ${sample}${hidden.length > 6 ? ', …' : ''}).`);
      } else {
        parts.push(`Your tool set has expanded. Call SearchTools to discover tools beyond your current set when a task needs a capability you don't have.`);
      }
      if (this.config.reactiveMentorship?.enabled) {
        parts.push(`If you are stuck or repeating a failing approach, call AskForAdvice to consult a stronger model.`);
      }
      // CORTEX_LIFT_TOOL_SURFACE (dark): ONE tail sentence naming the tools of pinned MCP servers that just entered the tools array.
      const toolNote = resolveLiftToolSurface(process.env) ? buildLiftToolNote(this.collectLiftSurface(allTools)) : null;
      if (toolNote) parts.push(toolNote.text);
      const lastMsg = this.messageHistory[this.messageHistory.length - 1] as any;
      if (lastMsg?.message?.content?.[0]?.type === 'tool_result') {
        lastMsg.message.content.push({
          type: 'text',
          text: `<system-reminder>\n${parts.join(' ')}\n</system-reminder>`
        });
        this.liftNudgeDelivered = true; // one-shot: consumed only on ACTUAL delivery
        this.invalidateTailUnitConversions(); // R221 safety net
        if (toolNote) {
          const noteStore = this.getDecisionStore();
          if (noteStore) void noteStore.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'lift_tool_note', detail: { servers: toolNote.servers, tools: toolNote.tools, directTotal: toolNote.directTotal, chars: toolNote.text.length } }).catch(() => {});
        }
        if (this.config.debug) {
          console.log(`[Anchor] lift nudge delivered (${parts.join(' ').length} chars, ${hidden.length} hidden tools)`);
        }
      }
    } catch (e: any) {
      console.warn(`[Anchor] lift nudge delivery failed (continuing without): ${e?.message ?? e}`);
    }
  }

  /**
   * LIFT_MENTOR_PLANNER (spec §2) — at the anchor-lift boundary, when CORTEX_LIFT_PLAN is armed, a
   * bounded max-reasoning mentor plans the task ONCE (adversarial analysis + confirm the REAL grader
   * criteria + a criteria-anchored step plan, or a RETIRE plan) and the plan is appended as a
   * system-reminder to the just-recorded first tool_result. The narrow-door model resumes with the
   * plan in front of it, never having issued a planning call (forced tool_choice is dead on DeepSeek
   * once history holds a prior tool_call; orchestrator-direct-invoke + system-reminder delivery is
   * the path that provably works — same pattern as the CORTEX_MENTOR_AUTO consult). One-shot per
   * orchestrator; bounded by a timeout + the helper's output budget (NOT a token cap, which would
   * truncate DeepSeek mid-thought). Fail-open: on timeout/error the model just proceeds. Mirrors
   * deliverDeferredCorpusAtLift + ensureDoctrineFresh. No-op unless CORTEX_LIFT_PLAN truthy. */
  private async deliverLiftPlanAtLift(model: ModelConfig, allTools?: CanonicalTool[]): Promise<void> {
    if (this.liftPlanDelivered || this.closedTools) return;
    if (!resolveLiftPlan(process.env, (model as { liftPlan?: boolean }).liftPlan)) return;
    // 🔴 INTERACTIVE GATE (operator caveat 2026-09-04): the planner adds a ~30-60s silent pause at
    // the lift (pro @ max reasoning). In a headless/one-shot/bench session (autoApproveActions=true)
    // there is no human watching — fine. In an interactive TUI a silent pause reads as a frozen UI,
    // so the planner is SUPPRESSED there UNLESS a thinking-indicator is wired and opted in via
    // CORTEX_LIFT_PLAN_INTERACTIVE=true. (autoApproveActions = !(stdin.isTTY && stdout.isTTY).)
    // R219: the gate lives in config/interactiveProfile.ts (same env the CORTEX_INTERACTIVE_PROFILE resolver fills;
    // bench-lite leaves it closed — NEEDS-ADAPTATION: silent pause, first-request-only, grader persona).
    if (!liftPlanAllowedInSession(this.approvalMode.autoApproveActions)) {
      return; // interactive session, no thinking-indicator opt-in → do not fire (do not consume one-shot)
    }
    this.liftPlanDelivered = true; // one-shot even if the call fails (never re-fire mid-task)
    if (!this.helperMiddleware?.generateTaskPlan) return;
    const store = this.getDecisionStore();
    const sessionId = this.currentSessionId ?? 'unknown';
    // CORTEX_LIFT_TOOL_SURFACE (dark): the planner is told which tools of pinned MCP servers the action model can call directly. Off → nothing computed.
    const surfaceOn = resolveLiftToolSurface(process.env);
    const toolSurface = surfaceOn && allTools ? this.collectLiftSurface(allTools) : undefined;
    const surfaceSection = toolSurface ? buildPlannerToolSection(toolSurface) : null;
    const surfaceDetail = surfaceOn ? { toolSurface: { servers: surfaceSection?.servers ?? [], tools: surfaceSection?.tools ?? 0, chars: surfaceSection?.chars ?? 0 } } : {};
    try {
      const lastMsg = this.messageHistory[this.messageHistory.length - 1] as any;
      // Same shape guard as the corpus/nudge deliveries: only when the last message is the first
      // tool_result — that IS the environment observation the planner reasons from.
      if (lastMsg?.message?.content?.[0]?.type !== 'tool_result') return;
      const observations = (lastMsg.message.content as any[])
        .filter((b) => b?.type === 'tool_result')
        .map((b) => (typeof b.content === 'string' ? b.content : JSON.stringify(b.content)))
        .join('\n');
      const observationsForPlanner = clipIn(observations, 4000, FULL_CAPS.observations, "the agent's first observation", HINTS.observations);
      // v1.1 (2026-09-04): gather a GUARANTEED environment report so the planner steers installs +
      // Bash timeouts from the box's REAL resources (tooling/packages/disk/tests) — not just whatever
      // the model's first action happened to observe. Bounded + fail-open (partial stdout on
      // timeout/non-zero is still useful; empty on total failure → plan from observations alone).
      const envReport = this.gatherEnvReport();
      const timeoutMs = mentorSurfaceTimeoutMs('lift-plan', parseInt(process.env.CORTEX_LIFT_PLAN_TIMEOUT_MS ?? '90000', 10)); // thinking-aware
      const t0 = Date.now();
      // R171 HB-LIFT-PLAN-TOOL-LOOP: up to lpCfg.toolRounds planner calls; while rounds and the aggregate budget remain the
      // planner may INVESTIGATE (read-only checks via runCheck + denylist, in-workspace file slices); each round's EVIDENCE block
      // rides on the next prompt; the last round withdraws the option. toolRounds=1 = the single-shot v1 call.
      const lpCfg = resolveLiftPlanConfig();
      const jcfg = resolveJudgeGroundingConfig();
      const planCwd = this.config.projectPath || process.cwd();
      const evidenceRounds: string[] = [];
      let plan: string | null = null; let roundsUsed = 0; let investigateChecks = 0; let investigateReads = 0; let investigateRefused = 0; const roundLatencyMs: number[] = [];
      let investigateAfterWithdraw = false;
      for (let round = 1; round <= lpCfg.toolRounds; round++) {
        const loopElapsed = Date.now() - t0;
        const remainingMs = this.turnDeadlineMsActive > 0 && this.turnLoopStartMs > 0 ? Math.max(0, this.turnDeadlineMsActive - (Date.now() - this.turnLoopStartMs)) : null;
        const canInvestigate = lpCfg.toolRounds > 1 && round < lpCfg.toolRounds && loopElapsed < lpCfg.toolRoundBudgetMs &&
          (remainingMs === null || remainingMs > 2 * lpCfg.toolRoundBudgetMs);
        const mode = lpCfg.toolRounds > 1 ? (canInvestigate ? 'offer' : 'withdraw') : undefined;
        const r0 = Date.now();
        const text = await withTimeout(
          this.helperMiddleware.generateTaskPlan({
            task: this.lastRealUserText(),
            observations: observationsForPlanner,
            envReport,
            evidenceRounds: evidenceRounds.length ? evidenceRounds.slice() : undefined,
            investigate: mode,
            helperModelId: this.config.reactiveMentorship?.helperModelId,
            ...(surfaceSection ? { toolSurface } : {}), // CORTEX_LIFT_TOOL_SURFACE: key absent when off / no pinned tools
          }),
          timeoutMs,
        );
        roundLatencyMs.push(Date.now() - r0); roundsUsed = round;
        const parsed = parsePlannerResponse(text ?? '');
        if (!parsed.investigate) { plan = parsed.plan; break; }
        if (!canInvestigate) { investigateAfterWithdraw = true; plan = ''; break; } // asked after withdrawal → no plan (fail-open), never re-loop
        const checkResults: string[] = []; const readResults: string[] = [];
        for (const c of parsed.checks.slice(0, 3)) {
          if (!isInvestigateCommandAllowed(c)) { investigateRefused += 1; checkResults.push(`CHECK RUN: \`${c}\` → REFUSED (investigation checks must be read-only)`); continue; }
          checkResults.push(runCheck(planCwd, c, jcfg)); investigateChecks += 1;
        }
        for (const p of parsed.reads.slice(0, 3)) { readResults.push(readFileSlice(planCwd, p)); investigateReads += 1; }
        evidenceRounds.push(formatEvidenceRound(round, checkResults, readResults));
        console.warn(`[LiftPlan] R171 INVESTIGATE round ${round}/${lpCfg.toolRounds} — ${checkResults.length} check(s), ${readResults.length} read(s)`);
      }
      const latencyMs = Date.now() - t0;
      const r171 = { toolRounds: lpCfg.toolRounds, roundsUsed, investigateChecks, investigateReads, investigateRefused, investigateAfterWithdraw, roundLatencyMs, evidenceChars: evidenceRounds.join('').length };
      if (!plan || !plan.trim()) {
        if (store) void store.recordEvent({
          sessionId, kind: 'lift_plan', detail: { fired: true, planChars: 0, empty: true, ...r171, ...(surfaceOn ? { ...surfaceDetail, planNamesTool: false } : {}), mentor: this.mentorWire('lift-plan', resolveLiftPlanConfig().effort, resolveLiftPlanConfig().outputBudgetTokens) },
        }).catch(() => {});
        await this.deliverRequirementLedgerToWriter(lastMsg); // R187: the ledger rides even when the plan is empty
        return; // fail-open: proceed without a plan
      }
      const retire = /\bRETIRE\b/i.test(plan);
      const criteriaStated = /criteri|grader|test\.sh|expected|verify/i.test(plan);
      this.liftPlanText = plan; // 4.107.0: retained for the judges
      lastMsg.message.content.push({
        type: 'text',
        text:
          `<system-reminder>\nA senior engineer prepared this PLAN OF ATTACK for the task — follow it. ` +
          `It is anchored to the REAL success criteria (what the task's own grader checks), NOT your own ` +
          `tests. Your own tests are a means, never the finish line.\n\n${plan}\n</system-reminder>`,
      });
      this.invalidateTailUnitConversions(); // R221 safety net
      if (store) void store.recordEvent({
        sessionId,
        kind: 'lift_plan',
        // OBSERVABILITY (resolver-AB follow-up): bank the plan TEXT + latency, not just counts —
        // so a k=5 run can score plan QUALITY (and read the reasoning behind a RETIRE).
        detail: { fired: true, planChars: plan.length, retire, criteriaStated, latencyMs, ...r171, ...(surfaceOn ? { ...surfaceDetail, planNamesTool: planNamesAnyTool(plan, surfaceSection?.names ?? []) } : {}), mentor: this.mentorWire('lift-plan', resolveLiftPlanConfig().effort, resolveLiftPlanConfig().outputBudgetTokens), ...bankPlanText(plan) },
      }).catch(() => {});
      // R211–R214 HB-TASK-RULES (CORTEX_RULE_*, dark): the planner persona carried the active rule bullets — once per session.
      const planRules = resolveTaskRules();
      if (planRules.length && !this.taskRulePlanRecorded) {
        this.taskRulePlanRecorded = true;
        if (store) void store.recordEvent({ sessionId, kind: 'task_rule_plan', detail: { rules: planRules, blockChars: taskRulesPlanBlock(planRules).length, planChars: plan.length, retire } }).catch(() => {});
      }
      if (this.config.debug) {
        console.log(`[LiftPlan] plan delivered at lift (${plan.length} chars, retire=${retire}, criteria=${criteriaStated})`);
      }
      await this.deliverRequirementLedgerToWriter(lastMsg); // R187
    } catch (e: any) {
      if (store) void store.recordEvent({
        sessionId, kind: 'lift_plan', detail: { fired: true, error: String(e?.message ?? e).slice(0, 120), ...(surfaceOn ? surfaceDetail : {}), mentor: this.mentorWire('lift-plan') },
      }).catch(() => {});
      if (this.config.debug) console.warn(`[LiftPlan] delivery failed (continuing without): ${e?.message ?? e}`);
    }
  }

  /** R187: append the requirement ledger to the lift observation the writer is about to see (waits for the lift-time authoring,
   *  bounded by the resolver timeout; fail-open to nothing). One-shot per turn. */
  private reqLedgerDelivered = false;
  private async deliverRequirementLedgerToWriter(lastMsg: any): Promise<void> {
    const cfg = resolveEndTurnResolverConfig();
    if (!cfg.reqLedger || this.reqLedgerDelivered) return;
    try {
      if (this.reqLedger === null && !this.reqLedgerPromise) this.maybeAuthorRequirementLedgerAtLift(); // the plan path ran before the lift hook
      const entries = this.reqLedger ?? (this.reqLedgerPromise ? await withTimeout(this.reqLedgerPromise, mentorSurfaceTimeoutMs('endturn-resolver', parseInt(process.env.CORTEX_ENDTURN_RESOLVER_TIMEOUT_MS ?? '90000', 10))) : null);
      const text = formatLedgerForWriter(entries ?? []);
      if (!text) return; // nothing authored (yet) — leave the one-shot open
      this.reqLedgerDelivered = true;
      lastMsg?.message?.content?.push?.({ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` });
      this.invalidateTailUnitConversions(); // R221 safety net
      const store = this.getDecisionStore();
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'requirement_ledger_delivered', toolName: 'EndTurn', detail: { lines: (entries ?? []).length, chars: text.length } }).catch(() => {});
    } catch { /* fail-open */ }
  }

  /** The session ledger snapshot (exact main usage + helper estimates + sub-agent breakdown) — read by the agent-mode child to report its spend. */
  getSessionUsage(): SessionUsage { return this.snapshotSessionUsage(); }

  /** R190: the session usage with the helper middleware's estimated calls merged in, plus a decision-store row so trajectories carry it. */
  private snapshotSessionUsage(): SessionUsage {
    const h = this.helperMiddleware?.getHelperUsageEstimate?.();
    const snap: SessionUsage = { ...this.sessionUsage, helper: h ? { ...h } : { ...this.sessionUsage.helper } };
    const store = this.getDecisionStore();
    if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'session_usage', detail: { ...snap } }).catch(() => {});
    return snap;
  }

  /** Bounded read-only environment recon (ENV_RECON_COMMAND), gathered ONCE and cached — shared by the
   *  lift planner and the EndTurn resolver. Fail-open: partial stdout on timeout/non-zero, else empty. */
  private gatherEnvReport(opts: { fresh?: boolean } = {}): string {
    // HB-JUDGE-GROUNDING: the judges (resolver, exit planner) must see the box as it is NOW, not the
    // start-of-task snapshot the lift planner saw; `fresh` re-runs the (bounded, ~1 s) recon.
    if (!opts.fresh && this.cachedEnvReport !== undefined) return this.cachedEnvReport;
    let r = '';
    try {
      // hard limit that also kills the pipeline / `find` the shell started (execSync's timeout killed only the shell: a `find` blocked on a macOS
      // permission dialog stayed alive after the turn, orphaned — utils/boundedExec.ts)
      const reconCwd = this.config.projectPath || process.cwd();
      r = runBoundedSync(envReconCommand(reconCwd), { cwd: reconCwd, timeoutMs: resolveLiftPlanConfig().reconTimeoutMs, maxBuffer: 512 * 1024 }).stdout;
    } catch (re: any) {
      r = String(re?.stdout ?? '');
    }
    // CORTEX_INVENTORY=1 (dark, 2026-09-29): the canonical workspace inventory LEADS the report the steering models plan and judge from —
    // the same picture orient gives the action model (TB4.0: a lift plan named a workspace asset only when orient had shown it, 0/6 vs 4/4).
    if (resolveInventory()) {
      const inv = resolveInventoryPath(this.config.projectPath);
      if (inv) {
        try {
          const cwd = this.config.projectPath || process.cwd();
          const out = String(execSync(`sh ${JSON.stringify(inv)} ${JSON.stringify(cwd)}`, {
            cwd, timeout: Math.max(resolveLiftPlanConfig().reconTimeoutMs, 30_000), encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'], shell: '/bin/sh',
          }));
          if (out.trim()) r = `${out.trim()}\n\n${r}`;
        } catch (ie: any) {
          const part = String(ie?.stdout ?? '').trim();
          if (part) r = `${part}\n[inventory incomplete: timed out or failed]\n\n${r}`;
        }
      }
    }
    r = clipIn(r, 6000, FULL_CAPS.env, 'the environment report', 'the recon ran on the task box');
    this.cachedEnvReport = r;
    return r;
  }

  /** The most recent assistant message's text (the draft/work product the model just produced). */
  private lastAssistantText(): string {
    for (let i = this.messageHistory.length - 1; i >= 0; i--) {
      const m: any = this.messageHistory[i];
      if (m?.message?.role !== 'assistant') continue;
      const c = m.message.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.filter((b: any) => b?.type === 'text').map((b: any) => b.text || '').join('\n');
      return '';
    }
    return '';
  }

  /**
   * The last `n` tool calls of `toolName` (each input paired with its result output), oldest→newest.
   * Fed to the loop-exit mentor so it sees the ACTUAL looping calls + their failing outputs — the
   * concrete thing to redirect — not just the model's reasoning prose. The tool being blocked right
   * now is not yet in history, so this returns the PRIOR (looping) calls of that tool.
   */
  private recentToolCalls(toolName: string, n: number): string {
    const resultById = new Map<string, string>();
    for (const m of this.messageHistory as any[]) {
      const c = m?.message?.content;
      if (!Array.isArray(c)) continue;
      for (const b of c) {
        if (b?.type !== 'tool_result') continue;
        const rc = typeof b.content === 'string'
          ? b.content
          : Array.isArray(b.content)
            ? b.content.filter((x: any) => x?.type === 'text').map((x: any) => x.text || '').join('\n')
            : '';
        resultById.set(b.tool_use_id, rc);
      }
    }
    const calls: string[] = [];
    for (let i = this.messageHistory.length - 1; i >= 0 && calls.length < n; i--) {
      const m: any = this.messageHistory[i];
      if (m?.message?.role !== 'assistant') continue;
      const c = m.message.content;
      if (!Array.isArray(c)) continue;
      for (let j = c.length - 1; j >= 0 && calls.length < n; j--) {
        const b = c[j];
        if (b?.type !== 'tool_use' || b.name !== toolName) continue;
        const input = JSON.stringify(b.input ?? {}).slice(0, 500);
        const result = (resultById.get(b.id) ?? '(no result captured)').slice(0, 500);
        calls.push(`call: ${input}\n  → result: ${result}`);
      }
    }
    return calls.reverse().join('\n');
  }

  /**
   * endTurnResolver (operator design 2026-09-04) — the mentor-as-EndTurn-judge, the finish-side twin of
   * deliverLiftPlanAtLift. Runs AFTER evaluateEndTurnGates: only when the mechanical gate ACCEPTED the
   * EndTurn (ev.endTurnCalled === true). A bounded max-reasoning mentor adjudicates "does the work product
   * meet the task's real requirements?" — MEETS leaves the finish accepted; GAP VETOES it (ev.endTurnCalled
   * = false) and mutates the EndTurn tool_result into the mentor's fix plan (same channel the gate uses), so
   * the narrow-door model executes a plan instead of reasoning its way out of a mechanical rejection.
   * Bounded by CORTEX_ENDTURN_RESOLVER_MAX_REJECTS then fallback-accepts (liveness). No-op when the resolver
   * is unarmed → byte-identical. Fail-open on any error → leaves the finish accepted.
   */
  /** HB-TURN-CONTRACT-ENFORCE: decide whether this tool-calling response is rejected on format (ANALYSIS + PLAN missing).
   *  Sets `pendingFormatReject` for handleToolCalls; bounded per turn; finish batches (EndTurn) exempt; events banked. */
  private armTurnFormatReject(content: any[], toolUseBlocks: Array<{ id: string; name: string }>, iteration: number, streaming: boolean): void {
    this.pendingFormatReject = null;
    if (toolUseBlocks.length === 0) return;
    const tc = resolveTurnContractEnforce(process.env);
    if (!tc.enforce) return;
    if (toolUseBlocks.some((t) => t.name === 'EndTurn')) return; // the finish path has its own gates + judge
    const text = (Array.isArray(content) ? content : []).filter((b: any) => b?.type === 'text').map((b: any) => String(b.text ?? '')).join('\n');
    const fmt = checkTurnFormat(text);
    if (fmt.ok) return;
    const store = this.getDecisionStore(); const sessionId = this.currentSessionId ?? 'unknown';
    if (this.turnFormatRejects >= tc.max) {
      if (this.turnFormatRejects === tc.max) { // bank the fallback once per turn
        this.turnFormatRejects += 1;
        console.warn(`[TurnContract] format still missing ${fmt.missing.join('+')} after ${tc.max} rejection(s) — executing the batch as-is (fallback)`);
        if (store) void store.recordEvent({ sessionId, kind: 'turn_contract_fallback', detail: { iteration, rejects: tc.max, missing: fmt.missing, tools: toolUseBlocks.map((t) => t.name).slice(0, 8), streaming } }).catch(() => {});
      }
      return;
    }
    this.turnFormatRejects += 1;
    this.pendingFormatReject = { missing: fmt.missing, index: this.turnFormatRejects, max: tc.max };
    console.warn(`[TurnContract] REJECTED response format (missing ${fmt.missing.join('+')}; ${toolUseBlocks.length} tool call(s) not executed; rejection ${this.turnFormatRejects}/${tc.max})`);
    if (store) void store.recordEvent({ sessionId, kind: 'turn_contract_reject', detail: { iteration, rejects: this.turnFormatRejects, max: tc.max, missing: fmt.missing, tools: toolUseBlocks.map((t) => t.name).slice(0, 8), textChars: text.length, streaming } }).catch(() => {});
  }

  /** R172 HB-ACTION-PLAN-FIELDS: validate the required analysis/plan fields on action-tool calls; mark invalid calls for rejection
   *  (no cap) and replace valid calls' inputs with stripped copies so executors and the loop guards see the bare parameters.
   *  The canonical message keeps the model's original input (the trajectory records every action's rationale). */
  private applyActionPlanFields(toolUseBlocks: Array<{ id: string; name: string; input: any }>, iteration: number, streaming: boolean): void {
    if (toolUseBlocks.length === 0 || !resolveActionPlanFields(process.env)) return;
    const store = this.getDecisionStore(); const sessionId = this.currentSessionId ?? 'unknown';
    for (const t of toolUseBlocks) {
      if (!ACTION_PLAN_TOOLS.has(t.name)) continue;
      const missing = planFieldsMissing(t.input);
      if (missing.length) {
        this.actionPlanRejects += 1;
        this.pendingPlanFieldRejects.set(t.id, missing);
        console.warn(`[ActionPlanFields] REJECTED ${t.name} call (missing ${missing.join('+')}; rejection ${this.actionPlanRejects} this turn)`);
        if (store) void store.recordEvent({ sessionId, kind: 'action_plan_reject', toolName: t.name, detail: { iteration, rejects: this.actionPlanRejects, missing, streaming } }).catch(() => {});
      } else {
        t.input = stripPlanFields(t.input);
      }
    }
  }

  /** R176: read the artifact the task names (the agent's deliverable) for reconciliation — direct, bounded, text only;
   *  an absolute path outside the workspace is still the task's own file, so it is read rather than refused. */
  private readDeliverable(cwd: string, artifact: string, maxChars = 1500): string {
    try {
      const abs = artifact.startsWith('/') ? artifact : `${cwd}/${artifact}`;
      if (!existsSync(abs)) return `${artifact}: NOT FOUND`;
      const text = readFileSync(abs, 'utf8');
      return `${artifact}:\n${text.length > maxChars ? text.slice(0, maxChars) + '\n…' : text}`;
    } catch (e: any) { return `${artifact}: unreadable (${String(e?.message ?? e).slice(0, 80)})`; }
  }
  /** R174/R174b: author the blind spec checks (task text + env report ONLY). Sets specChecks/specChecksMeta; never throws. */
  private async authorSpecChecks(task: string): Promise<string[]> {
    const cfg = resolveEndTurnResolverConfig();
    const store = this.getDecisionStore();
    const sessionId = this.currentSessionId ?? 'unknown';
    const g0 = Date.now();
    if (!this.helperMiddleware?.deriveSpecChecks) { this.specChecks = []; return []; }
    const specTimeoutMs = mentorSurfaceTimeoutMs('endturn-resolver', parseInt(process.env.CORTEX_ENDTURN_RESOLVER_TIMEOUT_MS ?? '90000', 10));
    try {
      const specEnv = this.gatherEnvReport({ fresh: false });
      // R174d: K independent author samples (one is noisy; three averaged are stable — r-specrel-2026-09-27), authored in parallel.
      const raws = await Promise.all(Array.from({ length: cfg.specSamples }, () =>
        withTimeout(this.helperMiddleware!.deriveSpecChecks!({ task, envReport: specEnv, max: cfg.specTestsMax, helperModelId: this.config.reactiveMentorship?.helperModelId }), specTimeoutMs)));
      let refused = 0, unparsable = 0, ungrounded = 0, rawChars = 0;
      const sets: string[][] = [];
      for (const raw of raws) {
        const parsed = parseSpecChecks(raw ?? '', cfg.specTestsMax);
        const allowed = parsed.filter((c) => isInvestigateCommandAllowed(c));
        // R174c: drop checks /bin/sh cannot parse and checks that depend on what the task / env report never states (grounding).
        const parses = allowed.filter((c) => specCheckParses(c));
        const grounded = parses.filter((c) => groundSpecCheck(c, task, specEnv).ok);
        refused += parsed.length - allowed.length; unparsable += allowed.length - parses.length; ungrounded += parses.length - grounded.length;
        rawChars += (raw ?? '').length;
        sets.push(grounded);
      }
      this.specCheckSets = sets;
      this.specChecks = [...new Set(sets.flat())];
      this.specChecksMeta = { genLatencyMs: Date.now() - g0, refused, raw: rawChars, unparsable, ungrounded };
    } catch { this.specChecks = []; this.specChecksMeta = { genLatencyMs: Date.now() - g0, refused: 0, raw: 0 }; }
    if (store) void store.recordEvent({ sessionId, kind: 'spec_tests', toolName: 'EndTurn', detail: { checks: this.specChecks, ...this.specChecksMeta, at: cfg.specTestsAt, mentor: this.mentorWire('endturn-resolver', cfg.effort, 1200) } }).catch(() => {});
    logTurnCheck(`[EndTurnResolver] R174 SPEC-TESTS — ${this.specChecks.length} blind check(s) authored at ${cfg.specTestsAt} in ${this.specChecksMeta.genLatencyMs} ms (${this.specChecksMeta.refused} refused)`);
    return this.specChecks;
  }
  /** R187: author the requirement ledger (task text + env report ONLY). Sets reqLedger/reqLedgerMeta; never throws. */
  private async authorRequirementLedger(task: string): Promise<LedgerEntry[]> {
    const cfg = resolveEndTurnResolverConfig();
    const store = this.getDecisionStore();
    const sessionId = this.currentSessionId ?? 'unknown';
    const g0 = Date.now();
    if (!this.helperMiddleware?.deriveRequirementLedger) { this.reqLedger = []; return []; }
    // R187c: the extractor runs in the background at lift beside the planner (which itself takes 80–190 s on pro), so it gets the planner's
    // timeout, not the judge's 90 s — the 09-23 L7 smoke lost the whole ledger to a 98-s pro call (deliveredBy none).
    const tmo = mentorSurfaceTimeoutMs('lift-plan', parseInt(process.env.CORTEX_JUDGE_REQ_LEDGER_TIMEOUT_MS ?? process.env.CORTEX_LIFT_PLAN_TIMEOUT_MS ?? '180000', 10));
    try {
      const raw = await withTimeout(this.helperMiddleware.deriveRequirementLedger({ task, envReport: this.gatherEnvReport({ fresh: false }), max: cfg.reqLedgerMax, helperModelId: this.config.reactiveMentorship?.helperModelId }), tmo);
      const lines = parseRequirementLedger(raw ?? '', cfg.reqLedgerMax);
      // a check that is not read-only is dropped (the line stays, unverifiable) — same denylist as every other harness-run check
      let refused = 0;
      const safe = lines.map((l) => (l.check && !isInvestigateCommandAllowed(l.check) ? (refused += 1, { ...l, check: null }) : l));
      this.reqLedger = initLedger(safe); this.reqLedgerMeta = { genLatencyMs: Date.now() - g0, raw: (raw ?? '').length, refused };
    } catch { this.reqLedger = []; this.reqLedgerMeta = { genLatencyMs: Date.now() - g0, raw: 0, refused: 0 }; }
    if (store) void store.recordEvent({ sessionId, kind: 'requirement_ledger', toolName: 'EndTurn', detail: { lines: this.reqLedger.map((e) => ({ id: e.id, kind: e.kind, text: e.text, check: e.check })), ...this.reqLedgerMeta, mentor: this.mentorWire('endturn-resolver', cfg.effort, 2000) } }).catch(() => {});
    logTurnCheck(`[EndTurnResolver] R187 REQUIREMENT LEDGER — ${this.reqLedger.length} line(s) (${this.reqLedger.filter((e) => e.check).length} with checks, ${this.reqLedgerMeta.refused} refused) in ${this.reqLedgerMeta.genLatencyMs} ms`);
    return this.reqLedger;
  }
  /** R187: at lift, start authoring the ledger in the background (delivered to the writer by deliverLiftPlanAtLift when ready). */
  private maybeAuthorRequirementLedgerAtLift(): void {
    const cfg = resolveEndTurnResolverConfig();
    if (this.closedTools || !cfg.reqLedger || this.reqLedger !== null || this.reqLedgerPromise) return;
    if (!resolveEndTurnResolver(process.env)) return;
    const task = this.lastRealUserText();
    if (!task.trim()) return;
    this.reqLedgerPromise = this.authorRequirementLedger(task).catch(() => []);
  }

  /** R174b: at lift, start authoring the spec checks in the background so a late first finish still has them. */
  private maybeAuthorSpecChecksAtLift(): void {
    const cfg = resolveEndTurnResolverConfig();
    if (this.closedTools || !cfg.specTests || cfg.specTestsAt !== 'lift' || this.specChecks !== null || this.specChecksPromise) return;
    if (!resolveEndTurnResolver(process.env)) return;
    const task = this.lastRealUserText();
    if (!task.trim()) return;
    this.specChecksPromise = this.authorSpecChecks(task).catch(() => []);
  }

  private async adjudicateEndTurn(
    ev: TurnEvidence,
    toolResults: Array<{ tool_name: string; tool_use_id: string; content?: unknown; is_error?: boolean }>,
    toolUses: Array<{ id: string; name: string; input?: unknown }>,
    model: ModelConfig,
  ): Promise<void> {
    if (this.closedTools) return;
    if (!resolveEndTurnResolver(process.env, (model as { endTurnResolver?: boolean }).endTurnResolver)) return;
    if (ev.endTurnCalled !== true) return; // gate rejected (or no EndTurn) — the resolver only vetoes PASSES
    if (ev.noOpFinish) return; // CORTEX_NOOP_FINISH: a finish that says nothing was actionable has nothing for the judge to review
    if (refusalOwnsFinish(ev)) { // the person refused an action and nothing was done since: the finish is complete, no second-model review (refusalPolicy.ts)
      const refStore = this.getDecisionStore();
      if (refStore) void refStore.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'endturn_resolver', toolName: 'EndTurn', detail: { skipped: 'person-refusal' } }).catch(() => {});
      return;
    }
    if (!this.helperMiddleware?.evaluateEndTurn) return;
    const task = this.lastRealUserText();
    const cfg = resolveEndTurnResolverConfig();
    // R165: semantics belong to the judge — every tool-using finish is adjudicated. The task-shape regex (R161) only
    // gates the legacy path (CORTEX_JUDGE_SEMANTIC=false).
    if (cfg.semantic ? !ev.usedTools : !isTaskShaped(task)) return;
    if (ev.userHalted && userHaltShortCircuit(process.env)) {   // 2026-11-13: the user stopped desktop control — no judge review of the report
      const haltStore = this.getDecisionStore();
      if (haltStore) void haltStore.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'endturn_resolver', toolName: 'EndTurn', detail: { skipped: 'user-halt', lever: 'CORTEX_ENDTURN_USER_HALT' } }).catch(() => {});
      return;
    }
    // 2026-11-12 (operator, user profiles): CORTEX_ENDTURN_RESOLVER_WEB=off skips the judge on WEB turns (web results read, no file writes) —
    // the holdout-8 web runs spent 5-9x the time of direct tool use, much of it in judge reviews of answers the page already proves.
    // Unset/on = byte-identical. The gate stages (citations / sources) still run; only the second-model review is skipped.
    if (/^(off|false|0|no)$/i.test(String(process.env.CORTEX_ENDTURN_RESOLVER_WEB ?? '').trim()) && webTurnEvidenced(ev)) {
      const webSkipStore = this.getDecisionStore();
      if (webSkipStore) void webSkipStore.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'endturn_resolver', toolName: 'EndTurn', detail: { skipped: ev.webContent.length > 0 || ev.browserContent.length > 0 ? 'web-turn' : 'desktop-turn', lever: 'CORTEX_ENDTURN_RESOLVER_WEB' } }).catch(() => {});
      return;
    }
    this.judgeAdjudicatedThisFinish = false;
    this.judgeAcceptedWithGap = false; // R167
    this.judgeMeetsUnevidenced = false; // R168
    // R160 HB-RESOLVER-BUDGET-CAP: the cap is budget-aware — while >= CORTEX_BUDGET_CONTINUE_MIN_REMAINING of the wall
    // budget remains the judge may veto up to maxRejectsBudgeted times; below that (or with no deadline) the liveness cap.
    const resolverRemainingMs = this.turnDeadlineMsActive > 0 && this.turnLoopStartMs > 0 ? Math.max(0, this.turnDeadlineMsActive - (Date.now() - this.turnLoopStartMs)) : null;
    const resolverRemainingFracRaw = resolverRemainingMs === null ? null : resolverRemainingMs / this.turnDeadlineMsActive;
    // R233 HB-BUDGET-FLOOR (DARK, CORTEX_BUDGET_FLOOR_S): under the absolute floor every fraction-based rule below (R160 cap, R173 gap
    // hold, R173c veto floor, ledger holds) sees "below budget" and the R166 evidence cap collapses to 1. Off = byte-identical.
    const budgetFloor = budgetFloorActive(resolverRemainingMs, cfg.budgetFloorS);
    // v2 (default mode 'evidence'): the floor clamps ONLY the evidence cap; the fraction rules keep their own logic. 'all' = v1.
    const resolverRemainingFrac = cfg.budgetFloorMode === 'all'
      ? applyBudgetFloor(resolverRemainingFracRaw, resolverRemainingMs, cfg.budgetFloorS)
      : resolverRemainingFracRaw;
    const evidenceCapNow = flooredEvidenceCap(cfg.evidenceCap, budgetFloor);
    const resolverCap = effectiveMaxRejects(cfg, resolverRemainingFrac, resolveBudgetContinueMinRemaining());
    if (this.endTurnResolverRejects >= resolverCap) return; // fallback-accept: liveness beats loops
    const et = toolResults.find((tr) => tr.tool_name === 'EndTurn');
    if (!et) return;
    const store = this.getDecisionStore();
    const sessionId = this.currentSessionId ?? 'unknown';
    try {
      const etInput = normalizeEndTurnInput(toolUses.find((t) => t.id === et.tool_use_id || t.name === 'EndTurn')?.input);   // stringified arrays parsed (endTurnGates.ts)
      // HB-JUDGE-GROUNDING (2026-09-10): the LATEST outputs (the checks it ran before finishing), not the
      // oldest 4K; plus the deliverable itself (workspace delta) and, when an evident check entry point
      // exists, a real check result — the evidence the judge prompt already promises.
      const allOut = ((ev as { outputs?: string[] }).outputs ?? []).join('\n');
      const outputs = allOut.length > 4000 ? allOut.slice(-4000) : allOut;
      const refusalNote = ev.personRefused ? `${refusalReviewNote(ev.refusalReasons)}\n\n` : ''; // the reviewer is told the person refused (refusalPolicy.ts)
      const workProduct = `${refusalNote}${this.lastAssistantText()}\n\n--- most recent checks / tool outputs this task ---\n${outputs}`.slice(0, 8000);
      const attestation = JSON.stringify(etInput).slice(0, 2000);
      const jcfg = resolveJudgeGroundingConfig();
      const judgeCwd = this.config.projectPath || process.cwd();
      const workspaceDelta = collectWorkspaceDelta(judgeCwd, this.taskStartMs, jcfg);
      let checkResult = '';
      if (jcfg.runCheck) {
        const cmd = detectCheckCommand(judgeCwd);
        if (cmd) checkResult = runCheck(judgeCwd, cmd, jcfg);
      }
      // R165: run the checks the judge itself named at the previous veto — the objective qualifier. The judge asserts,
      // the harness verifies, the junior sees a real failing command instead of prose.
      let namedRan = 0; let namedPassed = 0; let namedFailed = 0; let namedInconclusive = 0; let namedResults = ''; // R166b: timeouts / silent non-zero exits are not evidence
      if (cfg.semantic && this.judgeNamedChecks.length > 0) {
        for (const c of this.judgeNamedChecks.slice(0, 3)) {
          const r = runCheck(judgeCwd, c, jcfg);
          namedRan += 1; { const k = classifyCheckRun(r); if (k === 'passed') namedPassed += 1; else if (k === 'failed') namedFailed += 1; else namedInconclusive += 1; } // R166b
          namedResults += (namedResults ? '\n\n' : '') + r;
        }
      }
      // R174 HB-SPEC-TESTS: blind spec-derived checks — authored ONCE per turn from the task text alone (never the work product),
      // run at EVERY adjudication; a FAILED one is objective evidence for the veto (R166 checksFailed) and is shown to the judge.
      let specRan = 0; let specPassed = 0; let specFailed = 0; let specInconclusive = 0; let specSuspect = 0; let specResults = '';
      let specFrac: number | null = null; // R174d: averaged per-sample spec-fail fraction
      if (cfg.specTests) {
        if (this.specChecks === null) this.specChecks = await (this.specChecksPromise ?? this.authorSpecChecks(task)); // R174b: lift-authored or now
        // R174b: two passes — classify every check, then apply repeat suppression (a check failing identically at
        // specRepeatMax consecutive adjudications, while no OTHER check failed, is `suspect`: shown, not evidence).
        const runs = this.specChecks.map((c) => { const r = runCheck(judgeCwd, c, jcfg); return { c, r, k: classifyCheckRun(r) }; });
        const failedCmds = runs.filter((x) => x.k === 'failed').map((x) => x.c);
        const specEv = new Map<string, string>();
        for (const x of runs) {
          const ev = specCheckEvidence(this.specFailHistory, x.c, x.r, x.k, cfg.specRepeatMax, failedCmds.some((f) => f !== x.c));
          specRan += 1;
          if (ev === 'passed') specPassed += 1; else if (ev === 'failed') specFailed += 1; else if (ev === 'suspect') specSuspect += 1; else specInconclusive += 1;
          specResults += (specResults ? '\n\n' : '') + x.r + (ev === 'suspect' ? '\n(this check has failed identically at consecutive finishes while everything else passed — treat it as SUSPECT, not as proof of a gap)' : '');
          specEv.set(x.c, ev);
        }
        const sets = this.specCheckSets.length ? this.specCheckSets : [this.specChecks];
        specFrac = specFailFraction(sets.map((set) => set.filter((c) => specEv.has(c)).map((c) => specEv.get(c) === 'failed')));
      }
      // R187 HB-REQUIREMENT-LEDGER: run each stated requirement's check; a FAILED line is R166 evidence; an OPEN line (never exercised) can hold once.
      let reqResults = ''; let reqCounts = { lines: 0, open: 0, exercised: 0, failed: 0, unverifiable: 0 }; let reqJev: { asked: number; closed: string[]; latencyMs: number; error?: boolean } | null = null;
      let reqFailedNow: string[] = []; let reqFailJev: { mode: string; asked: number; defects: string[]; probs: Record<string, number>; latencyMs: number; error?: boolean } | null = null; // R192
      if (cfg.reqLedger) {
        if (this.reqLedger === null) this.reqLedger = await (this.reqLedgerPromise ?? this.authorRequirementLedger(task));
        // R187c: an empty ledger from a timed-out lift-time call is retried ONCE here (the judge would otherwise run with no lines all session)
        if (this.reqLedger.length === 0 && !this.reqLedgerRetried) { this.reqLedgerRetried = true; this.reqLedger = await this.authorRequirementLedger(task); }
        // R191: a check whose failure is its own defect (usage error, missing script, syntax error) is BROKEN, not FAILED — L7 09-23: photonic's
        // extractor guessed a checker's CLI, two lines failed at every finish on a passing solution, and the writer spent turns on the "harness quirk".
        const runs = this.reqLedger.filter((e) => e.check).map((e) => { const r = runCheck(judgeCwd, e.check!, jcfg); const k = classifyCheckRun(r); const cls: CheckOutcome = k !== 'passed' && looksLikeBrokenCheck(r) ? 'broken' : k; return { id: e.id, result: r, cls }; });
        for (const x of runs) if (x.cls === 'broken') this.reqLedgerBroken.add(x.id);
        this.reqLedger = updateLedger(this.reqLedger, runs);
        // R187b: Jev decides the lines the shell could not — typed per-line questions on the writer's attestation + harness evidence.
        if (cfg.reqLedgerJev && jevAvailable() && this.reqLedger.some((e) => e.status === 'open' || e.status === 'unverifiable')) {
          const j0 = Date.now();
          try {
            const jr = await jevNoul(buildLedgerJevState({ task, entries: this.reqLedger, attestation, workProduct }), buildLedgerJevQuestions(this.reqLedger));
            const applied = applyLedgerJevAnswers(this.reqLedger, jr ? jr.probabilities : null, cfg.reqLedgerJevMin);
            this.reqLedger = applied.entries; reqJev = { asked: applied.asked, closed: applied.closed, latencyMs: Date.now() - j0 };
          } catch { reqJev = { asked: 0, closed: [], latencyMs: Date.now() - j0, error: true }; }
        }
        // R192: Jev arbitrates each line that FAILED at THIS finish (is the failure the check's own defect?). shadow banks; on downgrades.
        reqFailedNow = runs.filter((x) => x.cls === 'failed').map((x) => x.id);
        if (cfg.reqLedgerFailVeto && cfg.reqLedgerFailJev !== 'off' && reqFailedNow.length && jevAvailable()) {
          const j0 = Date.now();
          try {
            const jr = await jevNoul(buildLedgerFailJevState({ task, entries: this.reqLedger, failedNow: reqFailedNow, attestation }), buildLedgerFailJevQuestions(this.reqLedger, reqFailedNow));
            const applied = applyLedgerFailJevAnswers(this.reqLedger, reqFailedNow, jr ? jr.probabilities : null, cfg.reqLedgerFailJevMin, cfg.reqLedgerFailJev === 'on');
            this.reqLedger = applied.entries; reqFailedNow = applied.failedNow;
            reqFailJev = { mode: cfg.reqLedgerFailJev, asked: applied.asked, defects: applied.defects, probs: applied.probs, latencyMs: Date.now() - j0 };
          } catch { reqFailJev = { mode: cfg.reqLedgerFailJev, asked: 0, defects: [], probs: {}, latencyMs: Date.now() - j0, error: true }; }
        }
        reqCounts = ledgerCounts(this.reqLedger);
        reqResults = formatLedgerForJudge(this.reqLedger);
      }
      const combinedCheck = [checkResult, namedResults ? `JUDGE-NAMED CHECKS (from your previous fix plan; executed by the harness just now):\n${namedResults}` : '',
        specBlockForJudge(specResults, cfg.specText), // R174 (R174e: empty when CORTEX_JUDGE_SPEC_TEXT=hidden)
        reqResults] // R187
        .filter(Boolean).join('\n\n');
      const callsSince = this.turnToolCallTotal - this.toolCallsAtLastVeto;
      const progressed = this.endTurnResolverRejects === 0 || callsSince >= cfg.progressMinCalls || namedPassed > this.judgePriorNamedPassed; // R166a: newly-passing checks, not any passing check
      const priorVetoItems = cfg.semantic && this.endTurnResolverRejects > 0 ? this.judgePriorPlan : undefined;
      const progressSummary = priorVetoItems
        ? `${callsSince} tool call(s) since the veto; judge-named checks: ${namedRan} run, ${namedPassed} passed, ${namedFailed} failed${progressed ? '' : ' — the junior re-attested without working the plan'}`
        : undefined;
      const timeoutMs = mentorSurfaceTimeoutMs('endturn-resolver', parseInt(process.env.CORTEX_ENDTURN_RESOLVER_TIMEOUT_MS ?? '90000', 10)); // thinking-aware
      const t0 = Date.now();
      const evidenceRounds: string[] = []; // R170
      const lateCheckRuns: string[] = []; // 2026-12-10: checks run AFTER combinedCheck was built (investigate rounds, this verdict's named checks) — kept for the row
      let judgeEnvReport = ''; // the ENVIRONMENT REPORT the judge last saw (banked on the event — it is not in the session record)
      // Web-only turns (web results, no file writes) can be judged at lower effort: a review took 67–133 s at max (CORTEX_RESOLVER_WEB_EFFORT).
      const webJudgeEffort = webTurnEvidenced(ev) ? String(process.env.CORTEX_RESOLVER_WEB_EFFORT ?? '').trim() : '';
      const judgeOnce = (reasoning?: 'on', investigate?: 'offer' | 'withdraw') => withTimeout(
        this.helperMiddleware!.evaluateEndTurn({
          task,
          liftPlan: this.liftPlanText || undefined,
          envReport: (judgeEnvReport = this.gatherEnvReport({ fresh: true })),
          workProduct,
          attestation,
          workspaceDelta,
          checkResult: combinedCheck,
          priorVetoItems,
          progressSummary,
          reasoning,
          evidenceRounds: evidenceRounds.length ? evidenceRounds.slice() : undefined, // R170
          investigate,
          helperModelId: this.config.reactiveMentorship?.helperModelId,
          ...(webJudgeEffort ? { effort: webJudgeEffort } : {}),
          webAnswer: webTurnEvidenced(ev) && resolverWebRuleEnabled(), // CORTEX_RESOLVER_WEB_RULE (2026-11-04)
        }),
        reasoning === 'on' ? mentorSurfaceTimeoutMs('endturn-resolver', Math.max(timeoutMs, 180000)) : timeoutMs,
      );
      // R170 HB-JUDGE-TOOL-LOOP: up to cfg.toolRounds calls; while rounds and the aggregate budget remain the judge may
      // INVESTIGATE (checks run via the existing runCheck surface behind a read-only denylist; file slices read in-workspace),
      // each round's EVIDENCE block rides on the next prompt; the last round withdraws the option. toolRounds=1 = one call.
      let text: string | null = null;
      let verdict = parseResolverVerdict('');
      let roundsUsed = 0; let investigateChecks = 0; let investigateReads = 0; let investigateRefused = 0; let autoLooped = 0; const roundLatencyMs: number[] = [];
      const ranCache = new Map<string, string>(); // R170b: a check run inside the loop is not re-run by the R166 evidence pass
      for (let round = 1; round <= cfg.toolRounds; round++) {
        const loopElapsed = Date.now() - t0;
        const canInvestigate = cfg.toolRounds > 1 && round < cfg.toolRounds && loopElapsed < cfg.toolRoundBudgetMs &&
          (resolverRemainingMs === null || resolverRemainingMs - loopElapsed > 2 * cfg.toolRoundBudgetMs);
        const mode = cfg.toolRounds > 1 ? (canInvestigate ? 'offer' : 'withdraw') : undefined;
        const r0 = Date.now();
        text = await judgeOnce(undefined, mode);
        roundLatencyMs.push(Date.now() - r0); roundsUsed = round;
        verdict = parseResolverVerdict(text ?? ''); // withTimeout → null on timeout; blank → ABSTAIN (below)
        // R170b: the judge decided without asking but named CHECK lines → run them and re-ask once with the results (auto-loop).
        const autoLoop = cfg.toolAutoLoop && round === 1 && canInvestigate && !verdict.investigate && !verdict.blank && verdict.checks.length > 0;
        if (!verdict.investigate && !autoLoop) break;
        if (!canInvestigate) { verdict = { ...verdict, blank: true, parsed: false }; break; } // asked after withdrawal → abstain, never re-loop
        const checkResults: string[] = []; const readResults: string[] = [];
        if (autoLoop) { autoLooped += 1; checkResults.push(`Your provisional verdict was \`${(text ?? '').split('\n', 1)[0]?.trim().slice(0, 80)}\`. The harness ran the CHECK lines you named before accepting it — decide again on these results:`); }
        for (const c of dropSpecEchoes(verdict.checks, this.specChecks, cfg.specText).slice(0, 3)) { // R174e: never a spec check
          if (!isInvestigateCommandAllowed(c)) { investigateRefused += 1; checkResults.push(`CHECK RUN: \`${c}\` → REFUSED (investigation checks must be read-only)`); lateCheckRuns.push(checkResults[checkResults.length - 1] ?? ''); continue; }
          const r = runCheck(judgeCwd, c, jcfg); ranCache.set(c, r); lateCheckRuns.push(r);
          investigateChecks += 1; namedRan += 1; { const k = classifyCheckRun(r); if (k === 'passed') namedPassed += 1; else if (k === 'failed') namedFailed += 1; else namedInconclusive += 1; }
          checkResults.push(r);
        }
        for (const p of verdict.reads.slice(0, 3)) { readResults.push(readFileSlice(judgeCwd, p)); investigateReads += 1; }
        evidenceRounds.push(formatEvidenceRound(round, checkResults, readResults));
        logTurnCheck(`[EndTurnResolver] R170 ${autoLoop ? 'AUTO-LOOP' : 'INVESTIGATE'} round ${round}/${cfg.toolRounds} — ${checkResults.length} check(s), ${readResults.length} read(s)`);
      }
      if (ev.personRefused) verdict = refusalSafeVerdict(verdict); // no advice to re-run the refused action reaches the writer (refusalPolicy.ts)
      // R166 HB-JUDGE-EVIDENCE-VETO: in evidence mode the checks THIS verdict names run now — a GAP without a failing
      // command is an opinion, and opinion no longer holds a finish (18 of 19 grader-accepted solutions were vetoed first).
      let namedRanNow = 0; let namedResultsNow = '';
      // R168: with meetsConfirm the checks a MEETS names run too — their passing is what lets the MEETS stand.
      if (cfg.semantic && cfg.vetoMode === 'evidence' && (!verdict.meets || cfg.meetsConfirm) && !verdict.blank && !verdict.investigate && verdict.checks.length > 0) {
        for (const c of dropSpecEchoes(verdict.checks, this.specChecks, cfg.specText).slice(0, 3)) { // R174e: a spec echo is not a named check
          const cached = ranCache.get(c); // R170b: already run (and counted) inside the loop this adjudication
          const r = cached ?? runCheck(judgeCwd, c, jcfg);
          if (!cached) { lateCheckRuns.push(r); namedRanNow += 1; namedRan += 1; { const k = classifyCheckRun(r); if (k === 'passed') namedPassed += 1; else if (k === 'failed') namedFailed += 1; else namedInconclusive += 1; } } // R166b
          namedResultsNow += (namedResultsNow ? '\n\n' : '') + r;
        }
      }
      // R173 HB-GAP-HOLD (+ R173b Jev gate): may an unevidenced GAP hold the finish while budget remains?
      let jevFixable: number | null = null; let jevLatencyMs = 0;
      if (cfg.gapHold && cfg.gapHoldJev !== 'off' && !verdict.meets && !verdict.blank && verdict.plan.length >= 20 && jevAvailable()) {
        const jr = await jevNoul(buildGapHoldState({ task, plan: verdict.plan, remainingFrac: resolverRemainingFrac, remainingMs: resolverRemainingMs, openItems: (etInput as { open_items?: unknown }).open_items, rejects: this.endTurnResolverRejects }), GAP_HOLD_QUESTIONS);
        if (jr) { jevFixable = jr.probabilities.fixable_with_more_turns ?? null; jevLatencyMs = jr.latencyMs; }
      }
      const holdable = gapHoldable({ gapHold: cfg.gapHold, remainingFrac: resolverRemainingFrac, minRemaining: resolveBudgetContinueMinRemaining(), planChars: verdict.plan.length, jevMode: cfg.gapHoldJev, jevFixable, jevMin: cfg.gapHoldJevMin });
      const specVetoHit = specFrac !== null && specFrac >= cfg.specVetoFrac; // R174d: a fraction of the spec checks, not ANY one
      const checksFailed = namedFailed > 0 || specVetoHit || reqCounts.failed > 0; // R166 + R174d + R187
      // R173c: a re-hold needs real work since the last hold (elapsed time or a changed open-items list), not just tool calls.
      const msSinceLastHold = this.lastHoldMs > 0 ? Date.now() - this.lastHoldMs : null;
      const holdProg = holdProgressed({ rejects: this.endTurnResolverRejects, msSinceLastHold, priorPlan: this.judgePriorPlan, plan: verdict.plan, minIntervalMs: cfg.gapHoldMinIntervalMs, maxSimilarity: cfg.gapHoldPlanMaxSimilarity });
      const progressedForHold = holdable ? (progressed && holdProg) : progressed;
      let action: VetoAction = cfg.semantic
        ? decideVetoAction({ meets: verdict.meets, blank: verdict.blank, retire: verdict.retire && cfg.abstain, confidence: verdict.confidence, rejects: this.endTurnResolverRejects, cap: resolverCap, progressed: progressedForHold, escalated: this.judgeEscalated, checksFailed, vetoMode: cfg.vetoMode, evidenceCap: evidenceCapNow, gapHoldable: holdable, specOverride: specVetoHit })
        : (verdict.blank || (verdict.retire && cfg.abstain) || verdict.meets || !verdict.plan ? 'accept' : 'veto');
      if (action === 'escalate') {
        // R165: the junior re-attested without working the plan — one thinking-on adjudication before we accept with the gap recorded.
        this.judgeEscalated = true;
        if (cfg.escalateReasoning && roundsUsed <= 1) { // R170: a multi-round adjudication already spent the extra reasoning
          logTurnCheck(`[EndTurnResolver] R165: re-attest without progress (${callsSince} calls since the veto) — escalating the judge to reasoning-on once.`);
          const text2 = await judgeOnce('on');
          const v2 = parseResolverVerdict(text2 ?? '');
          if (!v2.blank) { text = text2; verdict = v2; }
        }
        action = decideVetoAction({ meets: verdict.meets, blank: verdict.blank, retire: verdict.retire && cfg.abstain, confidence: verdict.confidence, rejects: this.endTurnResolverRejects, cap: resolverCap, progressed: progressedForHold, escalated: true, checksFailed, vetoMode: cfg.vetoMode, evidenceCap: evidenceCapNow, gapHoldable: holdable, specOverride: specVetoHit });
        if (action === 'escalate') action = 'accept-with-gap';
      }
      // R173c: the budget floor — below CORTEX_JUDGE_VETO_MIN_REMAINING nothing holds the finish (the gap is recorded).
      const belowFloor = cfg.vetoMinRemaining > 0 && resolverRemainingFrac !== null && resolverRemainingFrac < cfg.vetoMinRemaining && (action as VetoAction) === 'veto';
      action = applyVetoFloor(action, resolverRemainingFrac, cfg.vetoMinRemaining);
      // R187: a finish that would otherwise stand while a STATED requirement is still OPEN (its check never passed nor failed — never
      // exercised) is held once with the open lines named. Never below the budget floor; a FAILED line already went the R166 evidence way.
      // R192: a would-be accept-with-gap while a stated requirement's check FAILED at this very finish is returned to the writer with the
      // failing check (own cap + own budget floor; Jev arbitration above may already have downgraded a defective check).
      let reqFailVeto: { message: string } | null = null;
      if (cfg.reqLedger && cfg.reqLedgerFailVeto && this.reqLedger && !belowFloor &&
          ledgerFailVetoable({ action, failedNow: reqFailedNow, vetoesUsed: this.reqLedgerFailVetoes, max: cfg.reqLedgerFailVetoMax, remainingFrac: resolverRemainingFrac, minRemaining: cfg.reqLedgerFailVetoMinRemaining })) {
        reqFailVeto = { message: formatLedgerFailVetoMessage({ entries: this.reqLedger, failedNow: reqFailedNow, vetoIndex: this.reqLedgerFailVetoes + 1, max: cfg.reqLedgerFailVetoMax, remainingFrac: resolverRemainingFrac }) };
      }
      let reqHold: { message: string } | null = null;
      if (cfg.reqLedger && this.reqLedger && !reqFailVeto && action !== 'veto' && action !== 'escalate' && !belowFloor &&
          ledgerHoldable({ open: reqCounts.open, holdsUsed: this.reqLedgerHolds, maxHolds: cfg.reqLedgerHoldMax, remainingFrac: resolverRemainingFrac, minRemaining: cfg.vetoMinRemaining })) {
        reqHold = { message: formatLedgerHoldMessage({ entries: this.reqLedger, holdIndex: this.reqLedgerHolds + 1, maxHolds: cfg.reqLedgerHoldMax, remainingFrac: resolverRemainingFrac }) };
      }
      // R176 HB-INDEPENDENT-DERIVATION: on a value-shaped task, before a finish that would otherwise STAND, recompute the result by a
      // different method and hold ONCE on disagreement. Never below the budget floor; never more than once per turn.
      let derivationHold: { message: string } | null = null;
      let derivationInfo: Record<string, unknown> | null = null;
      if (cfg.derivation === 'on' && !reqHold && !reqFailVeto && action !== 'veto' && action !== 'escalate' && this.derivationHolds < 1 && !belowFloor &&
          !(cfg.vetoMinRemaining > 0 && resolverRemainingFrac !== null && resolverRemainingFrac < cfg.vetoMinRemaining) && this.helperMiddleware.deriveIndependentCheck) {
        const shape = isValueShapedTask(task);
        derivationInfo = { valueShaped: shape.valueShaped, reason: shape.reason, artifacts: shape.artifacts };
        if (shape.valueShaped) {
          const d0 = Date.now();
          try {
            const deliverable = shape.artifacts.map((a) => this.readDeliverable(judgeCwd, a)).join('\n\n');
            const raw = await withTimeout(this.helperMiddleware.deriveIndependentCheck({ task, deliverable: `${deliverable}\n\nAGENT FINAL MESSAGE:\n${this.lastAssistantText().slice(0, 2000)}`, agentSummary: attestation, envReport: this.gatherEnvReport({ fresh: false }), values: [], helperModelId: this.config.reactiveMentorship?.helperModelId }), timeoutMs);
            const plan = parseDerivationReply(raw ?? '', 3);
            const allowed = plan.checks.filter((c) => isDerivationCommandAllowed(c, isInvestigateCommandAllowed));
            const refusedCmds = plan.checks.filter((c) => !allowed.includes(c)).map((c) => c.slice(0, 200));
            const derived: Record<string, string> = {}; const outputs: string[] = [];
            for (const c of allowed) { const r = runCheck(judgeCwd, c, jcfg); outputs.push(r); if (checkRunPassed(r)) Object.assign(derived, parseValueLines(checkRunBody(r))); } // R176b: a FAILED check derives nothing
            // Fallback when the author printed values without the `VALUE name=` contract: take the LAST few numbers each check printed
            // and require that at least one matches the deliverable — conservative (a disagreement needs every printed number to miss).
            let fallback = false;
            const passedOutputs = outputs.filter(checkRunPassed);
            if (!Object.keys(derived).length && passedOutputs.length) { // R176b: never read numbers out of a failed check's diagnostics
              const tail = passedOutputs.flatMap((o) => extractNumbers(checkRunBody(o)).slice(-3));
              tail.slice(-6).forEach((v, i) => { derived[`printed${i + 1}`] = String(v); }); fallback = tail.length > 0;
            }
            let rec = reconcile(`${deliverable}\n${this.lastAssistantText()}`, derived, cfg.derivationTol);
            if (fallback && rec.compared.some((c) => c.matched !== null)) rec = { ...rec, agreement: 'agree' };
            const differ = methodsDiffer(plan.methodAgent, plan.methodIndependent);
            derivationInfo = { ...derivationInfo, raw: String(raw ?? '').slice(0, 1500), methodAgent: plan.methodAgent, methodIndependent: plan.methodIndependent, methodsDiffer: differ, checks: allowed.length, checksPassed: passedOutputs.length, checkCmds: allowed.map((c) => c.slice(0, 300)), refused: refusedCmds.length, refusedCmds, fallback, checkOutputs: outputs.map((o) => o.slice(0, 600)), derived, agreement: rec.agreement, compared: rec.compared, latencyMs: Date.now() - d0 };
            if (rec.agreement === 'disagree' && differ) derivationHold = { message: buildDerivationHoldMessage({ methodIndependent: plan.methodIndependent, compared: rec.compared, remainingFrac: resolverRemainingFrac }) };
            logTurnCheck(`[EndTurnResolver] R176 DERIVATION — ${rec.agreement} (${allowed.length} check(s), methodsDiffer=${differ}) in ${Date.now() - d0} ms`);
          } catch (e: any) { derivationInfo = { ...derivationInfo, error: String(e?.message ?? e).slice(0, 120) }; }
        }
        if (store) void store.recordEvent({ sessionId, kind: 'independent_derivation', toolName: 'EndTurn', detail: { ...derivationInfo, held: !!derivationHold, remainingFrac: resolverRemainingFrac } }).catch(() => {});
      }
      // R260 HB-ACCEPT-GATE: an INDEPENDENT typed decision model (Jev or a self-hosted Amos) reads only the task, the final message, the
      // recent tool outputs, the workspace delta and the harness-run check output — never the verdict or plan (E0: the judge's opinion in
      // the state collapses the AND to the judge) — and, in `gate` mode, turns an accept-class finish into ONE more hold when P(done) is
      // below the floor. `shadow` banks the probability only. Runs after every other hold had its say; fail-open on timeout/error.
      let acceptGateHold: { message: string } | null = null; let acceptGateInfo: Record<string, unknown> | null = null;
      const agc = resolveAcceptGateConfig();
      if (agc.mode !== 'off' && isAcceptClass(action) && !reqHold && !reqFailVeto && !derivationHold && !belowFloor) {
        const a0 = Date.now();
        const agState = buildAcceptGateState({ task, workspaceDelta, checkOutput: combinedCheck, finalMessage: this.lastAssistantText(), toolResults, remainingFrac: resolverRemainingFrac });
        const jr = await decisionNoul(agState, ACCEPT_GATE_QUESTIONS, agc);
        const pDone = jr?.probabilities.done ?? null; const pVerified = jr?.probabilities.verified ?? null;
        const agd = decideAcceptGate({ mode: agc.mode, action, pDone, min: agc.min, holdsUsed: this.acceptGateHolds, max: agc.max, remainingFrac: resolverRemainingFrac, minRemaining: cfg.vetoMinRemaining });
        if (agd.held && pDone !== null) acceptGateHold = { message: formatAcceptGateHoldMessage({ pDone, pVerified, min: agc.min, holdIndex: this.acceptGateHolds + 1, max: agc.max, remainingFrac: resolverRemainingFrac }) };
        acceptGateInfo = { mode: agc.mode, model: agc.model, pDone, pVerified, threshold: agc.min, actionBefore: action, actionAfter: acceptGateHold ? 'hold' : action, held: !!acceptGateHold, reason: agd.reason,
          holdsUsed: this.acceptGateHolds, max: agc.max, latencyMs: jr?.latencyMs ?? (Date.now() - a0), inputTokens: jr?.inputTokens ?? null, failOpen: !jr, stateChars: JSON.stringify(agState).length };
        if (store) void store.recordEvent({ sessionId, kind: 'accept_gate', toolName: 'EndTurn', detail: acceptGateInfo }).catch(() => {});
        logTurnCheck(`[EndTurnResolver] R260 ACCEPT-GATE ${agc.mode} (${agc.model}): P(done)=${pDone === null ? 'n/a' : pDone.toFixed(2)} vs ${agc.min} → ${acceptGateHold ? 'HOLD' : agd.reason}`);
      }
      this.judgeAdjudicatedThisFinish = verdict.parsed;
      const latencyMs = Date.now() - t0;
      // OBSERVABILITY (resolver-AB follow-up, 2026-09-05): bank the TEXT the resolver produced +
      // what it judged, not just counts — so a k=5 run can score the resolver's JUDGMENT QUALITY
      // (was the GAP warranted? was the fix plan good? did it judge the right artifact?) and not
      // merely that it fired. Bounded caps keep the decisions row sane. See HARNESS_IMPROVEMENT_BACKLOG.
      // R208 HB-VERIFY-AT-SCALE (CORTEX_VERIFY_SCALE=on, dark): the judge persona carried the scale rubric item on this adjudication.
      if (store && cfg.verifyScale) void store.recordEvent({ sessionId, kind: 'verify_scale_item', toolName: 'EndTurn', detail: { surface: 'endturn-resolver', clauseChars: RESOLVER_SCALE_CLAUSE.length, roundsUsed, meets: verdict.meets, parsed: verdict.parsed, confidence: verdict.confidence } }).catch(() => {});
      // R211–R214 HB-TASK-RULES (CORTEX_RULE_*, dark): the judge persona carried the active rule clauses on this adjudication.
      if (store && cfg.taskRules.length) void store.recordEvent({ sessionId, kind: 'task_rule_judge', toolName: 'EndTurn', detail: { surface: 'endturn-resolver', rules: cfg.taskRules, clauseChars: taskRulesJudgeClause(cfg.taskRules).length, roundsUsed, meets: verdict.meets, parsed: verdict.parsed, confidence: verdict.confidence } }).catch(() => {});
      this.lastResolverDecision = { action, confidence: verdict.confidence, namedPassed, checkPassed: checkResult ? /→ PASSED/.test(checkResult) : null, remainingFrac: resolverRemainingFrac === null ? null : Number(resolverRemainingFrac.toFixed(4)), plan: (verdict.plan || '').slice(0, 2000), ts: Date.now() }; // R239 (+R251 plan)
      if (store) void store.recordEvent({
        sessionId,
        kind: 'endturn_resolver',
        toolName: 'EndTurn',
        detail: {
          meets: verdict.meets, retire: verdict.retire, abstained: (verdict.retire && cfg.abstain) || verdict.blank,
          blank: verdict.blank, failOpen: verdict.blank,
          planChars: verdict.plan.length, rejects: this.endTurnResolverRejects, parsed: verdict.parsed,
          cap: resolverCap, capLiveness: cfg.maxRejects, capBudgeted: cfg.maxRejectsBudgeted, remainingFrac: resolverRemainingFrac === null ? null : Number(resolverRemainingFrac.toFixed(3)), // R160
          semantic: cfg.semantic, action, confidence: verdict.confidence, namedChecks: verdict.checks.length, namedRan, namedPassed, namedFailed, callsSince, progressed, escalated: this.judgeEscalated, // R165
          vetoMode: cfg.vetoMode, evidenceCap: evidenceCapNow, budgetFloor, budgetFloorS: cfg.budgetFloorS, budgetFloorMode: cfg.budgetFloorMode, namedRanNow, namedInconclusive, // R166 / R166b / R233
          toolRounds: cfg.toolRounds, roundsUsed, investigateChecks, investigateReads, investigateRefused, autoLooped, toolAutoLoop: cfg.toolAutoLoop, roundLatencyMs, evidenceChars: evidenceRounds.join('').length, // R170 / R170b
          gapHold: cfg.gapHold, gapHoldable: holdable, jevMode: cfg.gapHoldJev, jevFixable, jevLatencyMs, // R173 / R173b
          specTests: cfg.specTests, specChecks: this.specChecks?.length ?? 0, specRan, specPassed, specFailed, specInconclusive, specSuspect, specFrac: specFrac === null ? null : Number(specFrac.toFixed(3)), specSets: this.specCheckSets.length, specVetoFrac: cfg.specVetoFrac, specText: cfg.specText, specGenLatencyMs: this.specChecksMeta.genLatencyMs, specTestsAt: cfg.specTestsAt, // R174 / R174b
          vetoMinRemaining: cfg.vetoMinRemaining, belowFloor, holdProgressed: holdProg, holdGapMs: msSinceLastHold, planSim: Number(planSimilarity(this.judgePriorPlan, verdict.plan).toFixed(3)), msSinceLastHold, // R173c
          derivation: cfg.derivation, derivationAgreement: derivationInfo?.agreement ?? null, derivationHeld: !!derivationHold, // R176
          acceptGate: agc.mode, acceptGateHeld: !!acceptGateHold, acceptGatePDone: acceptGateInfo?.pDone ?? null, // R260
          reqLedger: cfg.reqLedger, reqLines: reqCounts.lines, reqOpen: reqCounts.open, reqExercised: reqCounts.exercised, reqFailed: reqCounts.failed, reqUnverifiable: reqCounts.unverifiable, reqHeld: !!reqHold, reqHolds: this.reqLedgerHolds, reqGenLatencyMs: this.reqLedgerMeta.genLatencyMs, reqJev: cfg.reqLedgerJev, reqJevAsked: reqJev?.asked ?? 0, reqJevClosed: reqJev?.closed ?? [], reqJevLatencyMs: reqJev?.latencyMs ?? 0, // R187/R187b
          reqFailVeto: !!reqFailVeto, reqFailVetoes: this.reqLedgerFailVetoes, reqFailedNow, reqFailJev, // R192
          verifyScale: cfg.verifyScale, // R208
          taskRules: cfg.taskRules, // R211–R214
          reqBroken: [...this.reqLedgerBroken], reqLinesDetail: (this.reqLedger ?? []).map((e) => ({ id: e.id, kind: e.kind, status: e.status, check: !!e.check, runs: e.runs, last: (e.lastResult ?? '').split('\n').slice(0, 2).join(' / ').slice(0, 200) })), // R191: per-line outcomes so a false-failure read is possible from the decisions file
          latencyMs, rawLen: (text ?? '').length,
          deltaChars: workspaceDelta.length, checkRan: !!checkResult, checkPassed: checkResult ? /→ PASSED/.test(checkResult) : null,
          // The judge's evidence INPUTS, banked at the sizes the prompt shows them (buildResolverUserPrompt): the env report is
          // gathered by the harness itself (execSync recon), so it exists nowhere else; with the delta + check text this makes a
          // verdict replayable offline (2026-09-27, MiMo K=3: 0/329 verdicts could be replayed faithfully).
          envChars: judgeEnvReport.length, envSample: judgeEnvReport.trim().slice(0, 2500),
          deltaSample: workspaceDelta.trim().slice(0, 6000), deltaTruncated: workspaceDelta.trim().length > 6000,
          checkSample: combinedCheck.trim().slice(0, 3000),
          // 2026-12-10 (field report: 33 of 36 rows had counters but no check text): the head + first lines of every check run after the prompt was built.
          lateCheckSample: lateCheckRuns.map((r) => r.slice(0, 600)).join('\n').slice(0, 3000),
          liftPlanChars: this.liftPlanText.length,
          mentor: this.mentorWire('endturn-resolver', cfg.effort, cfg.outputBudgetTokens),
          ...bankPlanText(verdict.plan),
          workProductSample: workProduct.slice(0, 1500),
          attestation: attestation.slice(0, 800),
        },
      }).catch(() => {});
      if (verdict.blank) {
        // BLANK → ABSTAIN (operator decision 2026-09-10, cell-m pilot): the judge returned nothing (empty
        // content / no verdict line / timeout). That is a judge FAILURE, not a judgment — the finish stands, no
        // veto, no reject increment, and the event says so (abstained + blank + failOpen) instead of counting as MEETS.
        if (this.config.debug) logTurnCheck(`[EndTurnResolver] BLANK — abstained (no verdict from the judge, rawLen=${(text ?? '').length}${verdict.investigate ? ', INVESTIGATE after withdrawal' : ''})`);
      } else if (verdict.retire && cfg.abstain) {
        // ABSTENTION — the finish is structurally unclosable; accept it and STOP the reject
        // loop (no veto, no reject increment) instead of burning more pro@max cycles on a task
        // the junior can't fix. The finish stands (ev.endTurnCalled stays true).
        if (this.config.debug) logTurnCheck(`[EndTurnResolver] RETIRE — abstained (unclosable): ${verdict.plan.slice(0, 160)}`);
      } else if (action === 'veto') {
        this.endTurnResolverRejects += 1;
        this.lastHoldMs = Date.now(); // R173c
        ev.endTurnCalled = false; // VETO the finish
        if (cfg.semantic) { this.judgeNamedChecks = dropSpecEchoes(verdict.checks, this.specChecks, cfg.specText); this.judgePriorPlan = verdict.plan.slice(0, 2500); this.toolCallsAtLastVeto = this.turnToolCallTotal; this.judgePriorNamedPassed = namedPassed; }
        et.is_error = true;
        et.content =
          vetoMessageLead({ plan: verdict.plan, meets: verdict.meets, specVetoHit, specText: cfg.specText }) + // R174e
          (namedResultsNow ? `\n\nHARNESS-RUN CHECKS (named by the reviewer, executed just now — the failing ones are the gap):\n${namedResultsNow.slice(0, 3000)}` : '') + // R166
          specBlockForWriter(specFailed, specResults, cfg.specText) + // R174 (R174e: empty when hidden)
          (reqCounts.failed > 0 ? `\n\nREQUIREMENT LEDGER (stated requirements, checked just now — a FAILED line is a stated requirement not yet met):\n${reqResults.slice(0, 3000)}` : '') + // R187
          (holdable && !checksFailed ? `\n\nNo harness-run check failed, but the reviewer named open items and budget remains — this hold returns them to you (hold ${this.endTurnResolverRejects}/${resolverCap}).` : '') + // R173
          budgetedVetoEscalation(this.endTurnResolverRejects, resolverCap, resolverRemainingMs ?? 0, this.turnDeadlineMsActive); // R160
        logTurnCheck(`[EndTurnResolver] GAP — vetoed finish (${verdict.plan.length}-char plan, reject ${this.endTurnResolverRejects}/${resolverCap}${resolverRemainingFrac === null ? '' : `, budget remaining ${Math.round(resolverRemainingFrac * 100)}%`})`);
      } else if (reqFailVeto) {
        // R192: the judge would accept with gap, but a stated requirement's check FAILED just now — return the failing check to the writer.
        this.reqLedgerFailVetoes += 1;
        this.lastHoldMs = Date.now();
        ev.endTurnCalled = false;
        et.is_error = true;
        et.content = reqFailVeto.message;
        if (cfg.semantic) { this.judgePriorPlan = verdict.plan.slice(0, 2500); this.toolCallsAtLastVeto = this.turnToolCallTotal; }
        logTurnCheck(`[EndTurnResolver] R192 LEDGER-FAILED VETO — finish returned (${reqFailedNow.join(',')} failed at this finish; veto ${this.reqLedgerFailVetoes}/${cfg.reqLedgerFailVetoMax}${reqFailJev ? `; jev ${reqFailJev.mode} asked ${reqFailJev.asked} defects ${reqFailJev.defects.join(',') || 'none'}` : ''})`);
      } else if (reqHold) {
        // R187: the finish would stand, but a stated requirement was never exercised — hold once with the open lines named.
        this.reqLedgerHolds += 1;
        this.lastHoldMs = Date.now();
        ev.endTurnCalled = false;
        et.is_error = true;
        et.content = reqHold.message;
        logTurnCheck(`[EndTurnResolver] R187 LEDGER-HOLD — finish held (${reqCounts.open} open of ${reqCounts.lines} stated requirements; hold ${this.reqLedgerHolds}/${cfg.reqLedgerHoldMax})`);
      } else if (derivationHold) {
        // R176: the finish would stand, but an independent recomputation disagrees — hold once with both values shown.
        this.derivationHolds += 1;
        this.lastHoldMs = Date.now();
        ev.endTurnCalled = false;
        et.is_error = true;
        et.content = derivationHold.message;
        logTurnCheck(`[EndTurnResolver] R176 DERIVATION-HOLD — finish held once on a disagreeing independent recomputation`);
      } else if (acceptGateHold) {
        // R260: the judge would accept, the typed model says the task is not done — return the finish once more with the probability shown.
        this.acceptGateHolds += 1;
        this.lastHoldMs = Date.now();
        ev.endTurnCalled = false;
        et.is_error = true;
        et.content = acceptGateHold.message;
        logTurnCheck(`[EndTurnResolver] R260 ACCEPT-GATE HOLD — finish held (${this.acceptGateHolds}/${agc.max})`);
      } else if ((action === 'accept-with-gap' || action === 'accept-low-confidence') && !webFinishStands(ev) &&
                 shouldFinishConfirm({ action, remainingFrac: resolverRemainingFrac, confirmsUsed: this.finishConfirms, cfg })) {
        // R167 HB-FINISH-CONFIRM: the judge would accept with a gap and budget remains — hold ONCE with an informed
        // confirmation (zero model calls): budget left, the reviewer's gap plan, the junior's own open_items. The next
        // EndTurn stands unless an evidence veto applies. Terminus-2's double-confirm, carrying information.
        this.finishConfirms += 1;
        ev.endTurnCalled = false;
        et.is_error = true;
        et.content = buildFinishConfirmMessage({
          remainingFrac: resolverRemainingFrac ?? 0, remainingMs: resolverRemainingMs ?? 0,
          gapPlan: verdict.plan, openItems: (etInput as { open_items?: unknown }).open_items, confidence: verdict.confidence,
        });
        logTurnCheck(`[EndTurnResolver] R167 FINISH-CONFIRM — held once for confirmation (budget remaining ${Math.round((resolverRemainingFrac ?? 0) * 100)}%, ${action})`);
        if (store) void store.recordEvent({ sessionId, kind: 'finish_confirm', toolName: 'EndTurn', detail: { action, remainingFrac: resolverRemainingFrac, confirms: this.finishConfirms, planChars: verdict.plan.length, openItems: Array.isArray((etInput as any).open_items) ? (etInput as any).open_items.length : 0 } }).catch(() => {});
      } else if (action === 'accept-with-gap' || action === 'accept-low-confidence') {
        // R165: the judge still sees a gap but the finish stands — cap reached, no progress after the escalation, or a
        // low-confidence suspicion with no failed check. Recorded, not hidden: the gap rides on the event for adjudication.
        this.judgeAcceptedWithGap = true; // R167: let the budget-continue / surrender nudges see this finish
        logTurnCheck(`[EndTurnResolver] ${action.toUpperCase()} — finish accepted with a recorded gap (rejects ${this.endTurnResolverRejects}/${resolverCap}, confidence ${verdict.confidence}): ${verdict.plan.slice(0, 160).replace(/\s+/g, ' ')}`);
        if (store) void store.recordEvent({ sessionId, kind: 'endturn_gap_accepted', toolName: 'EndTurn', detail: { action, rejects: this.endTurnResolverRejects, cap: resolverCap, confidence: verdict.confidence, plan: verdict.plan.slice(0, 2000), checks: verdict.checks, callsSince, escalated: this.judgeEscalated } }).catch(() => {});
      } else if (action === 'accept' && verdict.meets) {
        // R168 HB-MEETS-CONFIRM: a MEETS stands only when a proving check passed. Otherwise, with budget left, hold ONCE
        // (shared counter with R167) showing what was (not) verified; the next EndTurn stands.
        // A web turn's proof is the browser output the judge just read: no command can re-prove "the page shows X" (2026-11-03,
        // multi-site browser runs: the hold told a correct Parkers answer "named NO command", and the agent spent a whole extra Browse
        // delegate producing citable output). Web evidence + no file writes = evidenced (webTurnEvidenced; CORTEX_MEETS_CONFIRM_WEB).
        const evidencePassed = namedPassed > 0 || (!!checkResult && /→ PASSED/.test(checkResult)) || webTurnEvidenced(ev);
        if (cfg.meetsConfirm && !evidencePassed) this.judgeMeetsUnevidenced = true; // let the budget-continue / surrender nudges see this finish
        if (shouldFinishConfirm({ action, remainingFrac: resolverRemainingFrac, confirmsUsed: this.finishConfirms, cfg, meets: true, evidencePassed })) {
          this.finishConfirms += 1;
          ev.endTurnCalled = false;
          et.is_error = true;
          et.content = buildMeetsConfirmMessage({
            remainingFrac: resolverRemainingFrac ?? 0, remainingMs: resolverRemainingMs ?? 0,
            checksNamed: verdict.checks.length, checkResults: namedResultsNow, openItems: (etInput as { open_items?: unknown }).open_items,
          });
          logTurnCheck(`[EndTurnResolver] R168 MEETS-CONFIRM — unverified MEETS held once (checks named ${verdict.checks.length}, passed ${namedPassed}, budget remaining ${Math.round((resolverRemainingFrac ?? 0) * 100)}%)`);
          if (store) void store.recordEvent({ sessionId, kind: 'finish_confirm', toolName: 'EndTurn', detail: { action, meets: true, evidencePassed, checksNamed: verdict.checks.length, namedRanNow, namedPassed, namedFailed, namedInconclusive, remainingFrac: resolverRemainingFrac, confirms: this.finishConfirms, planChars: verdict.plan.length, openItems: Array.isArray((etInput as any).open_items) ? (etInput as any).open_items.length : 0 } }).catch(() => {});
        } else if (this.config.debug) {
          logTurnCheck(`[EndTurnResolver] MEETS — finish confirmed (parsed=${verdict.parsed}, evidencePassed=${evidencePassed})`, 'log');
        }
      } else if (this.config.debug) {
        logTurnCheck(`[EndTurnResolver] MEETS — finish confirmed (parsed=${verdict.parsed})`, 'log');
      }
    } catch (e: any) {
      this.lastResolverDecision = { action: null, error: String(e?.message ?? e).slice(0, 120), ts: Date.now() }; // R239: an errored adjudication is no verdict
      if (store) void store.recordEvent({ sessionId, kind: 'endturn_resolver', detail: { error: String(e?.message ?? e).slice(0, 120), mentor: this.mentorWire('endturn-resolver') } }).catch(() => {});
      // fail-open: leave the finish accepted
    }
  }

  /**
   * deadlineExitCheckpoint — the mentor-as-deadline-checkpoint at the WARN rung (~0.9 of the
   * per-turn deadline, where residual still exists). Returns null when disabled/not-applicable
   * (caller uses its normal warn nudge). Otherwise a bounded, residual-scaled mentor call decides:
   *   shouldBreak=true  → FINISH or RETIRE: end the loop now (post-loop synthesis; resolver bypassed
   *                        via abnormal-exit) — a clean finish or a clean retirement instead of
   *                        grinding the residual.
   *   shouldBreak=false → CONTINUE (signal='' → normal nudge) or ACTION (signal=the one directed step).
   * Dark by default (CORTEX_DEADLINE_EXIT_MENTOR); fail-safe to null on any error (never truncate
   * a turn on a broken checkpoint call).
   */
  private async deadlineExitCheckpoint(
    task: string,
    workProduct: string,
    remainingMs: number,
  ): Promise<{ shouldBreak: boolean; signal: string } | null> {
    const cfg = resolveDeadlineExitConfig();
    if (!cfg.enabled) return null;
    if (!this.helperMiddleware?.evaluateDeadlineExit) return null;
    if (!resolveEndTurnResolverConfig().semantic && !isTaskShaped(task)) return null; // R165: semantic mode = every task
    const { timeoutMs, outputBudgetTokens } = deadlineExitCallBudget(cfg, remainingMs);
    const store = this.getDecisionStore();
    const sessionId = this.currentSessionId ?? 'unknown';
    try {
      const t0 = Date.now();
      const text = await withTimeout(
        this.helperMiddleware.evaluateDeadlineExit({
          task,
          liftPlan: this.liftPlanText || undefined,
          envReport: this.gatherEnvReport({ fresh: true }),
          workProduct,
          workspaceDelta: collectWorkspaceDelta(this.config.projectPath || process.cwd(), this.taskStartMs),
          remainingBudget: `~${Math.max(0, Math.round(remainingMs / 1000))}s of budget left`,
          outputBudgetTokens,
          effort: cfg.effort,
          helperModelId: this.config.reactiveMentorship?.helperModelId,
        }),
        timeoutMs,
      );
      const v = parseDeadlineExitVerdict(text ?? '');
      if (store) void store.recordEvent({
        sessionId,
        kind: 'deadline_exit_mentor',
        detail: {
          decision: v.decision, parsed: v.parsed, remainingMs, latencyMs: Date.now() - t0, liftPlanChars: this.liftPlanText.length,
          detailText: v.detail.slice(0, 2000), workProductSample: workProduct.slice(0, 1200), mentor: this.mentorWire('deadline-exit-mentor', cfg.effort, outputBudgetTokens),
        },
      }).catch(() => {});
      switch (v.decision) {
        case 'finish':
          if (this.config.debug) console.warn(`[DeadlineExit] FINISH — mentor confirms criteria met; ending turn`);
          return { shouldBreak: true, signal: '' };
        case 'retire':
          if (this.config.debug) console.warn(`[DeadlineExit] RETIRE — unclosable in residual (${v.detail.slice(0, 120)}); ending turn`);
          return { shouldBreak: true, signal: '' };
        case 'action':
          return { shouldBreak: false, signal: `Time is short — a reviewer says ONE action closes the gap:\n${v.detail}\nDo exactly that, verify it against the task's real criteria, then finish.` };
        default:
          return { shouldBreak: false, signal: '' }; // CONTINUE → caller uses the normal warn nudge
      }
    } catch (e: any) {
      if (store) void store.recordEvent({ sessionId, kind: 'deadline_exit_mentor', detail: { error: String(e?.message ?? e).slice(0, 120), mentor: this.mentorWire('deadline-exit-mentor') } }).catch(() => {});
      return null; // fail-safe: fall back to the normal warn nudge
    }
  }

  /** Build the bounded work-product snapshot for the deadline checkpoint (latest answer + recent tool outputs). */
  private buildDeadlineWorkProduct(toolResults: Array<{ tool_name: string; content?: unknown; is_error?: boolean }>): string {
    const outs = toolResults
      .slice(-6)
      .map((r) => `[${r.tool_name}${r.is_error ? ' ERR' : ''}] ${(typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? '')).slice(0, 500)}`)
      .join('\n');
    return `${this.lastAssistantText()}\n\n--- recent tool outputs ---\n${outs}`.slice(0, 8000);
  }

  /** Narrow `tools` to the anchor profile while the anchor is armed; no-op
   *  once lifted or when CORTEX_TOOL_ANCHOR is unset. Applied AFTER the
   *  deferred filter at both request-assembly sites. */
  private applyAnchorIfArmed<T extends { name: string; discoveryTier?: string }>(tools: T[]): T[] {
    if (this.anchorLifted || this.closedTools) return tools;
    if (!anchorAppliesToProcess(process.env)) return tools; // R266: delegates never get the narrow frame
    const anchor = resolveToolAnchor(process.env, this.cardAnchorProfile);
    if (!anchor) return tools;
    // The door stays NARROW whatever is switched on (2026-12-10, operator: the bash+edit entry frame is the design — the tool lift and the plan
    // lift after the first action are where more arrives). An earlier same-day change kept the optional-surface MCP tools inside the door; it was
    // reverted: the fix for "the user named a surface tool on turn 1" belongs in the lift, not here.
    return applyToolProfile(tools, anchor);
  }


  /** CORTEX_DEBUG_TOOLS: the tool names the FIRST request of a turn actually carries — after the deferred filter, the anchor and the appended tools. (The
   *  `request tools=` line above is printed before the anchor narrows the list, so on an anchored first request it over-reports what is sent.) stderr only. */
  private debugSentTools(tools: Array<{ name: string }> | undefined): void {
    if (!process.env.CORTEX_DEBUG_TOOLS) return;
    console.error(`[debug-tools] first request SENT tools=${tools?.length ?? 0} names=${(tools ?? []).map((t) => t.name).join(',') || '(none)'} anchorLifted=${this.anchorLifted}`);
  }

  /** Refusal text for a tool the guard blocks. While the turn-1 anchor is armed and the tool WILL be available once it lifts, say so —
   *  2026-11-02: Sonnet's first call was Browse; "not available under the active tool profile (bash-edit). Use the tools offered" read as
   *  "there is no browser", and it did the whole task with curl, never calling Browse after the lift. */
  private profileRefusal(name: string): string {
    const profile = this.effectiveGuardProfile();
    const anchorArmed = !this.anchorLifted && anchorAppliesToProcess(process.env) && !!resolveToolAnchor(process.env, this.cardAnchorProfile);
    if (anchorArmed && isToolAllowedByProfile(name, (n) => toolFactory.getTool(n)?.discoveryTier, resolveToolProfile())) {
      return `Tool '${name}' is available, but not yet: this session opens with ${profile} only (the orient step). Make one Bash call to ` +
        `orient (e.g. pwd && ls), then call ${name} again — the full tool set, including ${name}, is offered from your next turn on.`;
    }
    return `Tool '${name}' is not available under the active tool profile (${profile}). Use the tools offered in this session.`;
  }

  /** The profile the dispatch guard enforces RIGHT NOW: the anchor while
   *  armed (pre-lift calls to hidden tools are refused like any hidden
   *  tool), the session profile after. */
  private effectiveGuardProfile(): ReturnType<typeof resolveToolProfile> {
    if (!this.anchorLifted && anchorAppliesToProcess(process.env)) {
      const anchor = resolveToolAnchor(process.env, this.cardAnchorProfile);
      if (anchor) return anchor;
    }
    return resolveToolProfile();
  }

  // ============================================
  // DEPENDENCIES (Injected via Constructor)
  // ============================================
  // All dependencies now injected - see constructor

  // Session-scoped state (created per session)
  private config: OrchestratorConfig;
  private sessionTimeline?: SessionTimeline;
  private checkpointManager?: CheckpointManager;
  private fileCheckpointManager?: FileCheckpointManager; // Created in createSession() with sessionId
  private mcpAutoInject: boolean = false;
  /** Browse mode:'direct' (2026-11-03): MCP servers connected mid-session for the MAIN model — pinned like CORTEX_MCP_AUTOCONNECT ones. */
  private directPinnedServers = new Set<string>([...(resolveDesktop().using ? ['nexus-desktop'] : []), ...activeOptionalSurfaceServers()]);   // desktop / librarian / ontology surface on → its server is pinned from the start
  /** This turn's tool array, so tools connected mid-turn (Browse direct) are usable before the next user message. */
  private currentTurnTools: CanonicalTool[] | null = null;

  // Phase 2.7: Cache metrics tracking
  private cacheMetricsAccumulator: CacheMetricsAccumulator = new CacheMetricsAccumulator();

  // Sub-Agent System: Manages spawning and tracking of sub-agents as child processes
  private subAgentProcessManager?: SubAgentProcessManager;

  // ============================================
  // CONSTRUCTOR
  // ============================================

  constructor(
    // Phase 1.5 Week 1: Multi-Provider
    private adapterRegistry: AdapterRegistry,
    private gatewayTranslation: GatewayTranslationLayer,
    private modelRegistry: ModularModelRegistry,
    private modelAliasResolver: ModelAliasResolver,

    // Phase 1.5 Week 2: Context & Helpers
    private helperMiddleware: HelperModelMiddleware,
    // @ts-expect-error - Kept for dependency injection pattern, used by helperMiddleware
    private compactionManager: StoredCompactionManager,
    private contextBudgetManager: ContextBudgetManager,

    // Phase 1.5 Week 3: Timeline & History
    private historyStore: JSONLHistoryStore,
    private historicalService: HistoricalContextService,

    // Phase 2.5: Tool Execution
    private executorRegistry: ExecutorRegistry,

    // Phase 2.9: MCP Integration
    private mcpConfigManager: McpConfigManager,
    private mcpRegistry: McpServerRegistry,
    private mcpManager: McpClientManager | undefined,

    // Phase 2: Core Components
    private apiClient: APIClient,
    private systemReminderInjector: SystemReminderInjector,
    // @ts-expect-error - Kept for dependency injection, now used by SystemMessageMiddleware instead
    private systemMessageLoader: SystemMessageLoader,

    // Configuration
    config: OrchestratorConfig,

    // Wave 3: Middleware components (optional for backward compatibility)
    errorClassifier?: ErrorClassificationMiddleware,
    retryMiddleware?: RetryMiddleware,
    permissionsMiddleware?: PermissionsMiddleware,
    systemMessageMiddleware?: SystemMessageMiddleware,
    mentorshipMiddleware?: MentorshipMiddleware,
  ) {
    this.config = {
      autoCompact: true,
      useHelperModels: true,
      enableTimeline: true,
      debug: false,
      storageDir: config.storageDir || '.cortex/sessions',
      ...config
    };

    // Initialize state (will be set properly when session created)
    this.currentSessionId = '';
    this.currentConversationId = '';
    this.currentModelId = config.defaultModelId;
    this.mcpAutoInject = false;

    // Starting approval mode — decided ONCE, in the library (config/approvalSettings.ts, operator 11-14): the user's
    // ~/.cortex/config.json `<surface>.autoApprove` → `autoApprove` → default (terminal → OFF, no terminal → ON). Every surface and
    // both turn routes (sendMessage / streamMessage → handleToolCalls) read this.approvalMode. Floors still refuse when nobody is asked.
    const initialApproval = resolveInitialApprovalMode({ surface: config.surface ?? process.env.CORTEX_SURFACE, projectDir: config.projectPath });
    this.approvalMode = {
      autoApproveActions: initialApproval.autoApproveActions
    };
    this.initialApproval = initialApproval;
    if (initialApproval.ignored) console.warn(`[cortex] ${describeInitialApprovalMode(initialApproval, config.surface)}`);

    // Wave 3: Store middleware components
    this.errorClassifier = errorClassifier;
    this.retryMiddleware = retryMiddleware;
    this.permissionsMiddleware = permissionsMiddleware;
    this.systemMessageMiddleware = systemMessageMiddleware;
    this.mentorshipMiddleware = mentorshipMiddleware;

    this.hooks = new SessionHooks({
      disabled: config.hooks === false,
      projectDir: () => this.config.projectPath || this.config.workingDirectory || process.cwd(),
      transcriptPath: (id) => { try { return this.historyStore.getSessionPath(id); } catch { return undefined; } },
      debug: !!this.config.debug,
    });

    // Recall index warm (CORTEX_RECALL=true only; skipped in sub-agents): build the sgrep indexes in the background NOW so the first prompt finds them ready.
    // Fire-and-forget — not awaited, cannot throw into the session. Every surface (TUI, one-shot, server) constructs the orchestrator before its first prompt.
    if (process.env.CORTEX_RECALL === 'true') void warmRecall({ projectDir: config.projectPath, onCommitsBuild: (r) => this.recordCommitsBuild(r) });

    // Wire SearchToolsTool provider for deferred tool discovery.
    // The closure captures `this` so it resolves the active model's naming
    // convention at call-time — names in SearchTools results match the tools
    // array the model sees (e.g. snake_case for XAI, PascalCase for Anthropic).
    // 🔴 UNCONDITIONAL (was gated on config.enableDeferredToolLoading): the tool
    // SURFACE decides deferred per-turn via the three-source resolveDeferredLoading
    // (env/card/settings-default → effectiveDeferredLoading) while this gate
    // read only the LEGACY config flag — two sources of truth. Whenever the config
    // flag was unset but deferred resolved ON (its default), SearchTools was OFFERED
    // to the model with an UNWIRED executor: every call returned "Tool provider not
    // configured" (TB2.1 bench: 29/30 calls dead across 16 tasks, def-a1d888ee2d).
    // Wiring costs nothing when SearchTools is never called — there is no reason to
    // gate it, and an offered-but-dead tool must be structurally impossible.
    {
      const searchExecutor = this.executorRegistry.getExecutor('SearchTools') as Record<string, any> | undefined;
      if (searchExecutor && typeof searchExecutor.setToolProvider === 'function') {
        const namingHandler = new ToolNamingHandler();
        searchExecutor.setToolProvider(() => {
          const currentModel = this.modelRegistry?.getModel(this.currentModelId);
          const convention = currentModel?.tools?.namingConvention || 'PascalCase';
          // Apply the SAME EndTurn gate as the eager tool list (see sendMessage:
          // factoryTools). Without this filter the deferred-discovery catalog
          // re-exposed EndTurn even when CORTEX_ENDTURN_GATE was off, luring the
          // model into calling a tool that the rest of the pipeline treats as
          // disabled (no Stage-2/3 grounding wired) — wasted turns.
          const endTurnGateOn = process.env.CORTEX_ENDTURN_GATE === 'true';
          // MCP-management tools (InitMcpConfig, EnableMcpServer, …) and context
          // tools (InitCortexContext) are gathered SEPARATELY in the turn flow, so
          // they are NOT in toolFactory.getAllTools(). Without adding them here the
          // model can never discover them via SearchTools — it searches "mcp_init",
          // finds nothing, and hand-writes the wrong config file. Include them so
          // deferred setup tools are actually findable.
          const extras = [...this.getMcpManagementTools(), ...this.getContextManagementTools()];
          // 2026-11-13 (operator: "it does not have a browse tool even when it searches for it"): the CONNECTED MCP servers' tools were never
          // in this catalog, although getMcpToolsAsCanonical's contract is that non-essential ones are "deferred and discoverable via
          // SearchTools" — a model that searched "browse" got only web_search/WebFetch and fell back to curl with nexus-browser connected.
          // Same set the request path injects; names stay server-qualified (nexus-browser__browse), never re-cased.
          const mcpCatalog = this.getInjectedMcpTools();
          const seen = new Set<string>();
          const catalogVision = (this.getModel(this.currentModelId ?? '') as { vision?: boolean } | undefined)?.vision === true;
          // The catalog obeys the agent's allowlist too: a restricted delegate must not DISCOVER tools it may not use (2026-11-03).
          return [...this.applyBaseToolAllowlist(toolFactory.getAllTools()), ...extras]
            .filter((t) => endTurnGateOn || t.name !== 'EndTurn')
            .filter((t) => catalogVision || !!resolveVisionHelperModel(process.env) || t.name !== 'ReadImage')
            .filter((t) => (seen.has(t.name) ? false : (seen.add(t.name), true)))
            .map((t) => ({
              name: namingHandler.convertName(t.name, convention),
              description: t.description,
              category: (t as any).category,
              schema: (t as any).schema,
            }))
            .concat(mcpCatalog
              .filter((t) => (seen.has(t.name) ? false : (seen.add(t.name), true)))
              .map((t) => ({ name: t.name, description: t.description, category: `mcp:${(t.metadata as { serverName?: string } | undefined)?.serverName ?? 'server'}`, schema: t.schema })));
        });
      }
    }

    // Wire WebFetch's provider-agnostic fallback summarizer (same injection
    // pattern as SearchTools above, and unconditional for the same reason).
    // Without this, keyless-Google deployments could only dump raw page content;
    // with it, the fetched content is processed by the SAME helper layer as
    // every other auxiliary task (deepseek/gemma/…, thinking-off, cheap).
    {
      const webFetchExecutor = this.executorRegistry.getExecutor('WebFetch') as Record<string, any> | undefined;
      if (webFetchExecutor && typeof webFetchExecutor.setHelperSummarizer === 'function') {
        webFetchExecutor.setHelperSummarizer((content: string, prompt: string, url: string) =>
          this.helperMiddleware.summarizeWebContent({
            content,
            prompt,
            url,
            helperModelId: this.config.reactiveMentorship?.helperModelId,
          }),
        );
      }
    }

    if (this.config.debug) {
      console.log(`[Orchestrator] Dependency injection pattern - all components injected`);
      console.log(`[Orchestrator] ExecutorRegistry: ${this.executorRegistry.getExecutorCount()} executors`);
      console.log(`[Orchestrator] MCP enabled: ${mcpManager !== null}`);
      if (this.config.enableDeferredToolLoading) { // constructor debug log
        console.log(`[Orchestrator] Deferred tool loading: ENABLED`);
      }
    }
  }

  // ============================================
  // PUBLIC API - CONVERSATION (MVP)
  // ============================================

  /**
   * Send a message and get a response
   *
   * Phase 2.1: [OK] Real API calls via GatewayTranslationLayer
   * Phase 2.2.1: [OK] Timeline tracking and history storage
   * TODO Phase 2.2.3: Helper middleware fallback
   * TODO Phase 2.2.4: Compaction integration
   */
  async sendMessage(
    content: string | any[],
    options: SendMessageOptions = {}
  ): Promise<OrchestratorResponse> {
    if (!this.sessionTimeline) {
      throw new Error('Session not initialized. Call createSession() first.');
    }
    // Lifecycle hooks: deferred SessionStart, then UserPromptSubmit (exit 2 = the prompt never reaches the model). No config = no-op.
    const promptBlock = await this.runTurnStartHooks(content);
    if (promptBlock !== null) return this.hookBlockedResponse(promptBlock);
    this.applyOutputCap(options); // HB-OUTPUT-CAP (dark)

    // Item 10: full-mass pre-assembly boundary — doctrine curation completes
    // BEFORE the turn-0 prompt is built (under defer this no-ops here and the
    // lift boundary awaits instead; one-shot flag makes both calls safe).
    if ((process.env.CORTEX_PROMPT_MASS ?? '').trim().toLowerCase() !== 'defer') {
      await this.ensureDoctrineFresh('session-start');
    }

    // Graduation-signal capture (Decision Capture Layer §5): the previous turn's
    // next-action prediction is scored against THIS user message and recorded to
    // .cortex/training/turn-predictions.jsonl. Best-effort; never affects the turn.
    if (this.pendingTurnPrediction && this.pendingTurnPrediction.sessionId === this.currentSessionId) {
      try {
        const { scoreAndRecordTurnPrediction, flattenUserContent } = await import('../training/TurnPredictionStore.js');
        const recRoot = process.env.PROJECT_ROOT || this.config.projectPath || this.config.workingDirectory || process.cwd();
        scoreAndRecordTurnPrediction(recRoot, this.pendingTurnPrediction, flattenUserContent(content), Date.now(), options.prefillProvenance ?? 'none');
      } catch { /* recording must never affect the turn */ }
    }
    this.pendingTurnPrediction = null;

    // Responses API chain: preserve lastResponseId + checkpoint across user turns.
    // Now that input slicing is implemented (send only items added after
    // messageCountAtLastResponse when previous_response_id is set), we CAN chain
    // across user turns safely — the server gets: previous_response_id=R_last +
    // input=[new user message only]. This is exactly the pattern XAI docs show:
    //
    //     second_response = client.responses.create(
    //         previous_response_id=response.id,
    //         input=[{"role": "user", "content": "What is the meaning of 42?"}],
    //     )
    //
    // Prior regression (full history + chain id → empty output) was caused by
    // sending duplicate content. Input slicing fixes that root cause.
    //
    // We still reset if the model changes mid-session (different response-family
    // compatibility), or on explicit new-session creation. Both are handled elsewhere.

    // Phase 2 Mentorship: Check for periodic review BEFORE processing message
    if (this.shouldTriggerPeriodicReview()) {
      await this.handlePeriodicReview();
    }

    // Reactive Mentorship: Check for keyword triggers
    const mentorshipKeyword = this.detectMentorshipKeyword(content);
    if (mentorshipKeyword) {
      if (this.config.debug) {
        console.log(`[Orchestrator Mentorship] Detected keyword: ${mentorshipKeyword}`);
      }

      // Remove keyword from content
      content = this.removeKeyword(content, mentorshipKeyword);

      // Generate mentorship guidance
      try {
        const guidance = await this.helperMiddleware.generateKeywordGuidance({
          keyword: mentorshipKeyword,
          recentHistory: this.messageHistory,
          helperModelId: this.config.reactiveMentorship?.helperModelId
        });

        // Inject thinking block
        await this.injectThinkingBlock(guidance, 'keyword');

        if (this.config.debug) console.log(`[Orchestrator Mentorship] Keyword guidance injected`);
      } catch (error: any) {
        console.error(`[Orchestrator Mentorship] Failed to generate keyword guidance:`, error.message);
      }
    }

    // Phase 2 Mentorship: Provide interleaved thinking for non-reasoning models
    const userContent = typeof content === 'string' ? content : JSON.stringify(content);
    if (workRecallEnabled(process.env)) { try { this.workRecallState ??= new WorkRecallState(); setWorkRecallPrompt(this.workRecallState, flattenPromptText(content)); } catch { /* advisory */ } }
    if (this.shouldUseInterleavedThinking() && !mentorshipKeyword) {
      // Only if not already triggered by keyword
      await this.handleInterleavedThinking(userContent);
    }

    // Phase 2 Mentorship: Active Discovery guidance (works for ALL models)
    if (this.config.reactiveMentorship?.activeDiscovery && this.helperMiddleware) {
      const filesRead = this.extractFilesReadFromHistory(this.messageHistory);
      try {
        const guidance = await this.helperMiddleware.generateActiveDiscoveryGuidance({
          userMessage: userContent,
          recentHistory: this.messageHistory,
          filesRead,
          helperModelId: this.config.reactiveMentorship?.helperModelId
        });

        await this.injectThinkingBlock(guidance, 'active_discovery');
      } catch {
        // Active Discovery guidance is best-effort — failures are non-critical
      }
    }

    // Track turn timing for router auto-recording
    const turnStartMs = Date.now();

    // 1. Determine model to use (with optional router)
    let modelId = options.modelId || this.currentModelId;

    if (this.config.modelRouter?.enabled && modelId === 'auto') {
      const matrix = this.getRouterMatrix();
      const classification = classifyTask(userContent);
      const recommended = matrix.recommend(classification.taskType);
      if (this.config.debug) {
        console.log(`[ModelRouter] Task classified as ${classification.taskType} (confidence: ${classification.confidence}), routing to ${recommended}`);
      }
      modelId = recommended;
    }
    this.turnModelId = modelId ?? null;   // the model THIS turn runs (a sub-agent 'inherit' follows it — see turnModelId)

    const model = this.getModel(modelId);

    // Phase 1 & Phase 2: Get tools (used for both injection context and API request)
    const endTurnGateOn = (process.env.CORTEX_ENDTURN_GATE) === 'true';
    // Vision gate (item 7): ReadImage is offered ONLY to probe-verified vision
    // cards — a text-only model must never see or reach the image path.
    const visionOn = (model as { vision?: boolean } | undefined)?.vision === true;
    const frameCfg = resolveFrameConfig(process.env); // R179: the terminus frame exposes FrameAction (+ EndTurn) and nothing else
    const factoryTools = this.applyBaseToolAllowlist(
      toolFactory.getAllTools()
        .filter(t => frameCfg.frame === 'terminus' ? (t.name === FRAME_TOOL_NAME || t.name === 'EndTurn') : t.name !== FRAME_TOOL_NAME)
        .filter(t => endTurnGateOn || t.name !== 'EndTurn')
        .filter(t => visionOn || !!resolveVisionHelperModel(process.env) || t.name !== 'ReadImage'),
    );
    // Tool-profile: MCP/management/context tools bypass ToolFactory, so the
    // bash-only arm must suppress them here or the surface leaks (lean keeps
    // them — they are part of the "guided" surface under test).
    const bashOnlyProfile = isNarrowProfile();
    const mcpTools = !bashOnlyProfile && frameCfg.frame !== 'terminus' ? this.getInjectedMcpTools() : [];
    const mcpManagementTools = (bashOnlyProfile || frameCfg.frame === 'terminus') ? [] : this.getMcpManagementTools();
    const contextManagementTools = (bashOnlyProfile || frameCfg.frame === 'terminus') ? [] : this.getContextManagementTools();

    // Per-model deferred-loading resolved ONCE per turn (card > env > settings), so every per-request
    // deferred gate below flips together — this is what makes the pro card's deferredToolLoading:false
    // toggle (or a global env) coherent instead of split-brain. Constructor SearchTools wiring keeps
    // this.config (base capability, pre-turn).
    this.effectiveDeferredLoading = resolveDeferredLoading(process.env, model?.deferredToolLoading, this.config.enableDeferredToolLoading);
    // Include all default tools by default, or custom tools if provided
    // A′ proposal-2: strip AskUserQuestion in non-interactive sessions (gated) at the source.
    const allToolsOffered = this.stripHeadlessOnlyTools(options.tools !== undefined
      ? [...factoryTools, ...mcpTools, ...mcpManagementTools, ...contextManagementTools, ...options.tools]
      : [...factoryTools, ...mcpTools, ...mcpManagementTools, ...contextManagementTools], model);
    const allTools = options.noTools ? allToolsOffered.slice(0, 0)   // noTools: a text-only request (see SendMessageOptions.noTools)
      : this.closedTools ? this.closedToolList(model, options.tools) : allToolsOffered;
    if (this.closedTools) this.effectiveDeferredLoading = false;   // every listed tool is sent; nothing is left to discover
    this.currentTurnTools = allTools;   // Browse direct appends the browser tools here mid-turn
    // Phase 2.3: Inject server-side tools when enabled and model supports them
    // R20: provider-aware — XAI gets web/x/code; OpenAI gets web/code/file/image
    // (Responses API hosted tools); other providers stay client-only.
    if (!options.noTools && !this.closedTools && isServerSideToolsEnabled() && modelSupportsServerSideTools(model)) {
      let serverTools: ReturnType<typeof toCanonicalTool>[] = [];
      if (model.provider === 'xai') {
        serverTools = [
          toCanonicalTool(XAIServerSideTools.webSearch()),
          toCanonicalTool(XAIServerSideTools.xSearch()),
          toCanonicalTool(XAIServerSideTools.codeExecution()),
        ];
      } else if (model.provider === 'openai') {
        // R20b: only auto-inject hosted tools that work without per-request user
        // config. file_search needs vector_store_ids (unknown at injection time);
        // omit from defaults — user can request it explicitly via options.tools.
        // code_interpreter gets `container: { type: 'auto' }` injected by ResponsesAPIAdapter.
        serverTools = [
          toCanonicalTool(OpenAIServerSideTools.webSearch()),
          toCanonicalTool(OpenAIServerSideTools.codeInterpreter()),
          toCanonicalTool(OpenAIServerSideTools.imageGeneration()),
        ];
      }
      // ENABLE_WEBTOOLS=false also suppresses the provider-native search tools
      // (web_search / x_search); code/image hosted tools are unaffected.
      serverTools = serverTools.filter((t) => !webToolBlocked(t.name));
      if (serverTools.length > 0) {
        allTools.push(...serverTools);
        if (this.config.debug) {
          console.log(`[Orchestrator Phase 2.3] Injected ${serverTools.length} ${model.provider} server-side tools: ${serverTools.map(t => t.name).join(', ')}`);
        }
      }
    }

    const hasTools = allTools !== undefined && allTools.length > 0;

    // Compute actual tool token count for accurate context budgeting.
    // Tool definitions are NOT in messageHistory — they go separately to the API.
    // Estimate: serialize tool schemas to JSON, count chars / 4.
    this.currentToolTokens = hasTools
      ? Math.ceil(JSON.stringify(allTools).length / 4)
      : 0;

    // Phase 2: System message injection (BEFORE creating user message)
    // Delegate to SystemMessageMiddleware for injection
    let injectedContent: string | any[];
    // Closed list: none of the harness's own system messages, reminders or project files go out (they speak of tools that are not there).
    if (this.systemMessageMiddleware && !this.closedTools) {
      const middlewareContext: MiddlewareContext = {
        sessionId: this.currentSessionId,
        conversationId: this.currentConversationId,
        turnNumber: this.turnNumber,
        // Use the RESOLVED model for this request, not the session default —
        // {{modelId}} in the system prompt must reflect the model actually
        // serving the turn (e.g. a per-request model override).
        modelId: model.id,
        config: this.config
      };

      const split = await this.systemMessageMiddleware.injectWithSystemSplit(
        content,
        model,
        hasTools,
        middlewareContext
      );
      injectedContent = split.userContent;
      this.currentStaticSystemPrompt = pinStaticSystemPrompt(
        this.staticSystemPromptByConversation,
        this.currentConversationId,
        resolveFrameConfig(process.env).frame === 'terminus' ? `${split.systemPrompt}\n\n${FRAME_CONTRACT}` : split.systemPrompt // R179: turn-0 contract (the pin freezes it)
      );

      if (this.config.debug) {
        console.log('[Orchestrator] System messages injected via middleware (system split for cache stability)');
      }
    } else {
      // Fallback: no injection if middleware not available
      injectedContent = content;
      this.currentStaticSystemPrompt = this.closedTools ? this.closedSystemPrompt() : undefined;
    }

    // R42: MCP tool announcement — give the model a readable summary of connected
    // MCP servers and their tools, so it understands the landscape beyond the raw
    // tools array. Only inject on the first turn (turnNumber === 0) to avoid
    // repeating the announcement every turn.
    {   // shared by the streaming and non-streaming paths: orchestrator/mcpAnnouncement.ts (it also announces the optional library / data servers once on a RESUMED session)
      const ann = buildMcpAnnouncement(options.noTools || this.closedTools ? [] : mcpTools, { firstTurn: this.turnNumber === 0, optionalAnnounced: this.optionalSurfaceAnnounced });
      if (ann.text && Array.isArray(injectedContent)) {
        (injectedContent as any[]).unshift({ type: 'text', text: ann.text });
        if (ann.optional) this.optionalSurfaceAnnounced = true;
      }
    }

    // R42: Slash command announcement — list available commands so the model can
    // suggest them to users when relevant. First turn only. Gated by CORTEX_SLASH_COMMAND_HINT
    // (default on; set false to drop it — e.g. headless/bench, where there is no user to suggest to).
    if (this.turnNumber === 0 && !options.noTools && !this.closedTools && process.env.CORTEX_SLASH_COMMAND_HINT !== 'false') {
      const commands = slashCommandRegistry.getAllCommands().filter((c) => !c.hiddenFromModel);
      if (commands.length > 0) {
        const categoryGroups = new Map<string, string[]>();
        for (const cmd of commands) {
          if (!categoryGroups.has(cmd.category)) categoryGroups.set(cmd.category, []);
          const alias = cmd.altName ? ` (/${cmd.altName})` : '';
          categoryGroups.get(cmd.category)!.push(`/${cmd.name}${alias} — ${cmd.description}`);
        }
        const cmdLines: string[] = ['# Available Slash Commands\n'];
        for (const [category, cmds] of categoryGroups) {
          cmdLines.push(`## ${category}\n${cmds.join('\n')}`);
        }
        const cmdAnnouncement = `<harness-note source="automated-harness" from-user="false">\n${cmdLines.join('\n')}\n</harness-note>`;
        if (Array.isArray(injectedContent)) {
          (injectedContent as any[]).unshift({ type: 'text', text: cmdAnnouncement });
        }
      }
    }

    // Deferred tool loading: categorized announcement with descriptions so
    // the model can match user intent to tool names without needing full schemas.
    if (this.effectiveDeferredLoading && !options.noTools && Array.isArray(injectedContent)) {
      const convention = model.tools?.namingConvention || 'PascalCase';
      const announcement = this.buildDeferredToolAnnouncement(convention);
      if (announcement) {
        (injectedContent as any[]).unshift({ type: 'text', text: announcement });
      }
    }

    // Repository state (git + cross-agent staleness) — every turn. (noTools: a text-only call carries none of this harness context.)
    if (!options.noTools && !this.closedTools) {
      this.injectRepoStateNote(injectedContent);
      this.injectAutoResearchCapability(injectedContent);
    }

    // 2. Create user message for history (use ORIGINAL content, not injected)
    // System-reminder tags are ephemeral and should NOT be saved to persistent storage
    const userMessageId = uuidv4();
    const userMessage: Message = {
      ...this.own(content),
      uuid: userMessageId,
      timestamp: new Date().toISOString(),
      type: 'user',
      message: {
        role: 'user',
        content: content // Use ORIGINAL content WITHOUT system-reminder injection
      },
      timeline: {
        sessionId: this.currentSessionId,
        conversationId: this.currentConversationId,
        turnNumber: this.turnNumber
      },
      model: {
        id: model.id,
        provider: model.provider,
        apiPattern: model.api.pattern
      }
    };

    // 3. Record in timeline
    this.sessionTimeline.recordMessage(userMessageId, 'user');

    // 4. Add to history (ORIGINAL content)
    this.messageHistory.push(userMessage);

    // 5. Save to persistent storage (ORIGINAL content without system-reminder tags)
    await this.historyStore.appendMessage(this.currentSessionId, userMessage);

    // 5a. Auto-generate session title on first turn (fire-and-forget)
    if (this.turnNumber === 0 && this.helperMiddleware && !options.noTools) {
      this.pendingWrites.track(this.generateAndSaveSessionTitle(userContent)).catch(() => {});
    }

    // 6. Proactive context management - ensure history fits before sending
    await this.ensureHistoryFitsModel(model);
    injectedContent = this.deliverHookContext(injectedContent, userMessage.uuid); // lifecycle hooks: SessionStart / UserPromptSubmit / Stop / compaction context

    // 7. Convert history to canonical messages for API
    // For the API call, we need to use the injected content (with system-reminder tags)
    // But we already saved the original content to persistent storage
    // So we create a temporary message with injected content for the API only
    const messageHistoryForApi = [...this.messageHistory];
    // Replace the last message (user message we just added) with injected version
    const userMessageForApi: Message = {
      ...userMessage,
      message: {
        role: 'user',
        content: injectedContent // Use injected content for API
      }
    };
    messageHistoryForApi[messageHistoryForApi.length - 1] = userMessageForApi;
    this.rememberInjectedContent(userMessage.uuid, injectedContent); // R223 (CORTEX_PERSIST_INJECTED; off = no-op): later requests send the same bytes

    // canonicalHistory will be re-computed after effectiveModel is determined
    // (see input-slicing for cross-turn chain below).
    // Debug logging for tools (already gathered above)
    if (this.config.debug && hasTools) {
      const mcpCount = mcpTools.length;
      const mgmtCount = mcpManagementTools.length;
      const totalCount = allTools!.length;

      console.log(`[Orchestrator Phase 2] Tool context: ${totalCount} tools total`);
      if (mcpCount > 0) {
        if (process.env.DEBUG === 'true') console.log(`[Orchestrator Phase 2.5] Including ${mcpCount} MCP tools (from MCP_CONFIG.md)`);
      }
      if (mgmtCount > 0) {
        console.log(`[Orchestrator Phase 2.6] Including ${mgmtCount} MCP management tools`);
      }
    }

    // Phase 2.4: Server-Side Tool Detection
    // Determine if we should use server-side tools and which endpoint to use
    let serverSideDetection: ServerSideToolDetectionResult | null = null;
    let effectiveModel = model; // Model config to use (may be modified for endpoint switching)

    if (allTools && allTools.length > 0) {
      serverSideDetection = shouldUseServerSideTools(model, allTools);

      if (serverSideDetection.useServerSideTools) {
        // Create modified model config with Responses API endpoint AND adapter
        effectiveModel = {
          ...model,
          api: {
            ...model.api,
            pattern: serverSideDetection.apiPattern,
            endpoint: serverSideDetection.endpoint
          },
          tools: {
            ...model.tools,
            adapter: 'ResponsesAPIAdapter' // Switch to Responses API adapter for server-side tools
          }
        };

        if (this.config.debug) {
          console.log('[Orchestrator] Server-side tools detected:', {
            reason: serverSideDetection.reason,
            endpoint: serverSideDetection.endpoint,
            toolCount: serverSideDetection.tools.length
          });
        }
      }
    }

    // Now that effectiveModel is determined, build canonicalHistory.
    // Input-slicing for cross-turn Responses API chain: when lastResponseId carries
    // over from a prior user turn AND effectiveModel uses Responses API, send only
    // items added since the last checkpoint.
    const initialCanSliceInput =
      this.chainUsableFor(effectiveModel) &&
      effectiveModel.api.pattern === 'responses' &&
      this.messageCountAtLastResponse > 0 &&
      this.messageCountAtLastResponse < messageHistoryForApi.length;
    const initialHistoryForApi = initialCanSliceInput
      ? messageHistoryForApi.slice(this.messageCountAtLastResponse)
      : messageHistoryForApi;
    const canonicalHistory = this.convertToCanonicalMessages(initialHistoryForApi);

    if (initialCanSliceInput && this.config.debug) {
      console.log(`[Orchestrator] Input-sliced initial request for cross-turn chain: sent ${initialHistoryForApi.length}/${messageHistoryForApi.length} messages`);
    }

    // 7. Prepare request via GatewayTranslationLayer
    // Use filtered tools from detection (server-side only or client-side only)
    let toolsToUse = serverSideDetection ? serverSideDetection.tools : allTools;

    // Check if PTC should be used for this request
    const isPTCEnabled = this.config.enablePTC && !this.closedTools && effectiveModel.supportsPTC && effectiveModel.provider === 'anthropic';

    // Deferred loading: filter tools for non-PTC paths (essential + recently-used only)
    if (!isPTCEnabled && this.effectiveDeferredLoading && toolsToUse && toolsToUse.length > 0) {
      toolsToUse = this.toolFilter.getFilteredTools(toolsToUse, { appendOnly: resolveAppendOnlyTools() });
      if (process.env.CORTEX_DEBUG_TOOLS) console.error(`[debug-tools] request tools=${toolsToUse.length} mcp=${toolsToUse.filter((t: any) => String(t.name).includes('__')).map((t: any) => t.name).join(',') || '(none)'} pinned=${[...this.directPinnedServers].join(',') || '(none)'}`);
    }
    // First-turn anchoring narrows further while armed (no-op once lifted).
    // Card-level home door: capture the active card's anchorProfile (env
    // CORTEX_TOOL_ANCHOR overrides inside the resolver; env 'none' disables).
    this.cardAnchorProfile = (effectiveModel as { anchorProfile?: string }).anchorProfile ?? null;
    this.cardFrameProfile = (effectiveModel as { frameProfile?: string }).frameProfile ?? null;
    // Thread the CARD's anchor to the executors (per-orchestrator config, by
    // reference) so framing-aware executor behavior (ShellTool steering
    // default) is model-card/registry-scoped, not process-global env.
    this.executorRegistry.updateConfig({ activeAnchorProfile: this.cardAnchorProfile, allowCommandSubstitution: this.approvalMode.autoApproveActions, headless: this.approvalMode.autoApproveActions });
    if (toolsToUse && toolsToUse.length > 0) {
      toolsToUse = this.applyAnchorIfArmed(toolsToUse);
    }
    // R179 engagement evidence: in the terminal frame the offered surface must be FrameAction (+EndTurn) — log it so a silent narrowing is visible.
    if (frameCfg.frame === 'terminus') console.log(`[Frame] tools offered (${toolsToUse?.length ?? 0}): ${(toolsToUse ?? []).map((t) => t.name).join(', ')}`);

    // StructuredOutput (grok-build port): when the caller requested
    // schema-constrained output, inject the request-scoped synthetic tool.
    // Appended AFTER server-side detection and the deferred filter so it can
    // neither trigger endpoint switching nor be stripped; `toolsToUse` is the
    // variable every request of this turn (initial, retries, EndTurn-gate,
    // continuations) is prepared from, so one append covers the whole loop —
    // except the deferred re-filter inside the loop, which re-appends.
    const structuredOutputState: StructuredOutputTurnState | undefined = options.jsonSchema
      ? createStructuredOutputTurnState(options.jsonSchema)
      : undefined;
    if (structuredOutputState) {
      toolsToUse = ensureStructuredOutputTool(toolsToUse, structuredOutputState);
    }

    // AskForAdvice (MENTORSHIP_ASK_FOR_ADVICE_SPEC §12): append the mentor tool AFTER
    // the deferred filter + anchor (standard-tier tools are otherwise stripped), so a
    // thrashing model can call it without a SearchTools round-trip. Session-stable (gated
    // on mentorship-active, off by default), so the tool-prefix cache is not toggled mid-run.
    toolsToUse = this.ensureAskForAdviceTool(toolsToUse);
    if (options.noTools) toolsToUse = toolsToUse.slice(0, 0);   // noTools: nothing is offered, whatever a lever appended above
    this.debugSentTools(toolsToUse);

    // Reset sequential call counter at start of each user turn
    this.mentorshipMiddleware?.resetSequentialCalls(this.currentSessionId);

    // §13-B2: force AskForAdvice this turn on high-confidence thrash (mentor-force armed).
    const forcedMentorChoice = await this.resolveForcedMentorChoice(toolsToUse, 0); // initial request: 0 tool calls yet
    const initialPrepOpts = {
      temperature: options.parameters?.temperature,
      maxTokens: options.parameters?.maxTokens,
      topP: options.parameters?.topP,
      reasoningEffort: this.nextRampEffort(true) ?? options.parameters?.reasoningEffort ?? firstRequestActionEffort(), // HB-EFFORT-RAMP (dark) > request param > CORTEX_ACTION_EFFORT on request 0 (CORTEX_ACTION_EFFORT_FIRST, dark)
      stream: options.streaming,
      staticSystemPrompt: this.currentStaticSystemPrompt, // R28
      conversationId: this.currentConversationId, // R28b
      toolChoice: forcedMentorChoice // §13-B2 forced mentor tool_choice
    };
    const preparedRequest = this.gatewayTranslation.prepareRequest(
      canonicalHistory,
      toolsToUse,
      effectiveModel,
      initialPrepOpts
    );
    // R228 fallback (dark): the unchained full-history twin of preparedRequest, built only if the held response is gone.
    const rebuildInitialFull = (): PreparedRequest => {
      const r = this.gatewayTranslation.prepareRequest(this.convertToCanonicalMessages(messageHistoryForApi), toolsToUse, effectiveModel, initialPrepOpts);
      r.conversationId = this.currentSessionId;
      if (isPTCEnabled && toolsToUse && toolsToUse.length > 0) {
        r.tools = this.gatewayTranslation.prepareToolsWithPTC(toolsToUse, effectiveModel);
        (r.parameters as any).enablePTC = true;
      }
      return r;
    };

    // Stateful Responses API: chain from prior response when available
    // (works across user turns — lastResponseId is preserved between messages).
    // Only affects 'responses' api.pattern; other providers ignore this field.
    // R20a: only forward when the prior response was produced by the SAME
    // provider — XAI UUIDs and OpenAI resp_* ids are mutually incompatible.
    if (
      this.lastResponseId &&
      effectiveModel.api.pattern === 'responses' &&
      this.lastResponseIdProvider === effectiveModel.provider
    ) {
      preparedRequest.previousResponseId = this.lastResponseId;
    }

    // Cache-routing: session id as conversation id (XAI uses for sticky-routing).
    // Applied to all providers — ignored by those that don't use it.
    preparedRequest.conversationId = this.currentSessionId;

    // PTC: Override tools with defer_loading + PTC system tools
    if (isPTCEnabled && toolsToUse && toolsToUse.length > 0) {
      preparedRequest.tools = this.gatewayTranslation.prepareToolsWithPTC(toolsToUse, effectiveModel);
      (preparedRequest.parameters as any).enablePTC = true;
    }

    if (this.config.debug) {
      console.log('[Orchestrator] Sending to provider:', effectiveModel.provider);
      console.log('[Orchestrator] Model:', effectiveModel.id);
      console.log('[Orchestrator] API Pattern:', effectiveModel.api.pattern);
      console.log('[Orchestrator] Endpoint:', effectiveModel.api.endpoint);
      console.log('[Orchestrator] Messages:', preparedRequest.messages.length);
      if (process.env.DEBUG === 'true') console.log('[Orchestrator] Tools:', toolsToUse ? toolsToUse.length : 0);
      console.log('[Orchestrator] Has previousResponseId:', !!preparedRequest.previousResponseId);
    }

    // 8. Send request to provider via API client (with error handling and retry logic)
    let apiResponse;
    let usedHelperModel = false;
    let helperModelMetadata: any = undefined;

    try {
      // Use effectiveModel (which may have modified endpoint/pattern for server-side tools)
      // Wrap API call with retry middleware for automatic retry on transient errors
      if (this.retryMiddleware) {
        let retryResult: any;
        apiResponse = await this.sendWithChainFallback(preparedRequest, async (r) => {
          retryResult = await this.retryMiddleware!.executeWithRetry(
            () => this.apiClient.sendRequest(r, effectiveModel),
            'primary_api_call',
            this.retryHook()
          );
          return retryResult.result;
        }, rebuildInitialFull, 'primary_api_call'); // R228 fallback (dark; off = one send)

        // Log retry information if retries occurred
        if (this.config.debug && retryResult.attemptCount > 1) {
          console.log(`[Orchestrator] API call succeeded after ${retryResult.attemptCount} attempts`);
          console.log(`[Orchestrator] Total retry time: ${retryResult.totalDelayMs}ms`);
        }
      } else {
        // Fallback: direct call if middleware not available
        apiResponse = await this.sendWithChainFallback(preparedRequest, (r) => this.apiClient.sendRequest(r, effectiveModel), rebuildInitialFull, 'primary_api_call'); // R228 fallback (dark)
      }
    } catch (error: any) {
      // Phase 2.2.3: Context rejection handling with helper middleware
      if (ErrorDetector.isContextLimitError(error, model.provider)) {
        if (this.config.useHelperModels) {
          if (this.config.debug) console.log(`[Orchestrator] Context limit exceeded for ${model.id}, activating helper middleware...`);

          // Construct context limit error for middleware
          const contextError = {
            type: 'context_limit' as const,
            provider: model.provider,
            modelId: model.id,
            message: error.message,
            name: error.name || 'ContextLimitError',
            stack: error.stack
          };

          // Prepare request for helper middleware (convert back to generic format)
          const helperRequest = {
            messages: preparedRequest.messages,
            tools: preparedRequest.tools,
            parameters: preparedRequest.parameters
          };

          try {
            // Call helper middleware to compact and retry
            const helperResponse = await this.helperMiddleware.handleContextRejection(
              helperRequest,
              contextError,
              model
            );

            // Mark that we used helper model
            usedHelperModel = true;
            helperModelMetadata = {
              helperModelUsed: true,
              compactionTriggered: true,
              helperModelCost: helperResponse.metadata?.cost || 0,
              tokensSaved: helperResponse.metadata?.tokensSaved || 0,
              helperModelId: helperResponse.metadata?.helperModelId
            };

            // Phase 2.2.4: Record compaction event in timeline
            if (this.sessionTimeline && helperResponse.metadata?.compactionId) {
              const startTurn = Math.max(0, this.turnNumber - 10); // Estimate compaction range
              const endTurn = this.turnNumber;
              const messageCount = helperResponse.metadata.messageCount || this.messageHistory.length;

              this.sessionTimeline.recordCompaction(
                helperResponse.metadata.compactionId,
                startTurn,
                endTurn,
                messageCount,
                helperResponse.metadata.originalTokens || 0,
                helperResponse.metadata.compressedTokens || 0,
                'helper-fallback',
                helperResponse.metadata.helperModelId
              );
            }

            // Convert helper response to API response format
            apiResponse = {
              data: helperResponse,
              status: 200,
              headers: {},
              model: model.id
            };

            if (this.config.debug) console.log(`[Orchestrator] Helper middleware succeeded, response ready`);
          } catch (helperError: any) {
            console.error(`[Orchestrator] Helper middleware failed:`, helperError);
            throw new Error(
              `Context limit exceeded for ${model.id} and helper model fallback failed. ` +
              `Original error: ${error.message}. ` +
              `Helper error: ${helperError.message}`
            );
          }
        } else {
          throw new Error(
            `Context limit exceeded for ${model.id}. ` +
            `Helper models are disabled. Enable with useHelperModels: true. ` +
            `Original error: ${error.message}`
          );
        }
      } else {
        // Not a context limit error, rethrow
        throw error;
      }
    }

    // 9. Convert response back to canonical format
    let convertedResponse = this.gatewayTranslation.convertResponse(
      apiResponse.data,
      effectiveModel,  // Use effectiveModel (may have switched to Responses API)
      {
        sessionId: this.currentSessionId,
        conversationId: this.currentConversationId,
        turnNumber: this.turnNumber + 1
      }
    );

    // Non-streaming tail-repetition doom-loop guard (grok-build port) — OPT-IN,
    // default OFF. The streaming path aborts mid-stream; on a single response
    // we detect a repeating thinking tail POST-HOC and resample ONCE (a fresh
    // sample at temp>0 escapes the attractor). Same flag + detector as the
    // streaming guard, bounded to one extra call. OFF = byte-identical.
    if (tailLoopGuardEnabled(effectiveModel.provider)) {
      const thinkingText = (convertedResponse.messages || [])
        .flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
        .filter((b: any) => b?.type === 'thinking' && typeof b.thinking === 'string')
        .map((b: any) => b.thinking)
        .join('\n');
      const loop = detectTailRepetition(thinkingText);
      if (loop.looping) {
        console.warn(`[TailLoopGuard] xAI thinking loop detected (non-streaming, ${loop.trigger}) — resampling once`);
        apiResponse = await this.apiClient.sendRequest(preparedRequest, effectiveModel);
        convertedResponse = this.gatewayTranslation.convertResponse(
          apiResponse.data,
          effectiveModel,
          {
            sessionId: this.currentSessionId,
            conversationId: this.currentConversationId,
            turnNumber: this.turnNumber + 1
          }
        );
      }
    }

    // Track Responses API response ID for stateful chaining (XAI, OpenAI)
    // R20a: also track which provider produced it — prevents cross-provider
    // leak (XAI UUIDs vs OpenAI resp_* are mutually incompatible).
    if (effectiveModel.api.pattern === 'responses' && apiResponse.data?.id) {
      this.lastResponseId = apiResponse.data.id;
      this.lastResponseIdProvider = effectiveModel.provider;
      if (this.config.debug) {
        console.log(`[Orchestrator] Responses API response ID tracked: ${this.lastResponseId} (provider=${effectiveModel.provider})`);
      }
    }

    // Phase 2.7: Track cache metrics (persist AFTER history push below so
    // messageCountAtLastResponse is current when we save responsesApiChain).
    if (convertedResponse.usage) {
      this.cacheMetricsAccumulator.addUsage(convertedResponse.usage, effectiveModel.provider);
      this.noteRequestUsage(convertedResponse.usage); // R132

      if (this.config.debug && convertedResponse.usage.cache) {
        console.log('[Orchestrator Cache] Cache hit detected:', {
          provider: effectiveModel.provider,
          cacheReadTokens: convertedResponse.usage.cache.cacheReadTokens,
          hitRate: (convertedResponse.usage.cache.cacheHitRate * 100).toFixed(1) + '%',
          costSavings: (convertedResponse.usage.cache.costSavingsRatio * 100).toFixed(1) + '%'
        });
      }
    }

    // 10. Extract assistant response (ensure it exists)
    if (!convertedResponse.messages || convertedResponse.messages.length === 0) {
      throw new Error('No response message returned from provider');
    }
    const assistantCanonicalMessage = convertedResponse.messages[0]!; // Non-null assertion after check
    const assistantMessageId = assistantCanonicalMessage.uuid; // Use UUID from canonical message

    // 11. Convert to Message type for history
    const assistantMessage: Message = {
      ...this.own(assistantCanonicalMessage.content),
      uuid: assistantMessageId,
      timestamp: assistantCanonicalMessage.timestamp,
      type: 'assistant',
      message: {
        role: 'assistant',
        content: assistantCanonicalMessage.content as any // Content blocks array
      },
      timeline: {
        sessionId: this.currentSessionId,
        conversationId: this.currentConversationId,
        turnNumber: this.turnNumber + 1
      },
      model: {
        id: effectiveModel.id,
        provider: effectiveModel.provider,
        apiPattern: effectiveModel.api.pattern
      },
      ...(convertedResponse.usage && { usage: convertedResponse.usage })
    };

    // 12. Record in timeline
    this.sessionTimeline.recordMessage(assistantMessageId, 'assistant');

    // 13. Add to history
    this.messageHistory.push(assistantMessage);

    // Input-slicing checkpoint: this index is the last message the server has "seen"
    // (it's in the response we just got). Anything pushed after this is "new" and
    // should be the only content sent alongside previous_response_id on the next call.
    this.messageCountAtLastResponse = this.messageHistory.length;

    // 14. Save to persistent storage
    await this.historyStore.appendMessage(this.currentSessionId, assistantMessage);

    // Persist cache metrics + chain state — AFTER checkpoint update so the stored
    // messageCountAtLastResponse reflects the post-push state.
    if (convertedResponse.usage) {
      this.persistCacheMetrics(effectiveModel.id).catch(err => {
        if (this.config.debug) {
          console.warn('[Orchestrator] Failed to persist cache metrics:', err);
        }
      });
    }

    // ============================================
    // Phase 2.5 Day 2: Multi-turn tool calling loop
    // Phase 2.5 Day 3: Enhanced with error handling, timeouts, and recovery
    // ============================================
    /**
     * Inline loop detection.
     *
     * Catches:
     *   - 5+ identical tool calls (same name + JSON-stringified input hash)
     *     via the `recentToolCalls` array
     *   - Hard cap at MAX_TOOL_ITERATIONS (default 50, via SettingsSchema)
     *   - Consecutive errors via MAX_CONSECUTIVE_ERRORS (default 3)
     *   - Per-tool timeout via TOOL_TIMEOUT_MS (default 120s)
     */
    // Keep executing tools until model returns a text response
    let currentAssistantMessage = assistantMessage;
    let currentAssistantCanonicalMessage = assistantCanonicalMessage;
    // R153: the stop reason of the LATEST response (continuation/retry/gate/synth refresh it) — the empty-response
    // classifier used to read the turn's FIRST response, so a `length` cutoff on a continuation was never seen.
    let lastStopReason: string | undefined = convertedResponse.stopReason;
    this.lastResolverDecision = null; this.turnToolCallTotal = 0; this.toolCallsAtLastVeto = 0; this.judgePriorNamedPassed = 0; this.finishConfirms = 0; this.judgeAcceptedWithGap = false; this.judgeMeetsUnevidenced = false; this.turnFormatRejects = 0; this.pendingFormatReject = null; this.actionPlanRejects = 0; this.pendingPlanFieldRejects.clear(); this.judgeNamedChecks = []; this.judgePriorPlan = ''; this.judgeEscalated = false; this.judgeAdjudicatedThisFinish = false; this.specChecks = null; this.specChecksMeta = { genLatencyMs: 0, refused: 0, raw: 0 }; this.specChecksPromise = null; this.specFailHistory.clear(); this.reqLedger = null; this.reqLedgerPromise = null; this.reqLedgerHolds = 0; this.reqLedgerMeta = { genLatencyMs: 0, raw: 0, refused: 0 }; this.reqLedgerDelivered = false; this.reqLedgerRetried = false; this.lastHoldMs = 0; this.derivationHolds = 0; // R165 per-turn / R174 / R173c / R176
    this.recordDsmlRecovery(currentAssistantCanonicalMessage);
    let toolCallIteration = 0;
    // R137 HB-POLL-REPEAT-BREAKER: the exact-repeat breaker used to force-exit by overwriting
    // toolCallIteration = MAX_TOOL_ITERATIONS, which banked toolCallIterations=1000 (a metrics
    // artifact). An explicit flag ends the loop the same way and keeps the true count.
    let loopBreak = false;

    // Loop control settings — single source of truth via getLoopControlConfig()
    const loopDefaults = this.getLoopControlConfig();
    // CORTEX_ACTION_EFFORT: static reasoning effort for the PRIMARY (action) model — fills the
    // request param when unset (`??=`), so it overrides the model card's default but NOT an
    // explicit request param or the dynamic effort-pulse (both still win). Mentor calls
    // (lift-plan / endturn-resolver / deadline-exit) use their own *_EFFORT and are unaffected.
    // Enables the pro-track "wide effort delta" A/B (pro@low action + pro@max mentors).
    const __actionEffort = (process.env.CORTEX_ACTION_EFFORT || '').trim();
    if (__actionEffort) {
      options.parameters = options.parameters || {};
      (options.parameters as { reasoningEffort?: string }).reasoningEffort ??= __actionEffort;
    }
    const MAX_TOOL_ITERATIONS = loopDefaults.maxToolIterations;
    const TOOL_TIMEOUT_MS = loopDefaults.toolTimeoutMs;
    const OUTER_TOOL_TIMEOUT_FLOOR_MS = loopDefaults.outerToolTimeoutFloorMs;
    const MAX_CONSECUTIVE_ERRORS = loopDefaults.maxConsecutiveErrors;
    const MAX_LOOP_REPETITIONS = loopDefaults.maxLoopRepetitions;
    const TOOL_BUDGET_SOFT = loopDefaults.toolBudgetSoft; // R29b brake
    // R64: TOOL_BUDGET_SOFT <= 0 disables the budget-pressure system entirely
    // (no reminders, no force-synthesis cap). Runaway protection then rests on
    // loop detection, the consecutive-error breaker, and MAX_TOOL_ITERATIONS.
    const TOOL_BUDGET_HARD = TOOL_BUDGET_SOFT > 0 ? TOOL_BUDGET_SOFT * 2 : Infinity; // force-synthesis cap
    // #2 (2026-09-04): per-turn wall-clock budget (opt-in — 0 disables, no behaviour change when unset).
    const TURN_DEADLINE_MS = Number.isFinite(options.turnDeadlineMs) && (options.turnDeadlineMs as number) > 0 ? (options.turnDeadlineMs as number) : loopDefaults.turnDeadlineMs;
    if (this.config.debug && TURN_DEADLINE_MS > 0) console.log(`[Orchestrator] turn deadline ${TURN_DEADLINE_MS}ms (${Number(options.turnDeadlineMs) > 0 ? 'request' : 'config/env'})`);
    const loopStartMs = Date.now();
    this.turnLoopStartMs = loopStartMs; this.turnDeadlineMsActive = TURN_DEADLINE_MS; // R133: sub-agent timeouts read the residual
    this.herdrTurnLabel = `turn:${Math.floor(this.turnNumber / 2) + 1}`; this.herdrReport('working', this.herdrTurnLabel); // R145
    let timeWarnFired = false;
    let lastBudgetBand = -1; // R151: budget-visibility band already announced
    this.turnStatusLines = 0; // HB-TURN-STATUS

    let totalToolErrors = 0;

    // Round 18b: track whether we've already retried on empty response so
    // we don't loop forever. See empty-detection block below.
    let emptyResponseRetryUsed = false;
    // HB-ENDTURN-TERMINAL (2026-09-08): dark-lever gate + a SEPARATE bounded counter for the
    // continue-kinds (truncated / reasoning_only_active). Those re-enter the loop with tools rather
    // than burning the one-shot force-answer budget; capped so an empty-turn loop still terminates.
    const EMPTY_TURN_CONTINUE = loopDefaults.emptyTurnContinue;
    const EMPTY_CONTINUE_MAX = 3;
    let emptyContinueCount = 0;
    // Inaction guard (backlog item 2 — the ladder's inverse): single-nudge
    // bound for the actless-verbose retry. Default OFF via env.
    let inactionNudgeUsed = false;

    // EndTurn gate (Stage 1): the turn must not complete until the model
    // calls the EndTurn attestation tool. Steering is ignored by some
    // models (grok-4.3); a required tool call is not. Bounded so a model
    // that refuses cannot hang the turn (fallback: accept after N nudges).
    const ev = new TurnEvidence(); // per-turn evidence for the EndTurn gates (shared module, 4.91.0)
    this.taskStartMs = Date.now(); // HB-JUDGE-GROUNDING delta anchor
    this.refusals.reset(); // a refusal count is per turn (orchestrator/refusalPolicy.ts)
    this.researchGateTurnStart(); // CORTEX_RESEARCH_GATE (dark): nothing when off
    this.liftPlanText = '';         // 4.107.0: a new task has no plan yet
    this.visionHandoffsThisTurn = 0;
    let endTurnNudges = 0;
    let surrenderNudgeUsed = false; // item 13b: one execute-your-plan nudge per turn
    const announceStopState = { fired: false }; // CORTEX_ANNOUNCE_STOP_GUARD: one announce-then-stop correction per turn
    let budgetContinueNudges = 0; // R151/R157: continue-with-budget nudges this turn (bounded by CORTEX_BUDGET_CONTINUE_MAX_NUDGES)
    const BUDGET_CONTINUE_MAX_NUDGES = resolveBudgetContinueMaxNudges();
    this.reasoningBackoffRemaining = 0; this.reasoningBackoffLastLevel = undefined; // R153: backoff is per turn
    this.wallsThisTurn = 0; // HB-WALL-RETRY-LADDER: wall index is per turn
    const END_TURN_MAX_NUDGES = 2;
    // EndTurn gate / Stages 1-3 are OPT-IN (default OFF). The line-number
    // fabrication they targeted is fully resolved at the root cause:
    // ReadFileTool now emits real `cat -n` line numbers, so the model
    // transcribes instead of confabulating (two-condition benchmark: gate
    // OFF + numbered Read = 0 fabrication, exact correct lines). The gate
    // remains available as a mandatory pre-delivery self-audit + the
    // cortex-channel training-substrate emitter — set CORTEX_ENDTURN_GATE=true.
    const endTurnGateEnabled = !this.closedTools && (process.env.CORTEX_ENDTURN_GATE) === 'true';   // closed list: a plain text answer ends the turn
    // Stage 3: the last EndTurn call's citations, so the drafted final
    // answer's line-number claims can be verified against what was actually
    // read this turn (verifyCoordinates). Stage-2-grounded citations are the
    // trusted baseline a coordinate must map to.
    // EFFORT TAIL one-shot (def-efdbb67fd8): the first EndTurn of this turn has
    // been bounced for a high-effort re-attestation cycle.
    let endTurnLastToolName: string | undefined; // for the cortex training record
    // R60: the ROUTING decision = the FIRST real tool called in response to the
    // user prompt, WITH ITS ACTUAL INPUT ARGS. Previously the router sample's
    // selected_args_json was filled with turn-quality metadata (ev.endTurnCalled/
    // nudges/violations/draftPreview) — fine-tunes on that corpus learned to
    // emit garbage args (proven by the v2p3 r9b pilot adapter).
    let routerFirstToolName: string | undefined;
    let routerFirstToolArgs: unknown;
    // Scope: the gate ONLY arms when the turn actually used a (non-EndTurn)
    // tool. A pure-language turn has no tool-derived artifact to
    // misattribute, so forcing EndTurn there is pure overhead → bypass.
    // Drives the adaptive reminder (verification emphasis vs citation
    // emphasis) keyed to what the turn actually did.
    // Stage 2: concatenated text of every (non-EndTurn) tool result the
    // model saw THIS turn — the haystack EndTurn citations are verified
    // against. A cited verbatim_source not found here is a regurgitated
    // prior, not an observation: the EndTurn call is rejected.

    // Loop detection: Track recent tool calls to detect repetitive loops
    const recentToolCalls: Array<{ name: string; inputHash: string }> = [];
    const exactRepeatTracker = new ExactRepeatTracker();
    // EndTurn Stage 5 (integrity): turn-level evidence accumulators — web
    // activity and mutating-tool inputs can land many batches before the
    // EndTurn call, so per-batch state is not enough.
    // Unified Outcome Ladder (docs/UNIFIED_OUTCOME_LADDER.md): per-approach
    // FAILURE escalation — remind(2)→diversify(4)→break(6) over normalized
    // near-duplicate approaches. Complements isToolProgressStalled (which is
    // outcome-blind exact-hash cycling) by firing earlier on failing thrash.
    const loopLadder = new LoopLadder();
    let ladderBreak: string | null = null;
    let ladderSignal: string | null = null;
    let ladderPollSteer = false; // R135: the pending ladderSignal is a poll_steer (banked under its own steering kind)

    // Track all tool uses across iterations for response
    const allExecutedToolUses: Array<{ id: string; name: string; input: any }> = [];

    // Track tool call counts for diversity warning
    const toolCallCounts = new Map<string, number>();

    let lastExecutedBatchUuid: string | null = null; // 4.90.3 re-execution guard (def-7f510b5635)
    while (toolCallIteration < MAX_TOOL_ITERATIONS) {
      try {
        // DEBUG: Log canonical message content structure for tool extraction
        if (process.env.DEBUG === 'true' || process.env.DEBUG_THINKING === 'true') {
          const toolBlocks = currentAssistantCanonicalMessage.content.filter((b: any) => b.type === 'tool_use');
          if (toolBlocks.length > 0) {
            console.log(`[DEBUG Orchestrator] Tool blocks in canonical message:`,
              toolBlocks.map((b: any) => ({
                type: b.type,
                hasToolUse: !!b.toolUse,
                toolUseKeys: b.toolUse ? Object.keys(b.toolUse) : [],
                input: b.toolUse?.input,
                inputKeys: b.toolUse?.input ? Object.keys(b.toolUse.input) : []
              }))
            );
          }
        }

        // Extract tool_use blocks from current assistant response
        // Debug: Log all content blocks to trace what model is outputting
        const allContentTypes = currentAssistantCanonicalMessage.content.map((b: any) => b.type);
        if (this.config.debug) console.log(`[Orchestrator] Response content blocks: ${allContentTypes.join(', ')}`);

        const toolUseBlocks = currentAssistantCanonicalMessage.content
          .filter((block: any) => block.type === 'tool_use')
          .map((block: any) => ({
            id: block.toolUse.id,
            name: block.toolUse.name,
            input: block.toolUse.input
          }));

        if (this.config.debug && toolUseBlocks.length > 0) {
          console.log(`[Orchestrator] Extracted tools: ${toolUseBlocks.map((t: any) => t.name).join(', ')}`);
        }
        this.armTurnFormatReject(currentAssistantCanonicalMessage.content, toolUseBlocks, toolCallIteration, false); // HB-TURN-CONTRACT-ENFORCE
        this.captureWorkRecallStatement(currentAssistantCanonicalMessage.content, toolUseBlocks.length); // work recall (dark): the visible text of the step that issues these calls
        this.applyActionPlanFields(toolUseBlocks, toolCallIteration, false); // R172

        // If no tool calls, we're done — UNLESS the response is empty.
        if (toolUseBlocks.length === 0) {
          // Round 18b (multi-model bench finding): detect empty responses
          // (thinking-only or completely empty content). Observed with
          // claude-sonnet-4-6 + extended thinking and other models that
          // emit thinking blocks then stop without producing the final
          // answer. Retry ONCE with an explicit completion prompt.
          const hasVisibleText = hasVisibleAssistantText(currentAssistantCanonicalMessage.content);
          // R18b skip-when-captured (2026-08-01): when the caller requested
          // structured output and a StructuredOutput call was already captured,
          // an empty visible-text turn is EXPECTED — the model correctly ended
          // after its final tool call. Nudging it for "no text" would burn an
          // extra round-trip (observed with haiku in the structured-output
          // canary). The structured result IS the deliverable, so skip R18b.
          // HB-ENDTURN-TERMINAL (2026-09-08): classify FIRST so retry policy keys on the kind.
          // loopHasBudget (dark-gated by CORTEX_EMPTY_TURN_CONTINUE) splits a reasoning-only empty turn
          // into reasoning_only_active (mid-recon → continue-with-tools, bounded) vs reasoning_only
          // (exhausted → force the answer, one-shot). Flag off → loopHasBudget false → byte-identical
          // to the prior one-shot guard.
          const loopHasBudget = EMPTY_TURN_CONTINUE
            && (TURN_DEADLINE_MS <= 0 || (Date.now() - loopStartMs) < 0.6 * TURN_DEADLINE_MS)
            && toolCallIteration < 0.6 * MAX_TOOL_ITERATIONS;
          // Typed empty-response classification (grok-build port): reasoning_only vs no_visible_content
          // for observability + a tailored nudge. D-E: stopReason distinguishes a max_tokens truncation
          // ('truncated' → continue) from a demand-final-answer.
          const emptyClass = (!hasVisibleText && !structuredOutputState?.result)
            ? classifyEmptyResponse(currentAssistantCanonicalMessage.content, lastStopReason, loopHasBudget)
            : null;
          const isEmptyContinueKind = EMPTY_TURN_CONTINUE && !!emptyClass
            && (emptyClass.kind === 'truncated' || emptyClass.kind === 'reasoning_only_active' || emptyClass.kind === 'empty_active');
          const canRetryEmpty = this.closedTools ? false : isEmptyContinueKind
            ? emptyContinueCount < EMPTY_CONTINUE_MAX
            : !emptyResponseRetryUsed;
          if (emptyClass && canRetryEmpty) {
            if (isEmptyContinueKind) { emptyContinueCount++; } else { emptyResponseRetryUsed = true; }
            console.warn(
              `[Orchestrator] Empty response detected (${emptyClass.kind}, hadReasoning=${emptyClass.hadReasoning}, iteration=${toolCallIteration}). ` +
              `Retrying once with explicit completion prompt.`,
            );
            // HB-WALL-RETRY-LADDER (CORTEX_WALL_RETRY_LADDER, dark): the n-th exhaustion wall of the turn bounds the RETRY's max_tokens and,
            // from CORTEX_WALL_FORCE_ACTION_AT on, forces an action (tool_choice required → thinking off on DeepSeek). Off = untouched.
            const ladderCfg = resolveWallRetryLadder();
            if (ladderCfg.enabled && isReasoningExhaustion(emptyClass)) this.wallsThisTurn += 1;
            const ladderCap = ladderCfg.enabled && isReasoningExhaustion(emptyClass) ? ladderCapFor(ladderCfg, this.wallsThisTurn, options.parameters?.maxTokens) : options.parameters?.maxTokens;
            const ladderForce = shouldForceAction(ladderCfg, this.wallsThisTurn, emptyClass);
            if (ladderCfg.enabled && isReasoningExhaustion(emptyClass)) {
              const st = this.decisionStore;
              if (st) void st.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'wall_retry_ladder' as any, detail: { wallIndex: this.wallsThisTurn, cap: ladderCap ?? null, forceAction: ladderForce, iteration: toolCallIteration } }).catch(() => {});
            }
            const exhaustionLevel = this.armReasoningBackoffIfExhausted(emptyClass, options.parameters?.reasoningEffort ?? (effectiveModel as any)?.reasoning?.effort, toolCallIteration, (currentAssistantMessage as any)?.usage?.outputTokens, effectiveModel.provider);
            // HB-WALL-DROP (CORTEX_WALL_DROP, dark): drop the walled turn + carry the nudge on the newest tool_result (cache-preserving retry).
            const wallSummary = await this.summarizeWall(emptyClass, toolCallIteration, false); // HB-WALL-SUMMARY (dark); '' when off/failed
            const wallNudge = refusalOwnsFinish(ev) ? `<system-reminder>${refusalAskReminderText()}</system-reminder>` : `<system-reminder>${emptyResponseNudgeFor(emptyClass, exhaustionLevel, (effectiveModel as any)?.limits?.outputTokens)}${nudgeForbidsTools(emptyClass.kind) ? ' Do not call any more tools.' : ''}${wallSummary}</system-reminder>`; // after a refusal: ask the person, never carry on (refusalPolicy.ts)
            const wallDrop = this.applyWallDrop(emptyClass, wallNudge, toolCallIteration, false);

            // R26 (2026-05-15, surfaced by A/B benchmark): the empty assistant
            // turn is already in messageHistory. The retry below rebuilds the
            // full history and re-sends it. Anthropic's Messages API tolerates
            // a zero-content message; XAI's Messages API hard-400s with
            // "Each message must have at least one content element", crashing
            // the entire retry. R18b was validated on Claude, so this was
            // invisible until a grok run emitted an empty turn. Repair the
            // empty assistant message in-place with a minimal placeholder so
            // every provider's message-content contract is satisfied. (Skipped when HB-WALL-DROP removed the turn.)
            for (let i = wallDrop.dropped ? -1 : this.messageHistory.length - 1; i >= 0; i--) {
              const m: any = this.messageHistory[i];
              const isAssistant = m?.type === 'assistant' || m?.message?.role === 'assistant';
              if (!isAssistant) continue;
              const content = m?.message?.content;
              const isEmpty = !content
                || (Array.isArray(content) && content.length === 0)
                || (typeof content === 'string' && content.trim() === '');
              if (isEmpty) {
                m.message = m.message || { role: 'assistant' };
                m.message.content = [{ type: 'text', text: '(no output)' }];
                this.invalidateConversions([m]); // R221 safety net
                if (this.config.debug) {
                  console.log(`[Orchestrator] R26: repaired empty assistant message at history[${i}] before retry`);
                }
              }
              break; // only the most recent assistant turn is the culprit
            }

            // Push a synthetic user follow-up. The assistant's empty/thinking
            // message is already in history (line ~1033/1041), so the model
            // has the full prior context.
            const followupUserMessage: Message = {
              uuid: uuidv4(),
              timestamp: new Date().toISOString(),
              type: 'user',
              message: {
                role: 'user',
                content: [{
                  type: 'text',
                  text: wallNudge,
                }],
              },
              timeline: {
                sessionId: this.currentSessionId,
                conversationId: this.currentConversationId,
                turnNumber: this.turnNumber + 1,
              },
              model: {
                id: effectiveModel.id,
                provider: effectiveModel.provider,
                apiPattern: effectiveModel.api.pattern,
              },
            } as any;

            if (wallDrop.carrier !== 'tool_result') { // HB-WALL-DROP carried the nudge on the newest tool_result already
              this.messageHistory.push(followupUserMessage);
              await this.historyStore.appendMessage(this.currentSessionId, followupUserMessage);
            }

            // Build a continuation request and re-call. Mirrors the
            // tool-result continuation path (lines ~1395-1466) but without
            // tool_result blocks.
            await this.ensureHistoryFitsModel(effectiveModel);
            const retryEffort = this.consumeReasoningBackoff() ?? options.parameters?.reasoningEffort; // R153 backoff > request param
            const buildRetryRequest = (): PreparedRequest => { // R154: rebuildable for the image-rejection heal
              const retryCanonicalHistory = this.convertToCanonicalMessages(this.chainedHistoryForApi(effectiveModel)); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = full history)
              const req = this.gatewayTranslation.prepareRequest(
                retryCanonicalHistory,
                toolsToUse,
                effectiveModel,
                {
                  temperature: options.parameters?.temperature,
                  maxTokens: ladderCap, // HB-WALL-RETRY-LADDER (off = options.parameters?.maxTokens)
                  topP: options.parameters?.topP,
                  reasoningEffort: retryEffort,
                  stream: options.streaming,
                  staticSystemPrompt: this.currentStaticSystemPrompt, // R28
                  conversationId: this.currentConversationId, // R28b
                  ...(ladderForce ? { toolChoice: { type: 'required' as const } } : {}), // HB-WALL-RETRY-LADDER: forced action (thinking off on DeepSeek)
                },
              );
              if (this.lastResponseId && effectiveModel.api.pattern === 'responses') {
                req.previousResponseId = this.lastResponseId;
              }
              req.conversationId = this.currentSessionId;
              return req;
            };

            const retryApiResponse = await this.sendWithImageHeal(buildRetryRequest, effectiveModel, 'empty_response_retry');

            const retryConverted = this.gatewayTranslation.convertResponse(
              retryApiResponse.data,
              effectiveModel,
              {
                sessionId: this.currentSessionId,
                conversationId: this.currentConversationId,
                turnNumber: this.turnNumber + 1,
              },
            );

            if (effectiveModel.api.pattern === 'responses' && retryApiResponse.data?.id) {
              this.lastResponseId = retryApiResponse.data.id;
              this.lastResponseIdProvider = effectiveModel.provider; // R20a
            }
            // R240 (2026-10-06): the empty-response retry was never added to the session ledger — the bench's usage.session under-reported
            // exactly the retries that walls add. Same accounting as the initial request (CO ~2713-2715).
            if (retryConverted.usage) {
              this.cacheMetricsAccumulator.addUsage(retryConverted.usage, effectiveModel.provider);
              this.noteRequestUsage(retryConverted.usage);
            }

            if (retryConverted.messages && retryConverted.messages.length > 0) {
              const retryAssistantCanonical = retryConverted.messages[0]!;
              const retryAssistantMessage: Message = {
                ...this.own(retryAssistantCanonical.content),
                uuid: retryAssistantCanonical.uuid,
                timestamp: retryAssistantCanonical.timestamp,
                type: 'assistant',
                message: {
                  role: 'assistant',
                  content: retryAssistantCanonical.content as any,
                },
                timeline: {
                  sessionId: this.currentSessionId,
                  conversationId: this.currentConversationId,
                  turnNumber: this.turnNumber + 1,
                },
                model: {
                  id: effectiveModel.id,
                  provider: effectiveModel.provider,
                  apiPattern: effectiveModel.api.pattern,
                },
                ...(retryConverted.usage && { usage: retryConverted.usage }),
              } as any;
              this.messageHistory.push(retryAssistantMessage);
              this.markChainedResponseCheckpoint(effectiveModel); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = no-op)
              await this.historyStore.appendMessage(this.currentSessionId, retryAssistantMessage);

              // Update current pointer so the loop re-evaluates with new content.
              currentAssistantMessage = retryAssistantMessage as any;
              currentAssistantCanonicalMessage = retryAssistantCanonical;
              lastStopReason = retryConverted.stopReason; // R153
              continue;
            }
          }

          // Inaction guard (backlog item 2 — the loop ladder's inverse).
          // TB2 2×2: persist-frame arms produced never-acted failures (5
          // pro-persist) — a huge reason-to-the-wall text dump with ZERO tool
          // calls, invisible to every call-counting guard. One bounded
          // steering retry, R18b-style; default OFF (CORTEX_INACTION_NUDGE).
          {
            const responseChars = Array.isArray(currentAssistantCanonicalMessage.content)
              ? (currentAssistantCanonicalMessage.content as any[])
                  .map((b: any) =>
                    b?.type === 'text' ? (b.text || '') : b?.type === 'thinking' ? (b.thinking || '') : '',
                  )
                  .join('').length
              : String(currentAssistantCanonicalMessage.content ?? '').length;
            if (
              hasVisibleText &&
              !structuredOutputState?.result &&
              !this.closedTools && shouldNudgeInaction({
                responseChars,
                toolUseBlocksThisResponse: 0,
                executedToolCallsThisTurn: allExecutedToolUses.length,
                toolsOffered: toolsToUse.length,
                turnNumber: this.turnNumber,
                alreadyNudged: inactionNudgeUsed,
              })
            ) {
              inactionNudgeUsed = true;
              logTurnCheck(
                `[Orchestrator] Inaction guard: actless-verbose response (${responseChars} chars, 0 tool calls). ` +
                `Injecting act-first nudge (single retry).`,
                'warn', this.config.debug,
              );
              // Observability (backlog item 3): bank the event either way it
              // resolves — the distiller counts nudge→acted conversions.
              {
                const store = this.getDecisionStore();
                if (store) {
                  void store
                    .recordEvent({
                      sessionId: this.currentSessionId ?? 'unknown',
                      kind: 'inaction_nudge',
                      detail: { responseChars, turnNumber: this.turnNumber },
                    })
                    .catch(() => {});
                }
              }
              const inactionUserMessage: Message = {
                uuid: uuidv4(),
                timestamp: new Date().toISOString(),
                type: 'user',
                message: {
                  role: 'user',
                  content: [{
                    type: 'text',
                    text: `<system-reminder>${formatInactionNudge()}</system-reminder>`,
                  }],
                },
                timeline: {
                  sessionId: this.currentSessionId,
                  conversationId: this.currentConversationId,
                  turnNumber: this.turnNumber + 1,
                },
                model: {
                  id: effectiveModel.id,
                  provider: effectiveModel.provider,
                  apiPattern: effectiveModel.api.pattern,
                },
              } as any;
              this.messageHistory.push(inactionUserMessage);
              await this.historyStore.appendMessage(this.currentSessionId, inactionUserMessage);

              await this.ensureHistoryFitsModel(effectiveModel);
              const inactionEffort = this.consumeReasoningBackoff() ?? options.parameters?.reasoningEffort; // R153 backoff > request param (consumed once)
              const buildInactionRequest = (): PreparedRequest => { // R228: rebuildable for the chain fallback
                const inactionCanonicalHistory = this.convertToCanonicalMessages(this.chainedHistoryForApi(effectiveModel)); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = full history)
                const inactionRequest = this.gatewayTranslation.prepareRequest(
                  inactionCanonicalHistory,
                  toolsToUse,
                  effectiveModel,
                  {
                    temperature: options.parameters?.temperature,
                    maxTokens: options.parameters?.maxTokens,
                    topP: options.parameters?.topP,
                    reasoningEffort: inactionEffort,
                    stream: options.streaming,
                    staticSystemPrompt: this.currentStaticSystemPrompt, // R28
                    conversationId: this.currentConversationId, // R28b
                  },
                );
                if (this.lastResponseId && effectiveModel.api.pattern === 'responses') {
                  inactionRequest.previousResponseId = this.lastResponseId;
                }
                inactionRequest.conversationId = this.currentSessionId;
                return inactionRequest;
              };
              const sendInactionRequest = async (r: PreparedRequest): Promise<APIResponse> => this.retryMiddleware
                ? (await this.retryMiddleware.executeWithRetry(() => this.apiClient.sendRequest(r, effectiveModel), 'inaction_nudge_retry', this.retryHook())).result
                : this.apiClient.sendRequest(r, effectiveModel);
              const inactionApiResponse = await this.sendWithChainFallback(buildInactionRequest(), sendInactionRequest, buildInactionRequest, 'inaction_nudge_retry'); // R228 fallback (dark; off = one send)

              const inactionConverted = this.gatewayTranslation.convertResponse(
                inactionApiResponse.data,
                effectiveModel,
                {
                  sessionId: this.currentSessionId,
                  conversationId: this.currentConversationId,
                  turnNumber: this.turnNumber + 1,
                },
              );
              if (effectiveModel.api.pattern === 'responses' && inactionApiResponse.data?.id) {
                this.lastResponseId = inactionApiResponse.data.id;
                this.lastResponseIdProvider = effectiveModel.provider; // R20a
              }
              if (inactionConverted.messages && inactionConverted.messages.length > 0) {
                const inactionAssistantCanonical = inactionConverted.messages[0]!;
                const inactionAssistantMessage: Message = {
                  ...this.own(inactionAssistantCanonical.content),
                  uuid: inactionAssistantCanonical.uuid,
                  timestamp: inactionAssistantCanonical.timestamp,
                  type: 'assistant',
                  message: {
                    role: 'assistant',
                    content: inactionAssistantCanonical.content as any,
                  },
                  timeline: {
                    sessionId: this.currentSessionId,
                    conversationId: this.currentConversationId,
                    turnNumber: this.turnNumber + 1,
                  },
                  model: {
                    id: effectiveModel.id,
                    provider: effectiveModel.provider,
                    apiPattern: effectiveModel.api.pattern,
                  },
                  ...(inactionConverted.usage && { usage: inactionConverted.usage }),
                } as any;
                this.messageHistory.push(inactionAssistantMessage);
                this.markChainedResponseCheckpoint(effectiveModel); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = no-op)
                await this.historyStore.appendMessage(this.currentSessionId, inactionAssistantMessage);
                currentAssistantMessage = inactionAssistantMessage as any;
                currentAssistantCanonicalMessage = inactionAssistantCanonical;
                lastStopReason = inactionConverted.stopReason; // R153
                continue;
              }
            }
          }

          // EndTurn gate (Stage 1): refuse to finalize until the model has
          // called the EndTurn attestation tool. Only arms when the turn
          // actually used a (non-EndTurn) tool — pure-language turns bypass.
          // Mirrors the R18b empty-response continuation. Bounded by
          // END_TURN_MAX_NUDGES so a model that will not comply still
          // terminates (fallback: accept).
          // Stage 3: when EndTurn passed Stage-2 grounding, also verify the
          // DRAFTED final answer's line-number claims map to a citation whose
          // verbatim_source actually sits at that line in this turn's reads.
          // Q1 proved the fabrication is intrinsic regurgitation — only a
          // deterministic reject closes it.
          let stage3Violations: Array<{ claim: string; line: number }> = [];
          if (endTurnGateEnabled && ev.usedTools && ev.endTurnCalled) {
            const draft = Array.isArray(currentAssistantCanonicalMessage.content)
              ? (currentAssistantCanonicalMessage.content as any[])
                  .filter((b: any) => b?.type === 'text')
                  .map((b: any) => b.text || '')
                  .join('\n')
              : String(currentAssistantCanonicalMessage.content ?? '');
            const cv = verifyCoordinates(draft, ev.outputs.join('\n'), ev.lastCitations);
            if (!cv.ok) stage3Violations = cv.violations;
          }

          // Fallback observability (backlog item 1.4): when the nudge bound
          // is exhausted and the gate is STILL unsatisfied, the turn ships
          // anyway (liveness beats purity) — but that fallback-accept was
          // previously silent. Bank an event so the distiller can see
          // un-attested passes.
          // CORTEX_NOOP_FINISH (noOpFinish.ts): a short final message that says nothing was actionable ("Same state - no mail, ending the
          // turn") ends ONCE — no EndTurn nudge, no surrender / budget / announce correction. Lever off = false = byte-identical.
          const noOpOwnsFinish = isNoOpFinish({
            text: Array.isArray(currentAssistantCanonicalMessage.content)
              ? (currentAssistantCanonicalMessage.content as any[]).filter((b: any) => b?.type === 'text').map((b: any) => b.text || '').join('\n')
              : String(currentAssistantCanonicalMessage.content ?? ''),
            ...noOpEvidence(ev), subAgent: agentDepth() > 0,
          });
          if (noOpOwnsFinish) this.gateDeps().recordEvent('noop_finish', { stage: 'final-message', streaming: false, usedTools: ev.usedTools, iteration: toolCallIteration });
          const refusalFinish = refusalOwnsFinish(ev); // the person refused and nothing was done since: the finish stands (refusalPolicy.ts)
          if (refusalFinish) this.gateDeps().recordEvent('refusal_finish', { stage: 'final-message', streaming: false, iteration: toolCallIteration, reasons: ev.refusalReasons.slice(0, 3) });
          const endTurnGateUnsatisfied =
            endTurnGateEnabled && ev.usedTools && !noOpOwnsFinish && !refusalFinish && (!ev.endTurnCalled || stage3Violations.length > 0);
          // Item 13b (surrender guard): honest capitulation-with-a-plan — the
          // final text enumerates remaining steps instead of executing them.
          // One nudge per turn, own flag, shares the continuation plumbing.
          const surrenderDraftText = Array.isArray(currentAssistantCanonicalMessage.content)
            ? (currentAssistantCanonicalMessage.content as any[])
                .filter((b: any) => b?.type === 'text')
                .map((b: any) => b.text || '')
                .join('\n')
            : String(currentAssistantCanonicalMessage.content ?? '');
          // R165: when the semantic judge adjudicated this finish, the regex surrender/open-items nudges defer to it.
          const judgeOwnsFinish = this.judgeAdjudicatedThisFinish && resolveEndTurnResolverConfig().semantic && !this.judgeAcceptedWithGap && !this.judgeMeetsUnevidenced; // R167: an accept-with-gap leaves the regex nudges live; R168: so does an unverified MEETS
          // 2026-11-13 (macbook T5 on 4.134.0): a USER-HALTED turn (desktop STOP refusal) ends as a report — the surrender and the
          // budget-continue nudges read its honest "not finished" text as an open-items finish and re-opened the turn for 89 s.
          const userHaltOwnsFinish = (ev.userHalted && userHaltShortCircuit(process.env)) || noOpOwnsFinish || refusalFinish;
          const surrenderUnsatisfied =
            !userHaltOwnsFinish && !this.closedTools && resolveSurrenderNudgeMode() && ev.usedTools && !surrenderNudgeUsed && !judgeOwnsFinish &&
            detectSurrenderText(surrenderDraftText);
          // R151 HB-BUDGET-VISIBILITY: an open-items finish with >= MIN_REMAINING of the wall budget left gets ONE
          // continue-with-budget nudge (after the surrender guard, which is narrower and takes precedence).
          const budgetContinueMin = this.closedTools ? 0 : resolveBudgetContinueMinRemaining();
          const budgetRemainingFrac = TURN_DEADLINE_MS > 0 ? Math.max(0, 1 - (Date.now() - loopStartMs) / TURN_DEADLINE_MS) : 0;
          const budgetContinueUnsatisfied =
            !userHaltOwnsFinish && !surrenderUnsatisfied && budgetContinueMin > 0 && TURN_DEADLINE_MS > 0 && resolveBudgetVisibility() &&
            ev.usedTools && !judgeOwnsFinish && budgetContinueNudges < BUDGET_CONTINUE_MAX_NUDGES && budgetRemainingFrac >= budgetContinueMin &&
            detectOpenItemsText(surrenderDraftText);
          // CORTEX_ANNOUNCE_STOP_GUARD: a final message that promises the agent's own future work (no blocker named) is bounced once. Defers to
          // the narrower guards above and to an EndTurn nudge still owed; null (and no event) when the lever is off.
          const announceStopReminder: string | null =
            !userHaltOwnsFinish && !surrenderUnsatisfied && !budgetContinueUnsatisfied && !(endTurnGateUnsatisfied && endTurnNudges < END_TURN_MAX_NUDGES)
              ? this.announceStopCheck(currentAssistantCanonicalMessage.content, ev, announceStopState, false)
              : null;
          if (endTurnGateUnsatisfied && endTurnNudges >= END_TURN_MAX_NUDGES) {
            const fallbackReason = !ev.endTurnCalled ? 'missing-EndTurn' : 'coordinate-violation';
            logTurnCheck(
              `[Orchestrator] EndTurn gate FALLBACK-ACCEPT: ${fallbackReason} after ${endTurnNudges} nudges — turn ships un-attested.`,
              'warn', this.config.debug,
            );
            const store = this.getDecisionStore();
            if (store) {
              void store
                .recordEvent({
                  sessionId: this.currentSessionId ?? 'unknown',
                  kind: 'endturn_gate_fallback',
                  detail: { reason: fallbackReason, nudges: endTurnNudges, iteration: toolCallIteration },
                })
                .catch(() => {});
            }
          }

          if (surrenderUnsatisfied || budgetContinueUnsatisfied || announceStopReminder !== null || (endTurnGateUnsatisfied && endTurnNudges < END_TURN_MAX_NUDGES)) {
            if (surrenderUnsatisfied) {
              surrenderNudgeUsed = true;
              const store = this.getDecisionStore();
              if (store) {
                void store.recordEvent({
                  sessionId: this.currentSessionId ?? 'unknown',
                  kind: 'surrender_nudge',
                  detail: { iteration: toolCallIteration, chars: surrenderDraftText.length },
                }).catch(() => {});
              }
              logTurnCheck('[Orchestrator] Surrender guard: remaining-steps finish detected — execute-your-plan nudge.', 'warn', this.config.debug);
            } else if (budgetContinueUnsatisfied) {
              budgetContinueNudges++;
              const store = this.getDecisionStore();
              if (store) {
                void store.recordEvent({
                  sessionId: this.currentSessionId ?? 'unknown',
                  kind: 'budget_continue_nudge',
                  detail: { iteration: toolCallIteration, remainingFrac: Number(budgetRemainingFrac.toFixed(3)), deadlineMs: TURN_DEADLINE_MS, chars: surrenderDraftText.length, nudge: budgetContinueNudges, maxNudges: BUDGET_CONTINUE_MAX_NUDGES },
                }).catch(() => {});
              }
              logTurnCheck(`[Orchestrator] Budget guard (R151): open-items finish with ${Math.round(budgetRemainingFrac * 100)}% of the wall budget left — continue-with-budget nudge ${budgetContinueNudges}/${BUDGET_CONTINUE_MAX_NUDGES}.`, 'warn', this.config.debug);
            } else if (announceStopReminder === null) {
              endTurnNudges++;
            }
            const gateReason = !ev.endTurnCalled ? 'missing-EndTurn' : 'coordinate-violation';
            if (announceStopReminder === null) logTurnCheck(
              `[Orchestrator] EndTurn gate: ${gateReason} ` +
              `(nudge ${endTurnNudges}/${END_TURN_MAX_NUDGES}, iteration=${toolCallIteration}` +
              `${stage3Violations.length ? `, ungrounded lines: ${stage3Violations.map((v) => v.line).join(',')}` : ''}).`,
              'warn', this.config.debug,
            );

            for (let i = this.messageHistory.length - 1; i >= 0; i--) {
              const m: any = this.messageHistory[i];
              const isAssistant = m?.type === 'assistant' || m?.message?.role === 'assistant';
              if (!isAssistant) continue;
              const content = m?.message?.content;
              const isEmpty = !content
                || (Array.isArray(content) && content.length === 0)
                || (typeof content === 'string' && content.trim() === '');
              if (isEmpty) {
                m.message = m.message || { role: 'assistant' };
                m.message.content = [{ type: 'text', text: '(no output)' }];
                this.invalidateConversions([m]); // R221 safety net
              }
              break;
            }

            // Adaptive reminder: name what THIS turn actually did (specific
            // imperatives bind harder than generic boilerplate).
            const endTurnReminderText = surrenderUnsatisfied
              ? SURRENDER_REMINDER
              : budgetContinueUnsatisfied
              ? buildBudgetContinueReminder(TURN_DEADLINE_MS - (Date.now() - loopStartMs), TURN_DEADLINE_MS, budgetContinueNudges)
              : announceStopReminder !== null
              ? announceStopReminder
              : !ev.endTurnCalled
              ? buildMissingEndTurnReminder(ev)
              : ('<system-reminder>EndTurn REJECTED. Your drafted answer asserts line number(s) ' +
                 stage3Violations.map((v) => v.line).join(', ') +
                 ' that are NOT backed by any citation whose verbatim_source actually sits at that ' +
                 "line in what you read this turn — a regurgitated coordinate, not an observation, " +
                 'exactly like a non-matching edit old_string. ACCEPTANCE CRITERIA to pass: ' +
                 '(1) for every line number you keep, add or repair a citation whose verbatim_source ' +
                 "is the EXACT code copied from that line of this turn's read output; " +
                 '(2) for any you cannot ground, DELETE the number and quote the verbatim code ' +
                 'instead — a quote with no number is correct; a wrong number is a failed answer. ' +
                 'Then call EndTurn again with corrected citations and produce the answer.</system-reminder>');

            const endTurnReminder: Message = {
              uuid: uuidv4(),
              timestamp: new Date().toISOString(),
              type: 'user',
              message: {
                role: 'user',
                content: [{
                  type: 'text',
                  text: endTurnReminderText,
                }],
              },
              timeline: {
                sessionId: this.currentSessionId,
                conversationId: this.currentConversationId,
                turnNumber: this.turnNumber + 1,
              },
              model: {
                id: effectiveModel.id,
                provider: effectiveModel.provider,
                apiPattern: effectiveModel.api.pattern,
              },
            } as any;
            this.messageHistory.push(endTurnReminder);
            await this.historyStore.appendMessage(this.currentSessionId, endTurnReminder);

            await this.ensureHistoryFitsModel(effectiveModel);
            const gateEffort = this.consumeReasoningBackoff() ?? options.parameters?.reasoningEffort; // R153 backoff > request param (consumed once)
            const buildGateRequest = (): PreparedRequest => { // R228: rebuildable for the chain fallback
              const gateCanonicalHistory = this.convertToCanonicalMessages(this.chainedHistoryForApi(effectiveModel)); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = full history)
              const gateRequest = this.gatewayTranslation.prepareRequest(
                gateCanonicalHistory,
                toolsToUse,
                effectiveModel,
                {
                  temperature: options.parameters?.temperature,
                  maxTokens: options.parameters?.maxTokens,
                  topP: options.parameters?.topP,
                  reasoningEffort: gateEffort,
                  stream: options.streaming,
                  staticSystemPrompt: this.currentStaticSystemPrompt,
                  conversationId: this.currentConversationId,
                },
              );
              if (this.lastResponseId && effectiveModel.api.pattern === 'responses') {
                gateRequest.previousResponseId = this.lastResponseId;
              }
              gateRequest.conversationId = this.currentSessionId;
              return gateRequest;
            };
            const sendGate = async (r: PreparedRequest): Promise<APIResponse> => this.retryMiddleware
              ? (await this.retryMiddleware.executeWithRetry(() => this.apiClient.sendRequest(r, effectiveModel), 'end_turn_gate', this.retryHook())).result
              : this.apiClient.sendRequest(r, effectiveModel);
            const gateApiResponse = await this.sendWithChainFallback(buildGateRequest(), sendGate, buildGateRequest, 'end_turn_gate'); // R228 fallback (dark; off = one send)

            const gateConverted = this.gatewayTranslation.convertResponse(
              gateApiResponse.data,
              effectiveModel,
              {
                sessionId: this.currentSessionId,
                conversationId: this.currentConversationId,
                turnNumber: this.turnNumber + 1,
              },
            );

            if (effectiveModel.api.pattern === 'responses' && gateApiResponse.data?.id) {
              this.lastResponseId = gateApiResponse.data.id;
              this.lastResponseIdProvider = effectiveModel.provider;
            }

            if (gateConverted.messages && gateConverted.messages.length > 0) {
              const gateAssistantCanonical = gateConverted.messages[0]!;
              const gateAssistantMessage: Message = {
                ...this.own(gateAssistantCanonical.content),
                uuid: gateAssistantCanonical.uuid,
                timestamp: gateAssistantCanonical.timestamp,
                type: 'assistant',
                message: {
                  role: 'assistant',
                  content: gateAssistantCanonical.content as any,
                },
                timeline: {
                  sessionId: this.currentSessionId,
                  conversationId: this.currentConversationId,
                  turnNumber: this.turnNumber + 1,
                },
                model: {
                  id: effectiveModel.id,
                  provider: effectiveModel.provider,
                  apiPattern: effectiveModel.api.pattern,
                },
                ...(gateConverted.usage && { usage: gateConverted.usage }),
              } as any;
              this.messageHistory.push(gateAssistantMessage);
              this.markChainedResponseCheckpoint(effectiveModel); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = no-op)
              await this.historyStore.appendMessage(this.currentSessionId, gateAssistantMessage);
              currentAssistantMessage = gateAssistantMessage as any;
              currentAssistantCanonicalMessage = gateAssistantCanonical;
              lastStopReason = gateConverted.stopReason; // R153
              continue;
            }
          }

          // Emit a cortex-channel review-record for this finalized tool turn
          // (Router-shaped, nexus-DBAI-ingestion-compatible). outcome_score
          // IS the deterministic verdict — the slot the nexus schema reserves
          // ("alignment scorer / CHALLENGE-graded review") but leaves empty.
          // Fail-safe: training telemetry must never break a turn.
          if (ev.usedTools && !this.closedTools) {
            try {
              const draftText = Array.isArray(currentAssistantCanonicalMessage.content)
                ? (currentAssistantCanonicalMessage.content as any[])
                    .filter((b: any) => b?.type === 'text')
                    .map((b: any) => b.text || '')
                    .join('\n')
                : String(currentAssistantCanonicalMessage.content ?? '');
              // Audit ON → graded outcome. Audit OFF (no EndTurn) → a
              // DETERMINISTIC-only score: fraction of the answer's
              // line-number claims that correspond to a real line in this
              // turn's cat -n reads (not a flat 0). With the ReadFileTool
              // root-cause fix the model transcribes real numbers → ~1.0.
              const outcomeScore = !ev.endTurnCalled
                ? deterministicCoordinateScore(draftText, ev.outputs.join('\n'))
                : stage3Violations.length > 0
                  ? 0.3
                  : endTurnNudges > 0
                    ? 0.7
                    : 1.0;
              // Derive this turn's user prompt from history (most recent real
              // user message — not a tool_result or system-reminder injection).
              let userPrompt = '';
              for (let i = this.messageHistory.length - 1; i >= 0; i--) {
                const m: any = this.messageHistory[i];
                if (!(m?.type === 'user' || m?.message?.role === 'user')) continue;
                const c = m?.message?.content;
                if (typeof c === 'string') { userPrompt = c; break; }
                if (Array.isArray(c)) {
                  if (c.some((b: any) => b?.type === 'tool_result')) continue;
                  const txt = c.filter((b: any) => b?.type === 'text').map((b: any) => b.text || '').join('\n');
                  if (txt && !txt.trim().startsWith('<system-reminder>')) { userPrompt = txt; break; }
                }
              }
              const sample = buildRouterSample({
                decisionId: `cortex-${this.currentSessionId}-${this.turnNumber}-${uuidv4().slice(0, 8)}`,
                sessionId: this.currentSessionId,
                inputContext: userPrompt.slice(0, 2000),
                // R60: record the FIRST real tool + its ACTUAL input args — the
                // routing decision the sample is supposed to teach. The turn
                // quality metadata that used to be stringified here already
                // feeds outcomeScore; it does not belong in the args target.
                selectedTool: routerFirstToolName ?? endTurnLastToolName ?? null,
                selectedArgsJson: routerFirstToolName
                  ? JSON.stringify(routerFirstToolArgs ?? {})
                  : null,
                outcomeScore,
                trainingWeight: 1.0,
                timestampMs: Date.now(),
              });
              // PROJECT_ROOT is set by the server at startup (index.ts:20) and
              // is the only base reliably present in the stateless ephemeral
              // orchestrator (config.projectPath is unset there → was landing
              // at the server's cwd).
              const recRoot = process.env.PROJECT_ROOT || this.config.projectPath || this.config.workingDirectory || process.cwd();
              const recPath = cortexStatePath(recRoot, 'training', 'cortex-samples.jsonl');
              appendJsonlRotating(recPath, JSON.stringify(sample));
            } catch (recErr) {
              if (this.config.debug) console.warn('[Orchestrator] cortex review-record emit failed (non-fatal):', recErr);
            }
          }

          if (this.config.debug && toolCallIteration > 0) {
            console.log(`[Orchestrator Phase 2.5] Multi-turn loop completed after ${toolCallIteration} iteration(s)`);
          }
          break;
        }

        // Track these tool uses for the response
        allExecutedToolUses.push(...toolUseBlocks);
        this.turnToolCallTotal += toolUseBlocks.length; // R165 progress counter
        ev.noteToolUses(toolUseBlocks); // per-turn evidence (shared with the streaming loop — endTurnGates.ts)

        // Track per-tool call counts for diversity warning
        for (const tu of toolUseBlocks) {
          toolCallCounts.set(tu.name, (toolCallCounts.get(tu.name) || 0) + 1);
          // Stage 2: calling EndTurn is NOT sufficient — its citations must
          // verify against this turn's tool output (set post-execution
          // below). A non-EndTurn tool arms the gate + records category.
          if (tu.name !== 'EndTurn') {
            endTurnLastToolName = tu.name; // last real tool — for cortex record
            if (routerFirstToolName === undefined) {
              routerFirstToolName = tu.name; // the routing decision (R60)
              routerFirstToolArgs = (tu as any).input ?? {};
            }
          }
        }

        // 4.90.3 (def-7f510b5635): a batch that ALREADY EXECUTED must never run again. When an exception
        // escapes after execution (gate/lens/banking path), the catch below emits error tool_results but
        // the loop re-enters with the SAME assistant message — re-running its tools (real side effects)
        // until the error cap (v4 flash/dna-insert: 1000 iterations). Leave the loop instead; the
        // post-loop synthesis (R29a) gives the model one call to answer over the error results.
        if (lastExecutedBatchUuid !== null && currentAssistantCanonicalMessage.uuid === lastExecutedBatchUuid) {
          console.error(`[Orchestrator Phase 2.5] Tool batch ${lastExecutedBatchUuid} already executed — an exception escaped after execution; NOT re-running the batch (leaving the tool loop).`);
          break;
        }
        lastExecutedBatchUuid = currentAssistantCanonicalMessage.uuid ?? null;
        toolCallIteration++;

        if (this.config.debug) {
          console.log(`[Orchestrator Phase 2.5] Iteration ${toolCallIteration}: Model requested ${toolUseBlocks.length} tool call(s)`);
        }

        // Loop detection: Check if we're repeating the same tool calls
        for (const toolUse of toolUseBlocks) {
          // Create a hash of tool name + input for comparison
          const inputHash = JSON.stringify(toolUse.input);
          const toolSignature = { name: toolUse.name, inputHash };

          recentToolCalls.push(toolSignature);

          // CONSECUTIVE byte-identical repeats only (2026-08-26 fix — the old
          // whole-turn occurrence count killed legitimate scattered repeats,
          // e.g. identical `npm test` after each fix; see ExactRepeatTracker).
          const matchCount = exactRepeatTracker.observe(toolUse.name, inputHash, this.pollHint(toolUse)); // R135b: Bash polls count only on identical results

          if (matchCount >= MAX_LOOP_REPETITIONS) {
            console.warn(
              `[Orchestrator Phase 2.5] Loop detected: Tool "${toolUse.name}" called ${matchCount} times with same input. Stopping to prevent infinite loop.`
            );
            console.warn(`[Orchestrator Phase 2.5] Repeated input: ${inputHash.substring(0, 100)}...`);

            // Break out of the main while loop (R137: flag, not a counter overwrite)
            loopBreak = true;
            this.recordLoopBreak(toolUse.name, matchCount, toolCallIteration);
            break;
          }
        }

        // Guard: if loop detection fired, actually exit the outer while loop.
        // Without this, `break` above only exits the inner for, and the full tool
        // batch still executes this iteration (defeats loop prevention).
        // Orphaned tool_use blocks are handled by orphan-recovery at loop exit.
        if (loopBreak || toolCallIteration >= MAX_TOOL_ITERATIONS) {
          break;
        }

        // Phase 2.5 Day 3: Execute tools with timeout support
        // 🔴 4.90.1: this OUTER abort must not race ShellTool's own deadline — ShellTool promotes a
        // still-running Bash to the background AT TOOL_TIMEOUT_MS (TOOL_TIMEOUT_MODE), and an outer
        // abort at the same instant made the promote inert (v4 pro/train-fasttext: 22 "cancelled",
        // 0 promotions). The outer timer is the last-resort cap for hung tools: it fires a grace
        // period AFTER the tool's own deadline.
        const abortController = new AbortController();
        // D-A (2026-09-04): outer cap must sit ABOVE the model's REQUESTED Bash timeout, not a static
        // ~150s, or a legit `Bash({ timeout: 250000 })` is killed before ShellTool's own promote-at-deadline.
        const outerDeadlineMs = resolveOuterToolDeadlineMs(toolUseBlocks, TOOL_TIMEOUT_MS, OUTER_TIMEOUT_GRACE_MS, this.subAgentBlockTimeoutMs, OUTER_TOOL_TIMEOUT_FLOOR_MS);
        const timeoutId = setTimeout(() => {
          console.warn(`[Orchestrator Phase 2.5] Tool execution timeout after ${outerDeadlineMs}ms`);
          abortController.abort();
        }, outerDeadlineMs);

        // Track which tool_use_ids have been processed to avoid duplicates in error handler
        const processedToolUseIds = new Set<string>();

        try {
          this.herdrReport('working', `tool:${toolUseBlocks[0]?.name ?? 'batch'}`); // R145
          // Secrets vault Phase 2: stored values never reach the model or the screen («secret:NAME»); identity without a vault.
          const toolResults = maskToolResults(await this.handleToolCallsWithHooks(toolUseBlocks, abortController.signal, structuredOutputState));
          this.testPostExecThrow(); // test-only fault injection for the re-execution guard (inert in prod)
          clearTimeout(timeoutId);
          notePollResults(exactRepeatTracker, toolUseBlocks, toolResults); // R137: poll repeats count only on identical STALLED output

          // Unified Outcome Ladder: observe each result's TRUE outcome (exit
          // codes, not wire is_error) and escalate on repeated failing
          // approaches. The strongest signal this batch is injected at the
          // signals block below; a 'break' rung ends the loop R29b-style.
          ladderSignal = null;
          {
            const inputById = new Map(toolUseBlocks.map((b) => [b.id, b.input]));
            for (const tr of toolResults) {
              if (tr.tool_name === 'EndTurn') continue;
              const input = inputById.get(tr.tool_use_id);
              if (input === undefined) continue;
              const outcome = classifyToolOutcome(tr.tool_name, input, tr);
              const ladder = loopLadder.observe(tr.tool_name, outcome);
              this.armLoopBlock(tr.tool_name, ladder, outcome);
              const sig = formatLadderSignal(tr.tool_name, ladder);
              if (sig) { ladderSignal = sig; ladderPollSteer = ladder.action === 'poll_steer'; }
              if (ladder.action === 'break') ladderBreak = sig;
              // Observability (backlog item 3): escalations are invisible in
              // the session record (signals inject post-persist) — bank each
              // rung as a decision-store event for the distiller.
              if (ladder.action === 'poll_steer') {
                // R135: bank the poll steering under its own kind (detail = probe identity + streak), never as a rung.
                const store = this.getDecisionStore();
                if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'poll_steer', toolName: tr.tool_name, detail: { probe: ladder.poll?.probe, waits: ladder.poll?.waits, waitSec: ladder.poll?.waitSec, iteration: toolCallIteration } }).catch(() => {});
              } else if (ladder.action !== 'none') {
                const store = this.getDecisionStore();
                if (store) {
                  void store
                    .recordEvent({
                      sessionId: this.currentSessionId ?? 'unknown',
                      kind: 'loop_escalation',
                      toolName: tr.tool_name,
                      detail: {
                        rung: ladder.action,
                        count: ladder.count,
                        approachHash: outcome.approachHash,
                        ...(outcome.family ? { family: outcome.family } : {}),
                      },
                    })
                    .catch(() => {});
                }
              }
            }
          }

          // File-history snapshots (Claude Code parity — previously built but
          // UNWIRED: FileCheckpointManager existed with zero markModified
          // callers and its snapshot message was discarded). Mark files
          // mutated by file-tools this batch, back them up, and RECORD the
          // snapshot in the session JSONL. Disk-only: the record is NOT
          // pushed into messageHistory, so it never reaches provider renders
          // this turn; resume-tolerance of the record type is proven (canon-
          // pulled Claude Code sessions carrying these records resume fine).
          // canon's touched tier-2 consumes snapshot.trackedFileBackups.
          if (this.fileCheckpointManager && this.currentSessionId) {
            try {
              let marked = false;
              for (const tu of toolUseBlocks) {
                const failed = toolResults.some(r => r.tool_use_id === (tu as any).id && r.is_error);
                const fp = (tu as any)?.input?.file_path;
                if (!failed && typeof fp === 'string' && /write|edit/i.test(String((tu as any).name))) {
                  this.fileCheckpointManager.markModified(fp);
                  marked = true;
                }
              }
              if (marked) {
                const snap = await this.fileCheckpointManager.createSnapshot(uuidv4());
                if (snap.snapshotMessage?.isSnapshotUpdate) {
                  await this.historyStore.appendMessage(this.currentSessionId, snap.snapshotMessage as any);
                }
              }
            } catch (e) {
              console.warn('[Orchestrator] file-history snapshot failed (non-fatal):', e);
            }
          }

          // R21 (2026-05-15): MAX_CONSECUTIVE_ERRORS now counts CONSECUTIVE
          // ITERATIONS WITH ZERO SUCCESSFUL TOOLS, not cumulative individual
          // failures. Parallel-heavy models (grok-4-1-fast-reasoning emits
          // 7-11 tools/iter) used to trip the threshold from exploration
          // noise — 2/6 failed in iter 1 + 1/11 in iter 2 = 3 cumulative =
          // loop killed before any code produced, even though 14/17 tools
          // succeeded. New rule: as long as ≥1 tool succeeded in the
          // iteration, the model is making progress — reset the counter.
          const errorCount = toolResults.filter(r => r.is_error).length;
          const successCount = toolResults.length - errorCount;
          if (errorCount > 0) {
            console.warn(`[Orchestrator Phase 2.5] ${errorCount}/${toolResults.length} tool(s) failed in iteration ${toolCallIteration}`);
          }
          if (toolResults.length > 0 && successCount === 0) {
            // All tools failed — model not making progress
            totalToolErrors++;
            if (totalToolErrors >= MAX_CONSECUTIVE_ERRORS) {
              console.error(`[Orchestrator Phase 2.5] ${totalToolErrors} consecutive all-fail iterations, stopping loop`);
              // Still process the error results to send back to the model
            }
          } else if (successCount > 0) {
            // At least one tool succeeded — model is making progress
            if (totalToolErrors > 0 && this.config.debug) {
              console.log(`[Orchestrator Phase 2.5] Error counter reset (${successCount}/${toolResults.length} tools succeeded)`);
            }
            totalToolErrors = 0;
          }

          // Stage 2: accumulate this turn's tool outputs (pre-pass so a
          // same-iteration Read is visible to a same-iteration EndTurn),
          // then verify any EndTurn call's citations against them. An
          // ungrounded verbatim_source is a regurgitated prior, not an
          // observation → reject the EndTurn (mutate its result into an
          // error the model must act on) and leave the gate unsatisfied.
          ev.noteToolResults(toolResults);
          // Stages 2/4/5 + effort tail — ONE implementation shared with the streaming loop (endTurnGates.ts, 4.91.0).
          if (!this.closedTools) evaluateEndTurnGates(ev, toolResults, toolUseBlocks, this.gateDeps());
          await this.adjudicateEndTurn(ev, toolResults, toolUseBlocks, effectiveModel); // endTurnResolver (dark unless CORTEX_ENDTURN_RESOLVER)
          const pendingImages = this.collectPendingImages(
            toolResults,
            (effectiveModel as { vision?: boolean }).vision === true,
          );
          await this.applyVisionHandoffs();

          // Create tool_result messages and add to history
          for (const toolResult of toolResults) {
            const toolResultMessageId = uuidv4();
        const toolResultMessage: Message = {
          ...this.ownResult(toolResult),
          uuid: toolResultMessageId,
          timestamp: new Date().toISOString(),
          type: 'user', // tool_result messages have role 'user'
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: toolResult.tool_use_id,
              tool_name: toolResult.tool_name,
              content: toolResult.content,
              is_error: toolResult.is_error,
              metadata: toolResult.metadata
            }]
          },
          timeline: {
            sessionId: this.currentSessionId,
            conversationId: this.currentConversationId,
            turnNumber: this.turnNumber + 1
          },
          model: {
            id: model.id,
            provider: model.provider,
            apiPattern: model.api.pattern
          }
        };

        // Record in timeline
        this.sessionTimeline.recordMessage(toolResultMessageId, 'user');

        // Add to history
        this.messageHistory.push(toolResultMessage);

        // Save to persistent storage
        await this.historyStore.appendMessage(this.currentSessionId, toolResultMessage);

        // Mark this tool_use_id as processed
        processedToolUseIds.add(toolResult.tool_use_id);

        // Progressive filter: record tool use for deferred loading
        if (this.effectiveDeferredLoading) {
          this.toolFilter.recordToolUse(toolResult.tool_name);
          // Record discovered tools from SearchTools results
          if (toolResult.tool_name === 'SearchTools' && !toolResult.is_error) {
            const content = typeof toolResult.content === 'string'
              ? toolResult.content
              : JSON.stringify(toolResult.content);
            this.toolFilter.recordDiscoveredTools(content);
          }
        }

        // Mentorship: check sequential tool calls for CodeExecute nudge
        if (this.mentorshipMiddleware && this.config.enableLocalCodeExecution) {
          const nudge = this.mentorshipMiddleware.checkSequentialToolCalls(
            this.currentSessionId, toolResult.tool_name, true
          );
          if (nudge && this.config.debug) {
            console.log(`[Orchestrator Mentorship] Sequential call nudge: ${nudge}`);
          }
        }

        if (this.config.debug) {
          console.log(`[Orchestrator Phase 2.5] Tool result saved: ${toolResult.tool_use_id} (error: ${toolResult.is_error || false})`);
          console.log(`[Orchestrator DEBUG] tool_name: ${toolResult.tool_name}, has_metadata: ${!!toolResult.metadata}, has_diff: ${!!toolResult.metadata?.diff}`);
        }

        // Phase 2 Mentorship: Track error pattern for pattern detection
        if (toolResult.is_error) {
          const errorMessage = typeof toolResult.content === 'string'
            ? toolResult.content
            : JSON.stringify(toolResult.content);
          this.trackErrorPattern(errorMessage);
        }

        // Reactive Mentorship: Check if error should trigger mentorship (via middleware)
        const mentorshipToolResult: MentorshipToolResult = {
          tool_use_id: toolResult.tool_use_id,
          content: typeof toolResult.content === 'string'
            ? toolResult.content
            : JSON.stringify(toolResult.content),
          is_error: toolResult.is_error || false
        };

        const middlewareContext: MiddlewareContext = {
          sessionId: this.currentSessionId,
          conversationId: this.currentConversationId,
          turnNumber: this.turnNumber,
          modelId: this.currentModelId,
          config: this.config
        };

        const shouldTriggerMentorship = this.mentorshipMiddleware
          ? this.mentorshipMiddleware.shouldTriggerMentorship(mentorshipToolResult, middlewareContext)
          : false;

        if (shouldTriggerMentorship) {
          if (this.config.debug) {
            console.log(`[Orchestrator Mentorship] Error detected, generating guidance...`);
          }

          try {
            // Find the tool name from the tool use blocks
            const toolUse = toolUseBlocks.find(t => t.id === toolResult.tool_use_id);
            const toolName = toolUse?.name || 'unknown';

            // Phase 2 Mentorship: Check if pattern detection should trigger
            const errorMessage = typeof toolResult.content === 'string'
              ? toolResult.content
              : JSON.stringify(toolResult.content);
            const errorPattern = this.extractErrorPattern(errorMessage);

            if (this.shouldTriggerPatternDetection(errorPattern)) {
              // Pattern detected - use pattern detection guidance
              await this.handlePatternDetection(errorPattern);
            } else {
              // Regular error - use standard error guidance
              const guidance = await this.helperMiddleware.generateErrorGuidance({
                toolName,
                toolUseId: toolResult.tool_use_id,
                error: toolResult.content,
                recentHistory: this.messageHistory,
                helperModelId: this.config.reactiveMentorship?.helperModelId
              });

              // Inject thinking block
              await this.injectThinkingBlock(guidance, 'error');

              if (this.config.debug) console.log(`[Orchestrator Mentorship] Error guidance injected for tool: ${toolName}`);
            }
          } catch (error: any) {
            console.error(`[Orchestrator Mentorship] Failed to generate error guidance:`, error.message);
          }
        }
      }

      // Budget signal injection: append to last tool_result so model sees it in context.
      // Brake on the GREATER of round-trips and total tool calls: R29b was tuned on
      // serial-calling models (deepseek, ~1 call/iteration) where the two are equal,
      // but parallel-batching models (grok: e.g. 44 calls across 16 iterations) would
      // otherwise never trip an iteration-based budget. recentToolCalls grows once per
      // actual tool call (loop-detection truncation window removed in R14/R49), so its
      // length is the true call count.
      const effectiveToolBudgetCount = Math.max(toolCallIteration, recentToolCalls.length);
      // Compute progress once; it gates BOTH the firm 1.5x signal and the hard cap
      // so neither commands a still-advancing model to stop.
      const progressStalled = isToolProgressStalled(recentToolCalls);
      const budgetSignal = computeToolBudgetSignal(effectiveToolBudgetCount, TOOL_BUDGET_SOFT, progressStalled);
      const diversityWarning = resolveFrameConfig(process.env).frame === 'terminus' ? null : this.getDiversityWarning(toolCallCounts); // R179: one tool by design — tool diversity is meaningless in the frame
      // #2: one-shot wall-clock warning at 90% of the deadline — tell the model to converge + EndTurn.
      // DARK deadline-exit-mentor (CORTEX_DEADLINE_EXIT_MENTOR): at the warn rung, a bounded mentor
      // may decide FINISH/RETIRE (end now, cleanly) or ACTION (one directed step) instead of the dumb
      // "wrap up" nudge; null/CONTINUE falls back to the normal nudge. Hard-floor break below stays.
      let timeSignal: string | null = null;
      // R151 HB-BUDGET-VISIBILITY: announce the wall budget once per 10% band (silent without a deadline; the warn rung owns >=90%).
      let budgetVisSignal: string | null = null;
      if (TURN_DEADLINE_MS > 0 && resolveBudgetVisibility()) {
        const elapsedForBand = Date.now() - loopStartMs;
        const band = budgetBand(elapsedForBand, TURN_DEADLINE_MS);
        if (band !== lastBudgetBand && timeBudgetState(elapsedForBand, TURN_DEADLINE_MS) === 'ok') {
          lastBudgetBand = band;
          budgetVisSignal = budgetVisibilityLine(elapsedForBand, TURN_DEADLINE_MS);
        }
      }
      if (!timeWarnFired && timeBudgetState(Date.now() - loopStartMs, TURN_DEADLINE_MS) === 'warn') {
        timeWarnFired = true;
        const de = await this.deadlineExitCheckpoint(
          this.lastRealUserText(),
          this.buildDeadlineWorkProduct(toolResults),
          TURN_DEADLINE_MS - (Date.now() - loopStartMs),
        );
        if (de?.shouldBreak) {
          const dstore = this.getDecisionStore();
          if (dstore) void dstore.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'deadline_exit_break', detail: { iteration: toolCallIteration } }).catch(() => {});
          break; // mentor-directed clean exit → post-loop synthesis (resolver bypassed via abnormal-exit)
        }
        timeSignal = de?.signal || timeBudgetWarnNudge(Date.now() - loopStartMs, TURN_DEADLINE_MS);
      }
      // R210 HB-PLATEAU-STOP (dark unless CORTEX_PLATEAU_STOP): PLATEAU_METRIC series → one stop reminder on a plateau (same carrier).
      const plateauSignal = this.observePlateau(toolResults, toolCallIteration, false);
      if (budgetSignal || diversityWarning || ladderSignal || timeSignal || budgetVisSignal || plateauSignal) {
        const signals = [budgetSignal, diversityWarning, ladderSignal, timeSignal, budgetVisSignal, plateauSignal].filter(Boolean).join('\n');
        const lastMsg = this.messageHistory[this.messageHistory.length - 1] as any;
        if (lastMsg?.message?.content?.[0]?.type === 'tool_result') {
          const block = lastMsg.message.content[0];
          const existing = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
          block.content = existing + '\n\n' + signals;
          this.invalidateTailUnitConversions(); // R221 safety net
          // Observability (backlog item 3, micro-suite defect #4): this
          // mutation happens AFTER the tool_result was persisted — the
          // durable session lacks the steering the model saw. Bank a
          // steering_injected event so harvest/distill sees it. Session rows
          // stay append-only (never rewritten).
          const store = this.getDecisionStore();
          if (store) {
            const kinds = [
              budgetSignal ? 'budget' : null,
              diversityWarning ? 'diversity' : null,
              ladderSignal ? (ladderPollSteer ? 'poll_steer' : 'ladder') : null,
              timeSignal ? 'time' : null,
              budgetVisSignal ? 'budget_visibility' : null,
              plateauSignal ? 'plateau' : null,
            ].filter(Boolean);
            void store
              .recordEvent({
                sessionId: this.currentSessionId ?? 'unknown',
                kind: 'steering_injected',
                detail: { kinds, iteration: toolCallIteration, chars: signals.length },
              })
              .catch(() => {});
          }
        }
        ladderSignal = null; // consumed — never re-inject on later iterations
      }
      // HB-COMPUTE-NUDGE (CORTEX_COMPUTE_NUDGE, dark): after a heavily-reasoned step, 'compute/test instead' at the same tail.
      this.injectComputeNudge(toolCallIteration, false);
      this.injectBrowserWallNudge(toolResults, toolCallIteration, false, toolUseBlocks);
      this.injectDirectBrowseNudge(toolCallIteration, false, toolUseBlocks);
      this.injectSourcesReminder(toolResults);
      // HB-TURN-STATUS (CORTEX_TURN_STATUS, dark): clock + context + bg shells at the TAIL of this round's newest tool_result.
      this.injectTurnStatus(loopStartMs, TURN_DEADLINE_MS, effectiveModel, toolCallIteration);

      // Ladder break (teach-then-break): the break instruction is already in
      // the tool result above; exit the loop R29b-style so the post-loop
      // synthesis net produces an honest final answer — never the blunt
      // toolCallIteration=MAX turn-kill of the exact-match detector.
      if (ladderBreak) {
        console.warn('[Orchestrator] LoopLadder break: repeated failing approach — forcing synthesis.');
        break;
      }

      // The person refused REFUSALS_BEFORE_ASKING actions this turn: stop trying and let the synthesis net close the turn with one question.
      if (this.refusals.endTurn) {
        if (this.config.debug) console.warn('[Orchestrator] the person refused twice this turn — ending the turn with a question.');
        break;
      }

      // R29b hard cap: a weaker model may ignore the firm budget reminders
      // and keep spinning (benchmark: deepseek 46 successful local calls,
      // 392s, zero deliverable). Force-stop at 2x the soft budget; the
      // post-loop R29a synthesis net then turns the gathered context into
      // an actual answer instead of returning a bare tool_use.
      // R29b hard cap is PROGRESS-GATED: force-stop only when the model is past
      // the budget AND cycling (re-issuing known calls). Diverse, advancing work
      // — a real long-running task — is never force-stopped here; it runs to
      // MAX_TOOL_ITERATIONS (the absolute ceiling). This prevents the flat cap
      // from severing legitimate long work just because it made many calls.
      if (effectiveToolBudgetCount >= TOOL_BUDGET_HARD && progressStalled) {
        console.warn(
          `[Orchestrator] R29b: hard cap + stalled progress ` +
          `(${effectiveToolBudgetCount} >= ${TOOL_BUDGET_HARD}; iterations=${toolCallIteration}, calls=${recentToolCalls.length}; ` +
          `recent calls cycling). Forcing synthesis.`,
        );
        break;
      }

      // #2 (2026-09-04) wall-clock break — UNCONDITIONAL (unlike R29b's progress-gate): a grinder
      // making novel-but-non-converging calls never trips the count/stall guards but burns to
      // MAX_TOOL_ITERATIONS (the loop-killed 24.8M-token tasks that drove the run's real cost). The
      // 90% warn above gave the model its chance; break now → post-loop R29a synthesis yields a
      // best-effort answer instead of a zero-deliverable timeout.
      if (timeBudgetState(Date.now() - loopStartMs, TURN_DEADLINE_MS) === 'break') {
        console.warn(`[Orchestrator] #2: turn wall-clock deadline reached (${TURN_DEADLINE_MS}ms) — forcing synthesis.`);
        const store = this.getDecisionStore();
        if (store) {
          void store.recordEvent({
            sessionId: this.currentSessionId ?? 'unknown',
            kind: 'time_budget_break',
            detail: { deadlineMs: TURN_DEADLINE_MS, elapsedMs: Date.now() - loopStartMs, iteration: toolCallIteration },
          }).catch(() => {});
        }
        break;
      }

      // Interleaved thinking: inject subtle reflection between tool iterations (iteration 2+)
      if (this.shouldUseInterleavedThinking() && this.helperMiddleware && toolCallIteration > 1) {
        try {
          const toolSummaries = toolResults.map((r: any) => ({
            toolName: r.tool_name || 'unknown',
            isError: r.is_error || false,
            summary: (typeof r.content === 'string' ? r.content : JSON.stringify(r.content)).slice(0, 200)
          }));

          const guidance = await this.helperMiddleware.generateInterleavedContinuationThinking({
            userMessage: userContent,
            toolResults: toolSummaries,
            iterationNumber: toolCallIteration,
            recentHistory: this.messageHistory,
            helperModelId: this.config.reactiveMentorship?.helperModelId
          });

          await this.injectThinkingBlock(guidance, 'interleaved');
          if (this.config.debug) console.log(`[Orchestrator Mentorship] Interleaved continuation thinking injected (iteration ${toolCallIteration})`);
        } catch (error: any) {
          console.error(`[Orchestrator Mentorship] Interleaved continuation thinking failed:`, error.message);
        }
      }

      // Item 7: attach any ReadImage images as a user message so the
      // continuation request carries them (after the signals block — it
      // targets the LAST message being a tool_result).
      await this.injectImageUserMessage(pendingImages, effectiveModel);

      // Send tool results back to model and get continuation response
      // Proactive context management - ensure history fits before continuation
      await this.ensureHistoryFitsModel(effectiveModel);

      this.deliverPid1NoteAtBoot(); // R209 HB-CONTAINER-PID1 (dark unless CORTEX_PID1_GUARD): PID 1 note on the boot observation
      this.deliverPlateauInstructionAtBoot(); // R210 HB-PLATEAU-STOP (dark unless CORTEX_PLATEAU_STOP): PLATEAU_METRIC instruction

      // Anchor lift (BASH_PLUS_SPEC.md P0): the first tool call has executed —
      // this continuation is the first tool_result boundary, so the session's
      // full profile applies from here. Rebuild from allTools because the
      // armed anchor narrowed toolsToUse at assembly. (When deferred loading
      // is on, the re-filter block below performs the rebuild.)
      if (
        !this.anchorLifted &&
        anchorAppliesToProcess(process.env) &&
        resolveToolAnchor(process.env, this.cardAnchorProfile) &&
        // Persist frame (backlog item 5): the anchored surface IS the session
        // surface — never lift, never deliver the deferred corpus.
        resolveFrameProfile(process.env, this.cardFrameProfile) !== 'persist'
      ) {
        this.anchorLifted = true;
        if (!(this.effectiveDeferredLoading && !isPTCEnabled)) {
          toolsToUse = allTools;
          if (structuredOutputState) {
            toolsToUse = ensureStructuredOutputTool(toolsToUse, structuredOutputState);
          }
        }
        // P6 deferral: the static corpus arrives at the same boundary as the
        // full tool catalog (no-op unless CORTEX_PROMPT_MASS=defer).
        await this.deliverDeferredCorpusAtLift(effectiveModel);
        this.deliverLiftNudge(allTools, effectiveModel); // A′ proposal-1: SearchTools/AskForAdvice signpost at lift
        this.maybeAuthorRequirementLedgerAtLift(); // R187: the stated-requirement ledger, authored in the background at lift — BEFORE the plan call so it is ready to ride with the plan
        await this.deliverLiftPlanAtLift(effectiveModel, allTools); // LIFT_MENTOR_PLANNER: bounded mentor-planner at lift (dark unless CORTEX_LIFT_PLAN)
        this.maybeAuthorSpecChecksAtLift(); // R174b: blind spec checks authored in the background at lift (CORTEX_JUDGE_SPEC_TESTS_AT=lift)
        if (this.config.debug) console.log('[Anchor] lifted at first tool_result boundary — session profile applies');
      }

      // Re-filter tools after SearchTools discovery so newly discovered tools
      // are included in the continuation request's tools array
      if (this.effectiveDeferredLoading && !isPTCEnabled) {
        const beforeCount = toolsToUse.length;
        toolsToUse = this.toolFilter.getFilteredTools(allTools, { appendOnly: resolveAppendOnlyTools() });
        if (process.env.CORTEX_DEBUG_TOOLS) console.error(`[debug-tools] request tools=${toolsToUse.length} mcp=${toolsToUse.filter((t: any) => String(t.name).includes('__')).map((t: any) => t.name).join(',') || '(none)'} pinned=${[...this.directPinnedServers].join(',') || '(none)'}`);
        // StructuredOutput: the re-filter rebuilds from allTools (which never
        // contained the request-scoped tool) — re-append so it stays present
        // on every request of the turn.
        if (structuredOutputState) {
          toolsToUse = ensureStructuredOutputTool(toolsToUse, structuredOutputState);
        }
        if (this.config.debug && toolsToUse.length !== beforeCount) {
          console.log(`[Deferred] Tools re-filtered: ${beforeCount} → ${toolsToUse.length} (${toolsToUse.map(t => t.name).join(', ')})`);
        }
      }

      // Input-slicing for stateful Responses API: when previous_response_id is set,
      // send ONLY items added since that response (per XAI docs — the server already
      // has everything up to lastResponseId; re-sending duplicates confuses it and
      // wastes tokens/cache).
      const canSliceInput =
        this.chainUsableFor(effectiveModel) &&
        effectiveModel.api.pattern === 'responses' &&
        this.messageCountAtLastResponse > 0 &&
        this.messageCountAtLastResponse <= this.messageHistory.length;
      const continuationHistorySource = canSliceInput
        ? this.messageHistory.slice(this.messageCountAtLastResponse)
        : this.messageHistory;
      // §13-B2: re-evaluate the forced mentor choice on THIS continuation — thrash develops HERE
      // (turnNumber ≥ 1 with accumulating failing outcomes), NOT on the initial request (turnNumber 0
      // where the window is empty). Attaching it only to the initial assembly made the force unreachable.
      const continuationForcedChoice = await this.resolveForcedMentorChoice(toolsToUse, toolCallIteration);
      // R153: resolve the effort ONCE (the backoff/pulse counters are consumed per call, not per build).
      const continuationEffort = this.consumeReasoningBackoff() ?? this.consumeEffortPulse() ?? this.nextRampEffort() ?? options.parameters?.reasoningEffort; // R153 backoff > effort pulse > HB-EFFORT-RAMP > request param > card

      // R154: the request is built by a closure so the image-rejection heal can rebuild it from the
      // (stubbed) history and retry once. Byte-identical request when no heal is needed.
      const buildContinuationRequest = (): PreparedRequest => {
        const continuationCanonicalHistory = this.convertToCanonicalMessages([...continuationHistorySource]);
        const req = this.gatewayTranslation.prepareRequest(
          continuationCanonicalHistory,
          toolsToUse,
          effectiveModel,
          {
            temperature: options.parameters?.temperature,
            maxTokens: options.parameters?.maxTokens,
            topP: options.parameters?.topP,
            reasoningEffort: continuationEffort,
            stream: options.streaming,
            staticSystemPrompt: this.currentStaticSystemPrompt, // R28
            conversationId: this.currentConversationId, // R28b
            toolChoice: continuationForcedChoice // §13-B2 forced mentor tool_choice (continuation)
          }
        );

        // Stateful Responses API: chain with previous_response_id for server-side reasoning preservation
        if (this.lastResponseId && effectiveModel.api.pattern === 'responses') {
          req.previousResponseId = this.lastResponseId;
        }

        // Cache-routing conversation id
        req.conversationId = this.currentSessionId;

        // PTC: Override tools with defer_loading + PTC system tools on continuation
        if (isPTCEnabled && toolsToUse && toolsToUse.length > 0) {
          req.tools = this.gatewayTranslation.prepareToolsWithPTC(toolsToUse, effectiveModel);
          (req.parameters as any).enablePTC = true;
        }
        return req;
      };

      if (canSliceInput && this.config.debug) {
        console.log(`[Orchestrator Phase 2.5] Input-sliced for previous_response_id: sent ${continuationHistorySource.length}/${this.messageHistory.length} messages`);
      }

      if (this.config.debug) {
        console.log(`[Orchestrator Phase 2.5] Sending tool results back to model for continuation...`);
      }

      // Send continuation request with retry logic (network ladder inside; image-rejection heal around it — R154)
      const continuationApiResponse = await this.sendWithImageHeal(buildContinuationRequest, effectiveModel, 'continuation_api_call');

      // Convert continuation response
      const continuationConvertedResponse = this.gatewayTranslation.convertResponse(
        continuationApiResponse.data,
        effectiveModel,
        {
          sessionId: this.currentSessionId,
          conversationId: this.currentConversationId,
          turnNumber: this.turnNumber + 1
        }
      );

      // Track continuation response ID for stateful chaining
      if (effectiveModel.api.pattern === 'responses' && continuationApiResponse.data?.id) {
        this.lastResponseId = continuationApiResponse.data.id;
        this.lastResponseIdProvider = effectiveModel.provider; // R20a
      }

      // Extract continuation assistant message
      if (!continuationConvertedResponse.messages || continuationConvertedResponse.messages.length === 0) {
        throw new Error('No continuation response from provider');
      }

      const continuationAssistantCanonicalMessage = continuationConvertedResponse.messages[0]!;
      const continuationAssistantMessageId = continuationAssistantCanonicalMessage.uuid;

      // Convert to Message type for history
      const continuationAssistantMessage: Message = {
        ...this.own(continuationAssistantCanonicalMessage.content),
        uuid: continuationAssistantMessageId,
        timestamp: continuationAssistantCanonicalMessage.timestamp,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: continuationAssistantCanonicalMessage.content as any
        },
        timeline: {
          sessionId: this.currentSessionId,
          conversationId: this.currentConversationId,
          turnNumber: this.turnNumber + 1
        },
        model: {
          id: effectiveModel.id,
          provider: effectiveModel.provider,
          apiPattern: effectiveModel.api.pattern
        },
        ...(continuationConvertedResponse.usage && { usage: continuationConvertedResponse.usage })
      };

      // Record in timeline
      this.sessionTimeline.recordMessage(continuationAssistantMessageId, 'assistant');

      // Add to history
      this.messageHistory.push(continuationAssistantMessage);

      // Input-slicing checkpoint: server has "seen" everything up through this message.
      this.messageCountAtLastResponse = this.messageHistory.length;

      // Save to persistent storage
      await this.historyStore.appendMessage(this.currentSessionId, continuationAssistantMessage);

      // Accumulate + persist cache metrics from the continuation call. Tool-call
      // continuations produce their own cache-read/creation numbers; without this,
      // sessions with many tool iterations report only the initial-request metrics.
      if (continuationConvertedResponse.usage) {
        this.cacheMetricsAccumulator.addUsage(continuationConvertedResponse.usage, effectiveModel.provider);
        this.noteRequestUsage(continuationConvertedResponse.usage); // R132
        this.persistCacheMetrics(effectiveModel.id).catch(err => {
          if (this.config.debug) {
            console.warn('[Orchestrator] Failed to persist cache metrics (continuation):', err);
          }
        });
      }

          // Update current message for next iteration
          currentAssistantMessage = continuationAssistantMessage;
          currentAssistantCanonicalMessage = continuationAssistantCanonicalMessage;
          lastStopReason = continuationConvertedResponse.stopReason; // R153

          // Phase 2.5 Day 3: Stop if too many errors accumulated
          if (totalToolErrors >= MAX_CONSECUTIVE_ERRORS) {
            console.warn(`[Orchestrator Phase 2.5] Stopping loop due to accumulated errors`);
            break;
          }

        } catch (toolError: any) {
          // Phase 2.5 Day 3: Handle timeout or execution errors
          clearTimeout(timeoutId);

          const errorMessage = toolError.message || 'Unknown error during tool execution';
          const isTimeout = toolError.name === 'AbortError';
          this.lastToolLoopError = String(errorMessage).slice(0, 300); // R150 observability
          const errorContent = isTimeout
            ? `Tool execution timed out after ${TOOL_TIMEOUT_MS}ms. Try a different approach — use more targeted commands (narrow paths, add --max-count/head limits, filter early), break large work into smaller steps, or use a different tool. Repeating the same command will hit the same timeout.`
            : `Tool execution failed with exception: ${errorMessage}`;

          // CRITICAL FIX: Save error tool_results to prevent orphaned tool_use blocks
          // When handleToolCalls throws an exception, we must still save tool_results
          // to maintain conversation integrity (tool_use must always be followed by tool_result)
          // BUT: Skip tool_use_ids that already have results saved (to avoid duplicates)
          for (const toolUse of toolUseBlocks) {
            // Skip if this tool already has a result saved
            if (processedToolUseIds.has(toolUse.id)) {
              if (this.config.debug) {
                console.log(`[Orchestrator] Skipping error tool_result for ${toolUse.name} (${toolUse.id}) - already processed`);
              }
              continue;
            }

            const toolResultMessageId = uuidv4();
            const toolResultMessage: Message = {
              uuid: toolResultMessageId,
              timestamp: new Date().toISOString(),
              type: 'user',
              message: {
                role: 'user',
                content: [{
                  type: 'tool_result',
                  tool_use_id: toolUse.id,
                  content: errorContent,
                  is_error: true
                }]
              },
              timeline: {
                sessionId: this.currentSessionId,
                conversationId: this.currentConversationId,
                turnNumber: this.turnNumber + 1
              },
              model: {
                id: model.id,
                provider: model.provider,
                apiPattern: model.api.pattern
              }
            };

            // Record in timeline
            this.sessionTimeline.recordMessage(toolResultMessageId, 'user');

            // Add to history
            this.messageHistory.push(toolResultMessage);

            // Save to persistent storage
            await this.historyStore.appendMessage(this.currentSessionId, toolResultMessage);

            if (this.config.debug) {
              console.log(`[Orchestrator] Saved error tool_result for failed tool: ${toolUse.name} (${toolUse.id})`);
            }
          }

          // Phase 2.8 / #21: classify error and bail on unrecoverable
          // shapes. Capacity errors (context / rate-limit) and structural
          // 400s (signature-less thinking, orphaned tool_result) both
          // produce the same failure on retry — burning iterations and
          // input tokens. The classifier was extracted to
          // `apiErrorClassifier.ts` for testability.
          const errorCategory = classifyApiError(errorMessage);
          if (errorCategory !== 'recoverable') {
            const label = errorCategory === 'structural'
              ? 'Structural request error'
              : 'Capacity error';
            console.error(`[Orchestrator Phase 2.8] Fatal API error (${label}), stopping loop:`, errorMessage);
            if (errorCategory === 'capacity') {
              console.error(`[Orchestrator Phase 2.8] Consider enabling message compaction or reducing tool output size`);
            } else {
              console.error(`[Orchestrator Phase 2.8] Unrecoverable request shape — retrying with the same history will produce the same error.`);
            }
            break;
          }

          if (toolError.name === 'AbortError') {
            console.error(`[Orchestrator Phase 2.5] Tool execution timed out — error tool_result sent to model for retry with different approach`);
          } else {
            console.error(`[Orchestrator Phase 2.5] Error in tool execution iteration ${toolCallIteration}:`, toolError.message);
          }

          // Increment error counter and decide whether to continue.
          // Timeouts count toward MAX_CONSECUTIVE_ERRORS — 3 consecutive timeouts will break the loop.
          // This lets the model recover from a slow command while still preventing runaway retry loops.
          totalToolErrors++;

          if (totalToolErrors >= MAX_CONSECUTIVE_ERRORS) {
            console.error(`[Orchestrator Phase 2.5] Too many errors, stopping loop`);
            break;
          }

          // Continue to next iteration - model might recover
          if (this.config.debug) {
            console.log(`[Orchestrator Phase 2.5] Continuing to next iteration after error`);
          }
        }

      } catch (loopError: any) {
        // Phase 2.5 Day 3: Catch-all for unexpected errors in loop
        console.error(`[Orchestrator Phase 2.5] Unexpected error in multi-turn loop:`, loopError.message);
        this.lastToolLoopError = String(loopError?.message ?? loopError).slice(0, 300); // R150 observability

        // Break out of loop on unexpected errors
        break;
      }
    }

    // Warn if we hit max iterations (or the exact-repeat breaker ended the loop — R137)
    if (loopBreak) {
      console.warn(`[Orchestrator Phase 2.5] Exact-repeat breaker ended the tool loop at iteration ${toolCallIteration}. Stopping loop.`);
      this.herdrReport('idle', this.herdrTurnLabel); // R145: loop-break exit
    } else if (toolCallIteration >= MAX_TOOL_ITERATIONS) {
      console.warn(`[Orchestrator Phase 2.5] Max tool iterations (${MAX_TOOL_ITERATIONS}) reached. Stopping loop.`);
      this.herdrReport('idle', this.herdrTurnLabel); // R145: max-iteration exit
    }

    // R29a: post-loop synthesis net. The tool loop can exit with the final
    // assistant turn being a bare tool_use / thinking-only and ZERO text for
    // ANY reason (MAX_CONSECUTIVE_ERRORS, loop detection, max iterations) —
    // not just the no-tool_use path R18b covers. Without this, the
    // orchestrator returns content=[tool_use] and the user gets nothing
    // (observed: deepseek-chat in the 6-surface benchmark, 16 tools, 0
    // deliverable). Force ONE tools-suppressed synthesis turn. Reuses the
    // R18b call pattern; convertToCanonicalMessages already backfills
    // orphaned tool_results so a trailing unexecuted tool_use is safe.
    // Edge case: the loop can also force-exit (loop detection / hard cap /
    // max iterations) while the final turn is a SHORT PREAMBLE + unexecuted
    // tool_use ("Let me search for X..." then a batch of tool calls). That has
    // visible text, so the bare !hasVisibleAssistantText check misses it and the
    // user gets a preamble instead of an answer. A trailing tool_use at the
    // post-loop point only happens on an abnormal exit (a normal completion
    // returns NO tool_use), so it is a reliable "interrupted mid-action" signal.
    if (shouldForceSynthesis(currentAssistantCanonicalMessage.content, emptyResponseRetryUsed)) {
      emptyResponseRetryUsed = true;
      logTurnCheck(
        `[Orchestrator] R29a: loop exited without a delivered answer ` +
        `(iteration=${toolCallIteration}). Forcing one tools-suppressed synthesis turn.`,
        'warn', this.config.debug,
      );
      // Item 13a: the R29a path structurally bypasses the EndTurn gate (it
      // runs post-loop with tools suppressed). When the gate was armed and
      // owed an attestation, make the un-attested pass VISIBLE.
      if (endTurnGateEnabled && ev.usedTools && !ev.endTurnCalled) {
        const store = this.getDecisionStore();
        if (store) {
          void store.recordEvent({
            sessionId: this.currentSessionId ?? 'unknown',
            kind: 'endturn_gate_fallback',
            detail: { reason: 'abnormal-exit-bypass', iteration: toolCallIteration, error: this.lastToolLoopError || undefined },
          }).catch(() => {});
        }
      }
      try {
        const synthUserMessage: Message = {
          ...this.own([{ type: 'text', text: CLOSING_ANSWER_INSTRUCTION }]),
          uuid: uuidv4(),
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            content: [{
              type: 'text',
              text: this.closedTools ? CLOSING_ANSWER_INSTRUCTION : this.refusals.endTurn ? refusalSynthesisReminder() : '<system-reminder>You stopped without giving a final answer. Provide your complete answer now in plain text — summarize your findings and deliver the requested result. Enumerate each requirement STATED in the task: which are satisfied (and how you verified each) and which are NOT — never imply completion you cannot ground. Do NOT call any tools.</system-reminder>',
            }],
          },
          timeline: {
            sessionId: this.currentSessionId,
            conversationId: this.currentConversationId,
            turnNumber: this.turnNumber + 1,
          },
          model: {
            id: effectiveModel.id,
            provider: effectiveModel.provider,
            apiPattern: effectiveModel.api.pattern,
          },
        } as any;
        this.messageHistory.push(synthUserMessage);
        await this.historyStore.appendMessage(this.currentSessionId, synthUserMessage);

        await this.ensureHistoryFitsModel(effectiveModel);
        const synthEffort = this.consumeReasoningBackoff() ?? options.parameters?.reasoningEffort; // R153 backoff > request param
        const buildSynthRequest = (): PreparedRequest => { // R154: rebuildable for the image-rejection heal
          const synthCanonicalHistory = this.convertToCanonicalMessages(this.chainedHistoryForApi(effectiveModel)); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = full history)
          const req = this.gatewayTranslation.prepareRequest(
            synthCanonicalHistory,
            // Tools suppressed — the model MUST produce text, not call more tools.
            // NOTE (structured-output constraint, 2026-08-02): this is R29a's
            // plain-text escape hatch for tool-loop EXHAUSTION (30+ calls). A
            // jsonSchema turn that gets here degrades to text; StructuredOutput
            // is deliberately NOT re-forced (this terminal synth turn has no
            // tool-interception, so a StructuredOutput call would go uncaptured —
            // worse than the graceful text fallback + structuredOutput.valid=false).
            this.closingTools(effectiveModel),
            effectiveModel,
            {
              temperature: options.parameters?.temperature,
              maxTokens: options.parameters?.maxTokens,
              topP: options.parameters?.topP,
              reasoningEffort: synthEffort,
              stream: options.streaming,
              staticSystemPrompt: this.currentStaticSystemPrompt, // R28
              conversationId: this.currentConversationId, // R28b
            },
          );
          if (this.lastResponseId && effectiveModel.api.pattern === 'responses') {
            req.previousResponseId = this.lastResponseId;
          }
          this.forbidClosingCalls(req, effectiveModel);
          req.conversationId = this.currentSessionId;
          return req;
        };

        const synthApiResponse = await this.sendWithImageHeal(buildSynthRequest, effectiveModel, 'r29a_synthesis_retry');

        const synthConverted = this.gatewayTranslation.convertResponse(
          synthApiResponse.data,
          effectiveModel,
          {
            sessionId: this.currentSessionId,
            conversationId: this.currentConversationId,
            turnNumber: this.turnNumber + 1,
          },
        );

        if (effectiveModel.api.pattern === 'responses' && synthApiResponse.data?.id) {
          this.lastResponseId = synthApiResponse.data.id;
          this.lastResponseIdProvider = effectiveModel.provider; // R20a
        }

        if (synthConverted.messages && synthConverted.messages.length > 0) {
          const synthAssistantCanonical = synthConverted.messages[0]!;
          const synthAssistantMessage: Message = {
            ...this.own(synthAssistantCanonical.content),
            uuid: synthAssistantCanonical.uuid,
            timestamp: synthAssistantCanonical.timestamp,
            type: 'assistant',
            message: {
              role: 'assistant',
              content: synthAssistantCanonical.content as any,
            },
            timeline: {
              sessionId: this.currentSessionId,
              conversationId: this.currentConversationId,
              turnNumber: this.turnNumber + 1,
            },
            model: {
              id: effectiveModel.id,
              provider: effectiveModel.provider,
              apiPattern: effectiveModel.api.pattern,
            },
            ...(synthConverted.usage && { usage: synthConverted.usage }),
          } as any;
          this.messageHistory.push(synthAssistantMessage);
          this.markChainedResponseCheckpoint(effectiveModel); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = no-op)
          await this.historyStore.appendMessage(this.currentSessionId, synthAssistantMessage);
          this.sessionTimeline.recordMessage(synthAssistantMessage.uuid, 'assistant');
          if (synthConverted.usage) {
            this.cacheMetricsAccumulator.addUsage(synthConverted.usage, effectiveModel.provider);
            this.noteRequestUsage(synthConverted.usage); // R132
          }
          currentAssistantMessage = synthAssistantMessage as any;
          currentAssistantCanonicalMessage = synthAssistantCanonical;
          lastStopReason = synthConverted.stopReason; // R153
        }
      } catch (synthErr: any) {
        // Synthesis is best-effort: a failure must not crash the turn. Return
        // whatever the loop produced (still no text, but no worse than before).
        console.warn(`[Orchestrator] R29a synthesis turn failed: ${synthErr?.message || synthErr}`);
      }
    }

    // Lifecycle hooks: Stop (turn end) — its context is delivered with the next request.
    await this.runStopHooks();

    // Clean up ephemeral mentorship messages — they served their purpose during this turn
    this.cleanupEphemeralMessages();

    // 15. Update turn number
    this.turnNumber += 2; // User + Assistant

    // Phase 2.4: Extract server-side tool metadata (if applicable)
    const serverSideMetadata = extractServerSideMetadata(effectiveModel.provider, apiResponse.data);
    if (this.config.debug) console.log('[Orchestrator] Server-side metadata extracted:', serverSideMetadata ? 'YES' : 'NO');

    // 2026-10-18: bank every provider server-side call as a decision event (engagement evidence + cost attribution). Before this the only
    // trace of an x_thread_fetch was a text annotation in the merged message; usage.serverSideToolsUsed showed the LAST request only.
    if (serverSideMetadata && serverSideMetadata.toolCalls.length > 0) {
      const details = (convertedResponse.usage as { serverSideToolUsageDetails?: Record<string, number> } | undefined)?.serverSideToolUsageDetails;
      for (const tc of serverSideMetadata.toolCalls) {
        try {
          this.gateDeps().recordEvent('server_side_tool', { provider: effectiveModel.provider, name: tc.name, status: tc.status, args: String(tc.arguments ?? '').slice(0, 300), ...(details ? { details } : {}) }, tc.name);
        } catch { /* best-effort */ }
      }
    }

    if (serverSideMetadata && this.config.debug) {
      console.log('[Orchestrator] Server-side tool metadata detected:', {
        autonomousExecution: serverSideMetadata.autonomousExecution,
        toolCalls: serverSideMetadata.toolCalls.length,
        citations: serverSideMetadata.citations?.length || 0,
        toolUsage: Object.keys(serverSideMetadata.toolUsage).length
      });
    }

    // 16a. Auto-record turn metrics into the routing matrix (fire-and-forget)
    if (this.config.modelRouter?.autoRecord) {
      try {
        const classification = classifyTask(userContent);
        const usage = convertedResponse.usage || { inputTokens: 0, outputTokens: 0 };
        const rawContent = currentAssistantCanonicalMessage.content as unknown;
        const hasText = typeof rawContent === 'string'
          ? (rawContent as string).length > 0
          : hasVisibleAssistantText(rawContent as any[]);
        this.getRouterMatrix().record({
          modelId: model.id,
          taskType: classification.taskType,
          toolCallCount: toolCallIteration,
          inputTokens: usage.inputTokens || 0,
          outputTokens: usage.outputTokens || 0,
          latencyMs: Date.now() - turnStartMs,
          pass: hasText,
          qualitativeScore: hasText ? 75 : 0,
        });
      } catch (routerErr: unknown) {
        console.warn('[ModelRouter] Auto-record failed:', (routerErr as Error)?.message || routerErr);
      }
    }

    // 16a. Turn summary & prediction (fire-and-forget-ish, but we await to include in response)
    let turnSummaryData: { summary: string; prediction: string } | undefined;
    if (process.env.TURN_SUMMARY_PREDICTION === 'true' && this.helperMiddleware) {
      try {
        const assistantText = Array.isArray(currentAssistantCanonicalMessage.content)
          ? (currentAssistantCanonicalMessage.content as any[])
              .filter((b: any) => b.type === 'text' && typeof b.text === 'string')
              .map((b: any) => b.text)
              .join('')
          : String(currentAssistantCanonicalMessage.content ?? '');
        const toolNames = allExecutedToolUses.map((t: any) => t.name);
        turnSummaryData = await this.helperMiddleware.generateTurnSummaryAndPrediction({
          lastAssistantText: assistantText,
          lastUserText: userContent,
          toolsUsed: toolNames,
        });
        // Hold the prediction; scored against the ACTUAL next user message at the
        // next sendMessage (graduation-signal capture, Decision Capture Layer §5).
        if (turnSummaryData?.prediction) {
          this.pendingTurnPrediction = {
            sessionId: this.currentSessionId,
            turnNumber: this.turnNumber,
            predictorModel: process.env.HELPER_MODEL_ID || 'deepseek-flash',
            summary: turnSummaryData.summary || null,
            prediction: turnSummaryData.prediction,
            predictedAtMs: Date.now(),
          };
        }
      } catch (err: unknown) {
        if (this.config.debug) {
          console.warn('[Orchestrator] Turn summary generation failed:', (err as Error)?.message);
        }
      }
    }

    // Reactive canon capture (opt-in via CANON_AUTO_SYNC): the node analog of the
    // browser's recordSessionTurn → scheduleCanonSync. Debounced + fire-and-forget —
    // a capture failure must never affect the turn (same contract as the prediction
    // side effect above). No-op unless the env flag is set.
    if (process.env.CANON_AUTO_SYNC) {
      void import('../canon/index.js').then((m) => m.scheduleCanonSync()).catch(() => {});
    }

    // 16. Build orchestrator response (use final message from multi-turn loop)
    // Include all executed tool uses from all iterations (not just final message)
    this.herdrReport('idle', this.herdrTurnLabel); // R145: turn returned
    this.bankTurnStatusEvent(false); // HB-TURN-STATUS
    // R190: the whole session's tokens — every main request (exact) + helper/mentor calls (estimated) — not the last request's.
    // Snapshotted ONCE for both usage.session and metadata.sessionUsage (parity: the streaming loop banks one session_usage event per
    // turn; the second snapshot here banked a duplicate row — surfaced by the P0 ratchet once its read waited for the store, 2026-10-07).
    const sessionUsageSnapshot = this.snapshotSessionUsage();
    return {
      messageId: currentAssistantMessage.uuid,
      content: currentAssistantCanonicalMessage.content,
      toolUses: allExecutedToolUses,
      usage: {
        ...(convertedResponse.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
        session: sessionUsageSnapshot,
      },
      model: {
        id: model.id,
        provider: model.provider
      },
      metadata: {
        conversationId: this.currentConversationId,
        sessionUsage: sessionUsageSnapshot, // R190
        usedHelperModel,
        compactionTriggered: usedHelperModel,
        serverSideTools: serverSideMetadata || undefined,
        // Phase 2.5 Day 2: Multi-turn tool execution metadata
        toolCallIterations: toolCallIteration,
        multiTurnToolExecution: toolCallIteration > 0,
        // StructuredOutput (grok-build port): surfaced whenever the caller
        // set options.jsonSchema — deterministic even if the tool was never called.
        ...(structuredOutputState
          ? { structuredOutput: finalizeStructuredOutput(structuredOutputState) }
          : {}),
        // Served-model drift (2026-08-01): provider served a different backend
        // than the requested slug (see GatewayTranslationLayer.convertResponse).
        ...(convertedResponse?.servedModelDrift
          ? { servedModel: convertedResponse.servedModel, servedModelDrift: true }
          : {}),
        ...(usedHelperModel ? helperModelMetadata : {}),
        ...(turnSummaryData ? {
          turnSummary: turnSummaryData.summary,
          nextActionPrediction: turnSummaryData.prediction,
        } : {}),
      }
    };
  }

  /**
   * Stream a message response with real-time chunks
   *
   * Phase 2.7: True Streaming Implementation
   * - Yields chunks in real-time for UI updates
   * - Uses SDK streaming (Anthropic MessageStream, OpenAI stream)
   * - Gets final accumulated message from SDK
   * - Uses EXISTING adapter conversion for final message
   * - Saves to history using EXISTING flow
   */
  async *streamMessage(
    content: string | any[],
    options: SendMessageOptions = {}
  ): AsyncGenerator<StreamChunk, void, unknown> {
    // Validate session initialized
    if (!this.currentSessionId || !this.sessionTimeline) {
      throw new Error('Session not initialized. Call createSession() first.');
    }
    // Lifecycle hooks — same as sendMessage (deferred SessionStart, UserPromptSubmit block).
    const promptBlock = await this.runTurnStartHooks(content);
    if (promptBlock !== null) {
      yield { type: 'text_delta' as const, delta: this.hookBlockedText(promptBlock) } as StreamChunk;
      yield { type: 'message_stop' as const, data: { usage: { inputTokens: 0, outputTokens: 0 }, hookBlocked: { event: 'UserPromptSubmit', reason: promptBlock } } } as StreamChunk;
      return;
    }
    this.applyOutputCap(options); // HB-OUTPUT-CAP (dark)

    // Graduation-signal capture (Decision Capture Layer §5) — same as sendMessage:
    // score the previous turn's prediction against THIS user message + record.
    if (this.pendingTurnPrediction && this.pendingTurnPrediction.sessionId === this.currentSessionId) {
      try {
        const { scoreAndRecordTurnPrediction, flattenUserContent } = await import('../training/TurnPredictionStore.js');
        const recRoot = process.env.PROJECT_ROOT || this.config.projectPath || this.config.workingDirectory || process.cwd();
        scoreAndRecordTurnPrediction(recRoot, this.pendingTurnPrediction, flattenUserContent(content), Date.now(), options.prefillProvenance ?? 'none');
      } catch { /* recording must never affect the turn */ }
    }
    this.pendingTurnPrediction = null;

    const turnStartMs = Date.now();

    // Responses API chain — preserve across user turns (same as sendMessage path).
    // Input slicing now ensures we send only new items when previousResponseId is set.

    // 1-6. Same preparation as sendMessage (lines 340-404)
    // Get model
    const modelId = options.modelId || this.currentModelId;
    if (!modelId) {
      throw new Error('No model specified and no current model set');
    }
    this.turnModelId = modelId;

    // Central lookup — includes the back-compat alias fallback (deprecated
    // names like deepseek-chat resolve to their successor cards).
    const model = this.getModel(modelId);

    // === MENTORSHIP HOOKS (mirroring sendMessage lines 501-538) ===

    // 1. Periodic review check
    if (this.shouldTriggerPeriodicReview()) {
      await this.handlePeriodicReview();
    }

    // 2. Keyword detection (@ultrathink, @analyze, @rethink, @mentor)
    const mentorshipKeyword = this.detectMentorshipKeyword(content);
    if (mentorshipKeyword) {
      if (this.config.debug) {
        console.log(`[Orchestrator Streaming Mentorship] Detected keyword: ${mentorshipKeyword}`);
      }

      // Remove keyword from content
      content = this.removeKeyword(content, mentorshipKeyword);

      // Generate mentorship guidance
      try {
        const guidance = await this.helperMiddleware.generateKeywordGuidance({
          keyword: mentorshipKeyword,
          recentHistory: this.messageHistory,
          helperModelId: this.config.reactiveMentorship?.helperModelId
        });

        await this.injectThinkingBlock(guidance, 'keyword');
        if (this.config.debug) console.log(`[Orchestrator Streaming Mentorship] Keyword guidance injected`);
      } catch (error: any) {
        console.error(`[Orchestrator Streaming Mentorship] Keyword guidance failed:`, error.message);
      }
    }

    // 3. Interleaved thinking for non-reasoning models
    const userContent = typeof content === 'string' ? content : JSON.stringify(content);
    if (workRecallEnabled(process.env)) { try { this.workRecallState ??= new WorkRecallState(); setWorkRecallPrompt(this.workRecallState, flattenPromptText(content)); } catch { /* advisory */ } }
    if (this.shouldUseInterleavedThinking() && !mentorshipKeyword) {
      await this.handleInterleavedThinking(userContent);
    }

    // 4. Active Discovery guidance (works for ALL models)
    if (this.config.reactiveMentorship?.activeDiscovery && this.helperMiddleware) {
      const filesRead = this.extractFilesReadFromHistory(this.messageHistory);
      try {
        const guidance = await this.helperMiddleware.generateActiveDiscoveryGuidance({
          userMessage: userContent,
          recentHistory: this.messageHistory,
          filesRead,
          helperModelId: this.config.reactiveMentorship?.helperModelId
        });

        await this.injectThinkingBlock(guidance, 'active_discovery');
      } catch {
        // Active Discovery guidance is best-effort — failures are non-critical
      }
    }

    // === END MENTORSHIP HOOKS ===

    // Get tools (needed for middleware injection decision)
    const endTurnGateOn2 = (process.env.CORTEX_ENDTURN_GATE) === 'true';
    // Vision gate (item 7): streaming mirror of the sendMessage filter.
    const visionOn2 = (model as { vision?: boolean } | undefined)?.vision === true;
    const frameCfg2 = resolveFrameConfig(process.env);
    const factoryTools = this.applyBaseToolAllowlist(
      toolFactory.getAllTools()
        // 2026-12-10 parity with sendMessage: FrameAction belongs to the terminus frame only (streamed requests carried its 1.8 KB schema
        // after the lift), and ReadImage is offered to a text-only card when a vision helper is configured.
        .filter(t => frameCfg2.frame === 'terminus' ? (t.name === FRAME_TOOL_NAME || t.name === 'EndTurn') : t.name !== FRAME_TOOL_NAME)
        .filter(t => endTurnGateOn2 || t.name !== 'EndTurn')
        .filter(t => visionOn2 || !!resolveVisionHelperModel(process.env) || t.name !== 'ReadImage'),
    );
    // Tool-profile: streaming mirror of the non-streaming suppression above.
    const bashOnlyProfile2 = isNarrowProfile();
    const mcpTools = !bashOnlyProfile2 ? this.getInjectedMcpTools() : [];
    const mcpManagementTools = bashOnlyProfile2 ? [] : this.getMcpManagementTools();
    const contextManagementTools = bashOnlyProfile2 ? [] : this.getContextManagementTools();
    // Per-model deferred-loading resolved once per turn (card > env > settings) — streaming mirror.
    this.effectiveDeferredLoading = resolveDeferredLoading(process.env, model?.deferredToolLoading, this.config.enableDeferredToolLoading);
    // A′ proposal-2: strip AskUserQuestion in non-interactive sessions (gated) at the source.
    const offeredTools = this.stripHeadlessOnlyTools(options.tools !== undefined
      ? [...factoryTools, ...mcpTools, ...mcpManagementTools, ...contextManagementTools, ...options.tools]
      : [...factoryTools, ...mcpTools, ...mcpManagementTools, ...contextManagementTools], model);
    const allTools = this.closedTools ? this.closedToolList(model, options.tools) : offeredTools;
    if (this.closedTools) this.effectiveDeferredLoading = false;
    this.currentTurnTools = allTools;   // Browse direct appends the browser tools here mid-turn

    // Phase 2.3: Inject server-side tools when enabled and model supports them
    // R20: provider-aware (streaming path mirror of non-streaming injection above).
    if (!this.closedTools && isServerSideToolsEnabled() && modelSupportsServerSideTools(model)) {
      let serverTools: ReturnType<typeof toCanonicalTool>[] = [];
      if (model.provider === 'xai') {
        serverTools = [
          toCanonicalTool(XAIServerSideTools.webSearch()),
          toCanonicalTool(XAIServerSideTools.xSearch()),
          toCanonicalTool(XAIServerSideTools.codeExecution()),
        ];
      } else if (model.provider === 'openai') {
        // R20b: only auto-inject hosted tools that work without per-request user
        // config. file_search needs vector_store_ids (unknown at injection time);
        // omit from defaults — user can request it explicitly via options.tools.
        // code_interpreter gets `container: { type: 'auto' }` injected by ResponsesAPIAdapter.
        serverTools = [
          toCanonicalTool(OpenAIServerSideTools.webSearch()),
          toCanonicalTool(OpenAIServerSideTools.codeInterpreter()),
          toCanonicalTool(OpenAIServerSideTools.imageGeneration()),
        ];
      }
      // ENABLE_WEBTOOLS=false also suppresses the provider-native search tools
      // (web_search / x_search); code/image hosted tools are unaffected.
      serverTools = serverTools.filter((t) => !webToolBlocked(t.name));
      if (serverTools.length > 0) {
        allTools.push(...serverTools);
        if (this.config.debug) {
          console.log(`[Orchestrator Streaming Phase 2.3] Injected ${serverTools.length} ${model.provider} server-side tools: ${serverTools.map(t => t.name).join(', ')}`);
        }
      }
    }

    const hasTools = allTools !== undefined && allTools.length > 0;

    // Compute actual tool token count for accurate context budgeting.
    this.currentToolTokens = hasTools
      ? Math.ceil(JSON.stringify(allTools).length / 4)
      : 0;

    // System message injection (BEFORE creating user message)
    let injectedContent: string | any[];
    // Closed list: none of the harness's own system messages, reminders or project files go out (they speak of tools that are not there).
    if (this.systemMessageMiddleware && !this.closedTools) {
      const middlewareContext: MiddlewareContext = {
        sessionId: this.currentSessionId,
        conversationId: this.currentConversationId,
        turnNumber: this.turnNumber,
        // Use the RESOLVED model for this request, not the session default —
        // {{modelId}} in the system prompt must reflect the model actually
        // serving the turn (e.g. a per-request model override).
        modelId: model.id,
        config: this.config
      };

      const split = await this.systemMessageMiddleware.injectWithSystemSplit(
        content,
        model,
        hasTools,
        middlewareContext
      );
      injectedContent = split.userContent;
      this.currentStaticSystemPrompt = pinStaticSystemPrompt(
        this.staticSystemPromptByConversation,
        this.currentConversationId,
        resolveFrameConfig(process.env).frame === 'terminus' ? `${split.systemPrompt}\n\n${FRAME_CONTRACT}` : split.systemPrompt // R179: turn-0 contract (the pin freezes it)
      );
    } else {
      injectedContent = content;
      this.currentStaticSystemPrompt = this.closedTools ? this.closedSystemPrompt() : undefined;
    }

    // R42: MCP tool announcement (same as sendMessage path)
    {   // shared by the streaming and non-streaming paths: orchestrator/mcpAnnouncement.ts (it also announces the optional library / data servers once on a RESUMED session)
      const ann = buildMcpAnnouncement(this.closedTools ? [] : mcpTools, { firstTurn: this.turnNumber === 0, optionalAnnounced: this.optionalSurfaceAnnounced });
      if (ann.text && Array.isArray(injectedContent)) {
        (injectedContent as any[]).unshift({ type: 'text', text: ann.text });
        if (ann.optional) this.optionalSurfaceAnnounced = true;
      }
    }

    // R42: Slash command announcement (same as sendMessage path). Gated by CORTEX_SLASH_COMMAND_HINT.
    if (this.turnNumber === 0 && !this.closedTools && process.env.CORTEX_SLASH_COMMAND_HINT !== 'false') {
      const commands = slashCommandRegistry.getAllCommands().filter((c) => !c.hiddenFromModel);
      if (commands.length > 0) {
        const categoryGroups = new Map<string, string[]>();
        for (const cmd of commands) {
          if (!categoryGroups.has(cmd.category)) categoryGroups.set(cmd.category, []);
          const alias = cmd.altName ? ` (/${cmd.altName})` : '';
          categoryGroups.get(cmd.category)!.push(`/${cmd.name}${alias} — ${cmd.description}`);
        }
        const cmdLines: string[] = ['# Available Slash Commands\n'];
        for (const [category, cmds] of categoryGroups) {
          cmdLines.push(`## ${category}\n${cmds.join('\n')}`);
        }
        const cmdAnnouncement = `<harness-note source="automated-harness" from-user="false">\n${cmdLines.join('\n')}\n</harness-note>`;
        if (Array.isArray(injectedContent)) {
          (injectedContent as any[]).unshift({ type: 'text', text: cmdAnnouncement });
        }
      }
    }

    // Deferred tool loading: categorized announcement with descriptions so
    // the model can match user intent to tool names without needing full schemas.
    if (this.effectiveDeferredLoading && Array.isArray(injectedContent)) {
      const convention = model.tools?.namingConvention || 'PascalCase';
      const announcement = this.buildDeferredToolAnnouncement(convention);
      if (announcement) {
        (injectedContent as any[]).unshift({ type: 'text', text: announcement });
      }
    }

    // Repository state (git + cross-agent staleness) — every turn.
    if (!this.closedTools) {
      this.injectRepoStateNote(injectedContent);
      this.injectAutoResearchCapability(injectedContent);
    }

    // Create user message (turn number will be current value, then incremented by 2 at end)
    // Save ORIGINAL content (not injected) to persistent storage
    const userMessageId = uuidv4();
    const userMessage: Message = {
      ...this.own(content),
      uuid: userMessageId,
      timestamp: new Date().toISOString(),
      type: 'user',
      message: {
        role: 'user',
        content: content as any // ORIGINAL content without system-reminder tags
      },
      timeline: {
        sessionId: this.currentSessionId,
        conversationId: this.currentConversationId,
        turnNumber: this.turnNumber
      },
      model: {
        id: model.id,
        provider: model.provider,
        apiPattern: model.api.pattern
      }
    };

    this.sessionTimeline.recordMessage(userMessageId, 'user');
    this.messageHistory.push(userMessage);
    await this.historyStore.appendMessage(this.currentSessionId, userMessage);

    // Auto-generate session title on first turn (fire-and-forget)
    if (this.turnNumber === 0 && this.helperMiddleware) {
      this.pendingWrites.track(this.generateAndSaveSessionTitle(userContent)).catch(() => {});
    }

    // Proactive context management - ensure history fits before streaming
    await this.ensureHistoryFitsModel(model);
    injectedContent = this.deliverHookContext(injectedContent, userMessage.uuid); // lifecycle hooks (same as sendMessage)

    // Convert history to canonical messages for API
    // Use injected content for the last message (current user message)
    const messageHistoryForApi = [...this.messageHistory];
    const userMessageForApi: Message = {
      ...userMessage,
      message: {
        role: 'user',
        content: injectedContent // Use injected content for API
      }
    };
    messageHistoryForApi[messageHistoryForApi.length - 1] = userMessageForApi;
    this.rememberInjectedContent(userMessage.uuid, injectedContent); // R223 (CORTEX_PERSIST_INJECTED; off = no-op): later requests send the same bytes

    // canonicalHistory computed after effectiveModel is determined (input-slicing below).

    // Tools already gathered above for middleware injection

    // Server-side tool detection
    let serverSideDetection = null;
    let effectiveModel = model;

    if (allTools && allTools.length > 0) {
      serverSideDetection = shouldUseServerSideTools(model, allTools);
      if (serverSideDetection.useServerSideTools) {
        effectiveModel = {
          ...model,
          api: {
            ...model.api,
            pattern: serverSideDetection.apiPattern,
            endpoint: serverSideDetection.endpoint
          },
          tools: {
            ...model.tools,
            adapter: 'ResponsesAPIAdapter'
          }
        };
      }
    }

    let toolsToUse = serverSideDetection ? serverSideDetection.tools : allTools;

    // Check if PTC should be used for this request (streaming)
    const isPTCEnabled = this.config.enablePTC && !this.closedTools && effectiveModel.supportsPTC && effectiveModel.provider === 'anthropic';

    // Deferred loading: filter tools for non-PTC paths (essential + recently-used only)
    if (!isPTCEnabled && this.effectiveDeferredLoading && toolsToUse && toolsToUse.length > 0) {
      toolsToUse = this.toolFilter.getFilteredTools(toolsToUse, { appendOnly: resolveAppendOnlyTools() });
      if (process.env.CORTEX_DEBUG_TOOLS) console.error(`[debug-tools] request tools=${toolsToUse.length} mcp=${toolsToUse.filter((t: any) => String(t.name).includes('__')).map((t: any) => t.name).join(',') || '(none)'} pinned=${[...this.directPinnedServers].join(',') || '(none)'}`);
    }
    // First-turn anchoring narrows further while armed (no-op once lifted).
    // Card-level home door: capture the active card's anchorProfile (env
    // CORTEX_TOOL_ANCHOR overrides inside the resolver; env 'none' disables).
    this.cardAnchorProfile = (effectiveModel as { anchorProfile?: string }).anchorProfile ?? null;
    this.cardFrameProfile = (effectiveModel as { frameProfile?: string }).frameProfile ?? null;
    // Thread the CARD's anchor to the executors (per-orchestrator config, by
    // reference) so framing-aware executor behavior (ShellTool steering
    // default) is model-card/registry-scoped, not process-global env.
    this.executorRegistry.updateConfig({ activeAnchorProfile: this.cardAnchorProfile, allowCommandSubstitution: this.approvalMode.autoApproveActions, headless: this.approvalMode.autoApproveActions });
    if (toolsToUse && toolsToUse.length > 0) {
      toolsToUse = this.applyAnchorIfArmed(toolsToUse);
    }
    // R179 engagement evidence: in the terminal frame the offered surface must be FrameAction (+EndTurn) — log it so a silent narrowing is visible.
    if (resolveFrameConfig(process.env).frame === 'terminus') console.log(`[Frame] tools offered (${toolsToUse?.length ?? 0}): ${(toolsToUse ?? []).map((t) => t.name).join(', ')}`);

    // StructuredOutput (grok-build port) — streaming mirror of the sendMessage
    // injection: appended AFTER server-side detection and the deferred filter;
    // covers every request of the turn via the shared `toolsToUse` variable
    // (the in-loop deferred re-filter re-appends).
    const structuredOutputState: StructuredOutputTurnState | undefined = options.jsonSchema
      ? createStructuredOutputTurnState(options.jsonSchema)
      : undefined;
    if (structuredOutputState) {
      toolsToUse = ensureStructuredOutputTool(toolsToUse, structuredOutputState);
    }

    // AskForAdvice (MENTORSHIP_ASK_FOR_ADVICE_SPEC §12): append the mentor tool AFTER
    // the deferred filter + anchor (standard-tier tools are otherwise stripped), so a
    // thrashing model can call it without a SearchTools round-trip. Session-stable (gated
    // on mentorship-active, off by default), so the tool-prefix cache is not toggled mid-run.
    toolsToUse = this.ensureAskForAdviceTool(toolsToUse);
    this.debugSentTools(toolsToUse);

    // Reset sequential call counter at start of each user turn
    this.mentorshipMiddleware?.resetSequentialCalls(this.currentSessionId);

    // Input-slicing at initial (streaming) request: send only items since last checkpoint
    // when the effective API is Responses and lastResponseId carries over cross-turn.
    const initialCanSliceInputStreaming =
      this.chainUsableFor(effectiveModel) &&
      effectiveModel.api.pattern === 'responses' &&
      this.messageCountAtLastResponse > 0 &&
      this.messageCountAtLastResponse < messageHistoryForApi.length;
    const initialHistoryForApiStreaming = initialCanSliceInputStreaming
      ? messageHistoryForApi.slice(this.messageCountAtLastResponse)
      : messageHistoryForApi;
    const canonicalHistory = this.convertToCanonicalMessages(initialHistoryForApiStreaming);

    if (initialCanSliceInputStreaming && this.config.debug) {
      console.log(`[Orchestrator Streaming] Input-sliced initial for cross-turn chain: sent ${initialHistoryForApiStreaming.length}/${messageHistoryForApi.length} messages`);
    }

    // §13-B2: force AskForAdvice this turn on high-confidence thrash (mentor-force armed).
    const forcedMentorChoice = await this.resolveForcedMentorChoice(toolsToUse, 0); // initial request: 0 tool calls yet
    // Prepare request
    const preparedRequest = this.gatewayTranslation.prepareRequest(
      canonicalHistory,
      toolsToUse,
      effectiveModel,
      {
        temperature: options.parameters?.temperature,
        maxTokens: options.parameters?.maxTokens,
        topP: options.parameters?.topP,
        reasoningEffort: this.nextRampEffort(true) ?? options.parameters?.reasoningEffort ?? firstRequestActionEffort(), // HB-EFFORT-RAMP (dark) > request param > CORTEX_ACTION_EFFORT on request 0 (CORTEX_ACTION_EFFORT_FIRST, dark)
        stream: true, // Enable streaming!
        staticSystemPrompt: this.currentStaticSystemPrompt, // R28
        conversationId: this.currentConversationId, // R28b
        toolChoice: forcedMentorChoice // §13-B2 forced mentor tool_choice
      }
    );

    // Stateful Responses API: chain from prior response when available (cross-turn).
    if (this.lastResponseId && effectiveModel.api.pattern === 'responses') {
      preparedRequest.previousResponseId = this.lastResponseId;
    }

    // Cache-routing conversation id (streaming path)
    preparedRequest.conversationId = this.currentSessionId;

    // PTC: Override tools with defer_loading + PTC system tools
    if (isPTCEnabled && toolsToUse && toolsToUse.length > 0) {
      preparedRequest.tools = this.gatewayTranslation.prepareToolsWithPTC(toolsToUse, effectiveModel);
      (preparedRequest.parameters as any).enablePTC = true;
    }

    // 7. Stream request (NEW: Use streaming API)
    let streamingResponse = this.apiClient.streamRequest(preparedRequest, effectiveModel);

    // CRITICAL: Attach a catch handler to finalMessage immediately to prevent unhandled rejection
    // If stream is interrupted (ESC), the SDK may reject finalMessage after we've exited
    // This prevents the "unhandledRejection" crash while still allowing errors when awaited
    let finalMessageError: Error | null = null;
    streamingResponse.finalMessage.catch((err) => {
      finalMessageError = err;
      // Don't re-throw - just capture for later use if needed
    });

    // Track whether stream completed normally (vs interrupted by ESC/abort)
    let streamCompleted = false;
    // 2026-12-08: a provider/transport failure of the first stream used to end the turn SILENTLY (no assistant record, no error line, turnNumber not
    // advanced - the field session 2c20983c). Keep the error; only a user abort stays quiet.
    let streamFailure: unknown = null;

    // Tail-repetition doom-loop guard (grok-build port, 2026-08-01) — OPT-IN,
    // default OFF. When XAI_TAIL_LOOP_GUARD=true and the provider is xAI, watch
    // the thinking channel (chunks already flowing past us — NO edit to the
    // sacred APIClient reader) for a repeating tail; on a confident loop,
    // abandon the doomed stream and resample ONCE (a fresh sample at temp>0
    // usually escapes the attractor — grok-build's own remedy). Bounded to one
    // resample; when off, the loop body is byte-identical to before.
    const tailGuardOn = tailLoopGuardEnabled(effectiveModel.provider);
    let tailResampleUsed = false;

    // 8. Yield chunks in real-time
    while (true) {
      let tailLoopTrigger: string | null = null;
      let thinkingBuf = '';
      let lastTailCheck = 0;
      try {
        for await (const chunk of streamingResponse.chunks) {
          if (this.config.debug) {
            console.log(`[Orchestrator] Yielding chunk type: ${chunk.type}, delta length: ${chunk.delta?.length || 0}`);
          }
          if (tailGuardOn && !tailResampleUsed
              && (chunk as any).data?.reasoning === true && typeof chunk.delta === 'string') {
            thinkingBuf += chunk.delta;
            if (thinkingBuf.length - lastTailCheck >= 400) {
              lastTailCheck = thinkingBuf.length;
              const d = detectTailRepetition(thinkingBuf);
              if (d.looping) { tailLoopTrigger = d.trigger || 'tail_repetition@thinking'; break; }
            }
          }
          yield chunk;
        }
        if (tailLoopTrigger === null) {
          streamCompleted = true;
        }
      } catch (streamError) {
        // Stream was interrupted or errored - log but don't throw yet
        streamFailure = streamError;
        if (this.config.debug) {
          console.log(`[Orchestrator] Stream interrupted:`, streamError);
        }
      }

      if (tailLoopTrigger !== null && !tailResampleUsed) {
        // One bounded resample: re-issue the identical prepared request (fresh
        // sample). The abandoned stream's finalMessage rejection is already
        // caught above; re-point to the new stream.
        tailResampleUsed = true;
        console.warn(`[TailLoopGuard] xAI thinking loop detected (${tailLoopTrigger}) — resampling once`);
        streamingResponse = this.apiClient.streamRequest(preparedRequest, effectiveModel);
        finalMessageError = null;
        streamingResponse.finalMessage.catch((err) => { finalMessageError = err; });
        continue;
      }
      break;
    }

    // 9. Get final accumulated message (SDK accumulates internally)
    // Only await finalMessage if stream completed normally
    // If stream was interrupted (ESC), skip final processing to avoid hanging/errors
    if (!streamCompleted) {
      const name = String((streamFailure as any)?.name ?? ''); const code = String((streamFailure as any)?.code ?? '');
      const userAbort = options.abortSignal?.aborted === true || /^(AbortError|APIUserAbortError)$/.test(name) || code === 'ABORT_ERR';
      if (streamFailure && !userAbort) throw streamFailure; // a real provider/transport error reaches the caller (the TUI prints it); an abort stays quiet
      return; // Exit generator - don't save incomplete response
    }

    // Check if finalMessage already rejected (captured by catch handler above)
    if (finalMessageError) {
      throw finalMessageError;
    }

    const finalProviderMessage = await streamingResponse.finalMessage;

    // 10. Convert using EXISTING adapter conversion (CRITICAL!)
    let convertedResponse = this.gatewayTranslation.convertResponse(
      finalProviderMessage,
      effectiveModel,
      {
        sessionId: this.currentSessionId,
        conversationId: this.currentConversationId,
        turnNumber: this.turnNumber + 1
      }
    );

    // Track initial streaming response ID for stateful chaining (XAI, OpenAI)
    if (effectiveModel.api.pattern === 'responses' && finalProviderMessage?.id) {
      this.lastResponseId = finalProviderMessage.id;
      this.lastResponseIdProvider = effectiveModel.provider; // R20a
      if (this.config.debug) {
        console.log(`[Orchestrator Streaming] Responses API response ID tracked: ${this.lastResponseId}`);
      }
    }

    // Phase 2.7: Track cache metrics (streaming path — persist AFTER history push below).
    if (convertedResponse.usage) {
      this.cacheMetricsAccumulator.addUsage(convertedResponse.usage, effectiveModel.provider);
      this.noteRequestUsage(convertedResponse.usage); // R132
      if (this.config.debug && convertedResponse.usage.cache) {
        console.log('[Orchestrator Cache] Cache hit detected (streaming):', {
          provider: effectiveModel.provider,
          cacheReadTokens: convertedResponse.usage.cache.cacheReadTokens,
          hitRate: (convertedResponse.usage.cache.cacheHitRate * 100).toFixed(1) + '%',
          costSavings: (convertedResponse.usage.cache.costSavingsRatio * 100).toFixed(1) + '%'
        });
      }
    }

    // 11-14. Save to history (EXACT SAME FLOW as sendMessage)
    if (!convertedResponse.messages || convertedResponse.messages.length === 0) {
      throw new Error('No response message returned from provider');
    }

    let currentAssistantCanonicalMessage = convertedResponse.messages[0]!;
    let lastStopReason: string | undefined = convertedResponse.stopReason; // R153 (see non-streaming loop)
    this.lastResolverDecision = null; this.turnToolCallTotal = 0; this.toolCallsAtLastVeto = 0; this.judgePriorNamedPassed = 0; this.finishConfirms = 0; this.judgeAcceptedWithGap = false; this.judgeMeetsUnevidenced = false; this.turnFormatRejects = 0; this.pendingFormatReject = null; this.actionPlanRejects = 0; this.pendingPlanFieldRejects.clear(); this.judgeNamedChecks = []; this.judgePriorPlan = ''; this.judgeEscalated = false; this.judgeAdjudicatedThisFinish = false; this.specChecks = null; this.specChecksMeta = { genLatencyMs: 0, refused: 0, raw: 0 }; this.specChecksPromise = null; this.specFailHistory.clear(); this.reqLedger = null; this.reqLedgerPromise = null; this.reqLedgerHolds = 0; this.reqLedgerMeta = { genLatencyMs: 0, raw: 0, refused: 0 }; this.reqLedgerDelivered = false; this.reqLedgerRetried = false; this.lastHoldMs = 0; this.derivationHolds = 0; // R165 per-turn / R174 / R173c / R176
    this.recordDsmlRecovery(currentAssistantCanonicalMessage);
    const assistantMessageId = currentAssistantCanonicalMessage.uuid;

    const assistantMessage: Message = {
      ...this.own(currentAssistantCanonicalMessage.content),
      uuid: assistantMessageId,
      timestamp: currentAssistantCanonicalMessage.timestamp,
      type: 'assistant',
      message: {
        role: 'assistant',
        content: currentAssistantCanonicalMessage.content as any // From adapter conversion!
      },
      timeline: {
        sessionId: this.currentSessionId,
        conversationId: this.currentConversationId,
        turnNumber: this.turnNumber + 1
      },
      model: {
        id: effectiveModel.id,
        provider: effectiveModel.provider,
        apiPattern: effectiveModel.api.pattern
      },
      ...(convertedResponse.usage && { usage: convertedResponse.usage })
    };

    this.sessionTimeline.recordMessage(assistantMessageId, 'assistant');
    this.messageHistory.push(assistantMessage);
    // Input-slicing checkpoint (streaming initial)
    this.messageCountAtLastResponse = this.messageHistory.length;
    await this.historyStore.appendMessage(this.currentSessionId, assistantMessage);

    // Persist cache metrics + chain state — after checkpoint update.
    if (convertedResponse.usage) {
      this.persistCacheMetrics(effectiveModel.id).catch(err => {
        if (this.config.debug) {
          console.warn('[Orchestrator Streaming] Failed to persist cache metrics:', err);
        }
      });
    }

    // Phase 2.8: Multi-turn tool execution loop (STREAMING VERSION)
    // Matches sendMessage() pattern exactly (lines 800-1229), but with streaming
    let toolCallIteration = 0;
    let loopBreak = false; // R137: explicit exact-repeat break flag (parity with sendMessage; keeps the true iteration count)
    let totalToolErrors = 0;
    let emptyResponseRetryUsed = false; // R32: parity with sendMessage R18b guard
    let inactionNudgeUsed = false; // Inaction guard (backlog item 2) — streaming parity
    const allToolCalls: Array<{ name: string; inputHash: string }> = [];
    const streamRepeatTracker = new ExactRepeatTracker();
    // Unified Outcome Ladder (streaming parity — see sendMessage).
    const loopLadder = new LoopLadder();
    let ladderBreak: string | null = null;
    let ladderSignal: string | null = null;
    let ladderPollSteer = false; // R135: the pending ladderSignal is a poll_steer (banked under its own steering kind)
    const allExecutedToolUses: any[] = [];
    const toolCallCounts = new Map<string, number>();

    // DEBUG: Log canonical message content structure for tool extraction (streaming path)
    if (process.env.DEBUG === 'true' || process.env.DEBUG_THINKING === 'true') {
      const toolBlocks = currentAssistantCanonicalMessage.content.filter((b: any) => b.type === 'tool_use');
      if (toolBlocks.length > 0) {
        console.log(`[DEBUG Orchestrator Streaming] Tool blocks in canonical message:`,
          toolBlocks.map((b: any) => ({
            type: b.type,
            hasToolUse: !!b.toolUse,
            toolUseKeys: b.toolUse ? Object.keys(b.toolUse) : [],
            input: b.toolUse?.input,
            inputKeys: b.toolUse?.input ? Object.keys(b.toolUse.input) : []
          }))
        );
      }
    }

    // Extract tool uses from initial response
    const initialToolUseBlocks = currentAssistantCanonicalMessage.content
      .filter((block: any) => block.type === 'tool_use')
      .map((block: any) => ({
        id: block.toolUse.id,
        name: block.toolUse.name,
        input: block.toolUse.input
      }));
    let hasToolUse = initialToolUseBlocks.length > 0;

    // Loop control settings — single source of truth via getLoopControlConfig()
    const loopDefaults = this.getLoopControlConfig();
    // CORTEX_ACTION_EFFORT: static reasoning effort for the PRIMARY (action) model — fills the
    // request param when unset (`??=`), so it overrides the model card's default but NOT an
    // explicit request param or the dynamic effort-pulse (both still win). Mentor calls
    // (lift-plan / endturn-resolver / deadline-exit) use their own *_EFFORT and are unaffected.
    // Enables the pro-track "wide effort delta" A/B (pro@low action + pro@max mentors).
    const __actionEffort = (process.env.CORTEX_ACTION_EFFORT || '').trim();
    if (__actionEffort) {
      options.parameters = options.parameters || {};
      (options.parameters as { reasoningEffort?: string }).reasoningEffort ??= __actionEffort;
    }
    const MAX_TOOL_ITERATIONS = loopDefaults.maxToolIterations;
    const MAX_CONSECUTIVE_ERRORS = loopDefaults.maxConsecutiveErrors;
    const MAX_LOOP_REPETITIONS = loopDefaults.maxLoopRepetitions;
    const TOOL_TIMEOUT_MS = loopDefaults.toolTimeoutMs;
    const OUTER_TOOL_TIMEOUT_FLOOR_MS = loopDefaults.outerToolTimeoutFloorMs;
    const TOOL_BUDGET_SOFT = loopDefaults.toolBudgetSoft; // R29b brake
    // R64: TOOL_BUDGET_SOFT <= 0 disables the budget-pressure system entirely
    // (no reminders, no force-synthesis cap). Runaway protection then rests on
    // loop detection, the consecutive-error breaker, and MAX_TOOL_ITERATIONS.
    const TOOL_BUDGET_HARD = TOOL_BUDGET_SOFT > 0 ? TOOL_BUDGET_SOFT * 2 : Infinity; // force-synthesis cap

    let lastExecutedBatchUuid: string | null = null; // 4.90.3 re-execution guard (def-7f510b5635)
    const ev = new TurnEvidence(); // 4.91.0: per-turn evidence for the EndTurn gates (streaming)
    this.taskStartMs = Date.now(); // HB-JUDGE-GROUNDING delta anchor
    this.refusals.reset(); // a refusal count is per turn (orchestrator/refusalPolicy.ts)
    this.researchGateTurnStart(); // CORTEX_RESEARCH_GATE (dark): nothing when off
    this.visionHandoffsThisTurn = 0;
    let streamEndTurnNudges = 0;
    let pendingGateRequest = false; // Stage-1: a reminder was appended; run one continuation with NO tool batch
    const announceStopState = { fired: false }; // CORTEX_ANNOUNCE_STOP_GUARD: one announce-then-stop correction per turn (streaming)
    const streamEndTurnGateEnabled = !this.closedTools && process.env.CORTEX_ENDTURN_GATE === 'true';
    // #2 (2026-09-04): per-turn wall-clock budget (opt-in — 0 disables; streaming parity with non-stream).
    const TURN_DEADLINE_MS = Number.isFinite(options.turnDeadlineMs) && (options.turnDeadlineMs as number) > 0 ? (options.turnDeadlineMs as number) : loopDefaults.turnDeadlineMs;
    if (this.config.debug && TURN_DEADLINE_MS > 0) console.log(`[Orchestrator] turn deadline ${TURN_DEADLINE_MS}ms (${Number(options.turnDeadlineMs) > 0 ? 'request' : 'config/env'})`);
    const loopStartMs = Date.now();
    this.turnLoopStartMs = loopStartMs; this.turnDeadlineMsActive = TURN_DEADLINE_MS; // R133: sub-agent timeouts read the residual
    this.herdrTurnLabel = `turn:${Math.floor(this.turnNumber / 2) + 1}`; this.herdrReport('working', this.herdrTurnLabel); // R145
    let timeWarnFired = false;
    let lastBudgetBand = -1; // R151: budget-visibility band already announced
    this.turnStatusLines = 0; // HB-TURN-STATUS
    // HB-ENDTURN-TERMINAL (2026-09-08): dark gate + bounded continue-counter (streaming parity).
    const EMPTY_TURN_CONTINUE = loopDefaults.emptyTurnContinue;
    const EMPTY_CONTINUE_MAX = 3;
    let emptyContinueCount = 0;
    // CORTEX_ANNOUNCE_STOP_GUARD (streaming, plain first reply): the reply carries no tool call and promises the agent's own future work. The reply
    // is already on the wire to the client; the correction rides the EndTurn gate's re-request (pendingGateRequest) so the turn continues.
    if (!hasToolUse) {
      const announceReminder = this.announceStopCheck(currentAssistantCanonicalMessage.content, ev, announceStopState, true);
      if (announceReminder !== null) {
        await this.pushTailReminder(announceReminder, effectiveModel);
        pendingGateRequest = true;
        hasToolUse = true;
      }
    }
    while (hasToolUse && toolCallIteration < MAX_TOOL_ITERATIONS) {
      const gateReRequest = pendingGateRequest; pendingGateRequest = false;
      // 4.90.3 (def-7f510b5635): a batch that ALREADY EXECUTED must never run again. When an exception
      // escapes after execution (gate/lens/banking path), the catch below emits error tool_results but
      // the loop re-enters with the SAME assistant message — re-running its tools (real side effects)
      // until the error cap (v4 flash/dna-insert: 1000 iterations). Leave the loop instead; the
      // post-loop synthesis (R29a) gives the model one call to answer over the error results.
      if (!gateReRequest && lastExecutedBatchUuid !== null && currentAssistantCanonicalMessage.uuid === lastExecutedBatchUuid) {
        console.error(`[Orchestrator Streaming] Tool batch ${lastExecutedBatchUuid} already executed — an exception escaped after execution; NOT re-running the batch (leaving the tool loop).`);
        break;
      }
      lastExecutedBatchUuid = currentAssistantCanonicalMessage.uuid ?? null;
      toolCallIteration++;

      // Extract tool use blocks from current message
      const toolUseBlocks = currentAssistantCanonicalMessage.content
        .filter((block: any) => block.type === 'tool_use')
        .map((block: any) => ({
          id: block.toolUse.id,
          name: block.toolUse.name,
          input: block.toolUse.input
        }));
      ev.noteToolUses(toolUseBlocks);
      this.armTurnFormatReject(currentAssistantCanonicalMessage.content, toolUseBlocks, toolCallIteration, true); // HB-TURN-CONTRACT-ENFORCE
      this.captureWorkRecallStatement(currentAssistantCanonicalMessage.content, toolUseBlocks.length); // work recall (dark): the visible text of the step that issues these calls
      this.applyActionPlanFields(toolUseBlocks, toolCallIteration, true); // R172

      if (toolUseBlocks.length === 0 && !gateReRequest) {
        // R32 (streaming R18b parity): detect empty/thinking-only responses.
        // sendMessage retries ONCE inside the loop with tools preserved.
        const hasVisibleText = hasVisibleAssistantText(currentAssistantCanonicalMessage.content);
        // HB-ENDTURN-TERMINAL (2026-09-08): classify-first + bounded continue (streaming parity with
        // sendMessage). Flag off → loopHasBudget false → reasoning_only_active never selected → the
        // guard reduces to the prior `!hasVisibleText && !emptyResponseRetryUsed` one-shot.
        const loopHasBudget = EMPTY_TURN_CONTINUE
          && (TURN_DEADLINE_MS <= 0 || (Date.now() - loopStartMs) < 0.6 * TURN_DEADLINE_MS)
          && toolCallIteration < 0.6 * MAX_TOOL_ITERATIONS;
        const emptyClass = !hasVisibleText
          ? classifyEmptyResponse(currentAssistantCanonicalMessage.content, lastStopReason, loopHasBudget)
          : null;
        const isEmptyContinueKind = EMPTY_TURN_CONTINUE && !!emptyClass
          && (emptyClass.kind === 'truncated' || emptyClass.kind === 'reasoning_only_active' || emptyClass.kind === 'empty_active');
        const canRetryEmpty = this.closedTools ? false : isEmptyContinueKind
          ? emptyContinueCount < EMPTY_CONTINUE_MAX
          : !emptyResponseRetryUsed;
        if (emptyClass && canRetryEmpty) {
          if (isEmptyContinueKind) { emptyContinueCount++; } else { emptyResponseRetryUsed = true; }
          console.warn(
            `[Orchestrator Streaming] R32/R18b: Empty response (${emptyClass.kind}, iteration=${toolCallIteration}). ` +
            `Retrying with tools preserved.`,
          );
          const exhaustionLevel = this.armReasoningBackoffIfExhausted(emptyClass, options.parameters?.reasoningEffort ?? (effectiveModel as any)?.reasoning?.effort, toolCallIteration, (this.messageHistory[this.messageHistory.length - 1] as any)?.usage?.outputTokens, effectiveModel.provider);
          // HB-WALL-DROP (streaming parity).
          const wallSummary = await this.summarizeWall(emptyClass, toolCallIteration, true);
          const wallNudge = refusalOwnsFinish(ev) ? `<system-reminder>${refusalAskReminderText()}</system-reminder>` : `<system-reminder>${emptyResponseNudgeFor(emptyClass, exhaustionLevel, (effectiveModel as any)?.limits?.outputTokens)}${nudgeForbidsTools(emptyClass.kind) ? ' Do not call any more tools.' : ''}${wallSummary}</system-reminder>`; // after a refusal: ask the person, never carry on (refusalPolicy.ts)
          const wallDrop = this.applyWallDrop(emptyClass, wallNudge, toolCallIteration, true);

          // R26 repair: ensure the empty assistant turn has content (xAI hard-400s on empty). Skipped when HB-WALL-DROP removed it.
          for (let i = wallDrop.dropped ? -1 : this.messageHistory.length - 1; i >= 0; i--) {
            const m: any = this.messageHistory[i];
            const isAssistant = m?.type === 'assistant' || m?.message?.role === 'assistant';
            if (!isAssistant) continue;
            const content = m?.message?.content;
            const isEmpty = !content
              || (Array.isArray(content) && content.length === 0)
              || (typeof content === 'string' && content.trim() === '');
            if (isEmpty) {
              m.message = m.message || { role: 'assistant' };
              m.message.content = [{ type: 'text', text: '(no output)' }];
              this.invalidateConversions([m]); // R221 safety net
            }
            break;
          }

          const followupUserMessage: Message = {
            uuid: uuidv4(),
            timestamp: new Date().toISOString(),
            type: 'user',
            message: {
              role: 'user',
              content: [{
                type: 'text',
                text: wallNudge,
              }],
            },
            timeline: {
              sessionId: this.currentSessionId,
              conversationId: this.currentConversationId,
              turnNumber: this.turnNumber + 1,
            },
            model: {
              id: effectiveModel.id,
              provider: effectiveModel.provider,
              apiPattern: effectiveModel.api.pattern,
            },
          } as any;

          if (wallDrop.carrier !== 'tool_result') {
            this.messageHistory.push(followupUserMessage);
            await this.historyStore.appendMessage(this.currentSessionId, followupUserMessage);
          }

          try {
            await this.ensureHistoryFitsModel(effectiveModel);
            const retryEffort = this.consumeReasoningBackoff() ?? options.parameters?.reasoningEffort; // R153 backoff > request param
            const buildRetryRequest = (): PreparedRequest => { // R154: rebuildable for the image-rejection heal
              const retryCanonicalHistory = this.convertToCanonicalMessages(this.chainedHistoryForApi(effectiveModel)); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = full history)
              const req = this.gatewayTranslation.prepareRequest(
                retryCanonicalHistory,
                toolsToUse,
                effectiveModel,
                {
                  temperature: options.parameters?.temperature,
                  maxTokens: options.parameters?.maxTokens,
                  topP: options.parameters?.topP,
                  reasoningEffort: retryEffort,
                  stream: false,
                  staticSystemPrompt: this.currentStaticSystemPrompt,
                  conversationId: this.currentConversationId,
                },
              );
              if (this.lastResponseId && effectiveModel.api.pattern === 'responses') {
                req.previousResponseId = this.lastResponseId;
              }
              req.conversationId = this.currentSessionId;
              return req;
            };

            const retryApiResponse = await this.sendWithImageHeal(buildRetryRequest, effectiveModel, 'r32_stream_empty_retry');

            const retryConverted = this.gatewayTranslation.convertResponse(
              retryApiResponse.data,
              effectiveModel,
              {
                sessionId: this.currentSessionId,
                conversationId: this.currentConversationId,
                turnNumber: this.turnNumber + 1,
              },
            );

            if (effectiveModel.api.pattern === 'responses' && retryApiResponse.data?.id) {
              this.lastResponseId = retryApiResponse.data.id;
              this.lastResponseIdProvider = effectiveModel.provider;
            }

            if (retryConverted.messages && retryConverted.messages.length > 0) {
              const retryAssistantCanonical = retryConverted.messages[0]!;
              const retryAssistantMessage: Message = {
                ...this.own(retryAssistantCanonical.content),
                uuid: retryAssistantCanonical.uuid,
                timestamp: retryAssistantCanonical.timestamp,
                type: 'assistant',
                message: {
                  role: 'assistant',
                  content: retryAssistantCanonical.content as any,
                },
                timeline: {
                  sessionId: this.currentSessionId,
                  conversationId: this.currentConversationId,
                  turnNumber: this.turnNumber + 1,
                },
                model: {
                  id: effectiveModel.id,
                  provider: effectiveModel.provider,
                  apiPattern: effectiveModel.api.pattern,
                },
                ...(retryConverted.usage && { usage: retryConverted.usage }),
              } as any;
              this.messageHistory.push(retryAssistantMessage);
              this.markChainedResponseCheckpoint(effectiveModel); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = no-op)
              await this.historyStore.appendMessage(this.currentSessionId, retryAssistantMessage);

              currentAssistantCanonicalMessage = retryAssistantCanonical;
              lastStopReason = retryConverted.stopReason; // R153

              // Yield any text from the retry as streaming chunks
              const retryText = (retryAssistantCanonical.content as any[])
                .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
                .map((b: any) => b.text)
                .join('');
              if (retryText.trim().length > 0) {
                yield { type: 'text_delta' as const, delta: retryText } as StreamChunk;
              }

              continue; // re-enter loop — retry may have produced tool_use
            }
          } catch (retryErr) {
            console.warn(`[Orchestrator Streaming] R32 retry failed:`, retryErr);
          }
        }

        // Inaction guard (backlog item 2 — streaming parity with sendMessage).
        // Actless-verbose first-turn response in a tool-capable request: one
        // bounded act-first steering retry. Default OFF (CORTEX_INACTION_NUDGE).
        {
          const responseChars = Array.isArray(currentAssistantCanonicalMessage.content)
            ? (currentAssistantCanonicalMessage.content as any[])
                .map((b: any) =>
                  b?.type === 'text' ? (b.text || '') : b?.type === 'thinking' ? (b.thinking || '') : '',
                )
                .join('').length
            : String(currentAssistantCanonicalMessage.content ?? '').length;
          if (
            hasVisibleText &&
            !this.closedTools && shouldNudgeInaction({
              responseChars,
              toolUseBlocksThisResponse: 0,
              executedToolCallsThisTurn: allExecutedToolUses.length,
              toolsOffered: toolsToUse.length,
              turnNumber: this.turnNumber,
              alreadyNudged: inactionNudgeUsed,
            })
          ) {
            inactionNudgeUsed = true;
            logTurnCheck(
              `[Orchestrator Streaming] Inaction guard: actless-verbose response (${responseChars} chars, 0 tool calls). ` +
              `Injecting act-first nudge (single retry).`,
              'warn', this.config.debug,
            );
            {
              const store = this.getDecisionStore();
              if (store) {
                void store
                  .recordEvent({
                    sessionId: this.currentSessionId ?? 'unknown',
                    kind: 'inaction_nudge',
                    detail: { responseChars, turnNumber: this.turnNumber, streaming: true },
                  })
                  .catch(() => {});
              }
            }
            const inactionUserMessage: Message = {
              uuid: uuidv4(),
              timestamp: new Date().toISOString(),
              type: 'user',
              message: {
                role: 'user',
                content: [{
                  type: 'text',
                  text: `<system-reminder>${formatInactionNudge()}</system-reminder>`,
                }],
              },
              timeline: {
                sessionId: this.currentSessionId,
                conversationId: this.currentConversationId,
                turnNumber: this.turnNumber + 1,
              },
              model: {
                id: effectiveModel.id,
                provider: effectiveModel.provider,
                apiPattern: effectiveModel.api.pattern,
              },
            } as any;
            this.messageHistory.push(inactionUserMessage);
            await this.historyStore.appendMessage(this.currentSessionId, inactionUserMessage);

            try {
              await this.ensureHistoryFitsModel(effectiveModel);
              const retryEffort = this.consumeReasoningBackoff() ?? options.parameters?.reasoningEffort; // R153 backoff > request param (consumed once)
              const buildRetryRequest = (): PreparedRequest => { // R228: rebuildable for the chain fallback
                const retryCanonicalHistory = this.convertToCanonicalMessages(this.chainedHistoryForApi(effectiveModel)); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = full history)
                const retryRequest = this.gatewayTranslation.prepareRequest(
                  retryCanonicalHistory,
                  toolsToUse,
                  effectiveModel,
                  {
                    temperature: options.parameters?.temperature,
                    maxTokens: options.parameters?.maxTokens,
                    topP: options.parameters?.topP,
                    reasoningEffort: retryEffort,
                    stream: false,
                    staticSystemPrompt: this.currentStaticSystemPrompt,
                    conversationId: this.currentConversationId,
                  },
                );
                if (this.lastResponseId && effectiveModel.api.pattern === 'responses') {
                  retryRequest.previousResponseId = this.lastResponseId;
                }
                retryRequest.conversationId = this.currentSessionId;
                return retryRequest;
              };
              const sendRetryRequest = async (r: PreparedRequest): Promise<APIResponse> => this.retryMiddleware
                ? (await this.retryMiddleware.executeWithRetry(() => this.apiClient.sendRequest(r, effectiveModel), 'inaction_nudge_retry', this.retryHook())).result
                : this.apiClient.sendRequest(r, effectiveModel);
              const retryApiResponse = await this.sendWithChainFallback(buildRetryRequest(), sendRetryRequest, buildRetryRequest, 'inaction_nudge_retry'); // R228 fallback (dark; off = one send)

              const retryConverted = this.gatewayTranslation.convertResponse(
                retryApiResponse.data,
                effectiveModel,
                {
                  sessionId: this.currentSessionId,
                  conversationId: this.currentConversationId,
                  turnNumber: this.turnNumber + 1,
                },
              );
              if (effectiveModel.api.pattern === 'responses' && retryApiResponse.data?.id) {
                this.lastResponseId = retryApiResponse.data.id;
                this.lastResponseIdProvider = effectiveModel.provider;
              }
              if (retryConverted.messages && retryConverted.messages.length > 0) {
                const retryAssistantCanonical = retryConverted.messages[0]!;
                const retryAssistantMessage: Message = {
                  ...this.own(retryAssistantCanonical.content),
                  uuid: retryAssistantCanonical.uuid,
                  timestamp: retryAssistantCanonical.timestamp,
                  type: 'assistant',
                  message: {
                    role: 'assistant',
                    content: retryAssistantCanonical.content as any,
                  },
                  timeline: {
                    sessionId: this.currentSessionId,
                    conversationId: this.currentConversationId,
                    turnNumber: this.turnNumber + 1,
                  },
                  model: {
                    id: effectiveModel.id,
                    provider: effectiveModel.provider,
                    apiPattern: effectiveModel.api.pattern,
                  },
                  ...(retryConverted.usage && { usage: retryConverted.usage }),
                } as any;
                this.messageHistory.push(retryAssistantMessage);
                this.markChainedResponseCheckpoint(effectiveModel); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = no-op)
                await this.historyStore.appendMessage(this.currentSessionId, retryAssistantMessage);

                currentAssistantCanonicalMessage = retryAssistantCanonical;
              lastStopReason = retryConverted.stopReason; // R153

                const retryText = (retryAssistantCanonical.content as any[])
                  .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
                  .map((b: any) => b.text)
                  .join('');
                if (retryText.trim().length > 0) {
                  yield { type: 'text_delta' as const, delta: retryText } as StreamChunk;
                }

                continue; // re-enter loop — retry may have produced tool_use
              }
            } catch (retryErr) {
              console.warn(`[Orchestrator Streaming] Inaction-nudge retry failed:`, retryErr);
            }
          }
        }

        // CORTEX_ANNOUNCE_STOP_GUARD (streaming): the message that ends here is a retry's reply (empty-response / inaction nudge), which the
        // checks before the loop and after a continuation never saw. Same once-per-turn correction, same pendingGateRequest re-request.
        {
          const announceReminder = this.announceStopCheck(currentAssistantCanonicalMessage.content, ev, announceStopState, true);
          if (announceReminder !== null) {
            await this.pushTailReminder(announceReminder, effectiveModel);
            pendingGateRequest = true;
            hasToolUse = true;
            continue;
          }
        }

        hasToolUse = false;
        break;
      }

      // Track all tool uses
      allExecutedToolUses.push(...toolUseBlocks);
      this.turnToolCallTotal += toolUseBlocks.length; // R165 progress counter

      // Track which tool_use_ids have been processed to avoid duplicates in error handler
      const processedToolUseIds = new Set<string>();

      // Check for loop repetitions (infinite loop detection)
      for (const toolUse of toolUseBlocks) {
        const inputHash = JSON.stringify(toolUse.input);
        allToolCalls.push({ name: toolUse.name, inputHash });

        // CONSECUTIVE byte-identical repeats only (2026-08-26 fix — parity
        // with the sendMessage loop; see ExactRepeatTracker).
        const matchCount = streamRepeatTracker.observe(toolUse.name, inputHash, this.pollHint(toolUse)); // R135b: Bash polls count only on identical results

        if (matchCount >= MAX_LOOP_REPETITIONS) {
          if (this.config.debug) {
            console.warn(
              `[Orchestrator Streaming] Loop detected: Tool "${toolUse.name}" called ${matchCount} times with same input. Stopping.`
            );
          }
          loopBreak = true; // Force exit (R137: flag, not a counter overwrite)
          this.recordLoopBreak(toolUse.name, matchCount, toolCallIteration);
          break;
        }
      }

      // Guard: if loop detection fired, actually exit the outer while loop.
      // Without this, `break` above only exits the inner for, and the full tool
      // batch still executes this iteration (defeats loop prevention).
      // Orphaned tool_use blocks are handled by orphan-recovery at loop exit.
      if (loopBreak || toolCallIteration >= MAX_TOOL_ITERATIONS) {
        break;
      }

      // Execute tools with timeout (outer cap fires a grace period AFTER the tool's own deadline —
      // see the non-stream site: ShellTool's promote-at-deadline must win the race; 4.90.1)
      const abortController = new AbortController();
      // D-A (2026-09-04): outer cap sits above the requested Bash timeout (see the non-stream site).
      const outerDeadlineMs = resolveOuterToolDeadlineMs(toolUseBlocks, TOOL_TIMEOUT_MS, OUTER_TIMEOUT_GRACE_MS, this.subAgentBlockTimeoutMs, OUTER_TOOL_TIMEOUT_FLOOR_MS);
      const timeoutId = setTimeout(() => {
        if (this.config.debug) {
          console.warn(`[Orchestrator Streaming] Tool execution timeout after ${outerDeadlineMs}ms`);
        }
        abortController.abort();
      }, outerDeadlineMs);

      try {
        // Execute tools (reuse existing method)
        this.herdrReport('working', `tool:${toolUseBlocks[0]?.name ?? 'batch'}`); // R145
        // Secrets vault Phase 2: stored values never reach the model or the screen («secret:NAME»); identity without a vault.
        const toolResults = maskToolResults(await this.handleToolCallsWithHooks(toolUseBlocks, abortController.signal, structuredOutputState));
        this.testPostExecThrow(); // test-only fault injection for the re-execution guard (inert in prod)
        clearTimeout(timeoutId);
        notePollResults(streamRepeatTracker, toolUseBlocks, toolResults); // R137 (streaming parity)
        // 4.91.0: EndTurn gates for STREAMING (were sendMessage-only) — same evidence + evaluation.
        ev.noteToolResults(toolResults);
        if (!this.closedTools) evaluateEndTurnGates(ev, toolResults, toolUseBlocks, this.gateDeps());
        await this.adjudicateEndTurn(ev, toolResults, toolUseBlocks, effectiveModel); // endTurnResolver (dark unless CORTEX_ENDTURN_RESOLVER)

        // Unified Outcome Ladder (streaming parity with sendMessage).
        ladderSignal = null;
        {
          const inputById = new Map(toolUseBlocks.map((b) => [b.id, b.input]));
          for (const tr of toolResults) {
            if (tr.tool_name === 'EndTurn') continue;
            const input = inputById.get(tr.tool_use_id);
            if (input === undefined) continue;
            const outcome = classifyToolOutcome(tr.tool_name, input, tr);
            const ladder = loopLadder.observe(tr.tool_name, outcome);
            this.armLoopBlock(tr.tool_name, ladder, outcome);
            const sig = formatLadderSignal(tr.tool_name, ladder);
            if (sig) { ladderSignal = sig; ladderPollSteer = ladder.action === 'poll_steer'; }
            if (ladder.action === 'break') ladderBreak = sig;
            // Observability (backlog item 3): streaming parity — bank each
            // escalation rung as a decision-store event.
            if (ladder.action === 'poll_steer') {
              // R135: bank the poll steering under its own kind (detail = probe identity + streak), never as a rung.
              const store = this.getDecisionStore();
              if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'poll_steer', toolName: tr.tool_name, detail: { probe: ladder.poll?.probe, waits: ladder.poll?.waits, waitSec: ladder.poll?.waitSec, iteration: toolCallIteration } }).catch(() => {});
            } else if (ladder.action !== 'none') {
              const store = this.getDecisionStore();
              if (store) {
                void store
                  .recordEvent({
                    sessionId: this.currentSessionId ?? 'unknown',
                    kind: 'loop_escalation',
                    toolName: tr.tool_name,
                    detail: {
                      rung: ladder.action,
                      count: ladder.count,
                      approachHash: outcome.approachHash,
                      ...(outcome.family ? { family: outcome.family } : {}),
                    },
                  })
                  .catch(() => {});
              }
            }
          }
        }

        // R21 (2026-05-15): same fix as non-streaming path — count consecutive
        // ITERATIONS WITH ZERO SUCCESSFUL TOOLS, not cumulative individual
        // failures. Reset whenever at least one tool succeeded.
        const errorCount = toolResults.filter(r => r.is_error).length;
        const successCount = toolResults.length - errorCount;
        if (errorCount > 0 && this.config.debug) {
          console.warn(`[Orchestrator Streaming] ${errorCount}/${toolResults.length} tool(s) failed in iteration ${toolCallIteration}`);
        }
        if (toolResults.length > 0 && successCount === 0) {
          totalToolErrors++;
          if (totalToolErrors >= MAX_CONSECUTIVE_ERRORS) {
            if (this.config.debug) {
              console.error(`[Orchestrator Streaming] ${totalToolErrors} consecutive all-fail iterations, stopping loop`);
            }
            if (this.closedTools) await this.keepClosedResults(toolResults, effectiveModel);   // the calls ran: their results stay in the conversation
            break;
          }
        } else if (successCount > 0) {
          totalToolErrors = 0; // Reset — model is making progress
        }

        // Item 7: scrub ReadImage payloads before persist (streaming parity).
        const pendingImages = this.collectPendingImages(
          toolResults,
          (effectiveModel as { vision?: boolean }).vision === true,
        );
        await this.applyVisionHandoffs();

        // Create tool_result messages and save to history
        for (const toolResult of toolResults) {
          // Emit tool result as streaming chunk for CLI display
          yield {
            type: 'tool_result' as const,
            toolResult: {
              tool_use_id: toolResult.tool_use_id,
              tool_name: toolResult.tool_name,
              content: toolResult.content,
              is_error: toolResult.is_error,
              metadata: toolResult.metadata
            }
          };

          const toolResultMessageId = uuidv4();
          const toolResultMessage: Message = {
            ...this.ownResult(toolResult),
            uuid: toolResultMessageId,
            timestamp: new Date().toISOString(),
            type: 'user', // tool_result messages have role 'user'
            message: {
              role: 'user',
              content: [{
                type: 'tool_result',
                tool_use_id: toolResult.tool_use_id,
                tool_name: toolResult.tool_name,
                content: toolResult.content,
                is_error: toolResult.is_error,
                metadata: toolResult.metadata
              }]
            },
            timeline: {
              sessionId: this.currentSessionId,
              conversationId: this.currentConversationId,
              turnNumber: this.turnNumber + 1
            },
            model: {
              id: model.id,
              provider: model.provider,
              apiPattern: model.api.pattern
            }
          };

          this.sessionTimeline.recordMessage(toolResultMessageId, 'user');
          this.messageHistory.push(toolResultMessage);
          await this.historyStore.appendMessage(this.currentSessionId, toolResultMessage);

          // Mark this tool_use_id as processed to prevent duplicate in error handler
          processedToolUseIds.add(toolResult.tool_use_id);

          // Progressive filter: record tool use for deferred loading (streaming)
          if (this.effectiveDeferredLoading) {
            this.toolFilter.recordToolUse(toolResult.tool_name);
            if (toolResult.tool_name === 'SearchTools' && !toolResult.is_error) {
              const content = typeof toolResult.content === 'string'
                ? toolResult.content
                : JSON.stringify(toolResult.content);
              this.toolFilter.recordDiscoveredTools(content);
            }
          }

          // Mentorship: check sequential tool calls for CodeExecute nudge (streaming)
          if (this.mentorshipMiddleware && this.config.enableLocalCodeExecution) {
            const nudge = this.mentorshipMiddleware.checkSequentialToolCalls(
              this.currentSessionId, toolResult.tool_name, true
            );
            if (nudge && this.config.debug) {
              console.log(`[Orchestrator Streaming Mentorship] Sequential call nudge: ${nudge}`);
            }
          }

          // Phase 2 Mentorship: Track error pattern for pattern detection (streaming)
          if (toolResult.is_error) {
            const errorMessage = typeof toolResult.content === 'string'
              ? toolResult.content
              : JSON.stringify(toolResult.content);
            this.trackErrorPattern(errorMessage);
          }

          // Reactive Mentorship: Check if error should trigger mentorship (streaming)
          const mentorshipToolResult: MentorshipToolResult = {
            tool_use_id: toolResult.tool_use_id,
            content: typeof toolResult.content === 'string'
              ? toolResult.content
              : JSON.stringify(toolResult.content),
            is_error: toolResult.is_error || false
          };

          const streamingMentorshipContext: MiddlewareContext = {
            sessionId: this.currentSessionId,
            conversationId: this.currentConversationId,
            turnNumber: this.turnNumber,
            modelId: this.currentModelId,
            config: this.config
          };

          const shouldTriggerStreamingMentorship = this.mentorshipMiddleware
            ? this.mentorshipMiddleware.shouldTriggerMentorship(mentorshipToolResult, streamingMentorshipContext)
            : false;

          if (shouldTriggerStreamingMentorship) {
            if (this.config.debug) {
              console.log(`[Orchestrator Streaming Mentorship] Error detected, generating guidance...`);
            }

            try {
              const toolUse = toolUseBlocks.find(t => t.id === toolResult.tool_use_id);
              const toolName = toolUse?.name || 'unknown';

              const errorMessage = typeof toolResult.content === 'string'
                ? toolResult.content
                : JSON.stringify(toolResult.content);
              const errorPattern = this.extractErrorPattern(errorMessage);

              if (this.shouldTriggerPatternDetection(errorPattern)) {
                await this.handlePatternDetection(errorPattern);
              } else {
                const guidance = await this.helperMiddleware.generateErrorGuidance({
                  toolName,
                  toolUseId: toolResult.tool_use_id,
                  error: toolResult.content,
                  recentHistory: this.messageHistory,
                  helperModelId: this.config.reactiveMentorship?.helperModelId
                });

                await this.injectThinkingBlock(guidance, 'error');
                if (this.config.debug) console.log(`[Orchestrator Streaming Mentorship] Error guidance injected for: ${toolName}`);
              }
            } catch (mentorError: any) {
              console.error(`[Orchestrator Streaming Mentorship] Error guidance failed:`, mentorError.message);
            }
          }
        }

        // Track per-tool call counts for diversity warning (streaming)
        for (const tu of toolUseBlocks) {
          toolCallCounts.set(tu.name, (toolCallCounts.get(tu.name) || 0) + 1);
        }

        // Budget signal injection (streaming path).
        // Brake on the GREATER of round-trips and total tool calls so parallel-
        // batching models (grok) trip the budget; serial models are unaffected
        // (iterations == calls). See sendMessage path for the full rationale.
        const effectiveToolBudgetCount = Math.max(toolCallIteration, allToolCalls.length);
        const progressStalled = isToolProgressStalled(allToolCalls);
        const budgetSignal = computeToolBudgetSignal(effectiveToolBudgetCount, TOOL_BUDGET_SOFT, progressStalled);
        const diversityWarning = resolveFrameConfig(process.env).frame === 'terminus' ? null : this.getDiversityWarning(toolCallCounts); // R179: one tool by design — tool diversity is meaningless in the frame
        // #2: one-shot wall-clock warning at 90% of the deadline (streaming parity). DARK
        // deadline-exit-mentor may FINISH/RETIRE (end cleanly) or ACTION (one step) here.
        let timeSignal: string | null = null;
      // R151 HB-BUDGET-VISIBILITY: announce the wall budget once per 10% band (silent without a deadline; the warn rung owns >=90%).
      let budgetVisSignal: string | null = null;
      if (TURN_DEADLINE_MS > 0 && resolveBudgetVisibility()) {
        const elapsedForBand = Date.now() - loopStartMs;
        const band = budgetBand(elapsedForBand, TURN_DEADLINE_MS);
        if (band !== lastBudgetBand && timeBudgetState(elapsedForBand, TURN_DEADLINE_MS) === 'ok') {
          lastBudgetBand = band;
          budgetVisSignal = budgetVisibilityLine(elapsedForBand, TURN_DEADLINE_MS);
        }
      }
        if (!timeWarnFired && timeBudgetState(Date.now() - loopStartMs, TURN_DEADLINE_MS) === 'warn') {
          timeWarnFired = true;
          const de = await this.deadlineExitCheckpoint(
            this.lastRealUserText(),
            this.buildDeadlineWorkProduct(toolResults),
            TURN_DEADLINE_MS - (Date.now() - loopStartMs),
          );
          if (de?.shouldBreak) {
            const dstore = this.getDecisionStore();
            if (dstore) void dstore.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'deadline_exit_break', detail: { iteration: toolCallIteration } }).catch(() => {});
            break; // mentor-directed clean exit → post-loop synthesis (resolver bypassed via abnormal-exit)
          }
          timeSignal = de?.signal || timeBudgetWarnNudge(Date.now() - loopStartMs, TURN_DEADLINE_MS);
        }
        // R210 HB-PLATEAU-STOP (streaming parity).
        const plateauSignal = this.observePlateau(toolResults, toolCallIteration, true);
        if (budgetSignal || diversityWarning || ladderSignal || timeSignal || budgetVisSignal || plateauSignal) {
          const signals = [budgetSignal, diversityWarning, ladderSignal, timeSignal, budgetVisSignal, plateauSignal].filter(Boolean).join('\n');
          const lastMsg = this.messageHistory[this.messageHistory.length - 1] as any;
          if (lastMsg?.message?.content?.[0]?.type === 'tool_result') {
            const block = lastMsg.message.content[0];
            const existing = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
            block.content = existing + '\n\n' + signals;
            this.invalidateTailUnitConversions(); // R221 safety net
            // Observability (backlog item 3): post-persist mutation — bank a
            // steering_injected event (streaming parity).
            const store = this.getDecisionStore();
            if (store) {
              const kinds = [
                budgetSignal ? 'budget' : null,
                diversityWarning ? 'diversity' : null,
                ladderSignal ? (ladderPollSteer ? 'poll_steer' : 'ladder') : null,
                timeSignal ? 'time' : null,
                budgetVisSignal ? 'budget_visibility' : null,
                plateauSignal ? 'plateau' : null,
              ].filter(Boolean);
              void store
                .recordEvent({
                  sessionId: this.currentSessionId ?? 'unknown',
                  kind: 'steering_injected',
                  detail: { kinds, iteration: toolCallIteration, chars: signals.length, streaming: true },
                })
                .catch(() => {});
            }
          }
          ladderSignal = null; // consumed
        }
        // HB-COMPUTE-NUDGE (streaming parity).
        this.injectComputeNudge(toolCallIteration, true);
        this.injectBrowserWallNudge(toolResults, toolCallIteration, true, toolUseBlocks);
        this.injectDirectBrowseNudge(toolCallIteration, true, toolUseBlocks);
        this.injectSourcesReminder(toolResults);
        // HB-TURN-STATUS (streaming parity): same tail, same carrier.
        this.injectTurnStatus(loopStartMs, TURN_DEADLINE_MS, effectiveModel, toolCallIteration);

        // Ladder break (streaming parity): instruction already injected above;
        // exit R29b-style so the streaming synthesis net closes the turn.
        if (ladderBreak) {
          console.warn('[Orchestrator Streaming] LoopLadder break: repeated failing approach — forcing synthesis.');
          break;
        }

        // The person refused REFUSALS_BEFORE_ASKING actions this turn (streaming parity): stop; the synthesis net closes the turn with one question.
        if (this.refusals.endTurn) {
          if (this.config.debug) console.warn('[Orchestrator Streaming] the person refused twice this turn — ending the turn with a question.');
          break;
        }

        // Item 7: attach ReadImage images as a user message (streaming parity;
        // after the signals block — it targets the LAST message being a
        // tool_result).
        await this.injectImageUserMessage(pendingImages, effectiveModel);

        // R29b hard cap (streaming parity): force-stop at 2x soft budget;
        // the post-loop R29a streaming net then synthesizes a deliverable.
        // Progress-gated hard cap (parity with sendMessage): force-stop only when
        // past budget AND cycling; diverse advancing work runs to MAX_TOOL_ITERATIONS.
        if (effectiveToolBudgetCount >= TOOL_BUDGET_HARD && progressStalled) {
          console.warn(
            `[Orchestrator Streaming] R29b: hard cap + stalled progress ` +
            `(${effectiveToolBudgetCount} >= ${TOOL_BUDGET_HARD}; iterations=${toolCallIteration}, calls=${allToolCalls.length}; ` +
            `recent calls cycling). Forcing synthesis.`,
          );
          hasToolUse = false;
          break;
        }

        // #2 (2026-09-04) wall-clock break — UNCONDITIONAL (streaming parity; the 90% warn above gave
        // the model its chance). A grinder making novel-but-non-converging calls never trips the
        // count/stall guards but burns to MAX_TOOL_ITERATIONS → post-loop synthesis yields best-effort.
        if (timeBudgetState(Date.now() - loopStartMs, TURN_DEADLINE_MS) === 'break') {
          console.warn(`[Orchestrator Streaming] #2: turn wall-clock deadline reached (${TURN_DEADLINE_MS}ms) — forcing synthesis.`);
          const store = this.getDecisionStore();
          if (store) {
            void store.recordEvent({
              sessionId: this.currentSessionId ?? 'unknown',
              kind: 'time_budget_break',
              detail: { deadlineMs: TURN_DEADLINE_MS, elapsedMs: Date.now() - loopStartMs, iteration: toolCallIteration, streaming: true },
            }).catch(() => {});
          }
          hasToolUse = false;
          break;
        }

        // Interleaved thinking: inject subtle reflection between tool iterations
        if (this.shouldUseInterleavedThinking() && this.helperMiddleware && toolCallIteration > 1) {
          try {
            const toolSummaries = toolResults.map((r: any) => ({
              toolName: r.tool_name || 'unknown',
              isError: r.is_error || false,
              summary: (typeof r.content === 'string' ? r.content : JSON.stringify(r.content)).slice(0, 200)
            }));

            const guidance = await this.helperMiddleware.generateInterleavedContinuationThinking({
              userMessage: userContent,
              toolResults: toolSummaries,
              iterationNumber: toolCallIteration,
              recentHistory: this.messageHistory,
              helperModelId: this.config.reactiveMentorship?.helperModelId
            });

            await this.injectThinkingBlock(guidance, 'interleaved');
            if (this.config.debug) console.log(`[Orchestrator Streaming Mentorship] Interleaved continuation thinking injected (iteration ${toolCallIteration})`);
          } catch (error: any) {
            console.error(`[Orchestrator Streaming Mentorship] Interleaved continuation thinking failed:`, error.message);
          }
        }

        // Send continuation request with tool results
        // Proactive context management - ensure history fits before streaming continuation
        await this.ensureHistoryFitsModel(effectiveModel);

        this.deliverPid1NoteAtBoot(); // R209 HB-CONTAINER-PID1 — streaming mirror
        this.deliverPlateauInstructionAtBoot(); // R210 HB-PLATEAU-STOP — streaming mirror

        // Anchor lift — streaming mirror of the sendMessage continuation path.
        if (
        !this.anchorLifted &&
        anchorAppliesToProcess(process.env) &&
        resolveToolAnchor(process.env, this.cardAnchorProfile) &&
        // Persist frame (backlog item 5): the anchored surface IS the session
        // surface — never lift, never deliver the deferred corpus.
        resolveFrameProfile(process.env, this.cardFrameProfile) !== 'persist'
      ) {
          this.anchorLifted = true;
          if (!(this.effectiveDeferredLoading && !isPTCEnabled)) {
            toolsToUse = allTools;
            if (structuredOutputState) {
              toolsToUse = ensureStructuredOutputTool(toolsToUse, structuredOutputState);
            }
          }
          // P6 deferral: same one-shot corpus delivery as the sendMessage path.
          await this.deliverDeferredCorpusAtLift(effectiveModel);
          this.deliverLiftNudge(allTools, effectiveModel); // A′ proposal-1: SearchTools/AskForAdvice signpost at lift
        this.maybeAuthorRequirementLedgerAtLift(); // R187: the stated-requirement ledger, authored in the background at lift — BEFORE the plan call so it is ready to ride with the plan
        await this.deliverLiftPlanAtLift(effectiveModel, allTools); // LIFT_MENTOR_PLANNER: bounded mentor-planner at lift (dark unless CORTEX_LIFT_PLAN)
        this.maybeAuthorSpecChecksAtLift(); // R174b: blind spec checks authored in the background at lift (CORTEX_JUDGE_SPEC_TESTS_AT=lift)
          if (this.config.debug) console.log('[Anchor] lifted at first tool_result boundary — session profile applies');
        }

        // Re-filter tools after SearchTools discovery (same as sendMessage path)
        if (this.effectiveDeferredLoading && !isPTCEnabled) {
          toolsToUse = this.toolFilter.getFilteredTools(allTools, { appendOnly: resolveAppendOnlyTools() });
          if (process.env.CORTEX_DEBUG_TOOLS) console.error(`[debug-tools] request tools=${toolsToUse.length} mcp=${toolsToUse.filter((t: any) => String(t.name).includes('__')).map((t: any) => t.name).join(',') || '(none)'} pinned=${[...this.directPinnedServers].join(',') || '(none)'}`);
          // StructuredOutput: re-filter rebuilds from allTools — re-append the
          // request-scoped tool (same as the sendMessage continuation path).
          if (structuredOutputState) {
            toolsToUse = ensureStructuredOutputTool(toolsToUse, structuredOutputState);
          }
        }

        // Input-slicing for stateful Responses API (same logic as non-streaming path)
        const streamCanSliceInput =
          this.chainUsableFor(effectiveModel) &&
          effectiveModel.api.pattern === 'responses' &&
          this.messageCountAtLastResponse > 0 &&
          this.messageCountAtLastResponse <= this.messageHistory.length;
        const streamContinuationHistorySource = streamCanSliceInput
          ? this.messageHistory.slice(this.messageCountAtLastResponse)
          : this.messageHistory;
        // §13-B2: re-evaluate the forced mentor choice on THIS streaming continuation — thrash
        // develops here, not on the initial request (mirror of the non-stream continuation fix).
        const continuationForcedChoice = await this.resolveForcedMentorChoice(toolsToUse, toolCallIteration);
        const streamContinuationEffort = this.consumeReasoningBackoff() ?? this.consumeEffortPulse() ?? this.nextRampEffort() ?? options.parameters?.reasoningEffort; // R153 backoff > effort pulse > HB-EFFORT-RAMP > request param > card

        // Phase 2.8: Prepare continuation request (R154: built by a closure so the image-rejection heal can
        // rebuild it from the stubbed history and re-stream once; byte-identical request otherwise).
        // All providers maintain thinking throughout multi-turn execution
        const buildStreamContinuationRequest = (): PreparedRequest => {
          const continuationCanonicalHistory = this.convertToCanonicalMessages([...streamContinuationHistorySource]);
          return this.gatewayTranslation.prepareRequest(
            continuationCanonicalHistory,
            toolsToUse, // Updated tools including SearchTools discoveries
            effectiveModel,
            {
              temperature: options.parameters?.temperature,
              maxTokens: options.parameters?.maxTokens,
              topP: options.parameters?.topP,
              reasoningEffort: streamContinuationEffort,
              stream: true, // STREAMING continuation
              staticSystemPrompt: this.currentStaticSystemPrompt, // R28
              conversationId: this.currentConversationId, // R28b
              toolChoice: continuationForcedChoice // §13-B2 forced mentor tool_choice (continuation)
              // Thinking enabled for all providers in continuations
              // This allows interleaved thinking during tool execution
            }
          );
        };
        const continuationRequest = buildStreamContinuationRequest();

        // Stateful Responses API: chain with previous_response_id for server-side reasoning preservation
        if (this.lastResponseId && effectiveModel.api.pattern === 'responses') {
          continuationRequest.previousResponseId = this.lastResponseId;
        }

        if (streamCanSliceInput && this.config.debug) {
          console.log(`[Orchestrator Streaming] Input-sliced for previous_response_id: sent ${streamContinuationHistorySource.length}/${this.messageHistory.length} messages`);
        }

        // Cache-routing conversation id (streaming continuation)
        continuationRequest.conversationId = this.currentSessionId;

        // PTC: Override tools with defer_loading + PTC system tools on streaming continuation
        if (isPTCEnabled && toolsToUse && toolsToUse.length > 0) {
          continuationRequest.tools = this.gatewayTranslation.prepareToolsWithPTC(toolsToUse, effectiveModel);
          (continuationRequest.parameters as any).enablePTC = true;
        }

        if (this.config.debug) {
          console.log(`[Orchestrator Streaming] Sending tool results back to model for continuation (iteration ${toolCallIteration})...`);
        }

        // Yield a marker so CLI knows this is a continuation
        if (process.env.DEBUG_THINKING === 'true') {
          console.log(`\n[DEBUG Orchestrator] === CONTINUATION ${toolCallIteration} STARTING ===`);
        }

        // NEW: Stream continuation response. R154: one heal attempt — if the provider rejects an image block
        // (a request-shape 4xx raised before any chunk arrives), stub the image blocks and re-stream the
        // rebuilt request once; every other error propagates exactly as before.
        let continuationProviderMessage: any;
        for (let healAttempt = 0; ; healAttempt++) {
          const streamReq = healAttempt === 0 ? continuationRequest : buildStreamContinuationRequest();
          const continuationStreamingResponse = this.apiClient.streamRequest(streamReq, effectiveModel);
          try {
            // Yield continuation chunks in real-time
            for await (const chunk of continuationStreamingResponse.chunks) {
              yield chunk;
            }
            // Get final continuation message
            continuationProviderMessage = await continuationStreamingResponse.finalMessage;
            break;
          } catch (streamErr: any) {
            if (healAttempt === 0 && isImageRejectionError(streamErr)) {
              const reason = String(streamErr?.message ?? streamErr).slice(0, 300);
              const stripped = stripRejectedImages(this.messageHistory, reason);
              if (stripped > 0) {
                console.warn(`[Orchestrator Streaming] R154: provider rejected an image block on the continuation — stubbed ${stripped} image block(s) in history and re-streaming once.`);
                const healStore = this.getDecisionStore();
                if (healStore) void healStore.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'image_rejection_heal', detail: { stripped, label: 'stream_continuation', reason: reason.slice(0, 160) } }).catch(() => {});
                continue;
              }
            }
            throw streamErr;
          }
        }

        // Validate continuation response (API pattern-aware)
        if (!continuationProviderMessage) {
          console.warn(`[Orchestrator Streaming] Continuation response is null/undefined. Stopping loop.`);
          break;
        }

        // API pattern-based validation (not provider-based)
        // Different API patterns have different response structures
        if (effectiveModel.api.pattern === 'generateContent') {
          // Gemini GenerateContent API uses candidates array
          if (!continuationProviderMessage.candidates || continuationProviderMessage.candidates.length === 0) {
            console.warn(`[Orchestrator Streaming] GenerateContent API continuation response has no candidates. Stopping loop.`);
            console.warn(`[Orchestrator Streaming] Response keys: ${JSON.stringify(Object.keys(continuationProviderMessage))}`);
            break;
          }

          const continuationFinishReason = continuationProviderMessage.candidates[0]?.finishReason;
          if (continuationFinishReason && continuationFinishReason !== 'STOP') {
            console.warn(`[Orchestrator Streaming] Continuation finishReason: ${continuationFinishReason}`);
            if (continuationFinishReason === 'SAFETY' || continuationFinishReason === 'RECITATION') {
              console.error(`[Orchestrator Streaming] Continuation was blocked by safety filters. Cannot continue.`);
              break;
            } else if (continuationFinishReason === 'MAX_TOKENS') {
              console.warn(`[Orchestrator Streaming] Continuation hit max tokens. Stopping tool loop.`);
              break;
            }
          }
        } else if (effectiveModel.api.pattern === 'messages') {
          // Messages API (used by Claude and Grok) uses stop_reason
          const stopReason = continuationProviderMessage.stop_reason;
          if (stopReason === 'max_tokens' || stopReason === 'length') {
            console.warn(`[Orchestrator Streaming] Messages API hit token limit (${stopReason}). Stopping tool loop.`);
            break;
          }
        } else if (effectiveModel.api.pattern === 'chat/completions') {
          // Chat Completions API (OpenAI, DeepSeek, Groq) uses choices array
          if (!continuationProviderMessage.choices || continuationProviderMessage.choices.length === 0) {
            console.warn(`[Orchestrator Streaming] Chat Completions API continuation response has no choices. Stopping loop.`);
            break;
          }

          const finishReason = continuationProviderMessage.choices[0]?.finish_reason;
          if (finishReason === 'length') {
            // R153: do NOT leave the loop — the empty-response classifier below sees `truncated` (via lastStopReason)
            // and continues with the effort backoff; a partial text answer simply ends the turn as before.
            console.warn(`[Orchestrator Streaming] Chat Completions API hit max tokens (finish_reason=length) — handing to the truncation path.`);
          }
        }

        // Convert continuation response
        const continuationConvertedResponse = this.gatewayTranslation.convertResponse(
          continuationProviderMessage,
          effectiveModel,
          {
            sessionId: this.currentSessionId,
            conversationId: this.currentConversationId,
            turnNumber: this.turnNumber + 1
          }
        );

        // Track streaming continuation response ID for stateful chaining
        if (effectiveModel.api.pattern === 'responses' && continuationProviderMessage?.id) {
          this.lastResponseId = continuationProviderMessage.id;
          this.lastResponseIdProvider = effectiveModel.provider; // R20a
        }

        const continuationAssistantCanonicalMessage = continuationConvertedResponse.messages[0]!;
        const continuationAssistantMessageId = continuationAssistantCanonicalMessage.uuid;

        // Save continuation to history
        const continuationMessage: Message = {
          ...this.own(continuationAssistantCanonicalMessage.content),
          uuid: continuationAssistantMessageId,
          timestamp: continuationAssistantCanonicalMessage.timestamp,
          type: 'assistant',
          message: {
            role: 'assistant',
            content: continuationAssistantCanonicalMessage.content as any
          },
          timeline: {
            sessionId: this.currentSessionId,
            conversationId: this.currentConversationId,
            turnNumber: this.turnNumber + 1
          },
          model: {
            id: effectiveModel.id,
            provider: effectiveModel.provider,
            apiPattern: effectiveModel.api.pattern
          },
          ...(continuationConvertedResponse.usage && { usage: continuationConvertedResponse.usage })
        };

        this.sessionTimeline.recordMessage(continuationAssistantMessageId, 'assistant');
        this.messageHistory.push(continuationMessage);
        // Input-slicing checkpoint (streaming continuation)
        this.messageCountAtLastResponse = this.messageHistory.length;
        await this.historyStore.appendMessage(this.currentSessionId, continuationMessage);

        // Accumulate + persist cache metrics from the streaming continuation call —
        // parity with sendMessage continuation; without this, streamed tool-loop
        // iterations don't add their cache numbers to the session total.
        if (continuationConvertedResponse.usage) {
          this.cacheMetricsAccumulator.addUsage(continuationConvertedResponse.usage, effectiveModel.provider);
          this.noteRequestUsage(continuationConvertedResponse.usage); // R132
          this.persistCacheMetrics(effectiveModel.id).catch(err => {
            if (this.config.debug) {
              console.warn('[Orchestrator Streaming] Failed to persist cache metrics (continuation):', err);
            }
          });
        }

        // Update for next iteration
        currentAssistantCanonicalMessage = continuationAssistantCanonicalMessage;
          lastStopReason = continuationConvertedResponse.stopReason; // R153

        // Check if continuation has more tool uses
        const continuationToolUses = continuationAssistantCanonicalMessage.content
          .filter((block: any) => block.type === 'tool_use')
          .map((block: any) => ({
            id: block.toolUse.id,
            name: block.toolUse.name,
            input: block.toolUse.input
          }));
        hasToolUse = continuationToolUses.length > 0;
        // HB-ENDTURN-TERMINAL (2026-09-08): the streaming loop exits on a no-tool turn, so a reasoning-only
        // continuation WITH budget would otherwise fall to the terminal R29a synth. Instead keep the loop
        // alive with the CONTINUE nudge (mid-recon), reusing the EndTurn gate's pendingGateRequest re-request
        // (bypasses the empty-batch break + re-execution guard). Bounded by emptyContinueCount. Runs BEFORE
        // the EndTurn gate so a mid-recon reasoning turn continues instead of being treated as a finish.
        if (!hasToolUse && !this.closedTools && EMPTY_TURN_CONTINUE && emptyContinueCount < EMPTY_CONTINUE_MAX
            && !hasVisibleAssistantText(continuationAssistantCanonicalMessage.content)) {
          const budget = (TURN_DEADLINE_MS <= 0 || (Date.now() - loopStartMs) < 0.6 * TURN_DEADLINE_MS)
            && toolCallIteration < 0.6 * MAX_TOOL_ITERATIONS;
          const c = classifyEmptyResponse(continuationAssistantCanonicalMessage.content, undefined, budget);
          if (c.kind === 'reasoning_only_active' || c.kind === 'truncated') {
            emptyContinueCount++;
            const contMsg: Message = {
              uuid: uuidv4(),
              timestamp: new Date().toISOString(),
              type: 'user',
              message: { role: 'user', content: [{ type: 'text', text: `<system-reminder>${refusalOwnsFinish(ev) ? refusalAskReminderText() : emptyResponseNudge(c.kind)}</system-reminder>` }] },
              timeline: { sessionId: this.currentSessionId, conversationId: this.currentConversationId, turnNumber: this.turnNumber + 1 },
              model: { id: effectiveModel.id, provider: effectiveModel.provider, apiPattern: effectiveModel.api.pattern },
            } as any;
            this.messageHistory.push(contMsg);
            await this.historyStore.appendMessage(this.currentSessionId, contMsg);
            logTurnCheck(`[Orchestrator Streaming] HB-ENDTURN continue (${c.kind}, iteration=${toolCallIteration}) — re-requesting with tools.`, 'warn', this.config.debug);
            pendingGateRequest = true;
            hasToolUse = true;
          }
        }
        // 4.91.0 Stage-1 for STREAMING: tools were used but no valid EndTurn yet → append the reminder and
        // run ONE more continuation with no tool batch (pendingGateRequest bypasses the empty-batch break
        // and the re-execution guard). Two nudges, then fallback-accept (parity with sendMessage).
        const streamRefusalFinish = !hasToolUse && streamEndTurnGateEnabled && ev.usedTools && !ev.endTurnCalled && refusalOwnsFinish(ev); // refusalPolicy.ts
        if (streamRefusalFinish) this.gateDeps().recordEvent('refusal_finish', { stage: 'final-message', streaming: true, iteration: toolCallIteration, reasons: ev.refusalReasons.slice(0, 3) });
        const streamNoOpOwnsFinish = streamRefusalFinish || (!hasToolUse && streamEndTurnGateEnabled && ev.usedTools && !ev.endTurnCalled && isNoOpFinish({
          text: Array.isArray(continuationAssistantCanonicalMessage.content)
            ? (continuationAssistantCanonicalMessage.content as any[]).filter((b: any) => b?.type === 'text').map((b: any) => b.text || '').join('\n')
            : String(continuationAssistantCanonicalMessage.content ?? ''),
          ...noOpEvidence(ev), subAgent: agentDepth() > 0,
        }));
        if (streamNoOpOwnsFinish && !streamRefusalFinish) this.gateDeps().recordEvent('noop_finish', { stage: 'final-message', streaming: true, usedTools: ev.usedTools, iteration: toolCallIteration });
        if (!hasToolUse && streamEndTurnGateEnabled && ev.usedTools && !ev.endTurnCalled && !streamNoOpOwnsFinish) {
          if (streamEndTurnNudges < 2) {
            streamEndTurnNudges++;
            const reminderMsg: Message = {
              uuid: uuidv4(),
              timestamp: new Date().toISOString(),
              type: 'user',
              message: { role: 'user', content: [{ type: 'text', text: buildMissingEndTurnReminder(ev) }] },
              timeline: { sessionId: this.currentSessionId, conversationId: this.currentConversationId, turnNumber: this.turnNumber + 1 },
              model: { id: effectiveModel.id, provider: effectiveModel.provider, apiPattern: effectiveModel.api.pattern },
            } as any;
            this.messageHistory.push(reminderMsg);
            await this.historyStore.appendMessage(this.currentSessionId, reminderMsg);
            logTurnCheck(`[Orchestrator Streaming] EndTurn gate: missing-EndTurn (nudge ${streamEndTurnNudges}/2, iteration=${toolCallIteration}) — re-requesting.`, 'warn', this.config.debug);
            pendingGateRequest = true;
            hasToolUse = true;
          } else {
            logTurnCheck('[Orchestrator Streaming] EndTurn gate FALLBACK-ACCEPT: missing-EndTurn after 2 nudges — turn ships un-attested.', 'warn', this.config.debug);
            this.gateDeps().recordEvent('endturn_gate_fallback', { reason: 'missing-EndTurn', nudges: streamEndTurnNudges, iteration: toolCallIteration, streaming: true });
          }
        }
        // CORTEX_ANNOUNCE_STOP_GUARD (streaming, after tools / after EndTurn): the finishing message promises the agent's own future work.
        // Runs after the EndTurn-missing nudge (which owns the finish while it is still owed) and rides the same pendingGateRequest re-request.
        if (!hasToolUse) {
          const announceReminder = this.announceStopCheck(continuationAssistantCanonicalMessage.content, ev, announceStopState, true);
          if (announceReminder !== null) {
            await this.pushTailReminder(announceReminder, effectiveModel);
            pendingGateRequest = true;
            hasToolUse = true;
          }
        }

        // Stop if too many errors
        if (totalToolErrors >= MAX_CONSECUTIVE_ERRORS) {
          console.warn(`[Orchestrator Streaming] Stopping loop due to accumulated errors`);
          break;
        }

      } catch (toolError: any) {
        clearTimeout(timeoutId);

        const errorMessage = toolError.message || 'Unknown error during tool execution';
        const isTimeout = toolError.name === 'AbortError';
        const errorContent = isTimeout
          ? `Tool execution timed out after ${TOOL_TIMEOUT_MS}ms. Try a different approach — use more targeted commands (narrow paths, add --max-count/head limits, filter early), break large work into smaller steps, or use a different tool. Repeating the same command will hit the same timeout.`
          : `Tool execution failed with exception: ${errorMessage}`;

        // CRITICAL FIX: Save error tool_results to prevent orphaned tool_use blocks
        // When handleToolCalls throws an exception, we must still save tool_results
        // to maintain conversation integrity (tool_use must always be followed by tool_result)
        for (const toolUse of toolUseBlocks) {
          // Skip if this tool already has a result saved (prevents duplicate tool_result error)
          if (processedToolUseIds.has(toolUse.id)) {
            if (this.config.debug) {
              console.log(`[Orchestrator Streaming] Skipping error tool_result for ${toolUse.name} (${toolUse.id}) - already processed`);
            }
            continue;
          }

          // Emit error tool_result for CLI display
          yield {
            type: 'tool_result' as const,
            toolResult: {
              tool_use_id: toolUse.id,
              tool_name: toolUse.name,
              content: errorContent,
              is_error: true
            }
          };

          const toolResultMessageId = uuidv4();
          const toolResultMessage: Message = {
            uuid: toolResultMessageId,
            timestamp: new Date().toISOString(),
            type: 'user',
            message: {
              role: 'user',
              content: [{
                type: 'tool_result',
                tool_use_id: toolUse.id,
                content: errorContent,
                is_error: true
              }]
            },
            timeline: {
              sessionId: this.currentSessionId,
              conversationId: this.currentConversationId,
              turnNumber: this.turnNumber + 1
            },
            model: {
              id: model.id,
              provider: model.provider,
              apiPattern: model.api.pattern
            }
          };

          // Record in timeline
          this.sessionTimeline.recordMessage(toolResultMessageId, 'user');

          // Add to history
          this.messageHistory.push(toolResultMessage);

          // Save to persistent storage
          await this.historyStore.appendMessage(this.currentSessionId, toolResultMessage);

          if (this.config.debug) {
            console.log(`[Orchestrator Streaming] Saved error tool_result for failed tool: ${toolUse.name} (${toolUse.id})`);
          }
        }

        if (toolError.name === 'AbortError') {
          console.error(`[Orchestrator Streaming] Tool execution aborted (timeout)`);
        } else {
          console.error(`[Orchestrator Streaming] Error in tool execution iteration ${toolCallIteration}:`, toolError.message);
        }

        // #21 (2026-05-11): bail on unrecoverable error shapes (mirrors
        // the non-streaming path; classifier is shared via apiErrorClassifier).
        const streamErrorCategory = classifyApiError(String(toolError.message || ''));
        if (streamErrorCategory !== 'recoverable') {
          console.error(`[Orchestrator Streaming] Fatal ${streamErrorCategory} API error, stopping loop:`, toolError.message);
          break;
        }

        totalToolErrors++;

        if (totalToolErrors >= MAX_CONSECUTIVE_ERRORS) {
          if (this.config.debug) {
            console.error(`[Orchestrator Streaming] Too many errors, stopping loop`);
          }
          break;
        }
      }
    }

    // Warn if hit max iterations (or the exact-repeat breaker ended the loop — R137)
    if (loopBreak || toolCallIteration >= MAX_TOOL_ITERATIONS) {
      if (this.config.debug) {
        console.warn(loopBreak
          ? `[Orchestrator Streaming] Exact-repeat breaker ended the tool loop at iteration ${toolCallIteration}. Stopping loop.`
          : `[Orchestrator Streaming] Max tool iterations (${MAX_TOOL_ITERATIONS}) reached. Stopping loop.`);
      }
      this.herdrReport('idle', this.herdrTurnLabel); // R145: loop-break / max-iteration exit
    }

    // R29a (streaming parity): post-loop synthesis net. R32 added the R18b
    // in-loop retry above; this catches any remaining no-text exits (R18b
    // already fired, or a path that bypassed it). Tools suppressed — last resort.
    // Also fires on a short-preamble + unexecuted tool_use force-exit (see the
    // sendMessage path for the full rationale): a trailing tool_use post-loop
    // means the model was interrupted mid-action and never delivered an answer.
    if (shouldForceSynthesis(currentAssistantCanonicalMessage.content, emptyResponseRetryUsed)) {
      logTurnCheck(
        `[Orchestrator Streaming] R29a: loop exited without a delivered answer ` +
        `(iteration=${toolCallIteration}). Forcing one tools-suppressed synthesis turn.`,
        'warn', this.config.debug,
      );
      try {
        const synthUserMessage: Message = {
          ...this.own([{ type: 'text', text: CLOSING_ANSWER_INSTRUCTION }]),
          uuid: uuidv4(),
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            content: [{
              type: 'text',
              text: this.closedTools ? CLOSING_ANSWER_INSTRUCTION : this.refusals.endTurn ? refusalSynthesisReminder() : '<system-reminder>You stopped without giving a final answer. Provide your complete answer now in plain text — summarize your findings and deliver the requested result. Enumerate each requirement STATED in the task: which are satisfied (and how you verified each) and which are NOT — never imply completion you cannot ground. Do NOT call any tools.</system-reminder>',
            }],
          },
          timeline: {
            sessionId: this.currentSessionId,
            conversationId: this.currentConversationId,
            turnNumber: this.turnNumber + 1,
          },
          model: {
            id: effectiveModel.id,
            provider: effectiveModel.provider,
            apiPattern: effectiveModel.api.pattern,
          },
        } as any;
        this.messageHistory.push(synthUserMessage);
        await this.historyStore.appendMessage(this.currentSessionId, synthUserMessage);

        await this.ensureHistoryFitsModel(effectiveModel);
        const synthEffort = this.consumeReasoningBackoff() ?? options.parameters?.reasoningEffort; // R153 backoff > request param
        const buildSynthRequest = (): PreparedRequest => { // R154: rebuildable for the image-rejection heal
          const synthCanonicalHistory = this.convertToCanonicalMessages(this.chainedHistoryForApi(effectiveModel)); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = full history)
          const req = this.gatewayTranslation.prepareRequest(
            synthCanonicalHistory,
            this.closingTools(effectiveModel), // tools suppressed — must produce text
            effectiveModel,
            {
              temperature: options.parameters?.temperature,
              maxTokens: options.parameters?.maxTokens,
              topP: options.parameters?.topP,
              reasoningEffort: synthEffort,
              stream: false,
              staticSystemPrompt: this.currentStaticSystemPrompt, // R28
              conversationId: this.currentConversationId, // R28b
            },
          );
          if (this.lastResponseId && effectiveModel.api.pattern === 'responses') {
            req.previousResponseId = this.lastResponseId;
          }
          this.forbidClosingCalls(req, effectiveModel);
          req.conversationId = this.currentSessionId;
          return req;
        };

        const synthApiResponse = await this.sendWithImageHeal(buildSynthRequest, effectiveModel, 'r29a_stream_synthesis_retry');

        const synthConverted = this.gatewayTranslation.convertResponse(
          synthApiResponse.data,
          effectiveModel,
          {
            sessionId: this.currentSessionId,
            conversationId: this.currentConversationId,
            turnNumber: this.turnNumber + 1,
          },
        );
        if (effectiveModel.api.pattern === 'responses' && synthApiResponse.data?.id) {
          this.lastResponseId = synthApiResponse.data.id;
          this.lastResponseIdProvider = effectiveModel.provider; // R20a
        }

        if (synthConverted.messages && synthConverted.messages.length > 0) {
          const synthCanonical = synthConverted.messages[0]!;
          const synthText = (synthCanonical.content as any[])
            .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b: any) => b.text)
            .join('');
          if (synthText.trim().length > 0) {
            yield { type: 'text_delta' as const, delta: synthText } as StreamChunk;
          }
          const synthAssistantMessage: Message = {
            ...this.own(synthCanonical.content),
            uuid: synthCanonical.uuid,
            timestamp: synthCanonical.timestamp,
            type: 'assistant',
            message: { role: 'assistant', content: synthCanonical.content as any },
            timeline: {
              sessionId: this.currentSessionId,
              conversationId: this.currentConversationId,
              turnNumber: this.turnNumber + 1,
            },
            model: {
              id: effectiveModel.id,
              provider: effectiveModel.provider,
              apiPattern: effectiveModel.api.pattern,
            },
            ...(synthConverted.usage && { usage: synthConverted.usage }),
          } as any;
          this.messageHistory.push(synthAssistantMessage);
          this.markChainedResponseCheckpoint(effectiveModel); // R228 (CORTEX_RESPONSES_SLICE_ALL; off = no-op)
          await this.historyStore.appendMessage(this.currentSessionId, synthAssistantMessage);
          this.sessionTimeline.recordMessage(synthAssistantMessage.uuid, 'assistant');
          currentAssistantCanonicalMessage = synthCanonical;
          lastStopReason = synthConverted.stopReason; // R153
          if (synthConverted.usage) {
            this.cacheMetricsAccumulator.addUsage(synthConverted.usage, effectiveModel.provider);
            this.noteRequestUsage(synthConverted.usage); // R132
          }
        }
      } catch (synthErr: any) {
        console.warn(`[Orchestrator Streaming] R29a synthesis turn failed: ${synthErr?.message || synthErr}`);
      }
    }

    // Turn summary & prediction — yield as final streaming chunk
    if (process.env.TURN_SUMMARY_PREDICTION === 'true' && this.helperMiddleware) {
      try {
        const assistantText = Array.isArray(currentAssistantCanonicalMessage.content)
          ? (currentAssistantCanonicalMessage.content as any[])
              .filter((b: any) => b.type === 'text' && typeof b.text === 'string')
              .map((b: any) => b.text)
              .join('')
          : String(currentAssistantCanonicalMessage.content ?? '');
        const toolNames = allExecutedToolUses.map((t: any) => t.name);
        const turnSummaryData = await this.helperMiddleware.generateTurnSummaryAndPrediction({
          lastAssistantText: assistantText,
          lastUserText: userContent,
          toolsUsed: toolNames,
        });
        if (turnSummaryData.summary || turnSummaryData.prediction) {
          yield {
            type: 'turn_summary' as const,
            data: { summary: turnSummaryData.summary, prediction: turnSummaryData.prediction },
          } as StreamChunk;
        }
        // Graduation-signal capture (Decision Capture Layer §5) — same as the
        // non-streaming path: hold the prediction for scoring at the next turn.
        if (turnSummaryData.prediction) {
          this.pendingTurnPrediction = {
            sessionId: this.currentSessionId,
            turnNumber: this.turnNumber,
            predictorModel: process.env.HELPER_MODEL_ID || 'deepseek-flash',
            summary: turnSummaryData.summary || null,
            prediction: turnSummaryData.prediction,
            predictedAtMs: Date.now(),
          };
        }
      } catch (err: unknown) {
        if (this.config.debug) {
          console.warn('[Orchestrator Streaming] Turn summary generation failed:', (err as Error)?.message);
        }
      }
    }

    // Reactive canon capture (opt-in via CANON_AUTO_SYNC) — streaming path mirror
    // of the non-streaming hook. Debounced, fire-and-forget, no-op unless enabled.
    if (process.env.CANON_AUTO_SYNC) {
      void import('../canon/index.js').then((m) => m.scheduleCanonSync()).catch(() => {});
    }

    // Yield message_stop with usage data for CLI turn summary display
    this.herdrReport('idle', this.herdrTurnLabel); // R145: turn returned (streaming)
    this.bankTurnStatusEvent(true); // HB-TURN-STATUS
    const finalUsage = convertedResponse?.usage || { inputTokens: 0, outputTokens: 0 };
    yield {
      type: 'message_stop' as const,
      data: {
        usage: {
          inputTokens: finalUsage.inputTokens || 0,
          outputTokens: finalUsage.outputTokens || 0,
          session: this.snapshotSessionUsage(), // R190
        },
        durationMs: Date.now() - turnStartMs,
        toolCallIterations: toolCallIteration,
        // StructuredOutput (grok-build port): streaming surface — present
        // whenever the caller set options.jsonSchema.
        ...(structuredOutputState
          ? { structuredOutput: finalizeStructuredOutput(structuredOutputState) }
          : {}),
        // Served-model drift (2026-08-01): best-effort on streaming (the
        // provider model field is present when the SDK final message carries it).
        ...(convertedResponse?.servedModelDrift
          ? { servedModel: convertedResponse.servedModel, servedModelDrift: true }
          : {}),
      },
    } as StreamChunk;

    // Lifecycle hooks: Stop (turn end) — its context is delivered with the next request.
    await this.runStopHooks();

    // Clean up ephemeral mentorship messages — they served their purpose during this turn
    this.cleanupEphemeralMessages();

    // Update turn number
    this.turnNumber += 2; // User + Assistant
  }

  // ============================================
  // PUBLIC API - MODEL MANAGEMENT (Phase 2.2.1)
  // ============================================

  /**
   * Switch to a different model mid-conversation (Phase 2.2.1)
   *
   * Workflow:
   * 1. Validate new model exists
   * 2. Load current conversation history
   * 3. Check if history fits in new model's context
   * 4. Apply selection strategy if needed
   * 5. Record model_switch event in timeline
   * 6. Update current model
   */
  async switchModel(
    newModelId: string,
    options: SwitchModelOptions = {}
  ): Promise<ModelSwitchResult> {
    if (!this.sessionTimeline) {
      throw new Error('Session not initialized. Call createSession() first.');
    }

    // Same-model no-op guard. The server route calls switchModel on every
    // request that carries `model`, so this fires on every headless turn even
    // when the model is unchanged. Falling through would null the Responses-API
    // chain (lastResponseId) and could slice history — silently breaking
    // multi-turn continuity. A genuine model change (different id) still falls
    // through to the reset/adjust logic below.
    if (newModelId === this.currentModelId) {
      return {
        success: true,
        previousModel: this.currentModelId,
        newModel: this.currentModelId,
        contextAdjustment: undefined,
        timelineEventId: ''
      };
    }

    // 1. Validate new model exists
    const newModel = this.getModel(newModelId);
    const previousModel = this.getModel(this.currentModelId);

    if (this.config.debug) {
      console.log(`[Orchestrator] Switching model: ${previousModel.id} → ${newModel.id}`);
    }

    // R28f: drop the pinned static system prompt for this conversation on a
    // genuine model switch. System messages are conditioned on apiPattern /
    // modelCapabilities, so the next turn must recompute a model-correct
    // baseline (which then re-pins and is byte-stable from that point on).
    if (this.currentConversationId) {
      this.staticSystemPromptByConversation.delete(this.currentConversationId);
    }

    // Reset Responses API chain on model switch — lastResponseId is namespaced
    // per-model on XAI's side, and cross-model chaining would return 404.
    if (this.lastResponseId) {
      if (this.config.debug) {
        console.log(`[Orchestrator] Resetting Responses API chain on model switch (was: ${this.lastResponseId})`);
      }
      this.lastResponseId = null;
      this.lastResponseIdProvider = null; // R20a
      this.messageCountAtLastResponse = 0;
    }

    // 2. Count current tokens
    const currentTokens = this.contextBudgetManager['estimateTotalTokens'](
      this.messageHistory
    );

    // 3. Check if history fits in new model's context
    const newModelBudget = this.contextBudgetManager.calculateBudget(newModel);
    const fitsInNewModel = currentTokens <= newModelBudget.availableForHistory;

    let contextAdjustment;

    if (!fitsInNewModel && !this.closedTools) {   // closed list: the conversation is never cut
      // 4. Apply selection strategy (Phase 2.2.4 will add compaction)
      const strategy = options.strategy || 'sliding-window';

      if (this.config.debug) {
        console.log(`[Orchestrator] Context too large (${currentTokens} > ${newModelBudget.availableForHistory})`);
        console.log(`[Orchestrator] Applying strategy: ${strategy}`);
      }

      // For now, just use sliding window (keep recent messages)
      const keepCount = Math.floor(this.messageHistory.length * 0.7); // Keep 70%
      const dropped = this.messageHistory.length - keepCount;
      const beforeTrim = currentTokens;
      this.messageHistory = this.messageHistory.slice(-keepCount);
      this.resumeDisplayBase = null;
      await this.persistCompactBoundary({ mode: 'model_switch', kept: this.messageHistory, droppedCount: dropped, reminder: null, tokensBefore: beforeTrim, tokensAfter: Math.max(1, Math.round(currentTokens * (keepCount / Math.max(1, keepCount + dropped)))) });

      contextAdjustment = {
        strategy,
        messagesKept: keepCount,
        messagesDropped: dropped,
        compactionTriggered: false // Phase 2.2.4 will enable this
      };
    }

    // 5. Record model_switch event in timeline
    const switchEvent = this.sessionTimeline.recordModelSwitch(
      previousModel.id,
      newModel.id,
      options.reason
    );

    // 6. Update current model
    this.currentModelId = newModel.id;

    return {
      success: true,
      previousModel: previousModel.id,
      newModel: newModel.id,
      contextAdjustment,
      timelineEventId: switchEvent.id
    };
  }

  /**
   * Get current model configuration
   */
  getCurrentModel(): ModelConfig {
    return this.getModel(this.currentModelId);
  }

  /**
   * Get current model ID string
   */
  getCurrentModelId(): string {
    return this.currentModelId;
  }

  /**
   * List all available models
   */
  listAvailableModels(): ModelConfig[] {
    return this.modelRegistry.getAllModels();
  }

  /**
   * List all base tool definitions (canonical names, schemas, categories).
   * Surfaces the existing tools from the factory — does not create new ones.
   */
  getToolDefinitions(): ReturnType<typeof toolFactory.getAllTools> {
    return toolFactory.getAllTools();
  }


  /** The system text of a closed session: the caller's own prompt file as written, else a short neutral one. An unreadable file throws. */
  private closedSystemPrompt(): string {
    const file = this.config.systemPromptFile;
    if (file) return readFileSync(resolvePath(file), 'utf8');
    return 'Answer the user. You may use only the tools listed in this request. When you are done, reply in plain text.';
  }

  /** The closing request after a loop guard sends no tools. Under a closed list it keeps the list (every request names the same
   *  tools) and forbids a call through tool_choice instead, where the API has that form. */
  private closingTools(model: ModelConfig): CanonicalTool[] {
    const canForbid = model.api.pattern === 'responses' || model.api.pattern === 'chat/completions' || model.api.pattern === 'messages';
    return this.closedTools && canForbid && model.tools.supportsToolChoice !== false ? [...(this.currentTurnTools ?? [])] : [];
  }

  private forbidClosingCalls(request: PreparedRequest, model: ModelConfig): void {
    if (!this.closedTools || !request.tools?.length) return;
    request.toolChoice = { key: 'tool_choice', value: model.api.pattern === 'messages' ? { type: 'none' } : 'none' };
  }

  /** Closed list at EXECUTION (all dispatch paths): the name must be listed AND among the tools this turn offered. */
  private closedCallAllowed(name: string): boolean {
    if (!this.closedTools) return true;
    return this.closedTools.allows(name) && !!this.currentTurnTools?.some((t) => t.name === name);
  }

  private closedRefusalResult(toolUse: { id: string; name: string }) {
    return { tool_use_id: toolUse.id, tool_name: toolUse.name, content: closedRefusal(toolUse.name), is_error: true, metadata: { closedToolRefusal: true } };
  }

  /**
   * Closed list: the ONE way a call runs. A listed tool is run by its executor (or its MCP server) and the text it returns is the result,
   * with the vault's masking of secret values. No loop or slice block, first-turn frame, profile gate, reminder, note or truncation is in
   * this path. A call to an unlisted name, or one the permission rules or a PreToolUse hook stop, gets the refusal sentence.
   */
  private async runClosedCalls(
    blocks: Array<{ id: string; name: string; input: any }>,
    signal: AbortSignal,
  ): Promise<Array<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }>> {
    const results: Array<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }> = [];
    for (const block of blocks) {
      const result = maskToolResults([await this.runClosedCall(block, signal)])[0]!;
      this.closedOutputs.set(block.id, { content: result.content, is_error: !!result.is_error });
      results.push(result);
    }
    return results;
  }

  private async runClosedCall(
    toolUse: { id: string; name: string; input: any },
    signal: AbortSignal,
  ): Promise<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }> {
    const done = (content: string, isError: boolean) => ({ tool_use_id: toolUse.id, tool_name: toolUse.name, content, is_error: isError });
    if (!this.closedCallAllowed(toolUse.name)) return this.closedRefusalResult(toolUse);
    const hookTool = this.canonicalToolName(toolUse.name);
    if (this.hooks.has('PreToolUse')) {
      const hook = await this.hooks.fire('PreToolUse', { tool_name: hookTool, tool_input: toolUse.input ?? {}, tool_use_id: toolUse.id }, hookTool);
      if (hook.blocked) return this.closedRefusalResult(toolUse);
    }
    const permitted = async (name: string, input: Record<string, unknown>) => !this.permissionsMiddleware || (await this.permissionsMiddleware.checkPermission(name, input, {
      sessionId: this.currentSessionId,
      config: this.config,
      modelId: this.currentModelId,
      conversationId: this.currentConversationId,
      turnNumber: this.turnNumber,
      approvalMode: this.approvalMode,
    } as any, signal)).allowed;
    let result: ReturnType<typeof done>;
    try {
      const server = this.getMcpServerForTool(toolUse.name);
      if (server) {
        // The two checks MCP calls have outside a closed list: write-class tools ask; a saved sign-in is released by the person only.
        const raw = this.getRawMcpToolName(toolUse.name);
        const writeName = mcpWriteToolName(server, raw);
        const args = (toolUse.input ?? {}) as Record<string, unknown>;
        if (writeName && !(await permitted(writeName, args))) return this.closedRefusalResult(toolUse);
        const pm = this.permissionsMiddleware;
        const meta = await gateMcpLoadSession(raw, toolUse.name, args, this.currentSessionId,
          pm ? (name, input) => pm.checkPermission(name, input, { sessionId: this.currentSessionId, config: this.config, modelId: this.currentModelId, conversationId: this.currentConversationId, turnNumber: this.turnNumber, approvalMode: this.approvalMode } as any, signal) : undefined);
        const out: any = await this.mcpManager!.callTool(server, raw, args, meta);
        const content = Array.isArray(out.content)
          ? out.content.map((b: any) => b.type === 'text' ? b.text : b.type === 'image' ? `[Image: ${b.mimeType || 'image'}]` : b.type === 'resource' ? `[Resource: ${b.uri || b.resource?.uri}]` : JSON.stringify(b)).join('\n')
          : typeof out.content === 'string' ? out.content : JSON.stringify(out.content);
        result = done(content, !!out.isError);
      } else {
        if (!(await permitted(toolUse.name, toolUse.input))) return this.closedRefusalResult(toolUse);
        const out = await this.executorRegistry.execute(toolUse.name, this.executorInputFor(toolUse), signal);
        result = { ...done(typeof out.llmContent === 'string' ? out.llmContent : JSON.stringify(out.llmContent), !out.success), metadata: out.metadata } as ReturnType<typeof done>;
      }
    } catch (error: any) {
      result = done(String(error?.message ?? error), true);
    }
    if (this.hooks.has('PostToolUse')) {
      await this.hooks.fire('PostToolUse', { tool_name: hookTool, tool_input: toolUse.input ?? {}, tool_use_id: toolUse.id, tool_response: truncateForPayload(result.content), is_error: !!result.is_error }, hookTool);
    }
    return result;
  }

  /** Closed list: the record a message's content is sent from (ownContentOnly). Nothing otherwise, so session files are unchanged. */
  private own(content: unknown): { embeddedOwn?: unknown } {
    if (!this.closedTools) return {};
    return { embeddedOwn: Array.isArray(content) ? content.map((b: any) => (b && typeof b === 'object' ? { ...b } : b)) : content };
  }

  /** Closed list: record results of calls that ran when the loop stops before its own recording step. */
  private async keepClosedResults(results: Array<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean }>, model: ModelConfig): Promise<void> {
    for (const r of results) {
      const message = {
        uuid: uuidv4(),
        timestamp: new Date().toISOString(),
        type: 'user',
        ...this.ownResult(r),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: r.tool_use_id, tool_name: r.tool_name, content: r.content, is_error: r.is_error }] },
        timeline: { sessionId: this.currentSessionId, conversationId: this.currentConversationId, turnNumber: this.turnNumber + 1 },
        model: { id: model.id, provider: model.provider, apiPattern: model.api.pattern },
      } as unknown as Message;
      this.sessionTimeline!.recordMessage(message.uuid, 'user');
      this.messageHistory.push(message);
      await this.historyStore.appendMessage(this.currentSessionId, message);
    }
  }

  /** The record of a tool result: what runClosedCall returned, whatever was appended to the loop's copy afterwards. */
  private ownResult(result: { tool_use_id: string; tool_name: string }): { embeddedOwn?: unknown } {
    const out = this.closedTools ? this.closedOutputs.get(result.tool_use_id) : undefined;
    return out ? this.own([{ type: 'tool_result', tool_use_id: result.tool_use_id, tool_name: result.tool_name, ...out }]) : {};
  }

  /** Embedded use, set once by the factory (orchestrator/embedded.ts). Both are off by default. */
  setEmbeddedMode(mode: { closedTools: ClosedTools | null; responsesStateless: boolean }): void {
    this.closedTools = mode.closedTools;
    this.responsesStateless = mode.responsesStateless;
    if (mode.closedTools) this.gatewayTranslation.setClosedSystemText(() => this.closedSystemPrompt());
  }

  /**
   * Closed tool list: the request's tools are exactly the listed ones that exist here — harness tools, tools of connected servers,
   * management tools and the caller's own, whatever deferred loading, auto-injection or profiles would have done. No hosted tools.
   */
  private closedToolList(model: ModelConfig, extra?: CanonicalTool[]): CanonicalTool[] {
    const visionOn = (model as { vision?: boolean }).vision === true || !!resolveVisionHelperModel(process.env);
    const all = [
      ...toolFactory.getAllTools().filter((t) => t.name !== FRAME_TOOL_NAME && (visionOn || t.name !== 'ReadImage')),
      ...this.getMcpToolsAsCanonical(),
      ...this.getMcpManagementTools(),
      ...this.getContextManagementTools(),
      ...(extra ?? []),
    ] as CanonicalTool[];
    const seen = new Set<string>();
    return all.filter((t) => this.closedTools!.allows(t.name) && !seen.has(t.name) && !!seen.add(t.name));
  }

  /**
   * Apply `config.allowedBaseTools` to the factory/base tool list. Returns the
   * list unchanged when no allowlist is configured. MCP/management/context
   * tools are filtered elsewhere — never here — so an allowlisted sub-agent
   * still receives its injected MCP tools on top of its base whitelist.
   */
  /** R179: the frame runner — one per orchestrator; drives tmux through the executor registry (no model tool call, no permission gates). */
  private getFrameRunner(): FrameRunner {
    if (!this.frameRunner) {
      const cfg = resolveFrameConfig(process.env);
      this.frameRunner = new FrameRunner(cfg, {
        execute: (name, input, signal) => this.executorRegistry.execute(name, input as any, signal as any) as Promise<unknown>,
        recordEvent: (kind, detail) => { const st = this.getDecisionStore(); if (st) void st.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: kind as any, toolName: FRAME_TOOL_NAME, detail }).catch(() => {}); },
        jev: cfg.chooser === 'jev' && jevAvailable() ? async (state, questions) => { const r = await jevNoul(state, questions); return r ? r.probabilities : null; } : undefined,
        author: cfg.author === 'helper' && this.helperMiddleware ? async (ctx) => this.helperMiddleware!.generateFrameCandidates({ ...ctx, ...(cfg.authorModel ? { helperModelId: cfg.authorModel } : {}) }) : undefined, // R185 (+R186 author model)
        authorContext: () => ({ liftPlan: this.liftPlanText || undefined, ledgerOpen: (this.reqLedger ?? []).filter((e) => e.status === 'open' || e.status === 'unverifiable').map((e) => `${e.id} [${e.kind}] ${e.text}`) }), // R188
      });
    }
    return this.frameRunner;
  }
  private async runFrameAction(input: unknown, signal: AbortSignal): Promise<{ content: string; isError: boolean; meta: Record<string, unknown> }> {
    const elapsedMs = this.turnLoopStartMs > 0 ? Date.now() - this.turnLoopStartMs : 0;
    return this.getFrameRunner().step({ action: input, task: this.lastRealUserText(), elapsedMs, deadlineMs: this.turnDeadlineMsActive, cwd: this.config.workingDirectory || process.cwd(), sessionId: this.currentSessionId ?? 'session', signal, predictorModel: 'generator' });
  }

  /**
   * Browse mode:"direct": connect the nexus-browser MCP server (local or hosted per NEXUS_BROWSER_MODE — the registry entry decides)
   * into this session, pin its tools (essential tier) and append them to the current turn so the model can call them immediately.
   */
  private async enableBrowserDirect(url?: string): Promise<{ text: string; isError: boolean }> {
    if (!this.mcpManager) return { text: 'Direct browsing needs MCP, which is disabled in this session. Use Browse without mode (a browse agent does the task).', isError: true };
    if (isNarrowProfile() || resolveFrameConfig(process.env).frame === 'terminus') return { text: 'Direct browsing is not available in this tool profile. Use Browse without mode.', isError: true };
    const name = 'nexus-browser';
    try {
      const connected = this.mcpManager.getServerInfo().some((s) => s.name === name && s.status === 'connected');
      if (!connected) {
        const def = this.getMcpServerRegistry()?.getServer(name);
        if (!def) return { text: 'nexus-browser is not in the MCP registry.', isError: true };
        this.mcpManager.addServerConfig(name, this.registryDefinitionToConfig(def));
        await this.mcpManager.connectToServer(name);
        await this.mcpManager.discoverAll();
      }
      this.directPinnedServers.add(name);
      this.mcpAutoInject = true;
      const tools = this.getMcpToolsAsCanonical().filter((t) => (t.metadata as { serverName?: string } | undefined)?.serverName === name);
      if (!tools.length) return { text: 'Connected to nexus-browser but it reported no tools.', isError: true };
      if (this.currentTurnTools) {
        const have = new Set(this.currentTurnTools.map((t) => t.name));
        for (const t of tools) if (!have.has(t.name)) this.currentTurnTools.push(t);
      }
      const backend = resolveBrowserBackend().using;
      const first = tools.find((t) => /__browse$/.test(t.name))?.name ?? `${name}__browse`;
      return { text: `Browser connected for you to drive directly (${backend}). ${tools.length} tools are now available, e.g. ${tools.slice(0, 8).map((t) => t.name).join(', ')}, … ` +
        `Next: call ${first}({ url${url ? `: ${JSON.stringify(url)}` : ''} }), then scan / get_content / click / type, and close_session when done. ` +
        `Before you report a result, check it fits the task's scope and scale: if the task names a place, store or other filter, confirm on the page that ` +
        `the RESULTS are limited to it (a distance / "this store" filter, the result cards' locations) — a location in the header is not proof, and a ` +
        `total equal to the site-wide filter counts is unfiltered.`, isError: false };
    } catch (e) {
      return { text: `Could not connect the browser: ${String((e as Error)?.message ?? e).slice(0, 300)}. Use Browse without mode (a browse agent) instead.`, isError: true };
    }
  }

  private applyBaseToolAllowlist<T extends { name: string }>(tools: T[]): T[] {
    // R266: SearchTools + EndTurn always survive; the browse agent never gets a sub-agent-spawning tool (toolAllowlist.ts).
    return filterAgentTools(tools, this.config.allowedBaseTools);
  }

  /**
   * Get adapter registry (for advanced use cases)
   */
  getAdapterRegistry(): AdapterRegistry {
    return this.adapterRegistry;
  }

  /**
   * Get resolved loop control configuration with unified defaults.
   * Single source of truth for both streaming and non-streaming paths.
   */
  getLoopControlConfig(): {
    maxToolIterations: number;
    maxConsecutiveErrors: number;
    toolBudgetSoft: number;
    toolTimeoutMs: number;
    outerToolTimeoutFloorMs: number;
    maxLoopRepetitions: number;
    turnDeadlineMs: number;
    emptyTurnContinue: boolean;
  } {
    const softRaw = this.config.loopControl?.toolBudgetSoft;
    return {
      // R64: failsafe ceiling, not a work limit — keep in lockstep with
      // SettingsSchema DEFAULT_SETTINGS (this fallback covers orchestrators
      // constructed without a SettingsLoader-derived config).
      maxToolIterations: this.config.loopControl?.maxToolIterations ?? 1000,
      maxConsecutiveErrors: this.config.loopControl?.maxConsecutiveErrors ?? 3,
      // R64: 0 is a VALID value (disables budget pressure entirely) — only
      // undefined/negative/NaN fall back to the default. The old `> 0 : 15`
      // coercion silently replaced an explicit 0 with 15.
      toolBudgetSoft: Number.isFinite(softRaw) && (softRaw as number) >= 0 ? (softRaw as number) : 400,
      toolTimeoutMs: this.config.loopControl?.toolTimeoutMs ?? 120000,
      // CORTEX_OUTER_TOOL_TIMEOUT_MS: floor for the outer per-batch abort (0 = no floor, byte-identical).
      outerToolTimeoutFloorMs: resolveOuterToolTimeoutFloorMs(),
      maxLoopRepetitions: this.config.loopControl?.maxLoopRepetitions ?? 5,
      // #2 wall-clock deadline: opt-in (0 = disabled), env CORTEX_TURN_DEADLINE_MS is the fallback.
      turnDeadlineMs: resolveTurnDeadlineMs(this.config.loopControl?.turnDeadlineMs),
      // HB-ENDTURN-TERMINAL (2026-09-08, dark by default): when true, a reasoning-only empty turn WITH
      // budget remaining is treated as mid-recon (continue-with-tools) instead of forced terminal
      // surrender. Read as a dark lever (direct env), off = byte-identical to prior behavior.
      emptyTurnContinue: process.env.CORTEX_EMPTY_TURN_CONTINUE === 'true',
    };
  }

  // Item 13c: fire on threshold CROSSINGS only (10, 20, 40… doubling) — the
  // unlatched version re-injected every iteration once any tool crossed 10
  // (train-fasttext specimen: 15 consecutive injections). Under a narrow
  // bash-* profile the Bash threshold starts at 30: when bash is the whole
  // working surface, 10+ calls is the norm, not a smell.
  private diversityFiredAt = new Map<string, number>();
  getDiversityWarning(toolCallCounts: Map<string, number>): string | null {
    const narrow = isNarrowProfile(resolveToolProfile()) ||
      !!resolveToolAnchor(process.env, this.cardAnchorProfile);
    for (const [tool, count] of toolCallCounts) {
      const base = narrow && tool === 'Bash' ? 30 : 10;
      if (count < base) continue;
      const last = this.diversityFiredAt.get(tool) ?? 0;
      const nextThreshold = last === 0 ? base : last * 2;
      if (count >= nextThreshold) {
        this.diversityFiredAt.set(tool, nextThreshold);
        return `[${tool} called ${count} times. Consider synthesizing from gathered results instead of continuing to search.]`;
      }
    }
    return null;
  }


  isMutationTool(toolName: string): boolean {
    const mutationTools = new Set([
      'Write', 'Edit', 'NotebookEdit',
      'TodoCreate', 'TodoUpdate',
      'Bash',
    ]);
    return mutationTools.has(toolName);
  }

  /**
   * Get historical context service (Phase 2.2.5)
   *
   * Advanced users can access historical tools directly
   */
  getHistoricalService(): HistoricalContextService {
    return this.historicalService;
  }

  // ============================================
  // PUBLIC API - SESSION MANAGEMENT (MVP)
  // ============================================

  /**
   * Create a new session (Phase 2.2.1 - with Timeline)
   */
  async createSession(
    projectPath: string,
    initialModelId?: string,
    opts: { source?: SessionStartSource } = {}
  ): Promise<Session> {
    // Lifecycle hooks: the session being replaced ends (SessionEnd fires only if it had started — i.e. ran a turn).
    await this.hooks.endSession('clear');
    const sessionId = uuidv4();
    const modelId = initialModelId || this.config.defaultModelId;

    // Phase 2.2.1: Initialize SessionTimeline
    this.sessionTimeline = new SessionTimeline(sessionId, modelId);
    const conversationId = this.sessionTimeline.current.conversationId;

    // Phase 2.2.3: Set timeline reference for helper middleware
    this.helperMiddleware['timeline'] = this.sessionTimeline;

    // Phase 2: Initialize FileCheckpointManager with sessionId
    this.fileCheckpointManager = new FileCheckpointManager(
      this.config.storageDir!,
      sessionId
    );
    await this.fileCheckpointManager.initialize();

    // Phase 2.2.4: Initialize CheckpointManager with FileCheckpointManager integration
    this.checkpointManager = new CheckpointManager(
      this.sessionTimeline,
      this.historyStore,
      projectPath,
      this.fileCheckpointManager  // Phase 2: File tracking integration
    );

    // Initialize session state
    this.currentSessionId = sessionId;
    this.currentConversationId = conversationId;
    this.currentModelId = modelId;
    this.bankFeatureExposureOnce(sessionId);
    this.messageHistory = [];
    this.resumeDisplayBase = null;
    this.turnNumber = 0;

    // Round 6 (Opus self-audit finding): canonicalConversionCache must be
    // cleared on session reset so stale entries (including synthetic-repair
    // uuids from the previous session) can't leak into the new session.
    this.canonicalConversionCache.clear();
    this.injectedApiContent.clear(); // R223

    // Reset XAI Responses API chain for new session (was leaking across `--new`).
    // Without this, a new session would reuse lastResponseId from the previous
    // session, sending previous_response_id that the server doesn't recognize
    // OR sending sliced history that doesn't include the new session's context.
    this.lastResponseId = null;
    this.lastResponseIdProvider = null; // R20a
    this.messageCountAtLastResponse = 0;

    // Phase 2.7: Reset cache metrics for new session
    this.cacheMetricsAccumulator.reset();

    // Store project path in config
    this.config.projectPath = projectPath;
    // A NEW session records where it began and how (the /continue list shows the folder and "scheduled"); written with the first turn's metadata,
    // never for a resumed session and never into an old file.
    this.pendingSessionOrigin = { cwd: projectPath, origin: opts.source ?? (process.env.CORTEX_SESSION_SOURCE || 'new') };
    // SessionStart is deferred to the first turn (a TUI creates a session and may resume another right after: one start, as `resume`).
    this.hooks.sessionCreated(sessionId, opts.source ?? 'new');

    // Update executor registry with session context for historical tools
    this.executorRegistry.updateConfig({
      sessionId,
      storageDir: this.config.storageDir,
      workspaceRoot: projectPath
    });

    // Phase 2.5 Day 4.5: MCP Config-Based Auto-Injection Discovery
    if (this.mcpManager) {
      await this.initializeMcpFromConfig();
    }
    this.startProjectLibrary(projectPath, opts.source ?? 'new');   // NEXUS_LIBRARIAN=auto only (background)

    // Note: JSONLHistoryStore will create the session file on first appendMessage call

    if (this.config.debug) {
      console.log('[Orchestrator Phase 2.2.1] Created session:', sessionId);
      console.log('[Orchestrator Phase 2.2.1] Timeline initialized with conversation:', conversationId);
    }

    return {
      sessionId,
      conversationId,
      modelId,
      projectPath,
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      messageCount: 0
    };
  }

  /**
   * Get current session ID
   */
  getSessionId(): string {
    return this.currentSessionId;
  }

  /**
   * Get current conversation ID
   */
  getConversationId(): string {
    return this.currentConversationId;
  }

  /**
   * Get message history
   */
  getMessageHistory(): Message[] {
    // DEBUG: Log tool_result messages with their metadata
    if (this.config.debug) {
      const toolResultMsgs = this.messageHistory.filter(m =>
        m.type === 'user' &&
        Array.isArray((m as any).message?.content) &&
        (m as any).message.content.some((b: any) => b.type === 'tool_result')
      );
      if (process.env.DEBUG === 'true') console.log(`[Orchestrator DEBUG getMessageHistory] Found ${toolResultMsgs.length} tool_result messages`);
      toolResultMsgs.forEach((msg: any, idx) => {
        const content = msg.message?.content || [];
        content.filter((b: any) => b.type === 'tool_result').forEach((tr: any) => {
          console.log(` [${idx}] tool_name: ${tr.tool_name}, has_metadata: ${!!tr.metadata}, has_diff: ${!!tr.metadata?.diff}`);
        });
      });
    }
    // Strip model-only <system-reminder> scaffolding (lift-nudge / deferred
    // corpus / lift-plan append these onto history messages) — this accessor
    // feeds the TUI history view + session export, never the model request, so
    // the reminders must not surface to a human. Returns sanitized copies; the
    // model-facing messageHistory objects are untouched. See displayHistorySanitizer.
    if (this.resumeDisplayBase) {
      // Resumed after a persisted compaction: show the whole stored transcript (as before the boundary existed), then whatever the live
      // history gained since (new objects only — the kept ones are the same objects as in the base).
      const base = this.resumeDisplayBase; const inBase = new Set<Message>(base);
      return sanitizeHistoryForDisplay([...base, ...this.messageHistory.filter((m) => !inBase.has(m))]);
    }
    return sanitizeHistoryForDisplay([...this.messageHistory]);
  }

  /**
   * Resume an existing session by loading its full history
   *
   * @param sessionId - Session ID to resume
   * @param projectPath - Project path for the session
   */
  async resumeSession(
    sessionId: string,
    projectPath: string
  ): Promise<Session> {
    // Load messages from history store
    const messages = await this.historyStore.loadSession(sessionId);

    if (messages.length === 0) {
      throw new Error(`Session ${sessionId} not found or has no messages`);
    }
    // A closed conversation is sent from the records made while it was recorded: a session without them would arrive empty.
    if (this.closedTools && !messages.some((m: any) => m.embeddedOwn !== undefined)) {
      throw new Error(`Session ${sessionId} was not recorded with a closed tool list and cannot be resumed with one`);
    }

    // Get session info to confirm existence
    const sessionInfo = await this.historyStore.getSessionInfo(sessionId);
    if (!sessionInfo) {
      throw new Error(`Session ${sessionId} not found`);
    }
    await this.hooks.endSession('resume'); // lifecycle hooks: the session being replaced ends
    this.pendingSessionOrigin = null; // a resumed session keeps the folder / origin it was created with

    // Load persisted metadata (currentModel, cacheMetrics, responsesApiChain).
    // getSessionInfo() synthesises metadata from file stats only — it does not
    // read the .meta.json file — so it never has currentModel populated. We need
    // loadMetadata for chain-model-match on resume; otherwise modelMatches always
    // fails and the previous_response_id chain is silently discarded.
    const persistedMetadata = await this.historyStore.loadMetadata(sessionId, projectPath);

    // Prefer persisted currentModel, then last assistant message's model.id,
    // then orchestrator default. This order means the session's prior effective
    // model wins over the .env default, which is the user's expectation on resume.
    let modelId = persistedMetadata?.currentModel || this.config.defaultModelId;
    if (!persistedMetadata?.currentModel) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i] as any;
        if (m?.type === 'assistant' && m?.model?.id) {
          modelId = m.model.id;
          break;
        }
      }
    }

    // Initialize SessionTimeline with existing sessionId
    this.sessionTimeline = new SessionTimeline(sessionId, modelId);
    const conversationId = this.sessionTimeline.current.conversationId;

    // Set timeline reference for helper middleware
    this.helperMiddleware['timeline'] = this.sessionTimeline;

    // Initialize FileCheckpointManager
    this.fileCheckpointManager = new FileCheckpointManager(
      this.config.storageDir!,
      sessionId
    );
    await this.fileCheckpointManager.initialize();

    // Initialize CheckpointManager
    this.checkpointManager = new CheckpointManager(
      this.sessionTimeline,
      this.historyStore,
      projectPath,
      this.fileCheckpointManager
    );

    // Set session state
    this.currentSessionId = sessionId;
    this.currentConversationId = conversationId;
    this.currentModelId = modelId;
    this.bankFeatureExposureOnce(sessionId);
    // The narrow door is a FIRST-ACTION device (2026-12-10, functional pass I-7): a resumed session that already holds a tool result has been
    // through the door and had its lift plan, so it resumes on the lifted tool set. Re-arming it sent one door-sized request and a second lift
    // plan into a conversation whose prefix is no longer tiny. A resumed session with no tool result yet (it never acted) keeps the door.
    if (resumedHistoryHasToolResult(messages)) { this.anchorLifted = true; this.liftPlanDelivered = true; }
    // Persisted compaction (2026-12-08): the model resumes with the history it last saw — the messages after the LAST compact_boundary plus the
    // kept ones and the resume reminder — not the whole append-only file. `messages` (the full transcript) still drives the turn count, the
    // timeline replay and the returned messageCount; the TUI keeps showing the full transcript through getMessageHistory (resumeDisplayBase).
    const modelView = buildModelView(messages);
    this.messageHistory = modelView.messages;
    this.resumeDisplayBase = modelView.boundary ? messages.filter((m) => !isCortexCompactBoundary(m)) : null;
    this.seedResumeCompactionState(modelView.messages, modelView.postBoundaryIndex);
    // Messages have nested structure: m.message.role
    this.turnNumber = messages.filter((m: any) => (m.message || m).role === 'user').length;

    // Round 6: clear canonical-conversion cache on session resume too —
    // entries from a previously running orchestrator instance are stale.
    this.canonicalConversionCache.clear();
    this.injectedApiContent.clear(); // R223

    // Reuse the persistedMetadata loaded above — avoid a second disk read.
    const savedMetadata = persistedMetadata;
    if (savedMetadata?.cacheMetrics) {
      this.cacheMetricsAccumulator.fromJSON(savedMetadata.cacheMetrics);
      if (this.config.debug) {
        console.log('[Orchestrator] Restored cache metrics from session:', {
          requestCount: savedMetadata.cacheMetrics.requestCount,
          hitRate: (savedMetadata.cacheMetrics.overallCacheHitRate * 100).toFixed(1) + '%'
        });
      }
    } else {
      // No saved metrics, start fresh
      this.cacheMetricsAccumulator.reset();
    }

    // Restore Responses API chain state if present and still valid:
    // - same model as the resumed session (chain is model-namespaced)
    // - timestamp within 30-day TTL (XAI expires stored responses after 30d)
    // - messageCountAtLastResponse <= current history length (history must extend it)
    if (savedMetadata?.responsesApiChain) {
      const chain = savedMetadata.responsesApiChain;
      const chainAgeMs = Date.now() - new Date(chain.timestamp).getTime();
      const chainAgeDays = chainAgeMs / (1000 * 60 * 60 * 24);
      const modelMatches = chain.modelId === modelId;
      const indexValid = chain.messageCountAtLastResponse <= this.messageHistory.length;
      const withinTTL = chainAgeDays < 30; // XAI 30-day retention

      if (modelMatches && indexValid && withinTTL) {
        this.lastResponseId = chain.lastResponseId;
        // Older session files have no provider: an OpenAI model's chain (chain.modelId === modelId) can only be OpenAI's.
        let savedProvider: string | null = (chain as any).lastResponseIdProvider ?? null;
        if (!savedProvider) {
          try { if (this.modelRegistry.getModel(modelId).provider === 'openai') savedProvider = 'openai'; } catch { /* unknown model: no chain */ }
        }
        this.lastResponseIdProvider = savedProvider; // R20a
        this.messageCountAtLastResponse = chain.messageCountAtLastResponse;
        if (this.config.debug) {
          console.log('[Orchestrator] Restored Responses API chain:', {
            lastResponseId: chain.lastResponseId,
            chainAgeDays: chainAgeDays.toFixed(2),
            messageCountAtLastResponse: chain.messageCountAtLastResponse
          });
        }
      } else if (this.config.debug) {
        console.log('[Orchestrator] Responses API chain invalid on resume:', {
          modelMatches,
          indexValid,
          withinTTL,
          chainAgeDays: chainAgeDays.toFixed(2)
        });
      }
    }

    // Store project path
    this.config.projectPath = projectPath;

    // CORTEX_RESEARCH_GATE (dark): the ledger of the resumed session is what its stored transcript shows.
    this.researchGate = undefined;
    await this.researchGateFor()?.rebuild(messages);

    // Update executor registry
    this.executorRegistry.updateConfig({
      sessionId,
      storageDir: this.config.storageDir,
      workspaceRoot: projectPath
    });

    // Initialize MCP if available
    if (this.mcpManager) {
      await this.initializeMcpFromConfig();
    }
    this.startProjectLibrary(projectPath, 'resume');   // NEXUS_LIBRARIAN=auto only (background)

    // Replay messages into timeline to rebuild state
    for (const message of messages) {
      const msg = message as any;
      const messageId = msg.uuid || msg.id;
      // Messages from JSONL have nested structure: msg.message.role
      const actualMsg = msg.message || msg;
      const role = actualMsg.role;

      if (messageId && role) {
        this.sessionTimeline.recordMessage(messageId, role);
      }
    }

    this.hooks.sessionCreated(sessionId, 'resume'); // SessionStart(resume) fires before the next request

    if (this.config.debug) {
      console.log('[Orchestrator] Resumed session:', sessionId);
      console.log('[Orchestrator] Loaded', messages.length, 'messages');
      console.log('[Orchestrator] Model:', modelId);
    }

    return {
      sessionId,
      conversationId,
      modelId,
      projectPath,
      createdAt: sessionInfo.metadata.startTime,
      lastActivityAt: sessionInfo.lastModified.toISOString(),
      messageCount: messages.length
    };
  }

  // ============================================
  // PUBLIC API - CHECKPOINT MANAGEMENT (Phase 2.2.4)
  // ============================================

  /**
   * Create a checkpoint at the current conversation position
   *
   * Phase 2.2.4: User-created checkpoints with resume capability
   *
   * @param options - Checkpoint options (description, file states, metadata)
   * @returns Created checkpoint
   */
  async createCheckpoint(options: CheckpointOptions = {}): Promise<Checkpoint> {
    if (!this.checkpointManager) {
      throw new Error('Session not initialized. Call createSession() first.');
    }

    const checkpoint = await this.checkpointManager.createCheckpoint(options);

    if (this.config.debug) {
      console.log(`[Orchestrator Phase 2.2.4] Created checkpoint: ${checkpoint.id}`);
      console.log(` Turn: ${checkpoint.turnNumber}, Messages: ${checkpoint.snapshot.messageIds.length}`);
    }

    return checkpoint;
  }

  /**
   * Resume from a checkpoint (creates new conversation branch)
   *
   * Phase 2.2.4: Cross-provider resume and conversation branching
   *
   * @param checkpointId - ID of checkpoint to resume from
   * @param options - Resume options (model ID, preserve history)
   * @returns Resume result with new conversation and messages
   */
  async resumeFromCheckpoint(
    checkpointId: string,
    options: ResumeOptions = {}
  ): Promise<{ conversationId: string; messageCount: number; model: string }> {
    if (!this.checkpointManager) {
      throw new Error('Session not initialized. Call createSession() first.');
    }

    const result = await this.checkpointManager.resumeFromCheckpoint(checkpointId, options);

    // Update orchestrator state with resumed conversation
    this.currentConversationId = result.conversation.id;
    this.messageHistory = result.messages;
    this.resumeDisplayBase = null;
    this.turnNumber = result.checkpoint.turnNumber;

    // Update current model if specified
    if (options.modelId) {
      this.currentModelId = options.modelId;
    } else {
      this.currentModelId = result.checkpoint.snapshot.modelId;
    }

    if (this.config.debug) {
      console.log(`[Orchestrator Phase 2.2.4] Resumed from checkpoint: ${checkpointId}`);
      console.log(` New conversation: ${result.conversation.id}`);
      console.log(` Messages loaded: ${result.messages.length}`);
      console.log(` Model: ${this.currentModelId}`);
    }

    return {
      conversationId: result.conversation.id,
      messageCount: result.messages.length,
      model: this.currentModelId
    };
  }

  /**
   * List all checkpoints for current session
   *
   * Phase 2.2.4: Checkpoint browsing
   */
  listCheckpoints(): Checkpoint[] {
    if (!this.sessionTimeline) {
      return [];
    }

    return this.sessionTimeline.getAllCheckpoints();
  }

  /**
   * Get a specific checkpoint by ID
   *
   * Phase 2.2.4: Checkpoint retrieval
   */
  getCheckpoint(checkpointId: string): Checkpoint | undefined {
    if (!this.sessionTimeline) {
      return undefined;
    }

    return this.sessionTimeline.getCheckpoint(checkpointId);
  }

  // ============================================
  // PUBLIC API - MCP MANAGEMENT (Phase 2.9)
  // ============================================

  /**
   * Get MCP client manager
   *
   * Phase 2.9: Access to MCP functionality
   * Consumers (like tool executors) can use this to access MCP servers
   */
  getMcpManager(): McpClientManager | undefined {
    return this.mcpManager;
  }

  /**
   * Check if MCP is enabled
   *
   * Phase 2.9: MCP status check
   */
  isMcpEnabled(): boolean {
    return !!this.mcpManager;
  }

  /**
   * Get MCP server info
   *
   * Phase 2.9: MCP server status
   */
  getMcpServerInfo(): Array<{
    name: string;
    status: string;
    toolCount: number;
    resourceCount: number;
  }> {
    if (!this.mcpManager) {
      return [];
    }

    return this.mcpManager.getServerInfo().map(info => ({
      name: info.name,
      status: info.status,
      toolCount: info.toolCount,
      resourceCount: info.resourceCount,
    }));
  }

  /**
   * Get discovered MCP tool declarations
   *
   * Returns all tools discovered from MCP servers with their metadata.
   * Consumers should wrap these in DiscoveredMcpToolExecutor instances
   * and register them with the ToolRegistry.
   *
   * Phase 2.9: Dynamic MCP tool registration
   */
  getMcpToolDeclarations(): Array<{
    serverName: string;
    toolName: string;
    description: string;
    inputSchema: any;
  }> {
    if (!this.mcpManager) {
      return [];
    }

    const allTools = this.mcpManager.getAllTools();

    return allTools.map(tool => ({
      serverName: tool.serverName,
      toolName: tool.name,
      description: tool.description || '',
      inputSchema: tool.inputSchema || { type: 'object', properties: {} },
    }));
  }

  // ============================================
  // PUBLIC API - CLEANUP (Phase 2.9)
  // ============================================

  /**
   * Cleanup orchestrator resources
   *
   * Phase 2.9: Proper cleanup including MCP connections
   * Should be called when shutting down or destroying the orchestrator
   */
  async cleanup(): Promise<void> {
    if (this.config.debug) {
      console.log('[Orchestrator] Cleaning up resources...');
    }

    // Lifecycle hooks: SessionEnd (only for a session that ran a turn; a `cortex models list` client never started one).
    try { await this.hooks.endSession('exit'); } catch { /* hooks never break teardown */ }

    // Phase 2.9: Cleanup MCP connections
    if (this.mcpManager) {
      try {
        await this.mcpManager.cleanup();
        if (this.config.debug) {
          console.log('[Orchestrator Phase 2.9] MCP connections closed');
        }
      } catch (error: any) {
        console.error('[Orchestrator Phase 2.9] Error cleaning up MCP:', error.message);
      }
    }

    // HB-GEMINI-EXPLICIT-CACHE (DARK): best-effort DELETE of this client's live cachedContents snapshots.
    if (isGeminiExplicitCacheEnabled()) {
      await this.apiClient.disposeGeminiCaches?.();
    }

    // F225: LAST, so that what the steps above started is waited for too. After this no new write is started.
    const unsettled = await this.pendingWrites.drain(this.cleanupDrainMs);
    if (unsettled > 0 && this.config.debug) {
      console.log(`[Orchestrator] Cleanup: ${unsettled} write(s) still pending after ${this.cleanupDrainMs} ms`);
    }

    if (this.config.debug) {
      console.log('[Orchestrator] Cleanup complete');
    }
  }

  // ============================================
  // PUBLIC API - MCP CONFIG MANAGEMENT (Phase 2.5 Day 4.5)
  // ============================================

  /**
   * Get MCP config manager (for model tools to use)
   */
  getMcpConfigManager(): McpConfigManager {
    return this.mcpConfigManager;
  }

  /**
   * Get MCP server registry (for model tools to use)
   */
  getMcpServerRegistry(): McpServerRegistry {
    return this.mcpRegistry;
  }

  /**
   * Check if MCP auto-injection is enabled
   */
  isMcpAutoInjectEnabled(): boolean {
    return this.mcpAutoInject;
  }

  /**
   * Get MCP tools as CanonicalTools (public getter)
   */
  getMcpTools(): any[] {
    return this.getMcpToolsAsCanonical();
  }

  // ============================================
  // PUBLIC API - CACHE METRICS (Phase 2.7)
  // ============================================

  /**
   * Get cache performance metrics for current session
   *
   * @returns Session cache metrics including hit rate and cost savings
   */
  getCacheMetrics() {
    return this.cacheMetricsAccumulator.getMetrics();
  }

  /**
   * Get formatted cache performance report
   *
   * @returns Human-readable text report of cache performance
   */
  getCacheReport(): string {
    return this.cacheMetricsAccumulator.formatReport();
  }

  /**
   * Reset cache metrics (useful when starting new session)
   */
  resetCacheMetrics(): void {
    this.cacheMetricsAccumulator.reset();
  }

  /**
   * Persist cache metrics to session metadata file
   * Called after each API request to preserve metrics across restarts.
   *
   * @param effectiveModelId The model that actually produced the response (may differ
   *   from this.currentModelId when the caller passed options.modelId to override for
   *   a single request). The chain modelId must match the model that generated
   *   lastResponseId — otherwise chain-break-on-model-switch logic reads the wrong id
   *   on resume. Falls back to this.currentModelId when not provided (legacy callers).
   */
  private persistCacheMetrics(effectiveModelId?: string): Promise<void> {
    if (this.pendingWrites.closed) return Promise.resolve();
    return this.pendingWrites.track(this.writeCacheMetrics(effectiveModelId));
  }

  private async writeCacheMetrics(effectiveModelId?: string): Promise<void> {
    if (!this.currentSessionId) return;

    const metrics = this.cacheMetricsAccumulator.toJSON();
    const recordedModelId = effectiveModelId || this.currentModelId;
    const metadataUpdate: any = {
      ...(this.pendingSessionOrigin ? this.pendingSessionOrigin : {}),
      cacheMetrics: metrics,
      currentModel: recordedModelId,
      // Explicitly set responsesApiChain (null when reset) so saveMetadata's merge
      // doesn't leave stale chain state from prior requests/turns.
      responsesApiChain: this.lastResponseId
        ? {
            lastResponseId: this.lastResponseId,
            // Without the provider a resumed session cut its history but withheld the id. Saved for OpenAI only (xAI files unchanged).
            ...(this.lastResponseIdProvider === 'openai' ? { lastResponseIdProvider: 'openai' } : {}),
            messageCountAtLastResponse: this.messageCountAtLastResponse,
            modelId: recordedModelId,
            timestamp: new Date().toISOString()
          }
        : null
    };

    await this.historyStore.saveMetadata(
      this.currentSessionId,
      metadataUpdate,
      this.config.projectPath
    );
    // The /continue list reads the flat `<id>.meta.json` (where the title is): the folder, origin and model go there too (they were only in the
    // workspace file, so the list showed no folder and "Model: Unknown").
    if (this.config.projectPath && !this.pendingWrites.closed) {
      const { cwd, origin } = this.pendingSessionOrigin ?? ({} as { cwd?: string; origin?: string });
      await this.historyStore.saveMetadata(this.currentSessionId, { ...(cwd ? { cwd } : {}), ...(origin ? { origin } : {}), currentModel: recordedModelId } as any).catch(() => {});
    }
    this.pendingSessionOrigin = null;
  }

  // ============================================
  // PRIVATE METHODS - SYSTEM MESSAGE INJECTION (Phase 2)
  // ============================================
  // NOTE: System message injection is now handled by SystemMessageMiddleware
  // Methods buildInjectionContext(), buildTemplateVariables(), and injectSystemMessages()
  // have been removed in favor of middleware delegation (see line 479-503)

  // ============================================
  // PRIVATE METHODS - PROACTIVE CONTEXT MANAGEMENT (Phase 1)
  // ============================================

  /**
   * Ensure message history fits within model's context window
   *
   * Proactively manages context size BEFORE sending API requests to prevent
   * exponential growth and context limit errors. Uses the canonical history
   * architecture's built-in compaction infrastructure.
   *
   * Design principle: compaction first, windowing last. The system exhausts
   * helper-model compaction before falling back to sliding-window truncation
   * of oldest messages. Retained content leverages prompt caching to minimize
   * re-processing costs.
   *
   * Phase 1: Core Protection
   * - Monitors token count before each API request
   * - Triggers compaction when approaching context limits
   * - Uses ContextBudgetManager for message selection
   * - Preserves critical messages (tool calls, recent context)
   */
  /**
   * CORTEX_PRESSURE_NOTICE (dark, 2026-12-08): the first time the context enters each checkpoint band (resolveCheckpointBand, the same arithmetic as the
   * helper checkpoint, but computed here independently of resumeOn / helper models) queue ONE notice telling the agent to write its resume checkpoint and
   * one memory per lesson/decision, bank a numbers-only `pressure_notice` event, and fire the ContextPressure hook. Delivery = SessionHooks.queueContext:
   * drained into THIS turn's request when the band is crossed at turn start (ensureHistoryFitsModel runs just before deliverHookContext), otherwise
   * appended to the next tool-result batch (handleToolCallsWithHooks) or the next prompt. Never throws.
   */
  private async notifyContextPressure(currentTokens: number, threshold: number): Promise<void> {
    if (process.env.CORTEX_PRESSURE_NOTICE !== 'true' || process.env.CORTEX_SUBAGENT) return;
    try {
      const band = resolveCheckpointBand(currentTokens, threshold);
      if (band <= (this.lastPressureBand ?? 0)) return;
      this.lastPressureBand = band;
      if (!this.hooks.enabled()) return;
      const pct = Math.round((currentTokens / threshold) * 100);
      const detail = { band, pct, tokens: currentTokens, threshold };
      const memoryDir = pathJoin(resolveCortexStateDir(this.config.projectPath || process.cwd()).dir, 'memory');
      this.hooks.queueContext('UserPromptSubmit', renderPressureNotice({ ...detail, memoryDir }));
      const store = this.getDecisionStore();
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'pressure_notice' as any, detail }).catch(() => {});
      if (this.hooks.has('ContextPressure')) await this.hooks.fire('ContextPressure', detail);   // non-blocking: a user hook attaches its own routine
    } catch { /* the notice never breaks a turn */ }
  }

  /** HB-COMPACTION-RESUME: best-effort write of the resume memory to .cortex/memory/resume-<session>.md (synchronous fs). */
  private writeResumeMemoryFile(text: string, why: string): void {
    try {
      const cortexDir = resolveCortexStateDir(this.config.projectPath || process.cwd()).dir;
      const dir = pathJoin(cortexDir, 'memory');
      mkdirSync(dir, { recursive: true });
      const name = `resume-${this.currentSessionId}`;
      writeFileSync(pathJoin(dir, `${name}.md`),
        `---\nname: ${name}\ndescription: resume memory — ${why}\ntype: project\n---\n${text}\n`);
      // 4.108.4: index it in .cortex/MEMORY.md (the harness's two-tier memory) so MemoryRecall and a resumed session can find it.
      const indexPath = pathJoin(cortexDir, 'MEMORY.md');
      let current = '';
      try { current = readFileSync(indexPath, 'utf8'); } catch { current = ''; }
      writeFileSync(indexPath, upsertMemoryIndex(current, name, memoryIndexLine(name, `resume memory (${why}) — load after a context compaction or session resume`)));
    } catch { /* best-effort */ }
  }

  /**
   * R143 HB-HANDOFF-QA-SUMMARY: the Terminus-style gap-question round on a freshly written resume memory. Dark behind
   * CORTEX_COMPACTION_HANDOFF_QA (default off = the memory is returned byte-identical, no helper call). Two bounded helper
   * calls through the same summarizeForResume rail (helper budget/timeout levers apply): (1) NO history — task + memory +
   * workspace state -> questions; (2) the covered history -> answers. Never throws; a failure keeps the plain memory and
   * the row banks handoffQA.error.
   */
  private async runCompactionHandoffQA(summary: string, covering: any[], model: ModelConfig, threshold: number, workspaceState?: string): Promise<{ text: string; handoffQA?: HandoffQAResult }> {
    try {
      const enabled = resolveCompactionHandoffQA();
      if (!enabled) return { text: summary };
      const summarize = (messages: any[], m: any, tgt: number, prompt: string) => (this.helperMiddleware as any).summarizeForResume(messages, m, tgt, prompt);
      const r = await runHandoffQA({
        enabled, summarize, model, summary, history: covering,
        task: resolveTaskText(this.messageHistory, this.pinnedTaskText),
        workspaceState: workspaceState ?? this.buildCompactionWorkspaceState(),
        maxQuestions: resolveHandoffQAMaxQuestions(),
        answerTargetTokens: Math.min(1500, resumeMemoryTargetTokens(threshold)),
      });
      if (this.config.debug && r.handoffQA) console.log(`[Orchestrator Context] handoff QA: ${JSON.stringify(r.handoffQA)}`);
      return r;
    } catch (e: any) {
      return { text: summary, handoffQA: { questions: 0, answered: 0, notRecorded: 0, cost: 0, error: String(e?.message ?? e) } };
    }
  }

  /** 4.108.4: the working tree as it is RIGHT NOW — git state when the workspace is a repo (forced past the per-turn lever), else
   *  the mtime-based file delta since session start. Read from disk at compaction; capped so it cannot crowd the kept history. */
  private buildCompactionWorkspaceState(): string {
    try {
      const root = process.env.PROJECT_ROOT || this.config.projectPath || this.config.workingDirectory || process.cwd();
      let state = this.systemReminderInjector.buildGitContextSection(root, { force: true }) ?? '';
      if (!state.trim()) {
        state = collectWorkspaceDelta(root, this.sessionStartMs, { ...resolveJudgeGroundingConfig(), delta: true, deltaMaxFiles: 0 });
      }
      const MAX = 2500;
      return state.length > MAX ? state.slice(0, MAX) + '\n[… workspace state truncated]' : state;
    } catch { return ''; }
  }

  /** HB-TURN-STATUS: OrchestratorFactory wires executors' BackgroundProcessRegistry here (keeps core free of the dependency). */
  setBackgroundShellsProvider(provider: (() => readonly StatusShell[]) | null): void {
    this.backgroundShellsProvider = provider;
  }

  /**
   * HB-TURN-STATUS (CORTEX_TURN_STATUS=off|auto|on; default off = byte-identical): append one STATUS line (elapsed/remaining
   * on the turn clock the deadline rungs use, usage-anchored context estimate, running background shells) to the tail of the
   * newest tool_result of this round. Persisted in the in-memory history like the R151 band line, so later requests keep a
   * byte-identical prefix and only the new tail varies. Fail-open.
   */
  private injectTurnStatus(loopStartMs: number, deadlineMs: number, model: ModelConfig, iteration: number): void {
    try {
      if (!turnStatusActive(resolveTurnStatusMode(), deadlineMs)) return;
      const now = Date.now();
      let contextTokens = 0;
      const anchor = this.lastUsageAnchor;
      if (anchor && anchor.promptTokens > 0) {
        try {
          const currentChars = approxCharsOf(this.convertToCanonicalMessages(this.messageHistory));
          contextTokens = anchoredRequestEstimate({ anchorTokens: anchor.promptTokens, anchorChars: anchor.requestChars, currentChars, heuristicTokens: anchor.promptTokens }).tokens;
        } catch { contextTokens = anchor.promptTokens; }
      }
      let shells: readonly StatusShell[] = [];
      try { shells = this.backgroundShellsProvider?.() ?? []; } catch { shells = []; }
      const line = buildTurnStatusLine({
        elapsedMs: now - loopStartMs,
        deadlineMs,
        contextTokens,
        contextWindow: model.limits?.contextWindow ?? this.lastKnownContextWindow,
        shells,
        nowMs: now,
        plateau: plateauStatusSegment(this.plateauTracker), // R210: null when CORTEX_PLATEAU_STOP is off or no metric seen → line unchanged
      });
      if (appendStatusToNewestToolResult(this.messageHistory as any[], line)) {
        this.invalidateTailUnitConversions(); // R221 safety net
        this.turnStatusLines++;
        if (this.config.debug) console.log(`[TurnStatus] iteration ${iteration}: ${line}`);
      }
    } catch { /* fail-open: never break the loop for a status line */ }
  }

  /** HB-TURN-STATUS: one turn_status event per turn (lines appended) — proves engagement without a per-round row. */
  private bankTurnStatusEvent(streaming: boolean): void {
    if (this.turnStatusLines <= 0) return;
    const lines = this.turnStatusLines;
    this.turnStatusLines = 0;
    const store = this.getDecisionStore();
    if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'turn_status', detail: { lines, mode: resolveTurnStatusMode(), streaming } }).catch(() => {});
  }

  /**
   * R132 HB-COMPACTION-ESTIMATE: bank the last real prompt_tokens as the compaction estimate anchor. Called right after
   * every cacheMetricsAccumulator.addUsage; a 0/absent inputTokens (the synthesized streaming chat/completions usage) is
   * ignored so it can never anchor. requestChars is the request view measured NOW — the reply pushed after this point is
   * absorbed by the delta logic in anchoredRequestEstimate.
   */
  private noteRequestUsage(usage?: TokenUsageMetrics): void {
    this.sessionUsage = addMainUsage(this.sessionUsage, usage); // R190: cumulative first — the anchor logic below skips zero usage
    // 2026-10-18: one server_side_tool event PER REQUEST that ran provider server-side tools (count + xAI's per-family details).
    // This hook sees every main request; the Phase 2.4 per-call events see only the turn's final response.
    const sst = Number((usage as { serverSideToolsUsed?: number } | undefined)?.serverSideToolsUsed ?? 0);
    if (sst > 0) {
      const details = (usage as { serverSideToolUsageDetails?: Record<string, number> } | undefined)?.serverSideToolUsageDetails;
      try { this.gateDeps().recordEvent('server_side_tool', { count: sst, ...(details ? { details } : {}) }, 'server_side_tools'); } catch { /* best-effort */ }
    }
    const promptTokens = Number(usage?.inputTokens ?? 0);
    if (!(promptTokens > 0)) return;
    try {
      const requestChars = approxCharsOf(this.convertToCanonicalMessages(this.messageHistory));
      if (requestChars > 0) this.lastUsageAnchor = { promptTokens, requestChars };
    } catch { /* keep the previous anchor */ }
  }

  /**
   * Append the durable `compact_boundary` record for a compaction that dropped messages from the in-memory history (see session/compactBoundary.ts).
   * Append-only and best-effort: a failed write leaves today's behaviour (the next resume reloads the file). When the resume reminder could not be
   * appended, the boundary carries its text so a resume still hands the model its memory.
   */
  private async persistCompactBoundary(i: { mode: 'proactive' | 'model_switch'; kept: any[]; droppedCount: number; reminder: { id: string; text: string; appended: boolean } | null; tokensBefore: number; tokensAfter: number }): Promise<void> {
    this.researchGateFor()?.compaction(); // what was read is gone from the context
    if (!this.currentSessionId) return;
    try {
      const record = buildCompactBoundaryRecord({
        uuid: uuidv4(), timestamp: new Date().toISOString(), mode: i.mode, turn: this.turnNumber, droppedCount: i.droppedCount, kept: i.kept,
        reminderId: i.reminder?.id ?? null, ...(i.reminder && !i.reminder.appended ? { reminderText: i.reminder.text } : {}),
        tokensBefore: i.tokensBefore, tokensAfter: i.tokensAfter,
        timeline: { sessionId: this.currentSessionId, conversationId: this.currentConversationId, turnNumber: this.turnNumber },
      });
      await this.historyStore.appendMessage(this.currentSessionId, record as unknown as Message);
    } catch { /* best-effort */ }
  }

  /** Resume: forget the previous session's anchor and bank the stored session's last real prompt_tokens (see pendingResumeAnchor). */
  private seedResumeCompactionState(messages: Message[], postBoundaryIndex = 0): void {
    this.lastUsageAnchor = null;
    this.pendingResumeAnchor = null;
    this.firstCompactionPassAfterResume = true;
    const found = findResumeUsageAnchor(messages, postBoundaryIndex); // only a usage record measured AFTER the last persisted compaction describes this history
    this.resumeUnpersistedCompaction = hasUnpersistedCompaction(messages, postBoundaryIndex);   // legacy session compacted in memory only: no anchor, no deferral
    if (found) this.pendingResumeAnchor = { promptTokens: found.promptTokens, record: messages[found.index] as unknown as object };
  }

  private async ensureHistoryFitsModel(model: ModelConfig): Promise<void> {
    // Capture the active model's context window for request-build-time
    // pruning (pruneAgedForRequest) — set before any early return so the
    // gate works even when compaction itself is disabled.
    this.lastKnownContextWindow = model.limits?.contextWindow;
    if (this.closedTools) return;   // closed list: no summary, reminder or notice of the library's replaces any part of the conversation

    // Skip if compaction disabled in config
    if (!this.config.autoCompact) {
      return;
    }

    // Skip if model has compaction disabled
    if (model.compaction.strategy === 'off') {
      return;
    }

    // Thinking blocks are NEVER stripped — stripping mutates messageHistory,
    // breaks prompt-cache prefix continuity, and causes model confusion.
    // Context overflow is handled by compaction (whole-message removal).
    const rawEstimate: number = (this.contextBudgetManager as any).estimateTotalTokens(this.messageHistory);
    // 4.108.5 (R129, TB4.0 cad-model): the stored history can weigh 1M+ "tokens" of raw tool output while the REQUEST carries the
    // aged-pruned view (68K real tokens). Compaction must judge what the request sends, or the checkpoint rung and the proactive drop
    // fire on a false reading and re-fire every iteration (tokensAfter stays above the threshold). Scale the estimate by the
    // pruned-view/raw char ratio; below the pruner's 50%-utilization gate the ratio is 1 and nothing changes.
    // Resumed session: turn the stored usage record into the anchor exactly as noteRequestUsage measured it live — the request view of the history
    // BEFORE that assistant record (its prompt). Messages from the record on (its reply, later tool results, the new prompt) are the chars/4 delta.
    if (this.pendingResumeAnchor) {
      const pending = this.pendingResumeAnchor; this.pendingResumeAnchor = null;
      if (!this.lastUsageAnchor) {
        try {
          const idx = this.messageHistory.indexOf(pending.record as Message);
          if (idx > 0) {
            const requestChars = approxCharsOf(this.convertToCanonicalMessages(this.messageHistory.slice(0, idx)));
            if (requestChars > 0) this.lastUsageAnchor = { promptTokens: pending.promptTokens, requestChars };
          }
        } catch { /* no anchor: the first-pass guard below still protects the resume */ }
      }
    }
    let requestRatio = 1;
    let currentTokens: number = rawEstimate;
    // R132 HB-COMPACTION-ESTIMATE: anchor on the last real prompt_tokens when one exists (the heuristic over-read ~5-7x:
    // rows logged 760K..1.0M vs prompt_tokens <= 151763). The R129 scaled estimate stays as the fallback.
    let estimateSource: 'usage-anchored' | 'heuristic' = 'heuristic';
    const anchorTokens = this.lastUsageAnchor?.promptTokens ?? 0;
    const anchorChars = this.lastUsageAnchor?.requestChars ?? 0;
    try {
      const rawChars = approxCharsOf(this.messageHistory);
      const prunedChars = approxCharsOf(this.convertToCanonicalMessages(this.messageHistory));
      const heuristicTokens = scaleEstimateToRequestView(rawEstimate, rawChars, prunedChars);
      requestRatio = rawEstimate > 0 ? heuristicTokens / rawEstimate : 1;
      const est = anchoredRequestEstimate({ anchorTokens, anchorChars, currentChars: prunedChars, heuristicTokens });
      currentTokens = est.tokens; estimateSource = est.source;
      if (this.config.debug && (requestRatio < 1 || estimateSource === 'usage-anchored')) {
        console.log(`[Orchestrator Context] request-view estimate: ${currentTokens} (${estimateSource}, anchor ${anchorTokens}) of ${rawEstimate} stored tokens (ratio ${requestRatio.toFixed(3)})`);
      }
    } catch { currentTokens = rawEstimate; requestRatio = 1; estimateSource = 'heuristic'; }

    // Budget overrides: use actual token counts instead of hardcoded estimates.
    // - actualToolTokens: real tool schema size (tools are NOT in messageHistory)
    // - actualSystemTokens: 0 because system messages are embedded as <system-reminder>
    //   tags in user message content, already counted by estimateTotalTokens(messageHistory)
    const budgetOverrides = {
      actualToolTokens: this.currentToolTokens,
      actualSystemTokens: 0,
      outputTokensCap: resolveOutputCap(), // R257: the effective per-call cap sizes the output reserve (not the card's 393 K maximum)
    };

    // Calculate compaction threshold using model's configuration (with accurate overrides).
    // CORTEX_COMPACTION_THRESHOLD_TOKENS (4.108.3, test/ops override): a positive integer replaces the card-derived threshold so the
    // checkpoint rung + compaction can be exercised in a short live run (efficacy proof before any long-horizon bench).
    const thresholdOverride = Number(String(process.env.CORTEX_COMPACTION_THRESHOLD_TOKENS ?? '').trim() || 0);
    // CORTEX_COMPACTION_PCT (2026-12-09): the threshold as a fraction of the history budget, replacing the card's percentage (late compaction for interactive profiles).
    const pctOverride = resolveCompactionPct();
    const threshold = thresholdOverride > 0
      ? thresholdOverride
      : pctOverride
        ? Math.floor(this.contextBudgetManager.calculateBudget(model, budgetOverrides).availableForHistory * pctOverride)
        : this.contextBudgetManager.getCompactionThreshold(model, budgetOverrides);
    this.lastCompactionThreshold = threshold; // R258: the prune gate keys off this, not the raw window

    if (this.config.debug) {
      console.log(`[Orchestrator Context] Current tokens: ${currentTokens}, Threshold: ${threshold} (tool reserve: ${this.currentToolTokens})`);
    }

    // First pass after a resume with NO usable anchor (the stored session carried no real usage): the heuristic reads the whole stored record
    // (uuid/timestamps/usage/base64 and, since compaction is never written back to the JSONL, messages an earlier compaction dropped) and over-read
    // 1.8x in the field. No model call has happened yet, so act only when even that reading reaches the HARD limit (availableForHistory, above the
    // trigger): a request that big could overflow, anything below it waits for the first real call, whose prompt_tokens anchors every later pass.
    const firstPass = this.firstCompactionPassAfterResume; this.firstCompactionPassAfterResume = false;
    if (firstPass) {
      let hardLimit = 0;
      try { hardLimit = this.contextBudgetManager.calculateBudget(model, budgetOverrides).availableForHistory; } catch { hardLimit = 0; }
      if (deferUnanchoredFirstPassCompaction({ estimateSource, currentTokens, hardLimit, unpersistedCompaction: this.resumeUnpersistedCompaction })) {
        if (this.config.debug) console.log(`[Orchestrator Context] resumed session, no usage anchor: heuristic ${currentTokens} < hard limit ${hardLimit} — compaction, pressure notice and checkpoint wait for the first real model call`);
        return;
      }
    }

    await this.notifyContextPressure(currentTokens, threshold); // CORTEX_PRESSURE_NOTICE (dark): tell the AGENT to write its memories; independent of the helper checkpoint below

    // HB-COMPACTION-RESUME v2 (4.108.2) — PRESSURE RUNG: like the operator's resume-session routine (checkpoint at ~85% of the
    // window BEFORE compaction fires), write the resume memory of the WHOLE conversation once per band from
    // CORTEX_COMPACTION_CHECKPOINT_PCT (default 0.75) of the threshold upward, so a fresh memory exists before any drop.
    const resumeOn = resolveCompactionResume();
    if (resumeOn && this.config.useHelperModels && typeof (this.helperMiddleware as any)?.summarizeForResume === 'function') {
      const band = resolveCheckpointBand(currentTokens, threshold);
      if (band > this.lastCheckpointBand) {
        this.lastCheckpointBand = band;
        try {
          const tgt = resumeMemoryTargetTokens(threshold);
          const covering = this.convertToCanonicalMessages([...this.messageHistory]);
          const r = await (this.helperMiddleware as any).summarizeForResume(
            covering, model, tgt, renderResumeMemoryPrompt('{{CONVERSATION}}', tgt));
          let text = String(r?.summary ?? '');
          let handoffQA: HandoffQAResult | undefined;
          if (text.trim()) {
            // R143: the gap-question round (dark lever) — the memory gains a GAPS (Q/A) section before it is stored/reused.
            ({ text, handoffQA } = await this.runCompactionHandoffQA(text, covering, model, threshold));
            this.lastResumeMemory = { text, tokensAt: currentTokens, turn: this.turnNumber, helperModelId: r?.helperModelId, cost: Number(r?.cost ?? 0),
              covered: new WeakSet<object>(this.messageHistory as unknown as object[]), handoffQA };
            this.writeResumeMemoryFile(text, `checkpoint band ${band} (${currentTokens}/${threshold} tokens, turn ${this.turnNumber})`);
            const store = this.getDecisionStore();
            if (store) void store.recordEvent({
              sessionId: this.currentSessionId ?? 'unknown', kind: 'compaction',
              detail: { mode: 'checkpoint', band, turn: this.turnNumber, tokens: currentTokens, threshold, estimateSource, anchorTokens, resumeChars: text.length, helperModelId: r?.helperModelId ?? null, cost: Number(r?.cost ?? 0),
                        ...(handoffQA ? { handoffQA } : {}) },
            }).catch(() => {});
          }
        } catch (e: any) {
          console.error('[Orchestrator Context] pre-compaction checkpoint failed:', e?.message ?? e);
        }
      }
    }

    // Check if compaction needed
    if (currentTokens < threshold) {
      return; // Within limits, no action needed
    }

    // Lifecycle hooks: PreCompact (e.g. write a checkpoint first). No config = no-op.
    if (this.hooks.has('PreCompact')) await this.hooks.fire('PreCompact', { trigger: 'auto', tokens: currentTokens, threshold });
    let compactedForHooks = false;

    if (this.config.debug) {
      console.log(`⚠  Context size (${currentTokens} tokens) exceeds threshold (${threshold}) - managing context...`);
    }

    try {
      // Calculate available budget for history (with accurate overrides)
      const budget = this.contextBudgetManager.calculateBudget(model, budgetOverrides);
      // R256 (4.124.77): hysteresis — compact down to CORTEX_COMPACTION_TARGET_PCT (default 0.5) of the THRESHOLD, never to
      // availableForHistory (which sits above the trigger), so one compaction buys real headroom instead of re-firing every turn
      // (payments, t4in 10-13: 57 compactions in 60 min, 30 M uncached input tokens). The THRESHOLD_TOKENS override path kept 0.5 already.
      budget.availableForHistory = resolveCompactionTargetTokens(threshold, budget.availableForHistory);

      // Determine selection strategy based on model configuration
      const strategy = model.compaction?.behavior?.compactOlder ? 'preserve-critical' : 'sliding-window';

      // Select messages that fit within budget (standard path — no thinking stripping)
      const selectedMessages = this.contextBudgetManager.selectMessages(
        this.messageHistory,
        budget.availableForHistory,
        { strategy, preserveToolCalls: true },
        model
      );

      const removedCount = this.messageHistory.length - selectedMessages.length;
      let newTokenCount = Math.max(1, Math.round((this.contextBudgetManager as any).estimateTotalTokens(selectedMessages) * requestRatio));
      if (estimateSource === 'usage-anchored') {
        // R132: the kept view shrank below the anchored request → scale the anchor (the next real usage re-anchors).
        try {
          const keptChars = approxCharsOf(this.convertToCanonicalMessages(selectedMessages));
          newTokenCount = Math.max(1, anchoredRequestEstimate({ anchorTokens, anchorChars, currentChars: keptChars, heuristicTokens: newTokenCount }).tokens);
        } catch { /* keep the heuristic tokensAfter */ }
      }

      if (this.config.debug) {
        console.log(`[OK] Context managed: ${this.messageHistory.length} -> ${selectedMessages.length} messages`);
        console.log(` Token reduction: ${currentTokens} -> ${newTokenCount} tokens (removed ${currentTokens - newTokenCount})`);
        console.log(` Strategy: ${strategy}, Removed: ${removedCount} messages`);
      }

      // HB-COMPACTION-RESUME (4.108.0): before 4.108.0 this was a SILENT DROP — no summary, no event, no trace,
      // and the task statement itself could be lost. Now: (1) the helper model writes a resume memory of the
      // DROPPED messages, (2) the original task is pinned verbatim, (3) both are prepended as a <system-reminder>
      // (the endTurnReminder shape), (4) a `compaction` event is recorded and the reminder is appended to the
      // session JSONL (so a bench can count compactions), (5) .cortex/memory/resume-<session>.md is written.
      const compactionResume = resolveCompactionResume();
      const dropped = pickDropped(this.messageHistory, selectedMessages);
      const taskText = resolveTaskText(this.messageHistory, this.pinnedTaskText);
      if (taskText) this.pinnedTaskText = taskText;
      let resumeText = '';
      let resumeHelper: string | undefined;
      let resumeCost = 0;
      let memorySource: 'checkpoint' | 'dropped' | 'rolled' | 'none' = 'none';
      let handoffQA: HandoffQAResult | undefined;
      // 4.108.4 workspace state (git / mtime delta read from disk NOW) — computed before the summary so the R143 gap-question round can see it.
      const workspaceState = compactionResume && dropped.length > 0 ? this.buildCompactionWorkspaceState() : '';
      // v3 (4.108.3): reuse the checkpoint only if it already covered every message being dropped. The v2 token-distance test went
      // negative after the first compaction and replayed one stale checkpoint forever (the hardened live proof: 27 compactions, 0 fresh memories).
      if (compactionResume && this.lastResumeMemory && coversAll(this.lastResumeMemory.covered, dropped)) {
        resumeText = this.lastResumeMemory.text; resumeHelper = this.lastResumeMemory.helperModelId; resumeCost = 0; memorySource = 'checkpoint';
        handoffQA = this.lastResumeMemory.handoffQA; // the checkpoint's own QA round, if the lever ran it
      } else if (compactionResume && dropped.length > 0 && this.config.useHelperModels && typeof (this.helperMiddleware as any)?.summarizeForResume === 'function') {
        try {
          const tgt = resumeMemoryTargetTokens(threshold);
          // v3: roll the prior memory forward — the helper summarizes [prior memory, ...newly dropped] into ONE memory.
          const prior = this.lastResumeMemory;
          const seed = prior && prior.text.trim() ? [buildRollingSeedMessage(prior.text)] : [];
          const covering = this.convertToCanonicalMessages([...seed, ...dropped] as any);
          const r = await (this.helperMiddleware as any).summarizeForResume(
            covering, model, tgt, renderResumeMemoryPrompt('{{CONVERSATION}}', tgt));
          resumeText = String(r?.summary ?? '');
          resumeHelper = r?.helperModelId;
          resumeCost = Number(r?.cost ?? 0);
          memorySource = resumeText.trim() ? (seed.length ? 'rolled' : 'dropped') : 'none';
          if (resumeText.trim()) {
            // R143: gap-question round on the rolled/fresh memory (same covered set the summarizer saw; dark lever).
            ({ text: resumeText, handoffQA } = await this.runCompactionHandoffQA(resumeText, covering, model, threshold, workspaceState));
            const covered = prior?.covered ?? new WeakSet<object>();
            for (const m of dropped) if (m && typeof m === 'object') covered.add(m as object);
            this.lastResumeMemory = { text: resumeText, tokensAt: currentTokens, turn: this.turnNumber, helperModelId: resumeHelper, cost: resumeCost, covered, handoffQA };
          }
        } catch (e: any) {
          console.error('[Orchestrator Context] resume memory summary failed (degrading to task-only reminder):', e?.message ?? e);
        }
      }

      // Update message history with selected messages (dropping any OLDER compaction reminder — the new one supersedes it)
      this.messageHistory = compactionResume ? selectedMessages.filter((m) => !isCompactionResumeMessage(m)) : selectedMessages;
      const keptForBoundary = this.messageHistory.slice();       // what the model keeps, reminder excluded — the persisted boundary replays exactly this
      let persistedReminder: { id: string; text: string; appended: boolean } | null = null;
      this.resumeDisplayBase = null;                            // a live drop supersedes the resume-time display transcript

      if (dropped.length > 0) this.lastPressureBand = resolveNoticeRearmBand(newTokenCount, threshold); // CORTEX_PRESSURE_NOTICE re-arms like the checkpoint rung
      if (compactionResume && dropped.length > 0) {
        // v3: re-arm the checkpoint rung relative to the post-compaction level so a fresh whole-conversation memory is written
        // again as the context climbs (v2 left lastCheckpointBand at its pre-compaction high-water mark → the rung never re-fired).
        this.lastCheckpointBand = resolveRearmBand(newTokenCount, threshold);
        let sessionPath: string | undefined;
        try { sessionPath = this.currentSessionId ? this.historyStore.getSessionPath(this.currentSessionId) : undefined; } catch { sessionPath = undefined; }
        const text = buildCompactionResumeReminder({
          turn: this.turnNumber, droppedCount: dropped.length, keptCount: this.messageHistory.length,
          tokensBefore: currentTokens, tokensAfter: newTokenCount, resumeText, taskText, helperModelId: resumeHelper,
          rebuild: buildRebuildInstructions({ sessionPath }), memorySource, workspaceState,
        });
        const reminder: Message = {
          uuid: uuidv4(),
          timestamp: new Date().toISOString(),
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text }] },
          timeline: { sessionId: this.currentSessionId, conversationId: this.currentConversationId, turnNumber: this.turnNumber },
          model: { id: model.id, provider: model.provider, apiPattern: model.api.pattern },
        } as any;
        this.messageHistory = [reminder, ...this.messageHistory];
        let reminderAppended = true;
        try { await this.historyStore.appendMessage(this.currentSessionId, reminder); } catch { reminderAppended = false; /* best-effort; the boundary then carries the text */ }
        persistedReminder = { id: (reminder as any).uuid, text, appended: reminderAppended };
        this.writeResumeMemoryFile(text, `compaction at turn ${this.turnNumber}, ${dropped.length} messages dropped, memory=${memorySource}`);
        if (this.compactionThrash.record(this.turnNumber)) { // R258: Claude Code's rule — refilled within 3 turns, 3 times in a row
          console.warn(`[Orchestrator Context] COMPACTION THRASH: the context refilled to the threshold within 3 turns of the previous compaction, 3 times in a row (turn ${this.turnNumber}, ${currentTokens} → ${newTokenCount} tokens). A tool output or file read is probably too large for the window.`);
          try { const st = this.getDecisionStore(); if (st) void st.recordEvent({ kind: 'compaction_thrash', toolName: '', inputHash: '', inputSummary: '', success: true, detail: { turn: this.turnNumber, tokensBefore: currentTokens, tokensAfter: newTokenCount, threshold, targetTokens: budget.availableForHistory } } as any); } catch { /* best-effort */ }
        }
        const store = this.getDecisionStore();
        if (store) void store.recordEvent({
          sessionId: this.currentSessionId ?? 'unknown',
          kind: 'compaction',
          detail: { mode: 'proactive', turn: this.turnNumber, tokensBefore: currentTokens, tokensAfter: newTokenCount, targetTokens: budget.availableForHistory, threshold, estimateSource, anchorTokens,
                    dropped: dropped.length, kept: selectedMessages.length, resumeChars: resumeText.length,
                    helperModelId: resumeHelper ?? null, cost: resumeCost, taskPinned: taskText.length > 0, memorySource,
                    workspaceStateChars: workspaceState.length, sessionPath: sessionPath ?? null, ...(handoffQA ? { handoffQA } : {}) },
        }).catch(() => {});
        if (this.config.debug) console.log(`[Orchestrator Context] resume reminder injected (${resumeText.length} chars memory, task pinned=${taskText.length > 0})`);
      }
      // 2026-12-08: persist the drop. The file stays append-only (every message is still on disk); this ONE record tells a later /resume which
      // messages the model kept, so the resumed history is the post-compaction one instead of the whole file again.
      if (dropped.length > 0) {
        await this.persistCompactBoundary({ mode: 'proactive', kept: keptForBoundary, droppedCount: dropped.length, reminder: persistedReminder, tokensBefore: currentTokens, tokensAfter: newTokenCount });
      }
      compactedForHooks = true;

    } catch (error: any) {
      console.error(`[Orchestrator Context] Context management failed:`, error.message);
      // Don't throw - let the request proceed
      // Reactive compaction in HelperModelMiddleware will catch API errors
    }

    // Lifecycle hooks: PostCompact, then SessionStart(source=compact) — context lands in the next request (re-inject the entry point).
    if (compactedForHooks) {
      if (this.hooks.has('PostCompact')) await this.hooks.fire('PostCompact', { trigger: 'auto', tokens_before: currentTokens });
      await this.hooks.compacted();
    }
  }

  /**
   * Process tool result to handle large outputs intelligently
   *
   * Two-tier strategy:
   * 1. First large output: Reject with guidance (encourages better approach)
   * 2. Subsequent or unavoidable: Truncate and continue
   *
   * This guides the model to use more targeted commands while providing
   * fallback protection for cases where truncation is necessary.
   */
  private processToolResult(
    toolName: string,
    toolOutput: string
  ): { content: string; isError: boolean } {
    // Estimate token count (rough: ~4 chars per token)
    const estimatedTokens = Math.ceil(toolOutput.length / 4);
    const MAX_TOOL_OUTPUT_TOKENS = 20000; // 20K token limit per tool result

    // Normal case: output fits comfortably
    if (estimatedTokens <= MAX_TOOL_OUTPUT_TOKENS) {
      return { content: toolOutput, isError: false };
    }

    // Large output detected
    if (this.config.debug) {
      console.log(
        `⚠  [Orchestrator] Tool "${toolName}" output is large ` +
        `(~${estimatedTokens.toLocaleString()} tokens, limit ${MAX_TOOL_OUTPUT_TOKENS.toLocaleString()})`
      );
    }

    const toolLower = toolName.toLowerCase();

    // Item 14a (mini-distill finding, 2026-08-26): BashOutput has NO
    // navigation parameters — "be more targeted" is unactionable advice, and
    // the hard refusal meant a model could not harvest its own background
    // training results (observed: a 368K-token training log → refusal → task
    // failure). For a background stream the TAIL is the answer: return the
    // last ~limit tokens as a SUCCESS with a truncation notice.
    if (toolLower === 'bashoutput') {
      const keepChars = (MAX_TOOL_OUTPUT_TOKENS - 500) * 4; // headroom for the notice
      const tail = toolOutput.slice(-keepChars);
      return {
        content:
          `(output truncated: showing the LAST ~${Math.ceil(tail.length / 4).toLocaleString()} ` +
          `tokens of ~${estimatedTokens.toLocaleString()} — earlier output dropped; use the ` +
          `filter parameter to search the full stream)\n` + tail,
        isError: false,
      };
    }

    // Strategy: Return as error with guidance and preview
    // This gives the model a chance to try a more targeted approach
    const truncated = this.truncateToolOutput(toolOutput, MAX_TOOL_OUTPUT_TOKENS);

    let toolSpecificHint = '';
    if (toolLower === 'read') {
      toolSpecificHint = `This file is too large to read ${MAX_TOOL_OUTPUT_TOKENS.toLocaleString()} tokens at once. ` +
        `Re-read with limit: 500 (or smaller) and use offset to navigate to the section you need.\n\n`;
    }

    const guidanceMessage =
      `Tool result too large (~${estimatedTokens.toLocaleString()} tokens, limit ${MAX_TOOL_OUTPUT_TOKENS.toLocaleString()}).\n\n` +
      toolSpecificHint +
      `Please try a more targeted approach:\n` +
      `• For Read: Use limit: 500 (or smaller) with offset to read manageable chunks\n` +
      `• For Grep: Use head_limit (e.g. 100) or search specific paths\n` +
      `• For Bash: pipe to 'head -n 100', use find -maxdepth N, and target specific directories instead of ls -R\n\n` +
      `Preview of truncated output (first/last portions shown):\n` +
      `${'='.repeat(70)}\n${truncated}\n${'='.repeat(70)}\n\n` +
      `If you cannot be more specific, acknowledge this and request the truncated output, ` +
      `or adjust your analysis to work with the preview shown above.`;

    return {
      content: guidanceMessage,
      isError: true // Marks as error so model can retry with better approach
    };
  }

  /**
   * Smart truncation for tool outputs
   * Keeps first 60% and last 40% with clear truncation marker
   */
  private truncateToolOutput(output: string, maxTokens: number): string {
    const lines = output.split('\n');
    const estimatedLinesPerToken = 0.1; // ~10 tokens per line average
    const maxLines = Math.floor(maxTokens * estimatedLinesPerToken);

    if (lines.length <= maxLines) {
      return output; // Shouldn't happen, but safety check
    }

    // Keep first 60% and last 40%
    const keepStart = Math.floor(maxLines * 0.6);
    const keepEnd = Math.floor(maxLines * 0.4);
    const truncatedCount = lines.length - (keepStart + keepEnd);

    return [
      ...lines.slice(0, keepStart),
      '',
      `... [${truncatedCount.toLocaleString()} lines truncated] ...`,
      '',
      ...lines.slice(-keepEnd)
    ].join('\n');
  }

  // ============================================
  // PRIVATE METHODS - MCP INITIALIZATION (Phase 2.5 Day 4.5)
  // ============================================

  /**
   * Initialize MCP from MCP_CONFIG.md discovery
   *
   * Phase 2.5 Day 4.5: Config-based opt-in auto-injection
   */
  private async initializeMcpFromConfig(): Promise<void> {
    if (!this.mcpManager) {
      return;
    }

    try {
      // 1. Check for project-level MCP_CONFIG.md
      const projectConfigExists = await this.mcpConfigManager.configExists('project');
      const projectConfig = projectConfigExists
        ? await this.mcpConfigManager.readConfig('project')
        : null;

      // 2. Check for global MCP_CONFIG.md
      const globalConfigExists = await this.mcpConfigManager.configExists('global');
      const globalConfig = globalConfigExists
        ? await this.mcpConfigManager.readConfig('global')
        : null;

      // 3. Merge configs (project overrides global)
      const mergedConfig = this.mcpConfigManager.mergeConfigs(projectConfig, globalConfig);

      // 4. Servers declared in MCP_CONFIG.md (auto-start only)
      // Closed list: only the servers it names are connected (enabled entries, with or without Auto-start), nothing else.
      const configEntries = !mergedConfig ? []
        : this.closedTools ? mergedConfig.servers.filter((s) => s.status === 'enabled' && this.closedTools!.servers.has(s.name))
        : this.mcpConfigManager.getAutoStartServers(mergedConfig);
      const configNames = new Set(configEntries.map((e) => e.name));

      // 4b. Servers to auto-connect straight from the built-in registry via
      // CORTEX_MCP_AUTOCONNECT — NO MCP_CONFIG.md required. This is what makes
      // `browse` (and any flagged built-in MCP) work zero-config / one-shot:
      // BrowseTool sets CORTEX_MCP_AUTOCONNECT=nexus-browser on its subagent, so
      // a fresh install with no config file still connects nexus-browser.
      const registryConnects = this.getAutoConnectRegistryConfigs(configNames);

      if (configEntries.length === 0 && registryConnects.length === 0) {
        // Nothing to connect from either source - auto-injection disabled.
        this.mcpAutoInject = false;
        if (this.config.debug) {
          console.log('[Orchestrator Phase 2.5] No MCP_CONFIG.md and no CORTEX_MCP_AUTOCONNECT - auto-injection disabled');
        }
        return;
      }

      if (this.config.debug && mergedConfig) {
        const configSource = projectConfigExists ? 'project' : 'global';
        console.log(`[Orchestrator Phase 2.5] Found MCP_CONFIG.md (${configSource}) with ${mergedConfig.servers.length} server(s)`);
      }
      if (this.config.debug && registryConnects.length > 0) {
        console.log(`[Orchestrator Phase 2.5] CORTEX_MCP_AUTOCONNECT: ${registryConnects.map((r) => r.name).join(', ')} (built-in registry, no config file needed)`);
      }

      // 5. Connect MCP_CONFIG.md servers
      for (const serverEntry of configEntries) {
        try {
          const serverConfig = this.mcpConfigManager.toServerConfig(serverEntry);
          this.mcpManager.addServerConfig(serverEntry.name, serverConfig);
          await this.mcpManager.connectToServer(serverEntry.name);

          if (this.config.debug) {
            console.log(`[Orchestrator Phase 2.5] Connected to MCP server: ${serverEntry.name}`);
          }
        } catch (error: any) {
          console.error(`[Orchestrator Phase 2.5] Failed to connect to ${serverEntry.name}:`, error.message);
          // Continue with other servers
        }
      }

      // 5b. Connect built-in registry auto-connect servers (zero-config path)
      for (const { name, config } of registryConnects) {
        try {
          this.mcpManager.addServerConfig(name, config);
          await this.mcpManager.connectToServer(name);

          if (this.config.debug) {
            console.log(`[Orchestrator Phase 2.5] Auto-connected MCP server: ${name} (zero-config)`);
          }
        } catch (error: any) {
          const quota = mcpQuotaRefusal(String(error?.message ?? error));
          if (quota) {
            // 2026-11-13: one plain line instead of a WARN per attempt + an error dump (operator, local 4.134.1).
            console.log(`[${name}] ${quota} — its tools are off for this session.${name === 'nexus-browser' ? ' Upgrade at https://spitfire-products.com or use the local browser (NEXUS_BROWSER_MODE=local).' : ''}`);
            continue;
          }
          // A failed optional connection is not for the first screen of a terminal (it stays in full for headless runs, server logs and
          // DEBUG=true; `/mcp status` shows the state): the same switch as the end-of-turn lines.
          logInternal(`[Orchestrator Phase 2.5] Failed to auto-connect ${name}: ${error.message}`, 'error', this.config.debug);
          // Continue with other servers
        }
      }

      // 6. Discover tools from connected servers
      await this.mcpManager.discoverAll();

      const serverInfo = this.mcpManager.getServerInfo();
      for (const name of this.closedTools?.servers ?? []) {
        if (!serverInfo.some((s) => s.name === name && s.status === 'connected')) console.error(`[cortex] closed tool list: MCP server "${name}" is not connected; its tools are not offered`);
      }
      const connectedCount = serverInfo.filter(s => s.status === 'connected').length;
      const totalTools = serverInfo.reduce((sum, info) => sum + info.toolCount, 0);

      if (this.config.debug) {
        console.log(`[Orchestrator Phase 2.5] MCP discovery complete: ${connectedCount} server(s), ${totalTools} tool(s)`);
      }

      // 7. Enable auto-injection only if (a) at least one server connected AND
      // (b) the operator hasn't opted out via MCP_AUTO_INJECT=false. The env
      // var must gate INJECTION, not just config LOAD — otherwise nexus-browser's
      // 43 tools (~12.5K input tokens) ride along on every request even when
      // the operator has explicitly disabled blanket auto-injection.
      const autoInjectEnv = process.env.MCP_AUTO_INJECT;
      this.mcpAutoInject = shouldAutoInjectMcp(connectedCount, autoInjectEnv);
      // 2026-11-12 (D7 macbook T1: the desktop tool was connected but never offered — MCP_AUTO_INJECT is false in the shipped profile):
      // the desktop surface is an explicit opt-in (NEXUS_DESKTOP=virtual|real), so its server is PINNED and its tool sent on every request.
      // pinned by NAME whenever the surface is on — not gated on the 'connected' status at this instant (macbook T1 re-test: the pin never
      // happened there; the in-process server reported connected seconds later). getInjectedMcpTools only returns tools the manager has.
      if (resolveDesktop().using) this.directPinnedServers.add('nexus-desktop');
      for (const n of activeOptionalSurfaceServers()) this.directPinnedServers.add(n);   // librarian / ontology surfaces: same pin as desktop
      if (process.env.CORTEX_DEBUG_TOOLS) console.error(`[debug-tools] MCP discovery: desktop=${resolveDesktop().mode}/${resolveDesktop().using} servers=${serverInfo.map((x) => `${x.name}:${x.status}:${x.toolCount}`).join(',') || '(none)'} pinned=${[...this.directPinnedServers].join(',') || '(none)'} autoInject=${this.mcpAutoInject}`);
      if (this.mcpAutoInject) {
        if (this.config.debug) {
          console.log('[Orchestrator Phase 2.5] MCP auto-injection enabled');
        }
      } else if (connectedCount > 0) {
        if (this.config.debug) {
          console.log('[Orchestrator Phase 2.5] MCP servers connected but auto-injection disabled by MCP_AUTO_INJECT=false (use management tools to invoke)');
        }
      } else {
        if (this.config.debug) console.log('[Orchestrator Phase 2.5] No MCP servers connected - auto-injection disabled');
      }

    } catch (error: any) {
      console.error('[Orchestrator Phase 2.5] MCP initialization error:', error.message);
      this.mcpAutoInject = false;
      // Don't fail session creation if MCP initialization fails
    }
  }

  /**
   * Resolve `CORTEX_MCP_AUTOCONNECT` (comma-separated server names) into
   * connectable configs from the built-in registry — with NO MCP_CONFIG.md
   * required. Servers already declared in MCP_CONFIG.md (`excludeNames`) are
   * skipped so the config file always wins. This is the zero-config / one-shot
   * MCP path: the browse subagent sets the env var and gets nexus-browser with
   * no setup ceremony.
   */
  private getAutoConnectRegistryConfigs(
    excludeNames: Set<string>,
  ): Array<{ name: string; config: McpServerConfig }> {
    // 2026-11-12: an ACTIVE desktop surface (NEXUS_DESKTOP + the package) is connected at boot like an autoconnect server.
    const names = this.closedTools ? [...this.closedTools.servers] : (process.env.CORTEX_MCP_AUTOCONNECT ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!this.closedTools) {
      if (resolveDesktop().using && !names.includes('nexus-desktop')) names.push('nexus-desktop');
      for (const n of activeOptionalSurfaceServers()) if (!names.includes(n)) names.push(n);   // librarian / ontology surfaces (NEXUS_LIBRARIAN / NEXUS_ONTOLOGY): connected at boot like desktop
    }
    const raw = names.join(',');
    if (!raw) return [];
    const registry = this.getMcpServerRegistry();
    if (!registry) return [];

    const out: Array<{ name: string; config: McpServerConfig }> = [];
    for (const name of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (excludeNames.has(name)) continue; // MCP_CONFIG.md takes precedence
      const def = registry.getServer(name);
      if (!def) {
        if (this.config.debug) {
          console.log(`[Orchestrator Phase 2.5] CORTEX_MCP_AUTOCONNECT: '${name}' not in registry, skipping`);
        }
        continue;
      }
      out.push({ name: def.name, config: this.registryDefinitionToConfig(def) });
    }
    return out;
  }

  /**
   * Map a built-in registry definition to a connectable McpServerConfig.
   * `${ENV_VAR}` placeholders in url/headers are interpolated; a header left
   * UNRESOLVED (e.g. `Bearer ${NEXUS_BROWSER_API_KEY}` with no key set) is
   * DROPPED rather than sent as a garbage credential — so the McpClient connects
   * anonymously (triggering server-side auto-provisioning) or with a persisted
   * token (McpTokenStore), instead of failing auth.
   */
  private registryDefinitionToConfig(def: McpServerDefinition): McpServerConfig {
    const interp = (v: string): string =>
      v.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/gi, (match, varName) => {
        const resolved = process.env[varName];
        return resolved !== undefined && resolved !== '' ? resolved : match;
      });

    const transport: McpTransportType =
      (def.transport === 'sse' ? 'http' : def.transport) ?? (def.url ? 'http' : 'stdio');
    const config: McpServerConfig = { name: def.name, transport };

    if (def.url) config.url = interp(def.url);
    if (def.headers) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(def.headers)) {
        const val = interp(v);
        // Skip unresolved placeholders and empty/dangling bearers so the
        // token-aware fetch (auto-provision / persisted token) can take over.
        if (val.includes('${') || /^bearer\s*$/i.test(val.trim())) continue;
        headers[k] = val;
      }
      if (Object.keys(headers).length > 0) config.headers = headers;
    }
    if (def.command) config.command = def.command;
    if (def.defaultArgs) config.args = def.defaultArgs;
    if (def.defaultEnv) config.env = def.defaultEnv;
    if (def.connectTimeoutMs) config.timeout = def.connectTimeoutMs;
    if (def.inProcessModule) config.inProcessModule = def.inProcessModule;
    if (def.inProcessFactory) config.inProcessFactory = def.inProcessFactory;
    if (def.inProcessEnv) config.inProcessEnv = def.inProcessEnv;
    return config;
  }

  // ============================================
  // PRIVATE METHODS - TOOL EXECUTION (Phase 2.5)
  // ============================================

  /**
   * Handle tool calls by executing them through ExecutorRegistry
   *
   * Phase 2.5: Tool execution integration
   *
   * @param toolUseBlocks Array of tool_use content blocks from model response
   * @param signal AbortSignal for cancellation
   * @returns Array of tool results
   */
  /** R137 HB-POLL-REPEAT-BREAKER: bank the exact-repeat break as a decisions event (mechanism-engagement evidence). */
  private recordLoopBreak(tool: string, matchCount: number, iteration: number): void {
    const store = this.getDecisionStore();
    if (store) void store.recordEvent({
      sessionId: this.currentSessionId ?? 'unknown',
      kind: 'loop_break',
      toolName: tool,
      detail: { tool, matchCount, iteration },
    }).catch(() => {});
  }

  /** {cwd, origin} of a session created by THIS process, until its first metadata write (sessions/sessionListing.ts). Null for a resumed one. */
  private pendingSessionOrigin: { cwd: string; origin: string } | null = null;

  /** Person refusals in the current turn; at REFUSALS_BEFORE_ASKING the loop stops and one question closes the turn (refusalPolicy.ts). */
  private readonly refusals = new RefusalCounter();

  /** A permission decision came back "the person said no": count it and build the tool-result text for the model. Throws nothing. */
  private noteUserRefusal(decision: { personReason?: string; reason?: string }): { text: string; count: number } {
    const { count } = this.refusals.note();
    const sentence = decision.personReason || (decision.reason ?? '').split('\n')[0] || undefined;
    return { text: buildRefusalToolResult(sentence, count), count };
  }

  private async handleToolCalls(
    toolUseBlocks: Array<{ id: string; name: string; input: any }>,
    signal: AbortSignal,
    structuredOutputState?: StructuredOutputTurnState
  ): Promise<Array<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }>> {
    if (this.closedTools) return this.runClosedCalls(toolUseBlocks, signal);
    // Agent tool policy at EXECUTION: a base tool outside this agent's allowlist (or a spawning tool inside the browse agent) is refused even if the
    // model calls it unoffered — the offered list and the SearchTools catalog already exclude it (filterAgentTools). 2026-11-03.
    {
      const baseNames = toolFactory.getAllTools().map((t) => t.name);
      const refused = toolUseBlocks.filter((t) => isBlockedBaseToolCall(t.name, baseNames, this.config.allowedBaseTools));
      if (refused.length) {
        const rest = toolUseBlocks.filter((t) => !refused.includes(t));
        const restResults = rest.length ? await this.handleToolCalls(rest, signal, structuredOutputState) : [];
        const msg = (n: string) => `${n} is not available to this agent${isBrowseAgent() ? ' (the browse agent cannot start another sub-agent: use the nexus-browser__* tools directly)' : mayNotSpawn() ? ` (sub-agents nest at most ${maxAgentDepth()} level(s) deep)` : ''}. Use only the tools you were given.`;
        return [...refused.map((t) => ({ tool_use_id: t.id, tool_name: t.name, content: msg(t.name), is_error: true, metadata: { refusedByAgentPolicy: true } })), ...restResults];
      }
    }
    // Re-verification of a completed browse report → one explanation instead of a delegate (browserWallNudge.ts REVERIFY_TEXT).
    // Probe-first: the turn's first Browse call only asks whether the site loads → one explanation (browserWallNudge.ts PROBE_TEXT).
    if (!this.browseCompletedThisTurn && !this.probeExplained && probeGuardEnabled()) {
      const probes = toolUseBlocks.filter((t) => t.name === 'Browse' && looksLikeProbe(t.input?.task));
      if (probes.length) {
        this.probeExplained = true;
        const store = this.getDecisionStore();
        if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', detail: { kinds: ['browse_probe'], task: String(probes[0]!.input?.task ?? '').slice(0, 200) } }).catch(() => {});
        const rest = toolUseBlocks.filter((t) => !probes.includes(t));
        const restResults = rest.length ? await this.handleToolCalls(rest, signal, structuredOutputState) : [];
        return [...probes.map((t) => ({ tool_use_id: t.id, tool_name: t.name, content: PROBE_TEXT, is_error: false, metadata: { browseProbe: true } })), ...restResults];
      }
    }
    // Each NEW verification-shaped task is explained once (2026-11-03 val-W BBB: after the one-shot guard the agent re-worded four more
    // passes); re-sending the SAME task runs it; at most REVERIFY_MAX explanations per turn, so the agent can never be stuck.
    if (this.browseCompletedThisTurn && this.reverifyExplained.size < REVERIFY_MAX && reverifyGuardEnabled()) {
      const rev = toolUseBlocks.filter((t) => t.name === 'Browse' && looksLikeReverification(t.input?.task) && !this.reverifyExplained.has(reverifyKey(t.input?.task)));
      if (rev.length) {
        for (const t of rev) this.reverifyExplained.add(reverifyKey(t.input?.task));
        const store = this.getDecisionStore();
        if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', detail: { kinds: ['browse_reverify'], task: String(rev[0]!.input?.task ?? '').slice(0, 200) } }).catch(() => {});
        const rest = toolUseBlocks.filter((t) => !rev.includes(t));
        const restResults = rest.length ? await this.handleToolCalls(rest, signal, structuredOutputState) : [];
        return [...rev.map((t) => ({ tool_use_id: t.id, tool_name: t.name, content: REVERIFY_TEXT, is_error: false, metadata: { browseReverify: true } })), ...restResults];
      }
    }
    // Browse mode:"direct" — the MAIN model drives the browser itself (the SPA's browse anchor-lift pattern): connect nexus-browser into
    // THIS session and put its tools in the current turn, instead of dispatching a browse sub-agent. 2026-11-03.
    {
      // Headless: direct is withheld — a stray direct call is not intercepted here and runs as a delegate (executor site below).
      const direct = browseDirectAvailable(this.approvalMode.autoApproveActions)
        ? toolUseBlocks.filter((t) => t.name === 'Browse' && t.input?.mode === 'direct') : [];
      if (direct.length) {
        const rest = toolUseBlocks.filter((t) => !direct.includes(t));
        const alreadyConnected = this.directPinnedServers.has('nexus-browser');
        if (!alreadyConnected && !this.directConfirmAsked && directConfirmEnabled() && looksMultiStepBrowseTask(direct[0]!.input?.task)) {
          this.directConfirmAsked = true;
          const store = this.getDecisionStore();
          if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', detail: { kinds: ['direct_browse_confirm'] } }).catch(() => {});
          const restResults = rest.length ? await this.handleToolCalls(rest, signal, structuredOutputState) : [];
          return [...direct.map((t) => ({ tool_use_id: t.id, tool_name: t.name, content: DIRECT_CONFIRM_TEXT, is_error: false, metadata: { browseDirect: 'confirm' } })), ...restResults];
        }
        const content = await this.enableBrowserDirect(direct[0]!.input?.url);
        const restResults = rest.length ? await this.handleToolCalls(rest, signal, structuredOutputState) : [];
        return [...direct.map((t, i) => ({ tool_use_id: t.id, tool_name: t.name, content: i === 0 ? content.text : 'Already handled by the first direct Browse call.', is_error: content.isError, metadata: { browseDirect: true } })), ...restResults];
      }
    }
    // HB-TURN-CONTRACT-ENFORCE: a batch the loop rejected on format carries the re-prompt back as error results; nothing runs.
    if (this.pendingFormatReject) {
      const rej = this.pendingFormatReject; this.pendingFormatReject = null;
      const msg = buildFormatRejectMessage(rej.missing, rej.index, rej.max, toolUseBlocks.map((t) => t.name));
      return toolUseBlocks.map((t) => ({ tool_use_id: t.id, tool_name: t.name, content: msg, is_error: true, metadata: { formatRejected: true } }));
    }
    // R172 HB-ACTION-PLAN-FIELDS: calls missing the required analysis/plan fields come back as error results; the rest dispatch normally.
    if (this.pendingPlanFieldRejects.size > 0 && toolUseBlocks.some((t) => this.pendingPlanFieldRejects.has(t.id))) {
      const rejected = toolUseBlocks.filter((t) => this.pendingPlanFieldRejects.has(t.id));
      const others = toolUseBlocks.filter((t) => !this.pendingPlanFieldRejects.has(t.id));
      const rejectedResults = rejected.map((t) => {
        const missing = this.pendingPlanFieldRejects.get(t.id) ?? ['analysis', 'plan'];
        this.pendingPlanFieldRejects.delete(t.id);
        return { tool_use_id: t.id, tool_name: t.name, content: buildPlanFieldsRejectMessage(t.name, missing), is_error: true, metadata: { planFieldsRejected: true, missing } };
      });
      const otherResults = others.length > 0 ? await this.handleToolCalls(others, signal, structuredOutputState) : [];
      return [...rejectedResults, ...otherResults];
    }
    // R179 HB-TERMINUS-FRAME: FrameAction never reaches a real executor — the frame runner drives the pane and returns the observation.
    if (toolUseBlocks.some((t) => t.name === FRAME_TOOL_NAME)) {
      const frameCalls = toolUseBlocks.filter((t) => t.name === FRAME_TOOL_NAME);
      const otherCalls = toolUseBlocks.filter((t) => t.name !== FRAME_TOOL_NAME);
      const frameResults: Array<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }> = [];
      for (const call of frameCalls) {
        try {
          const r = await this.runFrameAction(call.input, signal);
          frameResults.push({ tool_use_id: call.id, tool_name: call.name, content: r.content, is_error: r.isError, metadata: r.meta });
        } catch (e: any) {
          frameResults.push({ tool_use_id: call.id, tool_name: call.name, content: `Frame error: ${String(e?.message ?? e).slice(0, 300)}`, is_error: true, metadata: { frame: 'terminus', error: true } });
        }
      }
      const otherResults = otherCalls.length > 0 ? await this.handleToolCalls(otherCalls, signal, structuredOutputState) : [];
      return [...otherResults, ...frameResults];
    }
    // StructuredOutput (grok-build port): intercept BEFORE any dispatch — the
    // synthetic tool is request-scoped (never in a registry) and must NEVER
    // reach a real executor. Each call gets a synthesized tool_result:
    // co-emission steering (other tools in the same round), corrective
    // validation errors (bounded retries), or acceptance (valid or fail-open).
    // Remaining tools are dispatched normally via recursion.
    if (structuredOutputState && toolUseBlocks.some((t) => isStructuredOutputToolName(t.name))) {
      const structuredCalls = toolUseBlocks.filter((t) => isStructuredOutputToolName(t.name));
      const otherCalls = toolUseBlocks.filter((t) => !isStructuredOutputToolName(t.name));
      // Co-emission = any other tool in the round, or multiple simultaneous
      // StructuredOutput calls (it must be the single final action).
      const hasOthersInRound = toolUseBlocks.length > 1;

      const syntheticResults: Array<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }> = [];
      for (const call of structuredCalls) {
        const decision = evaluateStructuredOutputCall(
          structuredOutputState.schema,
          call.input,
          structuredOutputState.attempts,
          hasOthersInRound,
        );
        structuredOutputState.attempts = decision.attemptsAfter;
        if (decision.result) {
          structuredOutputState.result = decision.result;
        }
        if (this.config.debug) {
          console.log(
            `[Orchestrator] StructuredOutput call: accepted=${decision.accepted} ` +
            `attempts=${decision.attemptsAfter} coEmission=${hasOthersInRound}`,
          );
        }
        syntheticResults.push({
          tool_use_id: call.id,
          tool_name: call.name,
          content: decision.toolResultText,
          is_error: decision.isError,
        });
      }

      const otherResults = otherCalls.length > 0
        ? await this.handleToolCalls(otherCalls, signal)
        : [];
      return [...otherResults, ...syntheticResults];
    }

    const results: Array<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }> = [];

    if (this.config.debug) {
      console.log(`[Orchestrator Phase 2.5] Executing ${toolUseBlocks.length} tool call(s)`);
    }

    // Separate Task tools from other tools for parallel execution
    const taskTools = toolUseBlocks.filter(t => t.name === 'Task');
    const otherTools = toolUseBlocks.filter(t => t.name !== 'Task');
    // HB-DELEGATION-DOCTRINE (4.108.1): bank every subagent dispatch as a decisions.jsonl event — until now no bench
    // could tell whether the model ever reached for Task (it is anchor-stripped on turn 1 and never prompted).
    if (taskTools.length > 0) {
      const store = this.getDecisionStore();
      // R147: the runtime each dispatch will use (herdr pane vs forked child), resolved once here so the row and the dispatch agree
      const runtimes = await Promise.all(taskTools.map(t => this.resolveSubAgentRuntimeFor(t.input).then(r => r.runtime)));
      if (store) void store.recordEvent({
        sessionId: this.currentSessionId ?? 'unknown',
        kind: 'task_spawn',
        toolName: 'Task',
        detail: {
          count: taskTools.length,
          runtime: runtimes,
          parallel: taskTools.length > 1,
          subagentTypes: taskTools.map(t => String((t.input as any)?.subagent_type ?? '')),
          models: taskTools.map(t => String((t.input as any)?.model ?? 'inherit')),
          turn: this.turnNumber,
          // R133 HB-SUBAGENT-TIMEOUT: the resolved per-dispatch timeout + the parent's residual budget at dispatch
          timeoutMs: taskTools.map(t => this.resolveSubAgentTimeoutFor(t.input, t.name).timeoutMs),
          remainingMs: this.remainingTurnMs(),
        },
      }).catch(() => {});
    }

    if (this.config.debug && taskTools.length > 0) {
      console.log(`[Orchestrator] Task tools in this batch: ${taskTools.length} (need >1 for parallel execution)`);
    }

    // Execute Task tools in parallel if there are multiple
    if (taskTools.length > 1) {
      if (this.config.debug) {
        console.log(`[Orchestrator] Executing ${taskTools.length} Task tools in PARALLEL`);
      }

      // Inject team briefing into each Task tool's prompt
      const enrichedTaskTools = this.injectTeamBriefing(taskTools);

      // Execute all Task tools concurrently with early-completion broadcasting.
      // When an agent completes, its summary is forwarded to still-running siblings
      // via the guidance IPC channel.
      const taskPromises = enrichedTaskTools.map(toolUse => {
        const promise = this.executeSingleToolCallWithTraining(toolUse, signal);
        // When this agent completes, broadcast its summary to siblings
        promise.then(result => {
          if (!result.is_error && this.subAgentProcessManager) {
            const agentName = result.metadata?.subAgentResult?.agentName || toolUse.input?.subagent_type || 'agent';
            const summary = `Agent "${agentName}" completed: ${(result.content || '').substring(0, 500)}`;
            this.subAgentProcessManager.broadcastGuidance(
              ` Team Update: ${summary}`,
              result.metadata?.subAgentResult?.agentId,
            );
          }
        }).catch(() => { /* Error handling is in executeSingleToolCall */ });
        return promise;
      });

      const taskResults = await Promise.allSettled(taskPromises);
      for (const settled of taskResults) {
        if (settled.status === 'fulfilled') {
          results.push(settled.value);
        } else {
          // Create an error result for rejected promises
          results.push({
            tool_use_id: 'unknown',
            tool_name: 'Task',
            content: `Sub-agent failed: ${settled.reason?.message || 'Unknown error'}`,
            is_error: true,
          });
        }
      }

      // Then execute other tools sequentially
      for (const toolUse of otherTools) {
        const result = await this.executeSingleToolCallWithTraining(toolUse, signal);
        results.push(result);
      }

      return results;
    }

    // Default: Execute all tools sequentially (original behavior)
    for (const toolUse of toolUseBlocks) {
      try {
        if (this.config.debug) {
          console.log(`[Orchestrator Phase 2.5] Executing tool: ${toolUse.name}`);
        }

        // CORTEX_LOOP_TOOL_BLOCK: if this tool's executor is loop-disabled this
        // turn, return the append-only redirect error instead of running it.
        const loopBlocked = await this.maybeBlockLoopingTool(toolUse);
        if (loopBlocked) {
          results.push(await this.processToolTraining(toolUse, loopBlocked));
          continue;
        }

        // CORTEX_SLICE_BLOCK: coercively block re-slicing a static file (force Read) — dark.
        const sliceBlocked = this.maybeBlockSliceRead(toolUse);
        if (sliceBlocked) {
          results.push(await this.processToolTraining(toolUse, sliceBlocked));
          continue;
        }

        // Context management tools (CORTEX.md generation + two-tier memory)
        const contextManagementToolNames = [
          'InitCortexContext',
          'MemoryWrite',
          'MemoryRecall'
        ];
        const isContextManagementTool = contextManagementToolNames.includes(toolUse.name);

        // AskForAdvice (MENTORSHIP_ASK_FOR_ADVICE_SPEC): orchestrator-dispatched mentor tool.
        const isMentorTool = toolUse.name === 'AskForAdvice';

        // Phase 2.6: Check if this is an MCP management tool
        const mcpManagementToolNames = [
          'ListAvailableMcpServers',
          'SearchMcpServers',
          'GetMcpConfig',
          'EnableMcpServer',
          'DisableMcpServer',
          'ReconnectMcpServer',
          'ConfigureMcpServer',
          'InitMcpConfig'
        ];
        const isMcpManagementTool = mcpManagementToolNames.includes(toolUse.name);

        // Phase 2.5 Day 4: Check if this is an MCP tool
        const mcpServerName = this.getMcpServerForTool(toolUse.name);
        const isMcpTool = mcpServerName !== undefined;

        // Check if tool exists (context management, mentor, MCP management, MCP, or executor)
        if (!isContextManagementTool && !isMentorTool && !isMcpManagementTool && !isMcpTool && !this.executorRegistry.hasExecutor(toolUse.name)) {
          const availableExecutors = this.executorRegistry.getExecutorNames();
          const availableMcpTools = this.mcpManager ? this.mcpManager.getAllTools().map(t => t.name) : [];
          const allAvailable = [...availableExecutors, ...availableMcpTools, ...contextManagementToolNames, ...mcpManagementToolNames];

          // #17 — nudge typo recovery. Round-10 caught cortex/gemini-2.5-pro
          // calling `Gorp` (typo of `Grep`) and stalling on the bare
          // "Unknown tool" reply. Surface up to 3 closest matches first so
          // the model can self-correct on the next iteration.
          const suggestions = closestToolMatches(toolUse.name, allAvailable, 3);
          const suggestionPart = suggestions.length > 0
            ? ` Did you mean: ${suggestions.join(', ')}?`
            : '';
          const errorMessage = `Unknown tool: ${toolUse.name}.${suggestionPart} Available tools: ${allAvailable.join(', ')}`;
          console.error(`[Orchestrator Phase 2.5] ${errorMessage}`);

          results.push({
            tool_use_id: toolUse.id,
            tool_name: toolUse.name,
            content: errorMessage,
            is_error: true
          });
          continue;
        }

        // Tool-profile dispatch gate: a tool hidden by the active profile must
        // not EXECUTE either (executors register unconditionally, so a model
        // hallucinating a hidden tool name would otherwise run it and leak the
        // A/B). MCP/context tools are already suppressed at assembly.
        // ENABLE_WEBTOOLS=false dispatch face: checked BEFORE the MCP bypass so a
        // nexus-browser__* call is refused too, not just the builtin web tools.
        if (webToolBlocked(toolUse.name)) {
          results.push({
            tool_use_id: toolUse.id,
            tool_name: toolUse.name,
            content: `Tool '${toolUse.name}' is disabled in this session (ENABLE_WEBTOOLS). Work from local files and shell commands.`,
            is_error: true,
          });
          continue;
        }
        if (!isContextManagementTool && !isMcpManagementTool && !isMcpTool
            && !isToolAllowedByProfile(toolUse.name, (n) => toolFactory.getTool(n)?.discoveryTier, this.effectiveGuardProfile())) {
          results.push({
            tool_use_id: toolUse.id,
            tool_name: toolUse.name,
            content: this.profileRefusal(toolUse.name),
            is_error: true,
          });
          continue;
        }

        // Phase 2.5 Day 3: Execute tool with retry logic for transient failures
        const MAX_RETRIES = 2;
        const BASE_DELAY_MS = 1000;
        let result: any;
        // Arguments forwarded to an MCP server, prepared ONCE per call (a retry after a network error must not ask again or mint a
        // second release ticket). See the load_session block in the MCP branch below.
        let mcpForwardArgs: Record<string, unknown> | undefined;
        let mcpForwardMeta: Record<string, unknown> | undefined;
        let mcpWriteGatePassed = false;   // the write-class MCP gate below: asked once per call, never again on a network retry

        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
          try {
            if (attempt > 0) {
              // Exponential backoff for retries
              const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
              if (this.config.debug) {
                console.log(`[Orchestrator Phase 2.5] Retrying ${toolUse.name} (attempt ${attempt + 1}/${MAX_RETRIES + 1}) after ${delay}ms`);
              }
              await new Promise(resolve => setTimeout(resolve, delay));

              // Check if aborted during delay
              if (signal.aborted) {
                throw new Error('Aborted during retry delay');
              }
            }

            const startTime = Date.now();

            // Execute Context Management tools
            if (isContextManagementTool) {
              if (this.config.debug) {
                console.log(`[Orchestrator] Executing context management tool: ${toolUse.name}`);
              }

              let contextManagementResult: any;

              // Execute the appropriate context management tool
              switch (toolUse.name) {
                case 'InitCortexContext':
                  contextManagementResult = await InitCortexContext.execute(
                    toolUse.input,
                    this.config.projectPath || process.cwd(),
                    { dataSources: await this.dataSourcesForInit(this.config.projectPath || process.cwd(), toolUse.input) }
                  );
                  break;

                case 'MemoryWrite':
                  contextManagementResult = await MemoryWrite.execute(
                    toolUse.input,
                    this.config.projectPath || process.cwd()
                  );
                  break;

                case 'MemoryRecall':
                  contextManagementResult = await MemoryRecall.execute(
                    toolUse.input,
                    this.config.projectPath || process.cwd()
                  );
                  break;

                default:
                  throw new Error(`Unknown context management tool: ${toolUse.name}`);
              }

              result = {
                success: true,
                llmContent: JSON.stringify(contextManagementResult, null, 2),
                metadata: {
                  source: 'context-management',
                  toolName: toolUse.name
                }
              };
            }
            // AskForAdvice — consult the stronger mentor for a hint (spec §4-§5)
            else if (isMentorTool) {
              result = await this.executeAskForAdvice(toolUse.input);
            }
            // Phase 2.6: Execute MCP management tool
            else if (isMcpManagementTool) {
              if (this.config.debug) {
                console.log(`[Orchestrator Phase 2.6] Executing MCP management tool: ${toolUse.name}`);
              }

              let mcpManagementResult: any;

              // Get connected servers info
              const serverNames = this.mcpManager?.getServerNames() || [];
              const connectedServers = new Set<string>();
              const connectedServersMap = new Map<string, number>();

              serverNames.forEach((serverName: string) => {
                if (this.mcpManager?.isServerConnected(serverName)) {
                  connectedServers.add(serverName);
                  // Get tools for this server from getAllTools
                  const allTools = this.mcpManager.getAllTools();
                  const serverTools = allTools.filter(t => t.serverName === serverName);
                  connectedServersMap.set(serverName, serverTools.length);
                }
              });

              // Execute the appropriate management tool
              switch (toolUse.name) {
                case 'ListAvailableMcpServers':
                  mcpManagementResult = await ListAvailableMcpServers.execute(
                    toolUse.input,
                    this.getMcpServerRegistry()!,
                    this.mcpConfigManager!,
                    connectedServers
                  );
                  break;

                case 'SearchMcpServers':
                  mcpManagementResult = await SearchMcpServers.execute(
                    toolUse.input,
                    this.getMcpServerRegistry()!
                  );
                  break;

                case 'GetMcpConfig':
                  mcpManagementResult = await GetMcpConfig.execute(
                    toolUse.input,
                    this.mcpConfigManager!,
                    this.config.projectPath || process.cwd(),
                    connectedServersMap
                  );
                  break;

                case 'EnableMcpServer':
                  mcpManagementResult = await EnableMcpServer.execute(
                    toolUse.input,
                    this.getMcpServerRegistry()!,
                    this.mcpConfigManager!,
                    this.config.projectPath || process.cwd()
                  );
                  break;

                case 'DisableMcpServer':
                  mcpManagementResult = await DisableMcpServer.execute(
                    toolUse.input,
                    this.mcpConfigManager!,
                    this.config.projectPath || process.cwd(),
                    connectedServers
                  );
                  break;

                case 'ReconnectMcpServer':
                  mcpManagementResult = await ReconnectMcpServer.execute(toolUse.input, this.mcpManager);
                  break;

                case 'ConfigureMcpServer':
                  mcpManagementResult = await ConfigureMcpServer.execute(
                    toolUse.input,
                    this.mcpConfigManager!,
                    this.config.projectPath || process.cwd()
                  );
                  break;

                case 'InitMcpConfig':
                  mcpManagementResult = await InitMcpConfig.execute(
                    toolUse.input,
                    this.getMcpServerRegistry()!,
                    this.mcpConfigManager!,
                    this.config.projectPath || process.cwd()
                  );
                  break;

                default:
                  throw new Error(`Unknown MCP management tool: ${toolUse.name}`);
              }

              result = {
                success: true,
                llmContent: JSON.stringify(mcpManagementResult, null, 2),
                metadata: {
                  source: 'mcp-management',
                  toolName: toolUse.name
                }
              };
            } else if (isMcpTool && mcpServerName) {
              // Execute MCP tool — use the raw (un-prefixed) name when calling
              // the underlying server, since the prefix is purely for the
              // model-facing surface.
              const rawToolName = this.getRawMcpToolName(toolUse.name);
              if (this.config.debug) {
                console.log(
                  `[Orchestrator Phase 2.5] Executing MCP tool: ${toolUse.name} → ${mcpServerName}/${rawToolName}`,
                );
              }

              // Write-class MCP tools (the librarian's setup tools, middleware/permissions/mcpWriteTools.ts): MCP calls skip the general permission
              // check above, so these ask here — the same graylist tier as Write/Edit (asked unless auto-approve/YOLO), under their canonical name.
              if (!mcpWriteGatePassed) {
                const writeName = mcpWriteToolName(mcpServerName, rawToolName);
                if (writeName && this.permissionsMiddleware) {
                  const decision = await this.permissionsMiddleware.checkPermission(writeName, (toolUse.input ?? {}) as Record<string, unknown>, {
                    sessionId: this.currentSessionId,
                    config: this.config,
                    modelId: this.currentModelId,
                    conversationId: this.currentConversationId,
                    turnNumber: this.turnNumber,
                    approvalMode: this.approvalMode,
                  } as any, signal);
                  if (!decision.allowed && (decision as { refusedByPerson?: boolean }).refusedByPerson === true) {
                    const refused = this.noteUserRefusal(decision as { personReason?: string; reason?: string });
                    throw new UserRefusalError(refused.text, refused.count);
                  }
                  if (!decision.allowed) {
                    throw new Error(`USER REJECTED THIS OPERATION: ${decision.reason || writeName}\n\nIMPORTANT: The user has rejected this operation. Do NOT retry it and do NOT reach the same result another way (another tool, a shell command, editing the file directly). You must STOP what you are doing and ask the user why they rejected it or ask for clarification on what they want you to do instead. Do not continue with your current plan. Do not attempt alternative approaches without asking first.`);
                  }
                }
                mcpWriteGatePassed = true;
              }
              if (mcpForwardArgs === undefined) {
                mcpForwardArgs = (toolUse.input ?? {}) as Record<string, unknown>;
                // Saved browser sign-ins (vault glue, 2026-11-15). MCP calls skip the general permission check above, so the
                // load_session FLOOR (DefaultPolicies floor-load-session) is run here for this one tool; then the user's answer —
                // held only in THIS process — is handed to the browser process as a single-use release ticket (sessionTicket.ts),
                // in the request's _meta: never in the arguments, so the ticket id cannot reach the transcript or be supplied by the model.
                const pm = this.permissionsMiddleware;
                mcpForwardMeta = await gateMcpLoadSession(rawToolName, toolUse.name, mcpForwardArgs, this.currentSessionId,
                  pm ? (name, input) => pm.checkPermission(name, input, {
                    sessionId: this.currentSessionId,
                    config: this.config,
                    modelId: this.currentModelId,
                    conversationId: this.currentConversationId,
                    turnNumber: this.turnNumber,
                    approvalMode: this.approvalMode,
                  } as any, signal) : undefined);
              }
              const mcpResult = await this.mcpManager!.callTool(
                mcpServerName,
                rawToolName,
                mcpForwardArgs,
                mcpForwardMeta
              );

              // Phase 2.5 Day 4: Convert MCP result to ToolResult format
              // MCP returns: { content: ContentBlock[], isError?: boolean }
              let llmContent: string;

              if (Array.isArray(mcpResult.content)) {
                // MCP content is an array of content blocks (text, image, resource, etc.)
                llmContent = mcpResult.content
                  .map((block: any) => {
                    if (block.type === 'text') {
                      return block.text;
                    } else if (block.type === 'image') {
                      return `[Image: ${block.mimeType || 'image'}]`;
                    } else if (block.type === 'resource') {
                      return `[Resource: ${block.uri || block.resource?.uri}]`;
                    } else {
                      return JSON.stringify(block);
                    }
                  })
                  .join('\n');
              } else if (typeof mcpResult.content === 'string') {
                llmContent = mcpResult.content;
              } else {
                llmContent = JSON.stringify(mcpResult.content);
              }

              result = {
                success: !mcpResult.isError,
                llmContent,
                metadata: {
                  source: 'mcp',
                  serverName: mcpServerName
                }
              };
            } else {
              // Wave 3: Permission check before tool execution
              if (this.permissionsMiddleware) {
                const permissionContext = {
                  sessionId: this.currentSessionId,
                  config: this.config,
                  modelId: this.currentModelId,
                  conversationId: this.currentConversationId,
                  turnNumber: this.turnNumber,
                  approvalMode: this.approvalMode // Pass approval mode for auto-approve logic
                };

                const decision = await this.permissionsMiddleware.checkPermission(
                  toolUse.name,
                  toolUse.input,
                  permissionContext,
                  signal
                );

                if (!decision.allowed && (decision as { refusedByPerson?: boolean }).refusedByPerson === true) {
                  // A PERSON said no (interactive handler): plain refusal text, not a failure, and the turn ends after REFUSALS_BEFORE_ASKING of them.
                  const refused = this.noteUserRefusal(decision as { personReason?: string; reason?: string });
                  throw new UserRefusalError(refused.text, refused.count);
                }
                if (!decision.allowed) {
                  // Permission denied - throw error with instruction to stop and ask user
                  const rejectionMessage = decision.reason
                    ? `USER REJECTED THIS OPERATION: ${decision.reason}\n\nIMPORTANT: The user has rejected this operation. Do NOT retry it and do NOT reach the same result another way (another tool, a shell command, editing the file directly). You must STOP what you are doing and ask the user why they rejected it or ask for clarification on what they want you to do instead. Do not continue with your current plan. Do not attempt alternative approaches without asking first.`
                    : `USER REJECTED THIS OPERATION\n\nIMPORTANT: The user has rejected this operation. Do NOT retry it and do NOT reach the same result another way (another tool, a shell command, editing the file directly). You must STOP what you are doing and ask the user why they rejected it or ask for clarification on what they want you to do instead. Do not continue with your current plan. Do not attempt alternative approaches without asking first.`;
                  throw new Error(rejectionMessage);
                }

                if (this.config.debug) {
                  console.log(`[Orchestrator Phase 2.5] Tool ${toolUse.name} approved by permissions system`);
                }
              }

              // Execute regular executor tool
              result = await this.executorRegistry.execute(
                toolUse.name,
                this.executorInputFor(toolUse),
                signal
              );
              result = refuseSpawnInBrowseAgent(result);   // the browse agent may not start another sub-agent (toolAllowlist.ts)

              // Sub-Agent Spawning (Task, Browse, etc. — any tool emitting
              // shouldSpawnSubAgent). The dispatch gate is the metadata
              // contract, not the tool name, so new entry tools can reuse it.
              if (
                result.metadata?.shouldSpawnSubAgent &&
                result.metadata?.agentDefinition &&
                result.metadata?.taskPrompt
              ) {
                if (this.config.debug) {
                  console.log(`[Orchestrator SubAgent] Spawning sub-agent process: ${result.metadata.agentName}`);
                  console.log(`[Orchestrator SubAgent] Agent will run in independent child process with own context`);
                }

                try {
                  // Get or create SubAgentProcessManager (manages child processes)
                  const processManager = this.getOrCreateSubAgentProcessManager();

                  // Extract agent definition from metadata
                  const agentDef: AgentDefinition = result.metadata.agentDefinition;
                  let taskPrompt: string = result.metadata.taskPrompt;
                  // CORTEX_BROWSE_CARRY (2026-11-04): a follow-up Browse after a COMPLETED report starts where that pass ended (browserWallNudge.ts).
                  if (agentDef.name === 'browse-agent') {
                    if (this.lastBrowseReport && browseCarryEnabled() && browseCarryApplies(this.lastBrowseReport, taskPrompt)) {
                      taskPrompt = browseCarryBlock(this.lastBrowseReport, /^Start at: /.test(taskPrompt)) + taskPrompt;
                      const store = this.getDecisionStore();
                      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', detail: { kinds: ['browse_carry'], url: lastUrlIn(this.lastBrowseReport.report) ?? null } }).catch(() => {});
                    }
                    this.lastBrowseTask = String(result.metadata.taskPrompt);
                  }
                  // Per-fork env overrides let Browse enable MCP_AUTO_INJECT
                  // for its subagent without affecting the parent process.
                  const envOverrides: Record<string, string> | undefined = result.metadata.envOverrides;

                  // Resolve model: agent definition first, then inherit from parent
                  // Priority: agentDef.model (from .md file) -> parent session -> config default
                  let resolvedModelId: string;

                  // Check agent definition's model (from the .md file)
                  if (agentDef.model && agentDef.model.toLowerCase() !== 'inherit') {
                    const resolved = this.modelAliasResolver.resolve(agentDef.model, { strict: false });
                    if (resolved) {
                      resolvedModelId = resolved.modelId;
                    } else {
                      // Model specified but not found - use parent's model
                      resolvedModelId = this.currentModelId || this.config.defaultModelId;
                    }
                  } else {
                    // No model or 'inherit' - use the model of the turn in progress (the request's), else the parent's current model
                    resolvedModelId = this.turnModelId || this.currentModelId || this.config.defaultModelId;
                  }

                  if (this.config.debug) {
                    console.log(`[Orchestrator SubAgent] Model resolved: ${agentDef.model} -> ${resolvedModelId}`);
                  }

                  // Set up real-time progress streaming for sub-agent
                  // This allows users to see what the sub-agent is doing
                  const eventEmitter = processManager.getEventEmitter();
                  const progressListeners = this.setupSubAgentProgressListeners(eventEmitter, agentDef.name);

                  // Spawn the sub-agent as a child process
                  // This runs in parallel and doesn't consume parent's context window
                  // R133 HB-SUBAGENT-TIMEOUT: derive the child's limit from the parent's remaining turn budget (or the
                  // Task `timeout_ms`), and hand the child the SAME limit as its own turn deadline — it otherwise inherits
                  // the parent's full CORTEX_TURN_DEADLINE_MS via process.env and never converges before the kill.
                  const { timeoutMs, source: timeoutSource } = this.resolveSubAgentTimeoutFor(toolUse.input, toolUse.name);
                  if (this.config.debug) console.log(`[SubAgent] timeout ${timeoutMs}ms (${timeoutSource})`);
                  // R147 HB-HERDR-DELEGATES: runtime = herdr pane or forked IPC child (lever / Task `runtime`).
                  const subAgentResult = await this.dispatchSubAgent(processManager, toolUse.input, agentDef, taskPrompt, {
                    modelOverride: resolvedModelId,
                    timeoutMs,
                    maxTurns: 50,
                    envOverrides: { ...(timeoutSource === 'deadline' || timeoutSource === 'requested' ? { CORTEX_TURN_DEADLINE_MS: String(timeoutMs) } : {}), ...(envOverrides ?? {}) },
                    toolUseId: toolUse.id,
                  });
                  this.sessionUsage = addSubagentUsage(this.sessionUsage, (subAgentResult as { usage?: SessionUsage }).usage); // 2026-10-01: sub-agent spend in the ledger

                  // Clean up event listeners after completion
                  progressListeners.cleanup();

                  if (this.config.debug) {
                    console.log(`[Orchestrator SubAgent] Sub-agent process ${subAgentResult.agentId} completed: ${subAgentResult.status}`);
                    console.log(`[Orchestrator SubAgent] Duration: ${(subAgentResult.durationMs / 1000).toFixed(1)}s, Turns: ${subAgentResult.turnCount}`);
                  }

                  // Format the sub-agent result for LLM consumption
                  const formattedResult = this.formatSubAgentResultForLLM(subAgentResult);

                  // Replace the result with the sub-agent's actual result
                  result = {
                    success: subAgentResult.status === 'completed',
                    llmContent: formattedResult,
                    metadata: {
                      ...result.metadata,
                      subAgentResult: {
                        agentId: subAgentResult.agentId,
                        agentName: subAgentResult.agentName,
                        status: subAgentResult.status,
                        durationMs: subAgentResult.durationMs,
                        turnCount: subAgentResult.turnCount,
                        filesModified: subAgentResult.filesModified,
                        cost: subAgentResult.cost,
                        runtime: subAgentResult.runtime ?? 'process',
                        paneId: subAgentResult.paneId,
                      },
                      // Track how the sub-agent ran (forked child or herdr pane)
                      executionMode: subAgentResult.runtime === 'herdr' ? 'herdr_pane' : 'child_process',
                    },
                  };
                } catch (subAgentError: any) {
                  // Sub-agent process failed - return error as tool result
                  if (this.config.debug) {
                    console.error(`[Orchestrator SubAgent] Sub-agent process failed:`, subAgentError.message);
                  }

                  result = {
                    success: false,
                    llmContent: `Sub-agent process execution failed: ${subAgentError.message}\n\n` +
                      `Agent: ${result.metadata.agentName}\n` +
                      `Task: ${result.metadata.taskPrompt?.slice(0, 200)}...\n\n` +
                      `Note: Sub-agents run as independent child processes. Check agent-mode.js logs for details.`,
                    metadata: {
                      ...result.metadata,
                      subAgentError: subAgentError.message,
                      executionMode: 'child_process',
                    },
                  };
                }
              }
            }

            const duration = Date.now() - startTime;

            if (this.config.debug) {
              const retryMsg = attempt > 0 ? ` (after ${attempt} ${attempt === 1 ? 'retry' : 'retries'})` : '';
              const toolType = isMcpTool ? '[MCP]' : '[Executor]';
              console.log(`[Orchestrator Phase 2.5] ${toolType} Tool ${toolUse.name} completed in ${duration}ms${retryMsg}`);
            }

            // Success - break out of retry loop
            break;

          } catch (execError: any) {
            // Phase 2.5 Day 3: Determine if error is retryable
            const isRetryable = this.isRetryableError(execError);
            const isLastAttempt = attempt === MAX_RETRIES;

            if (!isRetryable || isLastAttempt) {
              if (this.config.debug && !isRetryable) {
                console.log(`[Orchestrator Phase 2.5] Error is not retryable: ${execError.message}`);
              }
              throw execError; // Re-throw to outer catch block
            }

            if (this.config.debug) {
              console.warn(`[Orchestrator Phase 2.5] Retryable error on attempt ${attempt + 1}: ${execError.message}`);
            }
          }
        }

        // Convert ToolResult to tool_result content block format
        const rawContent = typeof result.llmContent === 'string' ? result.llmContent : JSON.stringify(result.llmContent);

        // Phase 1: Check if tool result is too large
        const processedResult = this.processToolResult(toolUse.name, rawContent);

        const successPush = {
          tool_use_id: toolUse.id,
          tool_name: toolUse.name,
          content: processedResult.content,
          is_error: processedResult.isError || !result.success,
          metadata: result.metadata,
        };
        results.push(await this.processToolTraining(toolUse, successPush));

      } catch (error: any) {
        // Phase 2.5 Day 3: Enhanced error reporting
        const errorType = error.name || 'Error';
        const errorMsg = error.message || 'Unknown error';

        if (this.config.debug) {
          console.error(`[Orchestrator Phase 2.5] Tool execution failed for ${toolUse.name} [${errorType}]: ${errorMsg}`);
        }

        const errorPush = isUserRefusalError(error)
          // a refusal: the model reads the plain refusal text; metadata.userRefusal keeps it out of every failure counter
          ? { tool_use_id: toolUse.id, tool_name: toolUse.name, content: errorMsg, is_error: true, metadata: { userRefusal: true } }
          : {
              tool_use_id: toolUse.id,
              tool_name: toolUse.name,
              content: `Tool execution failed: ${errorMsg}\nError type: ${errorType}`,
              is_error: true,
            };
        results.push(await this.processToolTraining(toolUse, errorPush));
      }
    }

    return results;
  }

  /**
   * Execute a single tool call - extracted for parallel execution support
   *
   * @param toolUse The tool use block to execute
   * @param signal AbortSignal for cancellation
   * @returns Single tool result
   */
  /**
   * Training-aware wrapper around executeSingleToolCall. Looks up priors
   * for the same (toolName, input) and prepends a system-reminder when
   * relevant; records the outcome to the decision store afterwards. Both
   * sides are individually env-gated and never block tool execution.
   */
  private async executeSingleToolCallWithTraining(
    toolUse: { id: string; name: string; input: any },
    signal: AbortSignal,
  ): Promise<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }> {
    const result = await this.executeSingleToolCall(toolUse, signal);   // masked at the top of processToolTraining
    return await this.processToolTraining(toolUse, result);
  }

  private async executeSingleToolCall(
    toolUse: { id: string; name: string; input: any },
    signal: AbortSignal
  ): Promise<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }> {
    if (!this.closedCallAllowed(toolUse.name)) return this.closedRefusalResult(toolUse);
    try {
      if (this.config.debug) {
        console.log(`[Orchestrator] Executing single tool: ${toolUse.name}`);
      }

      // CORTEX_LOOP_TOOL_BLOCK: executor-gate for the parallel/single path.
      const loopBlocked = await this.maybeBlockLoopingTool(toolUse);
      if (loopBlocked) return loopBlocked;

      // CORTEX_SLICE_BLOCK: coercively block re-slicing a static file (force Read) — dark.
      const sliceBlocked = this.maybeBlockSliceRead(toolUse);
      if (sliceBlocked) return sliceBlocked;

      // Context management tools
      const contextManagementToolNames = ['InitCortexContext'];
      const isContextManagementTool = contextManagementToolNames.includes(toolUse.name);

      // MCP management tools
      const mcpManagementToolNames = [
        'ListAvailableMcpServers', 'SearchMcpServers', 'GetMcpConfig',
        'EnableMcpServer', 'DisableMcpServer', 'ConfigureMcpServer', 'InitMcpConfig'
      ];
      const isMcpManagementTool = mcpManagementToolNames.includes(toolUse.name);

      // Check if MCP tool
      const mcpServerName = this.getMcpServerForTool(toolUse.name);
      const isMcpTool = mcpServerName !== undefined;

      // Check if tool exists
      if (!isContextManagementTool && !isMcpManagementTool && !isMcpTool && !this.executorRegistry.hasExecutor(toolUse.name)) {
        // #17 — surface closest matches inline (same nudge as the streaming
        // dispatch path's Unknown-tool branch).
        const availableExecutors = this.executorRegistry.getExecutorNames();
        const availableMcpTools = this.mcpManager
          ? this.mcpManager.getAllTools().map((t) => t.name)
          : [];
        const allAvailable = [
          ...availableExecutors,
          ...availableMcpTools,
          ...contextManagementToolNames,
          ...mcpManagementToolNames,
        ];
        const suggestions = closestToolMatches(toolUse.name, allAvailable, 3);
        const suggestionPart = suggestions.length > 0
          ? ` Did you mean: ${suggestions.join(', ')}?`
          : '';
        const errorMessage = `Unknown tool: ${toolUse.name}.${suggestionPart}`;
        return {
          tool_use_id: toolUse.id,
          tool_name: toolUse.name,
          content: errorMessage,
          is_error: true
        };
      }

      // Tool-profile dispatch gate (streaming-path mirror — see the batch-path
      // comment): hidden-by-profile tools must not execute.
      if (webToolBlocked(toolUse.name)) {
        return {
          tool_use_id: toolUse.id,
          tool_name: toolUse.name,
          content: `Tool '${toolUse.name}' is disabled in this session (ENABLE_WEBTOOLS). Work from local files and shell commands.`,
          is_error: true,
        };
      }
      if (!isContextManagementTool && !isMcpManagementTool && !isMcpTool
          && !isToolAllowedByProfile(toolUse.name, (n) => toolFactory.getTool(n)?.discoveryTier, this.effectiveGuardProfile())) {
        return {
          tool_use_id: toolUse.id,
          tool_name: toolUse.name,
          content: this.profileRefusal(toolUse.name),
          is_error: true,
        };
      }

      // Permission check before execution (for non-MCP, non-context tools)
      if (this.permissionsMiddleware && !isContextManagementTool && !isMcpManagementTool && !isMcpTool) {
        const permissionContext = {
          sessionId: this.currentSessionId,
          config: this.config,
          modelId: this.currentModelId,
          conversationId: this.currentConversationId,
          turnNumber: this.turnNumber,
          approvalMode: this.approvalMode
        };

        const decision = await this.permissionsMiddleware.checkPermission(
          toolUse.name,
          toolUse.input,
          permissionContext,
          signal
        );

        if (!decision.allowed && (decision as { refusedByPerson?: boolean }).refusedByPerson === true) {
          const refused = this.noteUserRefusal(decision as { personReason?: string; reason?: string });
          return { tool_use_id: toolUse.id, tool_name: toolUse.name, content: refused.text, is_error: true, metadata: { userRefusal: true } };
        }
        if (!decision.allowed) {
          return {
            tool_use_id: toolUse.id,
            tool_name: toolUse.name,
            content: `Permission denied: ${decision.reason || 'Operation not allowed'}`,
            is_error: true
          };
        }
      }

      // Execute the tool (using executor registry)
      const result = refuseSpawnInBrowseAgent(await this.executorRegistry.execute(toolUse.name, this.executorInputFor(toolUse), signal));   // the browse agent may not start another sub-agent

      // Handle any sub-agent-spawning tool (Task, Browse, etc.). The dispatch
      // gate is the metadata contract, not the tool name — that way Browse and
      // future entry tools can reuse the same path without duplication.
      if (
        result.metadata?.shouldSpawnSubAgent &&
        result.metadata?.agentDefinition &&
        result.metadata?.taskPrompt
      ) {
        const processManager = this.getOrCreateSubAgentProcessManager();
        const agentDef: AgentDefinition = result.metadata.agentDefinition;
        const taskPrompt: string = result.metadata.taskPrompt;
        // Per-fork env overrides let the subagent get capabilities the parent
        // withholds — Browse uses this to enable MCP_AUTO_INJECT for the
        // subagent's process only.
        const envOverrides: Record<string, string> | undefined = result.metadata.envOverrides;

        // Resolve model
        let resolvedModelId: string;
        if (agentDef.model && agentDef.model.toLowerCase() !== 'inherit') {
          const resolved = this.modelAliasResolver.resolve(agentDef.model, { strict: false });
          resolvedModelId = resolved?.modelId || this.currentModelId || this.config.defaultModelId;
        } else {
          resolvedModelId = this.turnModelId || this.currentModelId || this.config.defaultModelId;
        }

        if (this.config.debug) {
          console.log(`[Orchestrator] Spawning sub-agent: ${agentDef.name} with model ${resolvedModelId}${envOverrides ? ` (env: ${Object.keys(envOverrides).join(',')})` : ''}`);
        }

        // Set up progress streaming
        const eventEmitter = processManager.getEventEmitter();
        const progressListeners = this.setupSubAgentProgressListeners(eventEmitter, agentDef.name);

        try {
          // R133 HB-SUBAGENT-TIMEOUT: see the handleToolCalls site — residual-derived limit, mirrored into the child's turn deadline.
          const { timeoutMs, source: timeoutSource } = this.resolveSubAgentTimeoutFor(toolUse.input, toolUse.name);
          if (this.config.debug) console.log(`[SubAgent] timeout ${timeoutMs}ms (${timeoutSource})`);
          // R147 HB-HERDR-DELEGATES: runtime = herdr pane or forked IPC child (lever / Task `runtime`).
          const subAgentResult = await this.dispatchSubAgent(processManager, toolUse.input, agentDef, taskPrompt, {
            modelOverride: resolvedModelId,
            timeoutMs,
            maxTurns: 50,
            envOverrides: { ...(timeoutSource === 'deadline' || timeoutSource === 'requested' ? { CORTEX_TURN_DEADLINE_MS: String(timeoutMs) } : {}), ...(envOverrides ?? {}) },
            toolUseId: toolUse.id,
          });
                  this.sessionUsage = addSubagentUsage(this.sessionUsage, (subAgentResult as { usage?: SessionUsage }).usage); // 2026-10-01: sub-agent spend in the ledger

          progressListeners.cleanup();

          const formattedResult = this.formatSubAgentResultForLLM(subAgentResult);
          const rawContent = typeof formattedResult === 'string' ? formattedResult : JSON.stringify(formattedResult);
          const processedResult = this.processToolResult(toolUse.name, rawContent);

          return {
            tool_use_id: toolUse.id,
            tool_name: toolUse.name,
            content: processedResult.content,
            is_error: subAgentResult.status !== 'completed',
            metadata: {
              ...result.metadata,
              subAgentResult: {
                agentId: subAgentResult.agentId,
                agentName: subAgentResult.agentName,
                status: subAgentResult.status,
                durationMs: subAgentResult.durationMs,
                turnCount: subAgentResult.turnCount,
                filesModified: subAgentResult.filesModified,
                runtime: subAgentResult.runtime ?? 'process',
                paneId: subAgentResult.paneId,
              },
              executionMode: subAgentResult.runtime === 'herdr' ? 'herdr_pane' : 'child_process',
            },
          };
        } catch (subAgentError: any) {
          progressListeners.cleanup();
          return {
            tool_use_id: toolUse.id,
            tool_name: toolUse.name,
            content: `Sub-agent process execution failed: ${subAgentError.message}`,
            is_error: true,
            metadata: { ...result.metadata, subAgentError: subAgentError.message },
          };
        }
      }

      // Standard tool result
      const rawContent = typeof result.llmContent === 'string' ? result.llmContent : JSON.stringify(result.llmContent);
      const processedResult = this.processToolResult(toolUse.name, rawContent);

      return {
        tool_use_id: toolUse.id,
        tool_name: toolUse.name,
        content: processedResult.content,
        is_error: processedResult.isError || !result.success,
        metadata: result.metadata
      };

    } catch (error: any) {
      const errorType = error.name || 'Error';
      const errorMsg = error.message || 'Unknown error';

      if (this.config.debug) {
        console.error(`[Orchestrator] Tool execution failed for ${toolUse.name}: ${errorMsg}`);
      }

      return {
        tool_use_id: toolUse.id,
        tool_name: toolUse.name,
        content: `Tool execution failed: ${errorMsg}\nError type: ${errorType}`,
        is_error: true
      };
    }
  }

  /**
   * Determine if an error is retryable
   *
   * Phase 2.5 Day 3: Error classification for retry logic
   *
   * @param error The error to check
   * @returns true if the error is transient and should be retried
   */
  private isRetryableError(error: any): boolean {
    const errorMessage = error.message?.toLowerCase() || '';
    const errorName = error.name?.toLowerCase() || '';

    // Network/connection errors - retryable
    const networkErrors = [
      'econnreset',
      'econnrefused',
      'etimedout',
      'enetunreach',
      'ehostunreach',
      'socket hang up',
      'network error',
      'fetch failed'
    ];

    if (networkErrors.some(pattern => errorMessage.includes(pattern) || errorName.includes(pattern))) {
      return true;
    }

    // HTTP status codes that are retryable
    const statusCode = error.status || error.statusCode;
    const retryableStatusCodes = [408, 429, 500, 502, 503, 504];

    if (statusCode && retryableStatusCodes.includes(statusCode)) {
      return true;
    }

    // Temporary file system errors - retryable
    if (errorMessage.includes('ebusy') || errorMessage.includes('eagain')) {
      return true;
    }

    // Abort errors - NOT retryable (user/timeout initiated)
    if (errorName === 'aborterror' || errorMessage.includes('abort')) {
      return false;
    }

    // Permission/validation errors - NOT retryable
    const nonRetryablePatterns = [
      'permission denied',
      'eacces',
      'enoent', // File not found
      'invalid',
      'validation failed',
      'unauthorized',
      'forbidden'
    ];

    if (nonRetryablePatterns.some(pattern => errorMessage.includes(pattern) || errorName.includes(pattern))) {
      return false;
    }

    // Default: don't retry unknown errors
    return false;
  }

  // ============================================
  // PRIVATE METHODS - UTILITIES
  // ============================================

  /**
   * Convert MCP tools to CanonicalTool format
   *
   * Phase 2.5 Day 4: MCP tool integration
   *
   * @returns Array of CanonicalTools from MCP servers
   */
  /** The MCP tools sent with a request: every server's (MCP_AUTO_INJECT) or only the PINNED servers' (nexus-desktop when the desktop
   *  surface is on; nexus-browser after Browse mode:"direct"). */
  private getInjectedMcpTools(): any[] {
    if (this.mcpAutoInject) return this.getMcpToolsAsCanonical();
    if (!this.directPinnedServers.size) return [];
    return this.getMcpToolsAsCanonical().filter((t) => this.directPinnedServers.has((t.metadata as { serverName?: string } | undefined)?.serverName ?? ''));
  }

  private getMcpToolsAsCanonical(): any[] {
    if (!this.mcpManager) {
      return [];
    }

    const mcpTools = this.mcpManager.getAllTools();

    // Surface every MCP tool with a `<serverName>__<rawName>` prefix so the
    // model gets an unambiguous, server-qualified handle. Without prefixing,
    // bare names like `browse` collide with the model's PascalCase native
    // tool conventions and tools across servers can shadow each other.
    // R266: a server named in CORTEX_MCP_AUTOCONNECT was asked for explicitly (the Browse delegate's
    // envOverrides) — its tools are ESSENTIAL so the deferred filter cannot strip them; other MCP tools
    // keep no tier (deferred as before).
    const pinnedServers = new Set([...(process.env.CORTEX_MCP_AUTOCONNECT ?? '').split(',').map((x) => x.trim()).filter(Boolean), ...this.directPinnedServers]);
    return mcpTools.map(tool => ({
      name: prefixMcpToolName(tool.serverName, tool.name),
      description: tool.description || `MCP tool from ${tool.serverName}`,
      schema: normalizeMcpSchema(tool.inputSchema || { type: 'object', properties: {} }),   // tuple items → providers reject (mcpSchemaCompat.ts)
      // Only a server's ESSENTIAL set is pinned (2026-11-02): pinning all 50 nexus-browser tools sent ~49k chars of schemas on EVERY
      // delegate request; the rest stay deferred and discoverable via SearchTools (the canonical progressive-discovery form the MCP
      // server itself uses). Servers without a curated set keep the old all-pinned behaviour.
      ...(pinnedServers.has(tool.serverName) && isEssentialMcpTool(tool.serverName, tool.name) ? { discoveryTier: 'essential' as const } : {}),
      metadata: {
        source: 'mcp',
        serverName: tool.serverName,
        rawToolName: tool.name,
        mcpTool: true,
      },
    }));
  }

  /**
   * Get MCP management tools as CanonicalTools
   *
   * Phase 2.6: MCP Model Management Tools
   *
   * These tools allow models to discover, enable, configure, and manage MCP servers autonomously.
   *
   * @returns Array of MCP management tools
   */
  private getMcpManagementTools(): any[] {
    // Only provide management tools if MCP is enabled
    if (!this.mcpConfigManager || !this.getMcpServerRegistry()) {
      return [];
    }

    return [
      ListAvailableMcpServers.toCanonicalTool(),
      SearchMcpServers.toCanonicalTool(),
      GetMcpConfig.toCanonicalTool(),
      EnableMcpServer.toCanonicalTool(),
      DisableMcpServer.toCanonicalTool(),
      ReconnectMcpServer.toCanonicalTool(),
      ConfigureMcpServer.toCanonicalTool(),
      InitMcpConfig.getToolDefinition()
    ] as any[];
  }

  /**
   * Get context management tools
   *
   * These tools allow models to generate and manage project context (CORTEX.md).
   *
   * @returns Array of context management tools
   */
  private getContextManagementTools(): any[] {
    const def = InitCortexContext.getToolDefinition();
    // Promote the init tool from deferred to 'essential' ONLY when this project has no
    // CORTEX.md yet — so an uninitialized project can discover/run it (the model never
    // thinks to SearchTools for a deferred setup tool), but it drops back to deferred
    // (lean context) once CORTEX.md exists and there's nothing to initialize.
    try {
      const projectPath = this.config.projectPath || process.cwd();
      const hasCortexMd = existsSync(pathJoin(projectPath, '.cortex', 'CORTEX.md'))
        || (resolveWorkspaceClean() && existsSync(pathJoin(cortexProjectDir(projectPath), 'CORTEX.md')));
      if (!hasCortexMd) {
        def.discoveryTier = 'essential';
      }
    } catch { /* on any fs error, leave the tool at its default (deferred) tier */ }
    return [def] as any[];
  }

  // ============================================
  // SUB-AGENT METHODS
  // ============================================

  /**
   * Get or create SubAgentProcessManager instance
   *
   * Lazy initialization pattern - only creates manager when first Task tool is executed.
   * This avoids overhead for sessions that don't use sub-agents.
   *
   * Sub-agents run as independent child processes:
   * - True parallelism (multiple agents can run simultaneously)
   * - Independent context windows (don't consume parent's context)
   * - Process isolation (crashes don't affect parent)
   *
   * @returns SubAgentProcessManager instance
   */
  /**
   * Inject team briefing into parallel Task tool calls.
   *
   * When multiple Task tools are dispatched in parallel, each agent benefits from
   * knowing about its teammates. This method enriches each Task tool's prompt with
   * a briefing section listing all parallel assignments.
   *
   * @param taskTools Array of Task tool_use blocks being dispatched in parallel
   * @returns The same array with enriched prompts
   */
  private injectTeamBriefing(
    taskTools: Array<{ id: string; name: string; input: any }>
  ): Array<{ id: string; name: string; input: any }> {
    if (taskTools.length <= 1) return taskTools;

    // Build teammate summary
    const assignments = taskTools.map(t => ({
      agentType: t.input?.subagent_type || 'general',
      description: t.input?.description || 'unknown task',
    }));

    return taskTools.map((toolUse, idx) => {
      const teammates = assignments
        .filter((_, i) => i !== idx)
        .map(a => `- ${a.agentType}: ${a.description}`)
        .join('\n');

      const briefing = `\n\n **Team Briefing**\nYou are part of a ${taskTools.length}-agent team working in parallel.\n\nTeammates:\n${teammates}\n\nThe orchestrator will forward relevant findings from teammates.\nFocus on YOUR assignment. Do not duplicate others' work.\n\n---\n\n`;

      return {
        ...toolUse,
        input: {
          ...toolUse.input,
          prompt: briefing + (toolUse.input?.prompt || ''),
        },
      };
    });
  }

  private getOrCreateSubAgentProcessManager(): SubAgentProcessManager {
    if (!this.subAgentProcessManager) {
      // Pass the parent's approval handler so sub-agent permission requests
      // are forwarded to the user with full tool details visible
      const approvalHandler = this.getApprovalHandler();

      this.subAgentProcessManager = createSubAgentProcessManager(
        this.config.projectPath,
        this.currentSessionId,
        this.currentModelId,
        {
          maxConcurrentAgents: 5,
          debug: this.config.debug,
          approvalHandler, // Forward sub-agent permissions to user
        }
      );

      if (this.config.debug) {
        console.log(`[Orchestrator SubAgent] Created SubAgentProcessManager for session ${this.currentSessionId}`);
        console.log(`[Orchestrator SubAgent] Sub-agents will run as independent child processes`);
        console.log(`[Orchestrator SubAgent] Sub-agent permissions will be forwarded to parent approval handler`);
      }
    }

    return this.subAgentProcessManager;
  }

  /**
   * Set up real-time progress listeners for sub-agent events
   *
   * Subscribes to events from the SubAgentProcessManager and either:
   * - Calls the onSubAgentEvent callback (for UI integration like NeonCortex)
   * - Falls back to console.log (for FuzzyCortex/chalk CLI)
   *
   * @param eventEmitter SubAgent event emitter
   * @param agentName Name of the agent for display
   * @returns Object with cleanup function to remove listeners
   */
  private setupSubAgentProgressListeners(
    eventEmitter: ISubAgentEventEmitter,
    agentName: string
  ): { cleanup: () => void } {
    const prefix = ` [Agent: ${agentName}]`;
    // NOTE: Read callback dynamically each time (not captured once) so that
    // callbacks set after listener setup still work
    const getCallback = () => this.config.onSubAgentEvent;

    // Emit event via callback or console.log
    // 2026-09-16 (tb4-flash-v3 vllm-deepseek-streaming, 500+ ticker lines): the child heartbeats `progress` once a
    // SECOND; the console fallback used to print every beat. Print a beat only when the turn number changes or
    // 30 s have passed since the last printed one (the callback path is untouched — UIs want every beat).
    const progressLog = { turn: -1, at: 0 };
    const emitEvent = (event: SubAgentEvent) => {
      const callback = getCallback();
      if (callback) {
        callback(event);
      } else {
        // Fallback to console.log for CLI
        switch (event.type) {
          case 'started':
            console.log(`\n${prefix} Started (model: ${event.data.model})`);
            break;
          case 'progress': {
            const turn = event.data.turnNumber ?? -1;
            const now = Date.now();
            if (turn !== progressLog.turn || now - progressLog.at >= 30_000) {
              progressLog.turn = turn; progressLog.at = now;
              console.log(`${prefix} Turn ${event.data.turnNumber} (${(event.data.elapsedMs! / 1000).toFixed(1)}s, ${event.data.totalTokens} tokens)`);
            }
            break;
          }
          case 'tool_call':
            console.log(`${prefix} Using: ${event.data.toolName}${event.data.toolSummary || ''}`);
            break;
          case 'text':
            if (event.data.isFinal && event.data.text) {
              const truncated = event.data.text.length > 200
                ? event.data.text.slice(0, 200) + '...'
                : event.data.text;
              console.log(`${prefix} Response: ${truncated}`);
            }
            break;
          case 'error':
            console.log(`${prefix} Error: ${event.data.error}`);
            break;
        }
      }
    };

    // Handler for agent starting
    const onStarted = (payload: { agentId: string; agentName: string; model: string }) => {
      if (!payload.agentId.startsWith(agentName + '-')) return;
      emitEvent({
        type: 'started',
        agentId: payload.agentId,
        agentName: payload.agentName,
        data: { model: payload.model },
      });
    };

    // Handler for progress updates
    const onProgress = (payload: { agentId: string; turnNumber: number; totalTokens: number; elapsedMs: number }) => {
      if (!payload.agentId.startsWith(agentName + '-')) return;
      emitEvent({
        type: 'progress',
        agentId: payload.agentId,
        agentName,
        data: {
          turnNumber: payload.turnNumber,
          totalTokens: payload.totalTokens,
          elapsedMs: payload.elapsedMs,
        },
      });
    };

    // Handler for tool calls - shows what the agent is doing
    const onToolCall = (payload: { agentId: string; toolName: string; toolId: string; toolInput: Record<string, unknown> }) => {
      if (!payload.agentId.startsWith(agentName + '-')) return;
      const toolSummary = this.summarizeToolInput(payload.toolName, payload.toolInput);
      emitEvent({
        type: 'tool_call',
        agentId: payload.agentId,
        agentName,
        data: {
          toolName: payload.toolName,
          toolSummary,
        },
      });
    };

    // Handler for text output from agent
    const onText = (payload: { agentId: string; text: string; isFinal: boolean }) => {
      if (!payload.agentId.startsWith(agentName + '-')) return;
      emitEvent({
        type: 'text',
        agentId: payload.agentId,
        agentName,
        data: {
          text: payload.text,
          isFinal: payload.isFinal,
        },
      });
    };

    // Handler for errors
    const onError = (payload: { agentId: string; agentName: string; error: Error }) => {
      if (!payload.agentId.startsWith(agentName + '-')) return;
      emitEvent({
        type: 'error',
        agentId: payload.agentId,
        agentName: payload.agentName,
        data: { error: payload.error.message },
      });
    };

    // Handler for completion
    const onCompleted = (payload: { agentId: string; result: SubAgentResult }) => {
      if (!payload.agentId.startsWith(agentName + '-')) return;
      emitEvent({
        type: 'completed',
        agentId: payload.agentId,
        agentName: payload.result.agentName,
        data: {
          status: payload.result.status,
          elapsedMs: payload.result.durationMs,
          turnNumber: payload.result.turnCount,
          totalTokens: payload.result.cost.inputTokens + payload.result.cost.outputTokens,
        },
      });
    };

    // Subscribe to events
    eventEmitter.on('agent:started', onStarted);
    eventEmitter.on('agent:progress', onProgress);
    eventEmitter.on('agent:tool_call', onToolCall);
    eventEmitter.on('agent:text', onText);
    eventEmitter.on('agent:error', onError);
    eventEmitter.on('agent:completed', onCompleted);

    // Return cleanup function
    return {
      cleanup: () => {
        eventEmitter.off('agent:started', onStarted);
        eventEmitter.off('agent:progress', onProgress);
        eventEmitter.off('agent:tool_call', onToolCall);
        eventEmitter.off('agent:text', onText);
        eventEmitter.off('agent:error', onError);
        eventEmitter.off('agent:completed', onCompleted);
      }
    };
  }

  /**
   * Summarize tool input for display (keep it short)
   */
  private summarizeToolInput(toolName: string, input: Record<string, unknown>): string {
    if (!input || Object.keys(input).length === 0) {
      return '';
    }

    // For common tools, show the most relevant field
    switch (toolName.toLowerCase()) {
      case 'read':
        return input.file_path ? ` → ${input.file_path}` : '';
      case 'write':
      case 'edit':
        return input.file_path ? ` → ${input.file_path}` : '';
      case 'bash':
        const cmd = input.command as string;
        return cmd ? ` → ${cmd.slice(0, 50)}${cmd.length > 50 ? '...' : ''}` : '';
      case 'grep':
        return input.pattern ? ` → "${input.pattern}"` : '';
      case 'glob':
        return input.pattern ? ` → ${input.pattern}` : '';
      case 'webfetch':
        return input.url ? ` → ${input.url}` : '';
      default:
        // For other tools, show first key-value
        const firstKey = Object.keys(input)[0];
        if (firstKey) {
          const val = String(input[firstKey]).slice(0, 30);
          return ` → ${firstKey}: ${val}${String(input[firstKey]).length > 30 ? '...' : ''}`;
        }
        return '';
    }
  }

  /**
   * Format SubAgentResult for LLM consumption
   *
   * Fire-and-forget: generate a session title from the first user message
   * and persist it in the session .meta.json.
   */
  private async generateAndSaveSessionTitle(firstUserMessage: string): Promise<void> {
    try {
      const title = await this.helperMiddleware.generateSessionTitle(firstUserMessage);
      if (title && !this.pendingWrites.closed) {   // F225: a title that arrives after cleanup() is not written
        await this.historyStore.saveMetadata(this.currentSessionId, { title });
        if (this.config.debug) {
          console.log(`[Orchestrator] Session title generated: "${title}"`);
        }
      }
    } catch (err: unknown) {
      if (this.config.debug) {
        console.warn('[Orchestrator] Session title generation failed:', (err as Error)?.message);
      }
    }
  }

  /**
   * Converts the structured SubAgentResult into a format suitable for the tool result.
   *
   * @param result SubAgentResult from completed sub-agent
   * @returns Formatted string for LLM
   */
  /** R133: ms left in the active turn's wall-clock budget (0 when no deadline is set). */
  private remainingTurnMs(): number {
    if (!(this.turnDeadlineMsActive > 0) || !(this.turnLoopStartMs > 0)) return 0;
    return Math.max(0, this.turnDeadlineMsActive - (Date.now() - this.turnLoopStartMs));
  }

  /** R133: the sub-agent timeout for one Task/Browse tool input (`timeout_ms` request → residual deadline → env → 5 min). */
  private resolveSubAgentTimeoutFor(input: unknown, toolName?: string): { timeoutMs: number; source: string } {
    let requested = Number((input as { timeout_ms?: unknown } | undefined)?.timeout_ms);
    // Browse delegates get their own default (2026-11-03): 4 of 8 cars.com/CarMax delegates hit the generic 5-min limit mid-task
    // (~1.1M input tokens each, nothing usable returned); the ones that finished took 3–4 min. A parent deadline still caps it.
    if (!(Number.isFinite(requested) && requested > 0) && toolName === 'Browse') requested = browseDelegateTimeoutMs(process.env);
    return resolveSubAgentTimeoutMs({ requestedMs: Number.isFinite(requested) && requested > 0 ? requested : undefined, remainingMs: this.remainingTurnMs() });
  }

  /** R133: per-block lookup for resolveOuterToolDeadlineMs — a sub-agent-spawning block contributes its resolved timeout. */
  private subAgentBlockTimeoutMs = (block: { name?: string; input?: unknown }): number | undefined =>
    block?.name === 'Task' || block?.name === 'Browse' ? this.resolveSubAgentTimeoutFor(block.input, block.name).timeoutMs : undefined;

  /**
   * R147 HB-HERDR-DELEGATES: herdr delegates are possible only inside a herdr pane (HERDR_ENV=1 +
   * HERDR_PANE_ID + binary) with the herdr terminal backend resolving (socket reachable). Probed once.
   */
  private probeHerdrDelegateAvailable(): Promise<boolean> {
    if (!this.herdrDelegateAvailable) {
      this.herdrDelegateAvailable = (async () => {
        if (!resolveHerdrReporting({ ...process.env, CORTEX_HERDR_REPORTING: '' }).enabled) return false;
        const executors = await import('@nexus-cortex/executors');
        const backend = await executors.resolveTerminalBackend();
        return backend.kind === 'herdr';
      })().catch(() => false);
    }
    return this.herdrDelegateAvailable;
  }

  /** R147: lever CORTEX_SUBAGENT_RUNTIME + Task `runtime` input + availability + the parent's approval mode. */
  private async resolveSubAgentRuntimeFor(input: unknown): Promise<{ runtime: SubAgentRuntime; reason: string }> {
    const lever = readSubAgentRuntimeLever();
    const requested = (input as { runtime?: unknown } | undefined)?.runtime;
    const mayUseHerdr = requested === 'herdr' || (requested !== 'process' && lever !== 'process');
    const herdrAvailable = mayUseHerdr ? await this.probeHerdrDelegateAvailable() : false;
    return resolveSubAgentRuntime({
      lever,
      requested,
      herdrAvailable,
      parentAutoApprove: this.approvalMode?.autoApproveActions === true,
    });
  }

  /** R147: run the sub-agent in a herdr pane (HerdrSubAgentRunner) or as the forked IPC child (unchanged path). */
  private async dispatchSubAgent(
    processManager: SubAgentProcessManager,
    input: unknown,
    agentDef: AgentDefinition,
    taskPrompt: string,
    options: { modelOverride: string; timeoutMs: number; maxTurns: number; envOverrides: Record<string, string>; toolUseId: string },
  ): Promise<SubAgentResult> {
    // EndTurn review inside sub-agents (2026-11-03, multi-site browser pass): the resolver judge took 90 of 296 task-minutes INSIDE browse
    // delegates (67–133 s per review, holds, 5 timeouts at the 10-min cap) while the parent reviews the delegate's result anyway.
    options = { ...options, envOverrides: { ...subAgentEndTurnEnv(), ...options.envOverrides } };
    const { runtime, reason } = await this.resolveSubAgentRuntimeFor(input);
    if (this.config.debug) console.log(`[SubAgent] runtime ${runtime} (${reason})`);
    // The browse agent always sees the USER's request, not only the parent's paraphrase (2026-11-03, Sonnet CarMax): a follow-up Browse
    // call ("open the URL in a fresh browser and report") dropped "near Kentwood", so that delegate kept no scope and the final answer
    // hedged between 20 (25 mi) and the nationwide 14,332. The parent's task still says WHAT to do; the request says what must hold.
    if (agentDef.name === 'browse-agent') taskPrompt = withUserRequest(taskPrompt, this.lastRealUserText());
    // R266b: the delegate inherits the parent's approval mode — auto-approving parents (headless, one-shot, TUI yolo)
    // must not leave a child blocked on an approval the operator never sees; interactive parents keep the IPC forward.
    const permissionMode: 'auto' | 'interactive' = this.approvalMode?.autoApproveActions === true ? 'auto' : 'interactive';
    if (runtime !== 'herdr') return processManager.spawnAgent(agentDef, taskPrompt, { ...options, permissionMode });

    const name = sanitizeHerdrAgentName(`${agentDef.name}-${randomBytes(2).toString('hex')}`);
    const result = await runDelegateInHerdr({
      agentDef,
      taskPrompt,
      name,
      cwd: this.config.projectPath,
      envOverrides: options.envOverrides,
      timeoutMs: options.timeoutMs,
      maxTurns: options.maxTurns,
      modelOverride: options.modelOverride,
      debug: this.config.debug,
    });
    if (options.toolUseId) processManager.persistExternalResult(options.toolUseId, result);
    const store = this.getDecisionStore();
    if (store) void store.recordEvent({
      sessionId: this.currentSessionId ?? 'unknown',
      kind: 'delegate_pane',
      toolName: 'Task',
      detail: {
        paneId: result.paneId,
        agentName: agentDef.name,
        delegateName: name,
        status: result.status,
        durationMs: result.durationMs,
        toolUseId: options.toolUseId,
        turn: this.turnNumber,
      },
    }).catch(() => {});
    return result;
  }

  private formatSubAgentResultForLLM(result: SubAgentResult): string {
    const lines: string[] = [];
    if (result.agentName === 'browse-agent' && result.status === 'completed') {
      this.browseCompletedThisTurn = true;
      this.lastBrowseReport = { task: this.lastBrowseTask, report: String(result.fullResponse || result.summary || '') }; // CORTEX_BROWSE_CARRY
    }

    // Header
    lines.push(`# Sub-Agent Result: ${result.agentName}`);
    lines.push('');

    // Status
    const statusEmoji = result.status === 'completed' ? '[OK]' :
                        result.status === 'interrupted' ? '⚠' :
                        result.status === 'timeout' ? '⏱' : '[ERROR]';
    lines.push(`**Status**: ${statusEmoji} ${result.status.toUpperCase()}`);
    lines.push(`**Model**: ${result.model}`);
    lines.push(`**Duration**: ${(result.durationMs / 1000).toFixed(1)}s`);
    lines.push(`**Turns**: ${result.turnCount}`);
    if (result.paneId) lines.push(`**Pane**: ${result.paneId} (herdr; \`herdr agent attach ${result.paneId} --takeover\` to inspect)`);
    lines.push('');

    // Summary
    lines.push('## Summary');
    lines.push('');
    lines.push(result.summary);
    lines.push('');

    // Files modified (if any)
    if (result.filesModified.length > 0) {
      lines.push('## Files Modified');
      lines.push('');
      result.filesModified.forEach(f => lines.push(`- ${f}`));
      lines.push('');
    }

    // Files read (if any)
    if (result.filesRead.length > 0) {
      lines.push('## Files Read');
      lines.push('');
      result.filesRead.forEach(f => lines.push(`- ${f}`));
      lines.push('');
    }

    // Tools used
    if (result.toolsUsed.length > 0) {
      lines.push('## Tools Used');
      lines.push('');
      result.toolsUsed.forEach(t => {
        const errStr = t.errors > 0 ? ` (${t.errors} errors)` : '';
        lines.push(`- **${t.name}**: ${t.callCount} calls, ${(t.totalDuration / 1000).toFixed(1)}s${errStr}`);
      });
      lines.push('');
    }

    // Cost
    lines.push('## Token Usage');
    lines.push('');
    lines.push(`- Input: ${result.cost.inputTokens.toLocaleString()}`);
    lines.push(`- Output: ${result.cost.outputTokens.toLocaleString()}`);
    if (result.cost.cacheHits > 0) {
      lines.push(`- Cache-read tokens: ${result.cost.cacheHits.toLocaleString()}`);
    }
    lines.push(`- Estimated Cost: $${result.cost.estimatedCost.toFixed(4)}`);
    lines.push('');

    // Error details (if failed)
    if (result.error) {
      lines.push('## Error');
      lines.push('');
      lines.push(`**Type**: ${result.error.type}`);
      lines.push(`**Message**: ${result.error.message}`);
      lines.push('');
    }

    // Full response (truncated if very long)
    if (result.fullResponse) {
      lines.push('## Full Response');
      lines.push('');
      // Keep the END (2026-11-02): fullResponse is the sub-agent's text across ALL its turns — narration first, the answer last. Keeping the
      // first 5000 chars dropped the answer itself (fuzzycortex: "the browser sub-agent's report was cut off partway"). Drop early narration.
      const maxLen = 8000;
      if (result.fullResponse.length > maxLen) {
        lines.push(`... (${result.fullResponse.length - maxLen} chars of earlier narration omitted — the sub-agent's final answer follows)`);
        lines.push('');
        lines.push(result.fullResponse.slice(-maxLen));
      } else {
        lines.push(result.fullResponse);
      }
    }

    return lines.join('\n');
  }

  /**
   * Check if a tool is an MCP tool by name
   *
   * Phase 2.5 Day 4: MCP tool detection
   *
   * @param toolName Name of the tool
   * @returns ServerName if it's an MCP tool, undefined otherwise
   */
  private getMcpServerForTool(toolName: string): string | undefined {
    if (!this.mcpManager) {
      return undefined;
    }

    // Round 15 (cortex parallel-bench finding): fetch the tool list ONCE.
    // Previously this method called mcpManager.getAllTools() twice — once
    // for the prefixed-name path and once for the back-compat scan — and
    // fires per MCP-routed tool call.
    const mcpTools = this.mcpManager.getAllTools();

    // Preferred form: `<serverName>__<rawName>`. Validate that the parsed
    // server is actually connected before accepting it as MCP-routed.
    const parsed = parseMcpToolName(toolName);
    if (parsed) {
      const exists = mcpTools.some(
        (t) => t.serverName === parsed.serverName && t.name === parsed.toolName,
      );
      if (exists) return parsed.serverName;
    }

    // Back-compat: also accept the raw, unprefixed name when only one server
    // exposes a tool by that name. This lets older callers and stragglers
    // continue working but logs a warning so they get migrated.
    const matches = mcpTools.filter((t) => t.name === toolName);
    if (matches.length === 1) {
      return matches[0]!.serverName;
    }
    return undefined;
  }

  /**
   * Resolve the raw (un-prefixed) tool name for an MCP tool reference. The
   * input may be either `<serverName>__<rawName>` (preferred) or the raw
   * name (back-compat). Returns the raw name suitable for `mcpManager.callTool`.
   */
  private getRawMcpToolName(toolName: string): string {
    const parsed = parseMcpToolName(toolName);
    return parsed ? parsed.toolName : toolName;
  }

  // ============================================
  // TRAINING PIPELINE — LOOKUP-BEFORE-ACTION
  // ============================================
  // Lookup-before-action decision priors.
  // SpacetimeDB → local JSONL backend for the standalone OSS harness.
  //
  // Reactive design: AFTER each tool execution, look up priors for the
  // same (toolName, inputHash). If failures exist in the corpus, prepend a
  // <system-reminder> to the tool_result content so the model sees the
  // prior context when deciding the next step. Record the current outcome
  // AFTER the lookup so it doesn't pollute its own priors.
  //
  // Gated by env vars CORTEX_RECORD_DECISIONS / CORTEX_LOOKUP_PRIOR_DECISIONS
  // (both default true). Rotation cap tunable via CORTEX_DECISIONS_MAX_BYTES
  // (positive int bytes; default 2 MB — resolved in the DecisionStore ctor).
  // ============================================

  private decisionStore: DecisionStore | undefined;
  /** F225: the file writes this instance started and did not await; `cleanup()` waits for them, at most `cleanupDrainMs`. */
  private readonly pendingWrites = new PendingWrites();
  private readonly cleanupDrainMs: number = CLEANUP_DRAIN_MS;
  private routerMatrix: ModelRouterMatrix | undefined;

  private getRouterMatrix(): ModelRouterMatrix {
    if (!this.routerMatrix) {
      const root = this.config.projectPath || process.cwd();
      this.routerMatrix = new ModelRouterMatrix(root);
    }
    return this.routerMatrix;
  }

  /** Item 7 (image-path bridge): consume ReadImage payloads from this batch.
   *  SCRUBS the base64 payload out of tool_result metadata BEFORE the result
   *  is persisted (no double-stored image; the image rides the injected user
   *  message instead). When the active model is not vision-capable (a
   *  hallucinated/PTC call that slipped the surface gate), the result is
   *  rewritten into an actionable error — a text-only model must never have
   *  an image dangled at it. */
  /** Vision hand-off queue (filled by collectPendingImages for text-only primaries). */
  private pendingVisionHandoffs: Array<{ tr: any; payload: any; prompt?: string; filePath?: string }> = [];

  /** Resolve queued ReadImage hand-offs through the helper middleware: the vision helper's TEXT
   *  replaces the tool_result content. Failures degrade to the pre-hand-off guidance (bash OCR). */
  /** Per-turn ReadImage→vision-helper hand-off count (VISION_HANDOFF_MAX); reset at the start of each turn. */
  private visionHandoffsThisTurn = 0;
  /** Per-session bash slice-read counts per file (CORTEX_SLICE_NUDGE). */
  private sliceReads = new Map<string, number>();
  /** HB-CHUNKED-READS (R128): last parsed chunk (line range) per file — a disjoint increasing
   *  progression over one file is NOT a re-read for the slice nudge/block (sliceReadStep). */
  private lastSliceChunk = new Map<string, ChunkRead>();
  /** Per-session coercive-block counts per file (CORTEX_SLICE_BLOCK — HB-SLICE-BLOCK). */
  private sliceBlockCounts = new Map<string, number>();

  /** Dependencies the shared EndTurn gates need from the orchestrator (endTurnGates.ts). */
  private gateDeps() {
    return {
      userTaskText: this.lastRealUserText(),
      env: process.env,
      debug: this.config.debug,
      // Gate diagnostics ("Stage4: EndTurn rejected …"): kept in server/headless logs (transcript analysers count them), but in a
      // TERMINAL session they printed into the middle of the TUI's thinking (operator 11-14 "it isnt cohesive") → debug only there.
      log: (m: string) => { if (!process.stdout.isTTY || this.config.debug || process.env.DEBUG === 'true') console.warn(m); },
      recordEvent: (kind: string, detail: Record<string, unknown>, toolName?: string) => {
        const store = this.getDecisionStore();
        if (!store) return;
        void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind, toolName, detail } as any).catch(() => {});
      },
      effortTail: { remaining: () => this.effortPulseRemaining, arm: (turns: number) => { this.effortPulseRemaining = turns; } },
    };
  }

  /**
   * CORTEX_ANNOUNCE_STOP_GUARD (announceStopGuard.ts): the turn is about to end on a final message with no tool call. When that message
   * closes by promising the agent's OWN future work and names no blocker, return the one correction to append (the same append-only
   * user-message mechanism as the surrender / EndTurn nudges: no earlier message is edited, so provider prompt caching is untouched) and
   * mark `state.fired` (once per turn; a second announcement is let through and only logged). null = let the turn end. Dark when the lever
   * is off, in a sub-agent (its final message is a report to its parent) and in a user-halted turn.
   */
  private announceStopCheck(content: unknown, ev: TurnEvidence, state: { fired: boolean }, streaming: boolean): string | null {
    if (this.closedTools) return null;
    if (!resolveAnnounceStopGuard() || ev.userHalted || refusalOwnsFinish(ev)) return null;
    const text = Array.isArray(content)
      ? (content as any[]).filter((b: any) => b?.type === 'text').map((b: any) => b.text || '').join('\n')
      : String(content ?? '');
    // CORTEX_NOOP_FINISH: "nothing actionable, ending the turn" is a finished turn, never an announcement (a closing "I'll check again" included).
    if (isNoOpFinish({ text, ...noOpEvidence(ev), subAgent: agentDepth() > 0 })) return null;
    const d = decideAnnounceStop({ text, toolsRan: ev.usedTools, subAgent: agentDepth() > 0, alreadyFiredThisTurn: state.fired });
    if (d.action === 'none' && !d.phrase) return null; // nothing announced: no record (the common case)
    const fired = d.action === 'fire';
    const detail = {
      fired, letThrough: d.action === 'let-through', phrase: d.phrase, blockerStated: d.blockerStated,
      turnId: `${this.currentSessionId ?? 'unknown'}:${this.turnNumber}`, turnNumber: this.turnNumber, toolsRan: ev.usedTools, streaming,
    };
    this.gateDeps().recordEvent('announce_stop_guard', detail);
    logTurnCheck(`[Orchestrator] announce_stop_guard fired=${fired} letThrough=${detail.letThrough} blockerStated=${d.blockerStated} turn=${detail.turnId} phrase=«${d.phrase.slice(0, 80)}»`, 'warn', this.config.debug);
    if (!fired) return null;
    state.fired = true;
    return d.reminder;
  }

  /** Append a <system-reminder> user message at the tail of the history (append-only: nothing earlier is edited) and persist it. */
  private async pushTailReminder(text: string, effectiveModel: ModelConfig): Promise<void> {
    const msg: Message = {
      uuid: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
      timeline: { sessionId: this.currentSessionId, conversationId: this.currentConversationId, turnNumber: this.turnNumber + 1 },
      model: { id: effectiveModel.id, provider: effectiveModel.provider, apiPattern: effectiveModel.api.pattern },
    } as any;
    this.messageHistory.push(msg);
    await this.historyStore.appendMessage(this.currentSessionId, msg);
  }

  /** Test-only fault injection: CORTEX_TEST_POST_EXEC_THROW=once throws exactly once right after a tool
   *  batch executed, to prove the loop never re-runs an executed batch (def-7f510b5635). Inert otherwise. */
  private testPostExecThrow(): void {
    if (process.env.CORTEX_TEST_POST_EXEC_THROW === 'once') {
      process.env.CORTEX_TEST_POST_EXEC_THROW = 'fired';
      throw new Error('CORTEX_TEST_POST_EXEC_THROW: synthetic post-execution fault');
    }
  }

  /** CORTEX_SLICE_NUDGE: after the 3rd bash slice-read of the same file, append a one-line Read reminder. */
  private applySliceNudge(toolUse: { name: string; input: any }, result: { content: any; is_error?: boolean }): void {
    if (toolUse.name !== 'Bash' || result.is_error || !resolveSliceNudge(process.env)) return;
    const cmd = String(toolUse.input?.command ?? '');
    const file = sliceReadFile(cmd);
    if (!file) return;
    const step = sliceReadStep(this.sliceReads.get(file) ?? 0, this.lastSliceChunk.get(file), cmd);
    if (step.chunk) this.lastSliceChunk.set(file, step.chunk);
    if (step.progression) return; // next chunk of the same file (HB-CHUNKED-READS): not a re-read
    const n = step.count;
    this.sliceReads.set(file, n);
    if (n !== 3) return;
    if (typeof result.content === 'string') {
      result.content += `\n\n<system-reminder>You have now read ${file} in ${n} bash slices. Read it ONCE with the Read tool (offset/limit for long files) instead of repeated sed/head/tail slices — slicing loses context and burns turns.</system-reminder>`;
    }
    this.gateDeps().recordEvent('steering_injected', { kind: 'slice_read', file, count: n }, 'Bash');
  }

  /**
   * CORTEX_SLICE_BLOCK (HB-SLICE-BLOCK) — the coercive escalation of the ignored slice-nudge.
   * PRE-EXECUTION gate (sibling of maybeBlockLoopingTool): if the model is calling Bash to slice-read
   * a STATIC/source file it has already sliced >= CORTEX_SLICE_BLOCK_AT times, do NOT run the slice —
   * return an append-only redirect error steering it to Read (bounded to CORTEX_SLICE_BLOCK_MAX blocks
   * per file). Append-mostly logs are exempt (legit re-tailing). Dark by default. Evidence: full-sample
   * mining showed the soft nudge is ignored ~80% of re-tested cases (docs/HB-SLICE-BLOCK-SPEC.md).
   */
  private maybeBlockSliceRead(
    toolUse: { id: string; name: string; input: any },
  ): { tool_use_id: string; tool_name: string; content: string; is_error: boolean; metadata?: any } | null {
    if (toolUse.name !== 'Bash' || !resolveSliceBlock(process.env)) return null;
    const cmd = String(toolUse.input?.command ?? '');
    const file = sliceReadFile(cmd);
    if (!file) return null;
    // HB-CHUNKED-READS (R128): the next disjoint chunk of a file the model is reading sequentially is
    // never blocked (peek only — applySliceNudge records the chunk after execution).
    if (sliceReadStep(0, this.lastSliceChunk.get(file), cmd).progression) return null;
    const priorSlices = this.sliceReads.get(file) ?? 0;
    const priorBlocks = this.sliceBlockCounts.get(file) ?? 0;
    const decision = decideSliceBlock(
      file, priorSlices, priorBlocks,
      resolveSliceBlockAt(process.env), resolveSliceBlockMax(process.env),
    );
    if (decision.action !== 'block') return null;
    this.sliceBlockCounts.set(file, priorBlocks + 1);
    const store = this.getDecisionStore();
    if (store) void store.recordEvent({
      sessionId: this.currentSessionId ?? 'unknown',
      kind: 'slice_block', toolName: 'Bash',
      detail: { file, priorSlices, blockNumber: priorBlocks + 1 },
    }).catch(() => {});
    if (this.config.debug) console.log(`[SliceBlock] blocked slice-read of ${file} (${priorSlices} prior slices, block #${priorBlocks + 1})`);
    return { tool_use_id: toolUse.id, tool_name: toolUse.name, content: decision.message, is_error: true, metadata: { sliceBlock: true, file } };
  }

  private async applyVisionHandoffs(): Promise<void> {
    const queue = this.pendingVisionHandoffs; this.pendingVisionHandoffs = [];
    const max = resolveVisionHandoffMax(process.env);
    for (const h of queue) {
      const modelId = resolveVisionHelperModel(process.env) || 'deepseek-flash';
      if (max > 0 && this.visionHandoffsThisTurn >= max) {
        h.tr.is_error = false;
        h.tr.content =
          `[ReadImage → vision budget] This turn has already used ${this.visionHandoffsThisTurn} vision reads (VISION_HANDOFF_MAX=${max}); this read was NOT sent. ` +
          'Consolidate: tile the regions you still need into ONE labeled montage and ask one focused question, or switch to a non-visual approach (parse the source data directly).';
        this.gateDeps().recordEvent('vision_handoff_capped', { max, used: this.visionHandoffsThisTurn, filePath: h.filePath }, 'ReadImage');
        continue;
      }
      try {
        const t0 = Date.now();
        const text = await this.helperMiddleware.describeImage({
          mediaType: h.payload.mediaType, base64: h.payload.base64, prompt: h.prompt, filePath: h.filePath, helperModelId: modelId,
        });
        this.visionHandoffsThisTurn++;
        h.tr.is_error = false;
        h.tr.content =
          `[ReadImage → vision helper ${modelId}${h.filePath ? ` on ${h.filePath}` : ''}]\n` +
          (text || '(the vision helper returned no description)') +
          `\n\n(Read by the vision helper on your behalf — the active model is text-only. Ask again with a more specific \`prompt\` if you need a different reading.)`;
        if (this.config.debug) console.log(`[VisionHandoff] ${modelId} described ${h.filePath || 'image'} in ${Date.now() - t0}ms (${(text || '').length} chars)`);
        const store = this.getDecisionStore();
        if (store) {
          void store.recordEvent({
            sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', toolName: 'ReadImage',
            detail: { kind: 'vision_handoff', helper: modelId, chars: (text || '').length, filePath: h.filePath },
          }).catch(() => {});
        }
      } catch (err: any) {
        h.tr.is_error = true;
        h.tr.content =
          `ReadImage vision hand-off failed (${modelId}: ${err?.message || err}). ` +
          'Extract what you need through bash instead (e.g. tesseract OCR, ffprobe, PIL).';
      }
    }
  }

  private collectPendingImages(
    toolResults: Array<{ tool_name: string; content: any; is_error?: boolean; metadata?: any }>,
    modelVision: boolean,
  ): Array<{ mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string }> {
    const out: Array<{ mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string }> = [];
    for (const tr of toolResults) {
      const payload = tr.metadata?.imagePayload;
      if (!payload) continue;
      delete tr.metadata.imagePayload;
      if (tr.is_error) continue;
      if (!modelVision) {
        // VISION HAND-OFF (2026-09-02): a text-only primary called ReadImage. If a vision helper
        // is configured, queue the payload for the helper middleware (applyVisionHandoffs runs
        // right after this at both call sites and REPLACES the tool_result with the helper's
        // text). The primary never receives an image payload — item 7's safety intent holds.
        if (resolveVisionHelperModel(process.env)) {
          this.pendingVisionHandoffs.push({ tr, payload, prompt: tr.metadata?.imagePrompt, filePath: tr.metadata?.imageFilePath });
          delete tr.metadata.imagePrompt; delete tr.metadata.imageFilePath;
          continue;
        }
        tr.is_error = true;
        tr.content =
          'ReadImage requires a vision-capable model — the active model cannot see images. ' +
          'Extract what you need through bash instead (e.g. tesseract OCR, ffprobe, PIL).';
        continue;
      }
      out.push({ mediaType: payload.mediaType, data: payload.base64 });
    }
    return out;
  }

  /** Item 7: attach collected images as a synthetic USER message (R18b shape).
   *  Providers reject image parts on tool messages — DeepSeek accepts them on
   *  user messages only — so the image hops from the tool_result to the next
   *  user turn. Persisted BEFORE the continuation request is assembled, so the
   *  session record shows exactly what the model saw (item-3 lesson). */
  private async injectImageUserMessage(
    images: Array<{ mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string }>,
    effectiveModel: ModelConfig,
  ): Promise<void> {
    if (images.length === 0) return;
    const content: any[] = [{
      type: 'text',
      text: `<system-reminder>Visual input from ReadImage (${images.length} image${images.length > 1 ? 's' : ''}) attached below — read the image content directly.</system-reminder>`,
    }];
    for (const img of images) {
      content.push({ type: 'image', image: { mediaType: img.mediaType, data: img.data } });
    }
    const imageUserMessage: Message = {
      ...this.own(content.filter((b: any) => b.type === 'image')),
      uuid: uuidv4(),
      timestamp: new Date().toISOString(),
      type: 'user',
      message: { role: 'user', content },
      timeline: {
        sessionId: this.currentSessionId,
        conversationId: this.currentConversationId,
        turnNumber: this.turnNumber + 1,
      },
      model: {
        id: effectiveModel.id,
        provider: effectiveModel.provider,
        apiPattern: effectiveModel.api.pattern,
      },
    } as any;
    this.messageHistory.push(imageUserMessage);
    await this.historyStore.appendMessage(this.currentSessionId, imageUserMessage);
  }

  /** The turn's real user prompt text — the most recent user message that is
   *  neither a tool_result carrier nor an injected <system-reminder> steering
   *  message. Used by EndTurn Stage 4 to judge task shape. Empty string when
   *  none found (Stage 4 then never fires its task-shape branch). */
  private lastRealUserText(): string {
    for (let i = this.messageHistory.length - 1; i >= 0; i--) {
      const m: any = this.messageHistory[i];
      const isUser = m?.type === 'user' || m?.message?.role === 'user';
      if (!isUser) continue;
      const content = m?.message?.content;
      if (Array.isArray(content) && content.some((b: any) => b?.type === 'tool_result')) continue;
      const text = Array.isArray(content)
        ? content.filter((b: any) => b?.type === 'text').map((b: any) => b.text || '').join('\n')
        : typeof content === 'string' ? content : '';
      if (!text.trim() || text.trimStart().startsWith('<system-reminder>')) continue;
      return text;
    }
    return '';
  }

  private getDecisionStore(): DecisionStore | undefined {
    // A closed list keeps no decision ledger: a refused call must leave nothing in the folder.
    if (this.closedTools || (this.isRecordingEnabled() === false && this.isLookupEnabled() === false)) {
      return undefined;
    }
    if (!this.decisionStore) {
      this.decisionStore = new DecisionStore(this.decisionsStorePath(), undefined, this.pendingWrites);
    }
    return this.decisionStore;
  }

  /** R239: where this instance's decision store lives — config.stateDir (per instance) or the process-wide state root
   *  (4.108.6 R131: resolves to a WRITABLE location, read-only workdirs fall back; never fatal). */
  private decisionsStorePath(): string {
    const root = this.config.projectPath || process.cwd();
    return this.config.stateDir ? pathJoin(this.config.stateDir, 'decisions.jsonl') : cortexStatePath(root, 'decisions.jsonl');
  }

  /** R239 / P4: the last endturn_resolver adjudication of the current turn (null = the turn ended without a verdict = a give-up).
   *  Read by the AttemptController after sendMessage returns; reset at every turn start. */
  getLastResolverDecision(): LastResolverDecision | null { return this.lastResolverDecision ? { ...this.lastResolverDecision } : null; }

  /** R251: the lift planner's PLAN OF ATTACK for the current task ('' when none) — read by the attempt judge. */
  getLiftPlanText(): string { return this.liftPlanText; }

  /** R251: one comparative judge call over a chain's attempts (prompt from training/attemptJudge.ts); null when no helper middleware. */
  async compareAttempts(body: string, nAttempts: number): Promise<string | null> {
    const hm = this.helperMiddleware as unknown as { compareAttempts?: (c: { body: string; nAttempts: number; helperModelId?: string }) => Promise<string> } | undefined;
    if (!hm?.compareAttempts) return null;
    return hm.compareAttempts({ body, nAttempts, helperModelId: this.config.reactiveMentorship?.helperModelId });
  }

  /** R239 / P4: this instance's decision-store path + current session record path, for banking per-attempt artifacts. */
  getAttemptArtifactPaths(): { decisionsPath?: string; sessionPath?: string } {
    let decisionsPath: string | undefined; try { decisionsPath = this.decisionsStorePath(); } catch { decisionsPath = undefined; }
    let sessionPath: string | undefined; try { sessionPath = this.currentSessionId ? this.historyStore.getSessionPath(this.currentSessionId) : undefined; } catch { sessionPath = undefined; }
    return { decisionsPath, sessionPath };
  }

  /** R262: ONE `feature_exposure` decision event per session when a feature payload is loaded — {featuresHash, applied}
   *  (levers resolve once at bootstrap, so one event, not one per read). No payload → nothing banked. Never throws. */
  private bankFeatureExposureOnce(sessionId: string): void {
    try {
      if (!sessionId || this.featureExposureBankedFor === sessionId) return;
      const featuresHash = (process.env.CORTEX_FEATURES_HASH ?? '').trim() || null;
      const applied = [...featureAppliedKeys(process.env).values()];
      if (!featuresHash && applied.length === 0) return;
      this.featureExposureBankedFor = sessionId;
      void this.bankSteeringEvent('feature_exposure', { featuresHash, applied });
    } catch { /* observability only */ }
  }

  /** R239 / P4: bank one steering event into this instance's decision store (best-effort; mechanism-engagement evidence). */
  async bankSteeringEvent(kind: SteeringEventKind, detail: Record<string, unknown>): Promise<void> {
    const store = this.getDecisionStore();
    if (store) await store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind, detail }).catch(() => {});
  }

  /** HB-DSML-PARSE observability (2026-09-09): if the DeepSeek DSML tool-call recovery fired on this
   *  response (recovered tool_use ids are prefixed `dsml_`), record ONE countable `dsml_recovered`
   *  decision event so the bench data shows how often the leak occurred + that the fix is live.
   *  Observability only — never throws into the turn. */
  private recordDsmlRecovery(msg: any): void {
    try {
      const content = Array.isArray(msg?.content) ? msg.content : [];
      const recovered = content.filter(
        (b: any) => b?.type === 'tool_use' && typeof b?.toolUse?.id === 'string' && b.toolUse.id.startsWith('dsml_'),
      );
      if (recovered.length === 0) return;
      const store = this.getDecisionStore();
      if (store) {
        void store
          .recordEvent({
            sessionId: this.currentSessionId ?? 'unknown',
            kind: 'dsml_recovered',
            detail: { count: recovered.length, tools: recovered.map((b: any) => b.toolUse?.name) },
          })
          .catch(() => {});
      }
      if (this.config.debug) console.log(`[HB-DSML-PARSE] dsml_recovered event (count=${recovered.length})`);
    } catch { /* observability only */ }
  }

  private isRecordingEnabled(): boolean {
    return process.env.CORTEX_RECORD_DECISIONS !== 'false';
  }

  private isLookupEnabled(): boolean {
    return process.env.CORTEX_LOOKUP_PRIOR_DECISIONS !== 'false';
  }

  /**
   * Apply lookup-before-action training: prepend a <system-reminder> with
   * prior decision context (only when there are prior failures for this
   * exact tool+input) and record the current outcome.
   *
   * Returns the (possibly-augmented) result. Failures in the store path
   * are swallowed so training never breaks tool execution.
   */
  /** Include AskForAdvice in the turn's tool set when mentorship is active (spec §12).
   *  Appended post-filter so the deferred filter can't strip this standard-tier tool;
   *  gated on reactiveMentorship.enabled (off by default) and idempotent. */
  private ensureAskForAdviceTool<T extends { name: string }>(tools: T[]): T[] {
    if (!this.config.reactiveMentorship?.enabled || !tools) return tools;
    // CORTEX_ASK_FOR_ADVICE=false (2026-09-10): drop the model-initiated consult tool while mentorship (the planner
    // surfaces) stays on — the consult was measured thinking-off with a weak voluntary heed (v1 0/6); a mentor
    // effort/model A/B must not carry it as a confound. Also removes it from the forced-consult path (tool absent).
    if ((process.env.CORTEX_ASK_FOR_ADVICE ?? '').trim().toLowerCase() === 'false') return tools.filter((t) => t.name !== 'AskForAdvice');
    if (tools.some((t) => t.name === 'AskForAdvice')) return tools;
    const def = toolFactory.getTool('AskForAdvice') as unknown as T | undefined;
    return def ? [...tools, def] : tools;
  }

  /**
   * AskForAdvice v2 (§13-B2): decide whether to FORCE `AskForAdvice` for the NEXT
   * request (delivers the mentor hint through the heed-friendly tool-result channel,
   * routing around flash's weak voluntary heed — v1 measured 0/6). Gated on ALL of:
   * mentorship active, `CORTEX_MENTOR_FORCE=true` (default off), the tool is present
   * in this request's surface, the session is not yet rate-limited, and HIGH-confidence
   * thrash (the full `resolveThrashState` window — past the turn floor, a full window
   * of mostly-failures, currently failing). Returns the CANONICAL forced choice; the
   * gateway converts its name to the wire form. `tool_choice` is body-level → cache-safe.
   */
  private async resolveForcedMentorChoice<T extends { name: string }>(
    toolsToUse: T[],
    turnCount: number, // TOOL-CALL count (toolCallIteration), NOT this.turnNumber (a per-message counter)
  ): Promise<{ type: 'tool'; name: string } | undefined> {
    if (!this.config.reactiveMentorship?.enabled) return undefined;
    if (process.env.CORTEX_MENTOR_FORCE !== 'true') return undefined;
    if (!toolsToUse?.some((t) => t.name === 'AskForAdvice')) return undefined;
    const sessionId = this.currentSessionId ?? 'unknown';
    if ((this.mentorConsultCounts.get(sessionId) ?? 0) >= resolveMentorConfig().maxConsults) return undefined;
    const store = this.getDecisionStore();
    if (!store) return undefined;
    try {
      const cfg = resolveThrashConfig();
      // Windowed density + the dilution-immune CUMULATIVE session-failure count:
      // real retry-loops interleave successful probes between failing attempts
      // (measured live: db-wal-recovery = 15 fails/108 calls but max 2 per
      // 6-window → the windowed condition alone fires at ZERO positions on the
      // exact class this trigger exists for). failureCount is session-scoped.
      const [outcomes, cumFailures] = await Promise.all([
        store.recentOutcomes(cfg.window),
        store.failureCount(sessionId),
      ]);
      const state = resolveThrashState(outcomes, turnCount, cfg, cumFailures);
      if (state.thrashing && this.config.debug) {
        console.log(`[Mentor] thrash detected (trigger: ${state.trigger}, windowFails: ${state.failures}, cumFails: ${cumFailures}) — forcing AskForAdvice`);
      }
      return state.thrashing ? { type: 'tool', name: 'AskForAdvice' } : undefined;
    } catch {
      return undefined; // fail-open: never let the thrash read break a turn
    }
  }

  /** EFFORT PULSE (ablation 'think harder' arm, def-efdbb67fd8): continuations
   *  remaining at elevated reasoning effort after a cumulative-thrash trigger. */
  private effortPulseRemaining = 0;

  /** While the pulse is armed, continuation requests run at the elevated level
   *  (CORTEX_EFFORT_PULSE_LEVEL, default 'high'); decrements per consumed request. */
  private consumeEffortPulse(): 'low' | 'medium' | 'high' | undefined {
    if (this.effortPulseRemaining <= 0) return undefined;
    this.effortPulseRemaining -= 1;
    return (process.env.CORTEX_EFFORT_PULSE_LEVEL || 'high') as 'low' | 'medium' | 'high';
  }

  /** R153 HB-REASONING-EXHAUSTION: continuations left at a LOWERED reasoning effort after a truncated
   *  reasoning-only turn (output cap hit, nothing delivered). Takes precedence over the effort pulse. */
  private reasoningBackoffRemaining = 0;
  private wallsThisTurn = 0; // HB-WALL-RETRY-LADDER (dark): reasoning-exhaustion walls seen in the current turn
  private reasoningBackoffLevel: ReasoningEffortLevel | undefined;
  /** R153b (4.111.1, tb4-p foodstuff): the level the LAST exhaustion in this turn stepped to — a repeat exhaustion steps down
   *  from here even after the counter expired (the empty-retry call consumed one of the lowered turns, so iteration 10 went
   *  high→medium again instead of medium→low). Reset per turn with the counter. */
  private reasoningBackoffLastLevel: ReasoningEffortLevel | undefined;

  private consumeReasoningBackoff(): ReasoningEffortLevel | undefined {
    if (this.reasoningBackoffRemaining <= 0) return undefined;
    this.reasoningBackoffRemaining -= 1;
    return this.reasoningBackoffLevel;
  }

  /** HB-EFFORT-RAMP: index of the next MAIN action call in this turn (0 = the initial request); retry/synthesis calls don't count. */
  private effortRampCallIndex = 0;
  private effortRampCalls = 0;
  /** HB-COMPUTE-NUDGE per-turn state. */
  private computeNudgeLastRound = -1_000_000;
  private computeNudgeFired = 0;

  /**
   * HB-EFFORT-RAMP (CORTEX_EFFORT_RAMP, dark): the ramp level for the next main action call (calls from..to, 1 = initial), or undefined.
   * `startTurn` (the initial request of sendMessage/streamMessage) resets the per-turn counters (ramp + compute nudge).
   * Banks one effort_ramp event when the ramp hands back to the configured effort (and at the first ramped call).
   */
  private nextRampEffort(startTurn = false): ReasoningEffortLevel | undefined {
    if (startTurn) { this.effortRampCallIndex = 0; this.effortRampCalls = 0; this.computeNudgeLastRound = -1_000_000; this.computeNudgeFired = 0; this.browserWallNudged = false; this.directBrowseCalls = 0; this.directBrowseNudged = false; this.directConfirmAsked = false; this.sourcesReminded = false; this.browseCompletedThisTurn = false; this.lastBrowseReport = null; this.lastBrowseTask = ''; this.reverifyExplained = new Set(); this.probeExplained = false; }
    try {
      const cfg = resolveEffortRamp();
      if (!cfg.enabled) return undefined;
      const idx = this.effortRampCallIndex++;
      const call = idx + 1;
      const level = rampEffortFor(cfg, idx);
      const store = this.getDecisionStore();
      if (level) {
        this.effortRampCalls++;
        if (call === cfg.from && store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'effort_ramp', detail: { phase: 'start', level, from: cfg.from, to: cfg.to } }).catch(() => {});
      } else if (call === cfg.to + 1 && store) {
        void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'effort_ramp', detail: { phase: 'end', level: cfg.level, rampedCalls: this.effortRampCalls } }).catch(() => {});
      }
      return level;
    } catch { return undefined; }
  }

  /** HB-WALL-SUMMARY (CORTEX_WALL_SUMMARY=on, dark): one helper call condensing the walled turn's reasoning; returns the attributed block for
   *  the nudge, or '' (off / not a reasoning wall / no reasoning / timeout / error). Must run BEFORE HB-WALL-DROP removes the turn. */
  private async summarizeWall(cls: EmptyResponseClassification | null, iteration: number, streaming: boolean): Promise<string> {
    const cfg = resolveWallSummary();
    if (!cfg.enabled || !isReasoningExhaustion(cls) || !this.helperMiddleware?.summarizeWalledThinking) return '';
    const t0 = Date.now();
    let block = ''; let inputChars = 0; let ok = false;
    try {
      const reasoning = extractWalledReasoning(this.messageHistory as any[]);
      inputChars = reasoning.length;
      if (reasoning.trim()) {
        const reply = await withTimeout(this.helperMiddleware.summarizeWalledThinking({ reasoning: clipReasoning(reasoning, cfg.headChars, cfg.tailChars), helperModelId: this.config.reactiveMentorship?.helperModelId }), cfg.timeoutMs);
        block = formatWallSummary(typeof reply === 'string' ? reply : '');
        ok = !!block;
      }
    } catch { block = ''; }
    const store = this.getDecisionStore();
    if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'wall_summary', detail: { iteration, inputChars, summaryChars: block.length, ok, ms: Date.now() - t0, streaming } }).catch(() => {});
    return block;
  }

  /** HB-OUTPUT-CAP (CORTEX_OUTPUT_CAP_TOKENS, dark): fills the action model's maxTokens when the request did not set one. */
  private applyOutputCap(options: SendMessageOptions): void {
    const cap = resolveOutputCap();
    if (!cap) return;
    options.parameters = options.parameters || {};
    (options.parameters as { maxTokens?: number }).maxTokens ??= cap;
  }

  /** HB-WALL-DROP (CORTEX_WALL_DROP=on, dark): on a reasoning-exhaustion wall, drop the walled turn from the in-memory history and carry
   *  the nudge on the newest tool_result; one wall_drop event per drop. Fail-open (no drop). */
  private applyWallDrop(cls: EmptyResponseClassification | null, nudge: string, iteration: number, streaming: boolean): WallDropResult {
    try {
      if (!isReasoningExhaustion(cls) || !resolveWallDrop()) return { dropped: false };
      // R228 (CORTEX_RESPONSES_SLICE_ALL): on a chained Responses session the server already HOLDS the walled turn (previous_response_id
      // = its id) — a local drop cannot remove it, and the nudge on an already-held tool_result would never be sent (sliced away). Keep
      // the turn locally so the caller pushes the nudge as a new input item.
      const tail: any = this.messageHistory[this.messageHistory.length - 1];
      if (resolveResponsesSliceAll() && this.lastResponseId && tail?.model?.apiPattern === 'responses') return { dropped: false };
      const r = dropWalledTurn(this.messageHistory as any[], nudge);
      // R221 (CORTEX_WALL_CACHE_FIX): the carrier tool_result was converted (and cached by uuid) while the walled turn was the tail —
      // drop that stale copy so every later request carries the nudge (+ wall summary), not just the retry.
      if (r.dropped && r.carrierMessage) this.invalidateConversions([r.carrierMessage]);
      const store = this.getDecisionStore();
      if (r.dropped && store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'wall_drop', detail: { iteration, droppedChars: r.droppedChars, carrier: r.carrier, streaming } }).catch(() => {});
      return r;
    } catch { return { dropped: false }; }
  }

  /**
   * HB-COMPUTE-NUDGE (CORTEX_COMPUTE_NUDGE=on, dark): when the response that issued this round reasoned past the threshold,
   * append one 'compute/test instead of deliberating' line to the tail of the newest tool_result (the HB-TURN-STATUS carrier —
   * earlier request prefixes stay byte-identical). Cooldown + per-turn cap; one compute_nudge event per firing. Fail-open.
   */
  private browserWallNudged = false;
  private directBrowseCalls = 0;
  private directBrowseNudged = false;
  private directConfirmAsked = false;
  private sourcesReminded = false;
  private browseCompletedThisTurn = false;
  /** CORTEX_BROWSE_CARRY: the last COMPLETED browse delegate's task + report this turn (reset per turn). */
  private lastBrowseReport: { task: string; report: string } | null = null;
  private lastBrowseTask = '';
  private reverifyExplained = new Set<string>();
  private probeExplained = false;

  /** A Browse call naming mode "direct" where direct is withheld (headless) runs as a delegate — same task, no error round-trip. Used by
   *  EVERY executor call site (2026-11-03: the batch path still passed mode:"direct" through and the executor answered with an error). */
  private executorInputFor(toolUse: { name: string; input?: any }): any {
    if (toolUse.name === 'Browse' && toolUse.input?.mode === 'direct' && !browseDirectAvailable(this.approvalMode.autoApproveActions)) {
      const { mode: _m, ...rest } = toolUse.input; void _m;
      return rest;
    }
    return toolUse.input;
  }

  /** Stage 5 needs `sources` after web use; say so at the first web result of the turn instead of after a rejected EndTurn. */
  private injectSourcesReminder(toolResults: Array<{ tool_name?: string }>): void {
    try {
      if (this.sourcesReminded || !resolveEndTurnIntegrityMode(process.env)) return;
      if (!toolResults.some((r) => WEB_TOOL_NAMES.includes(String(r.tool_name)))) return;
      if (!appendStatusToNewestToolResult(this.messageHistory as any[], SOURCES_REMINDER_LINE)) return;
      this.invalidateTailUnitConversions();
      this.sourcesReminded = true;
    } catch { /* fail-open */ }
  }

  /** Long direct browsing → once per turn, steer the rest of the task to the browse sub-agent (browserWallNudge.ts directBrowseLine). */
  private injectDirectBrowseNudge(round: number, streaming: boolean, toolUses: Array<{ name?: string; input?: unknown }> = []): void {
    try {
      if (this.directBrowseNudged || process.env.CORTEX_BROWSE_AGENT === 'true') return;
      this.directBrowseCalls += countDirectBrowserCalls(toolUses);
      const threshold = directBrowseNudgeThreshold();
      if (threshold <= 0 || this.directBrowseCalls < threshold || webToolBlocked('Browse')) return;
      if (!appendStatusToNewestToolResult(this.messageHistory as any[], directBrowseLine(this.directBrowseCalls))) return;
      this.invalidateTailUnitConversions(); // R221 safety net
      this.directBrowseNudged = true;
      const store = this.getDecisionStore();
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', detail: { kinds: ['direct_browse_long'], calls: this.directBrowseCalls, iteration: round, streaming } }).catch(() => {});
    } catch { /* fail-open */ }
  }
  /** Browser-wall nudge (browserWallNudge.ts): once per turn, when a Bash/WebFetch result is a bot-check page and Browse is enabled. */
  private injectBrowserWallNudge(toolResults: Array<{ tool_name?: string; content?: unknown }>, round: number, streaming: boolean, toolUses: Array<{ name?: string; input?: unknown }> = []): void {
    try {
      if (this.browserWallNudged || webToolBlocked('Browse')) return;
      const trigger = sawBotWall(toolResults) ? 'wall' : sawScriptedBrowser(toolUses) ? 'scripted_browser' : null;
      if (!trigger) return;
      if (!appendStatusToNewestToolResult(this.messageHistory as any[], BROWSER_WALL_LINE)) return;
      this.invalidateTailUnitConversions(); // R221 safety net
      this.browserWallNudged = true;
      const store = this.getDecisionStore();
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', detail: { kinds: ['browser_wall'], trigger, iteration: round, streaming } }).catch(() => {});
    } catch { /* fail-open */ }
  }

  private injectComputeNudge(round: number, streaming: boolean): void {
    try {
      const cfg = resolveComputeNudge();
      if (!cfg.enabled) return;
      const reasoningTokens = lastAssistantReasoningTokens(this.messageHistory as any[]);
      if (!computeNudgeDecision(cfg, { reasoningTokens, round, lastFiredRound: this.computeNudgeLastRound, firedThisTurn: this.computeNudgeFired })) return;
      if (!appendStatusToNewestToolResult(this.messageHistory as any[], buildComputeNudgeLine(reasoningTokens))) return;
      this.invalidateTailUnitConversions(); // R221 safety net
      this.computeNudgeLastRound = round;
      this.computeNudgeFired++;
      const store = this.getDecisionStore();
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'compute_nudge', detail: { round, reasoningTokens, fired: this.computeNudgeFired, threshold: cfg.thresholdTokens, streaming } }).catch(() => {});
    } catch { /* fail-open */ }
  }

  /** Arms the backoff when the empty turn is a reasoning exhaustion; returns the level the next calls will use. */
  private armReasoningBackoffIfExhausted(
    cls: EmptyResponseClassification | null,
    effectiveEffort: string | undefined,
    iteration: number,
    outputTokens?: number,
    provider?: string,
  ): ReasoningEffortLevel | undefined {
    if (!isReasoningExhaustion(cls)) return undefined;
    const cfg = resolveReasoningExhaustBackoff();
    const store = this.getDecisionStore();
    if (!cfg.enabled) {
      console.warn(`[Orchestrator] R153: reasoning exhaustion at iteration ${iteration} (output cap hit, nothing delivered) — backoff disabled (CORTEX_REASONING_EXHAUST_BACKOFF=false).`);
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'reasoning_exhaustion', detail: { iteration, outputTokens, backoff: false } }).catch(() => {});
      return undefined;
    }
    // A repeat exhaustion in the same turn steps down AGAIN from the last level (high → medium → low), whether or not the
    // counter is still armed (R153b). The counter covers the empty-retry call PLUS cfg.turns continuations.
    const base = this.reasoningBackoffLastLevel ?? effectiveEffort;
    // R153c: step down the PROVIDER's real ladder (DeepSeek: low | high | max — the legacy high → medium step ran as high).
    const ladderMode = resolveExhaustLadderMode();
    const level = stepDownEffort(base, ladderMode === 'provider' ? effortLadderFor(provider) : undefined);
    this.reasoningBackoffLevel = level;
    this.reasoningBackoffLastLevel = level;
    this.reasoningBackoffRemaining = cfg.turns + 1;
    console.warn(`[Orchestrator] R153: reasoning exhaustion at iteration ${iteration} (${outputTokens ?? '?'} output tokens, no text/tool) — next ${cfg.turns} continuation(s) at effort '${level}' (was '${base ?? 'card default'}').`);
    if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'reasoning_exhaustion', detail: { iteration, outputTokens, from: base ?? null, level, turns: cfg.turns, ladder: ladderMode, provider: provider ?? null } }).catch(() => {});
    return level;
  }

  /** R154 HB-IMAGE-REJECTION-HEAL: send a request built from messageHistory; if the provider rejects an image
   *  block (4xx "unsupported image"), stub every user-side image block and retry the SAME build once. */
  private async sendWithImageHeal(build: () => PreparedRequest, model: ModelConfig, label: string): Promise<APIResponse> {
    const send = async (req: PreparedRequest): Promise<APIResponse> => this.retryMiddleware
      ? (await this.retryMiddleware.executeWithRetry(() => this.apiClient.sendRequest(req, model), label, this.retryHook())).result
      : this.apiClient.sendRequest(req, model);
    try {
      return await this.sendWithChainFallback(build(), send, build, label); // R228 fallback (dark; off = send(build()))
    } catch (err: any) {
      if (!isImageRejectionError(err)) throw err;
      const reason = String(err?.message ?? err).slice(0, 300);
      const stripped = stripRejectedImages(this.messageHistory, reason);
      if (stripped === 0) throw err;
      this.invalidateConversions(this.messageHistory); // R221 safety net: stubbed image blocks live in already-converted messages
      console.warn(`[Orchestrator] R154: provider rejected an image block on ${label} — stubbed ${stripped} image block(s) in history and retrying once.`);
      const store = this.getDecisionStore();
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'image_rejection_heal', detail: { stripped, label, reason: reason.slice(0, 160) } }).catch(() => {});
      return await send(build());
    }
  }

  /** Honored AskForAdvice consults per session (rate-limit + rung state; persists across turns). */
  private mentorConsultCounts = new Map<string, number>();
  /** STANDING RULES lens (CORTEX_STANDING_RULES, dark): per-orchestrator cooldown state. Constructed lazily so a dark session pays nothing. */
  private standingRuleState: StandingRuleState | undefined;
  /** Prompt-time RECALL (CORTEX_RECALL, dark): per-orchestrator session bookkeeping (cap + per-file cooldown). Lazy: a dark session pays nothing. */
  private recallSession: RecallSession | undefined;
  /** The ONE-LINE notices for the person at the terminal (the automatic project library: created / over the cap). A TUI sets the callback; a notice that arrives before it does waits here. */
  private noticeCallback?: (text: string) => void;
  private librarySlotGuard?: LibrarySlotGuard;   // NEXUS_LIBRARIAN=auto: pauses the recall slot after a call slower than its time box (the package's search is synchronous)
  private pendingNotices: string[] = [];
  /** Mid-loop WORK RECALL (CORTEX_WORK_RECALL + CORTEX_RECALL, dark): activity ring, throttle and shown entries. Lazy: a dark session pays nothing. */
  private workRecallState: WorkRecallState | undefined;
  /** Work recall (dark): the VISIBLE text of the assistant step that issued the tool calls now executing. Written only while the lever is on. */
  private workRecallStepText: string | undefined;

  /**
   * AskForAdvice executor (MENTORSHIP_ASK_FOR_ADVICE_SPEC v1). Orchestrator-dispatched
   * because it needs helperMiddleware + the decision store + session state, which the
   * packages/executors executors structurally lack. Graduated ladder: premature bounce →
   * mentor DIRECTED REFRAME → structured interview → rate-limited. The stronger mentor
   * (reactiveMentorship.helperModelId, e.g. deepseek-v4-pro) returns a HINT, never the
   * solution. Banks a `mentor_consult` episode for the apprentice data lake. Fail-open —
   * a mentor error never breaks the turn.
   */
  private async executeAskForAdvice(
    input: { question?: string } | undefined,
  ): Promise<{ success: boolean; llmContent: string; metadata: Record<string, unknown> }> {
    const sessionId = this.currentSessionId ?? 'unknown';
    const store = this.getDecisionStore();
    const failedRows = store ? await store.recentFailures(6) : [];
    const failed = failedRows.map((d) => ({
      call: d.inputSummary || d.toolName,
      error: d.errorSnippet || '',
    }));
    const honored = this.mentorConsultCounts.get(sessionId) ?? 0;
    // v1 gate: the model self-selected by CALLING the tool, so a light "real struggle
    // exists" check (>=2 recent failures) suffices. The full thrashDetector drives the
    // proactive invite/forced-choice path (v2), not this executor.
    const thrashing = failed.length >= 2;
    const rung = resolveConsultRung(honored, thrashing);

    if (rung === 'bounce') {
      return { success: true, llmContent: bounceMessage(failed.length), metadata: { source: 'mentor-consult', rung } };
    }
    if (rung === 'ratelimited') {
      return { success: true, llmContent: rateLimitedMessage(resolveMentorConfig().maxConsults), metadata: { source: 'mentor-consult', rung } };
    }

    let hint: string;
    if (process.env.CORTEX_MENTOR_TEMPLATE === 'true') {
      // Ablation-ladder rung 1 (no-LLM mentor): the FIXED self-interrogation
      // replaces the helper call at the SAME rung — identical trigger, bounce
      // ladder, rate limit and timing as the LLM mentor; only the hint CONTENT
      // differs (the isolation the ladder needs). Zero cost, zero latency.
      hint = rung === 'interview' ? TEMPLATE_INTERVIEW : TEMPLATE_REFRAME;
    } else {
      try {
        hint = await this.helperMiddleware.generateMentorHint({
          rung,
          task: this.lastRealUserText(),
          failed,
          question: input?.question,
          helperModelId: this.config.reactiveMentorship?.helperModelId,
        });
      } catch (err) {
        return {
          success: true,
          llmContent: 'Advice is unavailable right now — keep working the problem: re-read the task and try a distinct approach.',
          metadata: { source: 'mentor-consult', rung, error: String(err).slice(0, 120) },
        };
      }
    }

    this.mentorConsultCounts.set(sessionId, honored + 1);
    if (store) {
      // §13-B3: the FULL episode for the apprentice data pump (§10). Tagged
      // `mentor_episode` so the distiller/canon can filter; `turn` lets it JOIN to
      // this task's graded outcome (the reward label lives on the task row, known
      // only at grade time). Full hint (not truncated) + the question + the failed
      // trace = the training-ready thrash→ask→hint record. Best-effort, never throws.
      store.recordEvent({
        sessionId,
        kind: 'mentor_consult',
        toolName: 'AskForAdvice',
        detail: {
          tag: 'mentor_episode',
          mentor: this.mentorWire('mentor-consult'),
          rung,
          ...(process.env.CORTEX_MENTOR_TEMPLATE === 'true' ? { template: true } : {}),
          turn: this.turnNumber,
          helperModel: this.config.reactiveMentorship?.helperModelId ?? 'default',
          question: input?.question ?? null,
          hint,
          failedCount: failed.length,
          failedTrace: failed.slice(0, 6),
        },
      }).catch(() => {});
    }
    return { success: true, llmContent: hint, metadata: { source: 'mentor-consult', rung, helperModel: this.config.reactiveMentorship?.helperModelId } };
  }

  /** R135b: ExactRepeatTracker hint — a Bash poll-and-wait is result-aware like BashOutput (see detectPollPattern). */
  private pollHint(toolUse: { name: string; input: any }): { isPoll: boolean } | undefined {
    if (toolUse.name !== 'Bash' || typeof toolUse.input?.command !== 'string') return undefined;
    return { isPoll: detectPollPattern(toolUse.input.command).isPoll };
  }

  /** R135: canonical names of the base tools the model can reach this turn (allowlist + tool profile),
   *  for the last-executor guard. MCP tools are never executors, so they are not consulted. */
  private executorToolNames(): string[] {
    return this.applyBaseToolAllowlist(toolFactory.getAllTools())
      .map((t) => t.name)
      .filter((n) => isToolAllowedByProfile(n, (x) => toolFactory.getTool(x)?.discoveryTier, this.effectiveGuardProfile()));
  }

  /** CORTEX_LOOP_TOOL_BLOCK — arm the hard intervention when the ladder flags a
   *  non-converging same-approach loop (diversify/break). If this tool has
   *  already been blocked twice, request a mentor escalation instead of a 3rd
   *  block. Called from the turn loop where the ladder result is computed. */
  private loopBlockTrigger: string = ''; // HB-LOOP-NEARDUP: which lens armed the block (ladder | neardup-hash | neardup-similarity)
  private armLoopBlock(
    toolName: string,
    ladder: { action: string; family?: string; trigger?: string },
    outcome?: { status?: string; poll?: { isPoll: boolean } },
  ): void {
    if ((process.env.CORTEX_LOOP_TOOL_BLOCK ?? '').trim().toLowerCase() !== 'true') return;
    if (!isLoopBlockTrigger(ladder.action)) return;
    // R135 HB-POLL-LOOP: a poll-and-wait outcome never arms the block, even when a lens fired on it.
    if (!shouldArmLoopBlock(ladder, outcome)) {
      if (this.config.debug) console.log(`[LoopBlock] ${toolName} ${ladder.action} on a poll-and-wait outcome - not arming (R135)`);
      return;
    }
    this.loopBlockTrigger = ladder.family === 'neardup' ? `neardup-${ladder.trigger ?? 'hash'}` : 'ladder';
    if (this.loopBlockEscalate) return; // already pending
    const prior = this.loopBlockCounts.get(toolName) ?? 0;
    // R135 last-executor guard: never disable the ONLY execution tool in the current tool set (Bash with
    // no Task/Skill alternative) — the ladder's diversify/break reminder (already injected this turn) is
    // the remind-level steering instead. Banked so the downgrade is visible to the distiller.
    if (!hasAlternativeExecutor(toolName, this.executorToolNames())) {
      const store = this.getDecisionStore();
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', toolName, detail: { kind: 'loop_block_downgraded', reason: 'last-executor', trigger: this.loopBlockTrigger, wouldBeBlock: prior + 1 } }).catch(() => {});
      if (this.config.debug) console.log(`[LoopBlock] ${toolName} is the only executor in the tool set - downgraded block #${prior + 1} to the ladder reminder (R135)`);
      return;
    }
    const decision = decideLoopBlock(toolName, prior);
    if (decision.action === 'escalate') {
      // Arm the tool AND the escalation flag: the next call to this tool
      // triggers a mentor consult (delivered as the redirect) instead of a 3rd
      // generic block.
      this.loopBlockTool = toolName;
      this.loopBlockEscalate = true;
      if (this.config.debug) console.log(`[LoopBlock] ${toolName} looped past ${prior} blocks → next call escalates to mentor consult`);
    } else if (decision.action === 'block') {
      this.loopBlockTool = toolName;
      this.loopBlockCounts.set(toolName, prior + 1);
      if (this.config.debug) console.log(`[LoopBlock] arming block #${prior + 1} on ${toolName} for next turn`);
    }
  }

  /** Executor-gate: if a tool is loop-blocked THIS turn, return an append-only
   *  redirect error tool_result INSTEAD of executing it (the tools list is
   *  unchanged → prompt cache is not busted). One-shot: the block clears on use
   *  so the tool is available again next turn. Returns null when not blocked. */
  private async maybeBlockLoopingTool(
    toolUse: { id: string; name: string; input: any },
  ): Promise<{ tool_use_id: string; tool_name: string; content: string; is_error: boolean; metadata?: any } | null> {
    if (!this.loopBlockTool || this.loopBlockTool !== toolUse.name) return null;
    this.loopBlockTool = null; // one turn only
    const store = this.getDecisionStore();

    // Escalation: 2 blocks did not break the loop → deliver a mentor plan
    // directly as the redirect (orchestrator-direct-invoke, NOT forced
    // tool_choice which is unreliable on DeepSeek once history holds a tool_call).
    if (this.loopBlockEscalate) {
      this.loopBlockEscalate = false;
      // Escalation = the mentor-as-loop-exit-planner (bounded pro-max, sibling of the EndTurn
      // resolver). ORCHESTRATOR-DIRECT-INVOKE — the orchestrator calls evaluateLoopExit itself and
      // delivers the verdict as this redirect; it is NOT a tool the low-compliance model must reach
      // for (forced tool_choice is dead on DeepSeek mid-history — the MENTOR_AUTO pattern).
      let plan = '';
      let verdict: 'REPLAN' | 'RETIRE' | 'UNKNOWN' = 'UNKNOWN';
      try {
        if (this.helperMiddleware?.evaluateLoopExit) {
          const cfg = resolveLoopExitConfig();
          const text = await withTimeout(
            this.helperMiddleware.evaluateLoopExit({
              task: this.lastRealUserText(),
              liftPlan: this.liftPlanText || undefined,
              envReport: this.gatherEnvReport(),
              loopingTool: toolUse.name,
              recentAttempts: this.recentToolCalls(toolUse.name, 4) || this.lastAssistantText().slice(0, 2000),
              outputBudgetTokens: cfg.outputBudgetTokens,
              effort: cfg.effort,
              helperModelId: this.config.reactiveMentorship?.helperModelId,
            }),
            mentorSurfaceTimeoutMs('loop-exit-planner', cfg.timeoutMs), // thinking-aware
          );
          plan = String(text ?? '');
          verdict = parseLoopExitVerdict(plan);
        }
      } catch { /* fail-open */ }
      const content = plan
        ? `Tool "${toolUse.name}" is DISABLED: repeated loop interventions have not broken the pattern. A senior engineer reviewed your situation and gave this exit plan:\n\n${plan}\n\nFollow this instead of retrying "${toolUse.name}".`
        : `Tool "${toolUse.name}" is DISABLED: repeated loop interventions have not broken this pattern. Stop retrying "${toolUse.name}", re-read the task requirements, and take a fundamentally different approach.`;
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'loop_tool_block', toolName: toolUse.name, detail: { trigger: this.loopBlockTrigger, escalated: true, consulted: !!plan, verdict, liftPlanChars: this.liftPlanText.length, mentor: this.mentorWire('loop-exit-planner', resolveLoopExitConfig().effort, resolveLoopExitConfig().outputBudgetTokens) } }).catch(() => {});
      if (this.config.debug) console.log(`[LoopBlock] ESCALATED ${toolUse.name} → exit-planner (${plan ? verdict + ' plan delivered' : 'fail-open'})`);
      return { tool_use_id: toolUse.id, tool_name: toolUse.name, content, is_error: true, metadata: { loopToolBlock: true, escalated: true, verdict } };
    }

    const prior = (this.loopBlockCounts.get(toolUse.name) ?? 1) - 1;
    const decision = decideLoopBlock(toolUse.name, prior);
    if (store) {
      void store.recordEvent({
        sessionId: this.currentSessionId ?? 'unknown',
        kind: 'loop_tool_block',
        toolName: toolUse.name,
        detail: { trigger: this.loopBlockTrigger, blockNumber: prior + 1, redirectTools: decision.redirectTools },
      }).catch(() => {});
    }
    if (this.config.debug) console.log(`[LoopBlock] redirected ${toolUse.name} → ${decision.redirectTools.join(',')}`);
    return {
      tool_use_id: toolUse.id,
      tool_name: toolUse.name,
      content: decision.message,
      is_error: true,
      metadata: { loopToolBlock: true, redirectTools: decision.redirectTools },
    };
  }

  private async processToolTraining(
    toolUse: { id: string; name: string; input: any },
    result: { tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any },
  ): Promise<typeof result> {
    // Secrets vault Phase 2: mask FIRST — every tool path funnels through here, and the decision store below persists errorSnippet
    // (later re-injected into prompts as priors) and training records. Identity without a vault.
    result = maskToolResults([result])[0]!;
    // A person's refusal is not a tool failure (refusalPolicy.ts): no outcome record, no failure reminder, no ladder step.
    if (result.metadata?.userRefusal === true) return result;
    this.applySliceNudge(toolUse, result); // universal post-execution hook: every path funnels through processToolTraining
    const store = this.getDecisionStore();
    if (!store) return this.applyWorkRecallLens(toolUse, this.applyStandingRulesLens(toolUse, result, undefined), undefined);
    // TOOL_TIMEOUT_MODE engagement evidence: a promoted-to-background tool call.
    if (result.metadata?.promotedToBackground) {
      void store.recordEvent({
        sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', toolName: toolUse.name,
        detail: { kind: 'tool_promoted', bashId: result.metadata.promotedToBackground },
      }).catch(() => {});
    }

    // Unified outcome layer (docs/UNIFIED_OUTCOME_LADDER.md): ONE failure
    // semantics for recording + reminders. Critically, a bash command that
    // ran and exited nonzero is a FAILURE here even though its tool result
    // is not is_error on the wire (ShellTool returns success results for
    // exit!=0) — previously those loops were recorded as successes, so the
    // prior/family reminders never fired on the dominant thrash mode.
    const outcome = classifyToolOutcome(toolUse.name, toolUse.input, result);
    const inputHash = outcome.exactHash;
    let augmented = result;

    // 1. Lookup priors (read side) — only emits reminder when failures exist.
    //    Fetch the 3 most recent matching decisions so the formatter can
    //    surface specific past outcomes (prior-outcome surfacing).
    if (this.isLookupEnabled()) {
      try {
        const [stats, recent] = await Promise.all([
          store.stats(toolUse.name, inputHash),
          store.recent(toolUse.name, inputHash, 3),
        ]);
        const reminder = formatPriorReminder(toolUse.name, stats, recent);
        if (reminder && result.content) {
          augmented = { ...result, content: reminder + result.content };
        } else if (outcome.status !== 'ok' && result.content) {
          // Family lens (AHE borrow): no exact-input prior fired, but the
          // CURRENT failure may be the latest of a repeated-approach family
          // across different inputs — hint once the family has >=2 prior
          // failures spanning >=2 distinct inputs. Gated on the UNIFIED
          // outcome (not is_error) so failing-command loops are covered.
          const family = outcome.family ?? classifyErrorFamily(String(result.content).slice(0, 200));
          let fired = false;
          if (family) {
            const ff = await store.familyFailures(toolUse.name, family);
            const famReminder = formatFamilyReminder(
              toolUse.name, family, ff.count, ff.distinctInputs, ff.recent);
            if (famReminder) {
              augmented = { ...result, content: famReminder + result.content };
              fired = true;
            }
          }
          // Approach lens (BUILD 1a — the ×98 varied-retry class): neither the
          // exact-input nor the error-family reminder fired, but the CURRENT
          // failure may be the latest of a repeated command-SHAPE loop (same
          // approach, tweaked args, differing errors). Fires on >=2 failures of
          // this approachHash across >=2 distinct inputs — the fuzzy net the
          // exact/family lenses miss. Last, so more-specific lenses win.
          if (!fired && outcome.approachHash) {
            const af = await store.approachFailures(toolUse.name, outcome.approachHash);
            const apReminder = formatApproachReminder(
              toolUse.name, af.count, af.distinctInputs, af.recent);
            if (apReminder) {
              augmented = { ...result, content: apReminder + result.content };
            }
          }
        }
        // AUTO-CONSULT (BUILD 1b — the DeepSeek-safe retry-loop breaker). Forced
        // tool_choice is PROVIDER-UNRELIABLE on DeepSeek: with ANY prior tool_call
        // in the message history the API ignores a forced/required choice and
        // echoes the history tool (mapped 2026-08-30: 0 prior calls = honored,
        // >=1 = echoed; independent of parallel_tool_calls/top_p/thinking). So on
        // high-confidence thrash the orchestrator consults the mentor ITSELF
        // (executeAskForAdvice: self-contained, rate-limited, banks the episode)
        // and delivers the hint through the tool-result reminder channel — the
        // delivery that provably works. Cumulative trigger only (dilution-immune;
        // cumFailures is a sound lower bound on session tool calls, so it also
        // serves as turnCount). Gated CORTEX_MENTOR_AUTO (default off — ship dark).
        if (
          process.env.CORTEX_MENTOR_AUTO === 'true' &&
          this.config.reactiveMentorship?.enabled &&
          outcome.status !== 'ok'
        ) {
          const sessionId = this.currentSessionId ?? 'unknown';
          if ((this.mentorConsultCounts.get(sessionId) ?? 0) < resolveMentorConfig().maxConsults) {
            const cfg = resolveThrashConfig();
            const [outcomes, priorFailures] = await Promise.all([
              store.recentOutcomes(cfg.window),
              store.failureCount(sessionId),
            ]);
            // Off-by-one: this hook runs BEFORE the current call is recorded, so
            // the store's tail/count exclude the in-flight FAILURE we are handling
            // (outcome.status !== 'ok' is guaranteed here). Append it so the tail
            // is currently-failing and the cumulative count includes it.
            outcomes.push(false);
            const cumFailures = priorFailures + 1;
            const state = resolveThrashState(outcomes, cumFailures, cfg, cumFailures);
            if (state.thrashing) {
              const consult = await this.executeAskForAdvice(undefined);
              const rung = (consult.metadata as { rung?: string } | undefined)?.rung;
              if (consult.llmContent && rung !== 'bounce' && rung !== 'ratelimited') {
                if (this.config.debug) {
                  console.log(`[Mentor] AUTO-CONSULT fired (trigger: ${state.trigger}, cumFails: ${cumFailures}, rung: ${rung}) — injecting hint`);
                }
                augmented = {
                  ...augmented,
                  content:
                    `<system-reminder>MENTOR ADVICE (auto-consult after ${cumFailures} failed attempts this session): ` +
                    `${consult.llmContent}</system-reminder>\n\n` + augmented.content,
                };
              }
            }
          }
        }
        // EFFORT PULSE trigger (def-efdbb67fd8, 'think harder' ablation arm): on
        // cumulative thrash, escalate reasoning effort for the next N continuation
        // requests — deep deliberation bought exactly at the stuck point. The
        // introspective CONTRAST to the mentor's decorrelative consult: same
        // trigger, same rstan gate (cumulative threshold), INDEPENDENT of
        // CORTEX_MENTOR_AUTO so each ablation arm isolates cleanly. Ship dark.
        if (process.env.CORTEX_EFFORT_PULSE === 'true' && outcome.status !== 'ok') {
          const cfgP = resolveThrashConfig();
          const [pOutcomes, pPrior] = await Promise.all([
            store.recentOutcomes(cfgP.window),
            store.failureCount(this.currentSessionId ?? 'unknown'),
          ]);
          pOutcomes.push(false);
          const pCum = pPrior + 1;
          const pState = resolveThrashState(pOutcomes, pCum, cfgP, pCum);
          if (pState.thrashing) {
            const turns = Math.max(1, parseInt(process.env.CORTEX_EFFORT_PULSE_TURNS || '2', 10) || 2);
            if (this.effortPulseRemaining < turns) this.effortPulseRemaining = turns;
            if (this.config.debug) {
              console.log(`[EffortPulse] armed (trigger: ${pState.trigger}, cumFails: ${pCum}) — next ${this.effortPulseRemaining} continuation(s) at elevated effort`);
            }
            // Mechanism-engagement evidence (bench adjudication rule): bank the
            // arm-fired fact in the decision store — console logs are not
            // harvested, so without this the pulse arm cannot prove it fired.
            void store.recordEvent({
              sessionId: this.currentSessionId ?? 'unknown',
              kind: 'effort_pulse',
              toolName: toolUse.name,
              detail: { trigger: pState.trigger, cumFailures: pCum, turns: this.effortPulseRemaining, level: process.env.CORTEX_EFFORT_PULSE_LEVEL || 'high' },
            }).catch(() => {});
          }
        }
      } catch (err) {
        if (this.config.debug) {
          console.warn('[Training] prior lookup failed:', err);
        }
      }
    }

    // 2. Record outcome (write side) — strictly after lookup so the new
    //    entry doesn't count toward its own priors.
    if (this.isRecordingEnabled()) {
      try {
        await store.record({
          sessionId: this.currentSessionId ?? 'unknown',
          toolName: toolUse.name,
          input: toolUse.input,
          // Unified outcome: exit!=0 commands are FAILURES for the store even
          // though their wire result is not is_error (see outcome above).
          success: outcome.status === 'ok',
          ...(outcome.status !== 'ok'
            ? { errorSnippet: String(result.content).slice(0, 200) }
            : {}),
          // BUILD 1a: persist the command-shape fingerprint so the cross-turn
          // approach lens (approachFailures) can see varied retries of one
          // approach. Cheap, always recorded (both lenses read failures only).
          approachHash: outcome.approachHash,
        });
      } catch (err) {
        if (this.config.debug) {
          console.warn('[Training] decision recording failed:', err);
        }
      }
    }

    // STANDING RULES (dark): outermost, AFTER the record step above — the store persisted the raw result, never the rule text.
    return this.applyWorkRecallLens(toolUse, this.applyStandingRulesLens(toolUse, augmented, store), store);
  }

  /**
   * Work recall (dark): remember the visible text blocks of the assistant message that issued this step's tool calls (the query source of the
   * reference search). Thinking blocks are never read. Lever off, search part off or a sub-agent: `workRecallStepText` returns null and NOTHING is stored.
   */
  private captureWorkRecallStatement(content: any[], toolCalls: number): void {
    if (toolCalls < 1) return;
    const t = workRecallStepText(content, process.env);
    if (t !== null) this.workRecallStepText = t;
  }

  /**
   * Mid-loop work-recall lens (docs/RECALL_STANDING_RULES_SPEC.md "Mid-loop work recall"). OUTERMOST lens. Returns the SAME object when the lever
   * is off (bench/headless byte-identity). Otherwise: notes the call and, when the throttle is due, PREPENDS the deterministic prior-context
   * reminder to THIS result (no model call, no background work). Never delays or fails a tool result.
   */
  private applyWorkRecallLens<R extends { content: string; metadata?: any }>(
    toolUse: { id: string; name: string; input: any },
    result: R,
    store: DecisionStore | undefined,
  ): R {
    if (!workRecallEnabled(process.env)) return result;
    if (parseInt(process.env.CORTEX_AGENT_DEPTH ?? '', 10) > 0) return result;   // sub-agents: the parent owns the reminder (prompt-time recall skips them too)
    try {
      const state = (this.workRecallState ??= new WorkRecallState());
      noteWorkRecallToolCall(state, { name: toolUse.name, input: toolUse.input }, { env: process.env });
      return applyWorkRecall({
        env: process.env,
        result,
        state,
        projectDir: this.config.projectPath,
        // memory files the per-prompt recall already injected this session are not candidates (read-only accessor, evaluated at fire time)
        injectedFiles: () => this.recallSession?.injectedPaths() ?? [],
        statement: this.workRecallStepText,
        sessionId: () => this.currentSessionId ?? undefined,
        // engagement evidence: numbers + file basenames + a hash, never the reminder's quoted text
        onFire: (e) => { void store?.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', toolName: toolUse.name, detail: { kind: 'work_recall_reminder', ...e } }).catch(() => {}); },
        // a fire that emitted nothing: "0 reminders" must be distinguishable from "never ran"
        onPass: (r) => { void store?.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', toolName: toolUse.name, detail: { kind: 'work_recall_pass', ...r } }).catch(() => {}); },
        // the reference search (second part): one row per finished search, one per delivery; numbers, labels, basenames and a hash only
        onSearch: (e) => { void store?.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', toolName: toolUse.name, detail: { kind: 'work_recall_search', ...e } }).catch(() => {}); },
        onRefs: (e) => { void store?.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', toolName: toolUse.name, detail: { kind: 'work_recall_refs', ...e } }).catch(() => {}); },
      });
    } catch { return result; }
  }

  /**
   * Tool-time standing-rule lens (docs/RECALL_STANDING_RULES_SPEC.md). Returns the SAME object when CORTEX_STANDING_RULES is not 'true'
   * (bench/headless byte-identity), otherwise prepends one attributed reminder when the call matches a rule and banks engagement evidence.
   */
  private applyStandingRulesLens<R extends { content: string; metadata?: any }>(
    toolUse: { id: string; name: string; input: any },
    result: R,
    store: DecisionStore | undefined,
  ): R {
    if (process.env.CORTEX_STANDING_RULES !== 'true') return result;
    this.standingRuleState ??= new StandingRuleState(standingRulesCooldown());
    return applyStandingRules({
      toolUse: { name: toolUse.name, input: toolUse.input },
      result,
      state: this.standingRuleState,
      onFire: (rule) => {
        void store?.recordEvent({
          sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', toolName: toolUse.name,
          detail: { kind: 'standing_rule', ruleId: rule.id },
        }).catch(() => {});
      },
    });
  }

  // ============================================
  // REACTIVE MENTORSHIP METHODS
  // ============================================
  // NOTE: shouldTriggerMentorship() is now handled by MentorshipMiddleware
  // Method has been removed in favor of middleware delegation (see line 959-961)

  /**
   * Inject thinking block into message history
   *
   * Reactive Mentorship: Phase 1 - Thinking Block Injection
   *
   * Creates a synthetic thinking block message from helper model guidance
   */
  private async injectThinkingBlock(thinking: string, source: 'error' | 'keyword' | 'periodic' | 'pattern' | 'interleaved' | 'active_discovery' | 'team_update' | 'guidance'): Promise<void> {
    if (!this.sessionTimeline) {
      return; // Cannot inject without timeline
    }

    // Create thinking block message with metadata for visual distinction
    const thinkingMessageId = uuidv4();

    // Check current model's API pattern AND provider to determine content format.
    // Only inject thinking blocks for adapters that truly handle them:
    // - Anthropic Messages API: native thinking block support (extended/interleaved thinking)
    // - Google GenerateContent API: converts thinking to [Thinking: ...] text parts (safe)
    // All others get <system-reminder> text — they either strip thinking blocks (XAI Messages,
    // GoogleGenAI SDK) or don't recognize them (Chat Completions, Responses), resulting in
    // empty content arrays and "Each message must have at least one content element" errors.
    // Item 11c (FOREIGN-THINKING doctrine, docs/THINKING_GLOSSARY.md): helper
    // output NEVER enters the thinking channel — thinking blocks are the one
    // channel a model treats as its own prior voice, and another model's
    // content there is identity contamination (measured: incongruence,
    // confusion, coherence loss). ALL adapters now get the same attributed
    // system-reminder text in a USER message (assistant role caused models to
    // see guidance as their own output and mimic it; user-role
    // <system-reminder> is the standard SystemMessageMiddleware pattern).
    // The former generateContent thinking-typed branch is removed — its
    // adapter converted to text parts anyway, so the wire shape is unchanged.
    const supportsThinking = false;

    const contentBlocks: any[] = [{
      type: 'text',
      text: `<system-reminder>\n AI Mentor Insight (${source})\n\n${thinking}\n</system-reminder>`
    }];

    // For non-thinking models, inject as user message to avoid model echo pattern.
    // Models see assistant messages as their own prior output and may mimic the format.
    const useUserRole = !supportsThinking;
    const messageRole = useUserRole ? 'user' : 'assistant';

    const thinkingMessage: Message = {
      uuid: thinkingMessageId,
      timestamp: new Date().toISOString(),
      type: messageRole,
      message: {
        role: messageRole,
        content: contentBlocks
      },
      timeline: {
        sessionId: this.currentSessionId,
        conversationId: this.currentConversationId,
        turnNumber: this.turnNumber
      },
      model: {
        id: this.config.reactiveMentorship?.helperModelId || 'grok-4-1-fast-non-reasoning',
        provider: 'xai',
        apiPattern: 'chat/completions'
      },
      metadata: {
        mentorshipGuidance: true,
        syntheticReasoning: true,
        ephemeral: true,
        source
      }
    } as any;

    // Record in timeline (for debugging/analytics — lightweight metadata, not conversation content)
    this.sessionTimeline.recordMessage(thinkingMessageId, messageRole);

    // Add to in-memory history (visible to model during current turn's tool loop)
    // but do NOT persist to JSONL — mentorship guidance is ephemeral
    this.messageHistory.push(thinkingMessage);

    // NOTE: No historyStore.appendMessage() call — thinking blocks are ephemeral.
    // They exist in messageHistory during the current turn so the model sees them
    // in API calls, but are cleaned up after the turn completes (see cleanupEphemeralMessages).
    // This prevents mentorship blocks from accumulating across turns, polluting context
    // budget, and breaking prompt cache prefix stability.

    if (this.config.debug) {
      console.log(`[Orchestrator Mentorship] Injected ephemeral thinking block from ${source} trigger`);
    }
  }

  /**
   * Inject guidance from the orchestrator or a sibling agent into the conversation.
   *
   * Reuses the same dual-path as injectThinkingBlock():
   * - For thinking-capable APIs (Google GenerateContent): thinking block
   * - For all others: <system-reminder> text
   *
   * The guidance is ephemeral — cleaned up after the current turn via cleanupEphemeralMessages().
   * This is the public API for cross-agent communication (team updates, guidance forwarding).
   *
   * @param text The guidance text to inject
   * @param source Label for the guidance source (e.g., 'team_update', 'guidance')
   */
  public injectGuidance(text: string, source: 'team_update' | 'guidance' = 'guidance'): void {
    this.injectThinkingBlock(text, source);
  }

  /**
   * Remove ephemeral mentorship messages from in-memory history after a turn completes.
   *
   * Mentorship thinking blocks are injected during the tool loop so the model sees them
   * in API calls, but they should NOT persist across turns because:
   * 1. Old guidance is stale (reflects on previous tool results)
   * 2. Accumulation pollutes context budget
   * 3. Changing content in mid-history breaks prompt cache prefix stability
   *
   * These messages were never written to JSONL (injectThinkingBlock skips appendMessage),
   * so this cleanup just removes them from the in-memory array.
   */
  private cleanupEphemeralMessages(): void {
    // R227 (CORTEX_KEEP_MENTOR_MESSAGES=on, dark): keep them — removing a mid-history message rewrites every later request's prefix and
    // shifts the Responses slice checkpoint (messageCountAtLastResponse counts them). Kept, the history stays append-only and the
    // checkpoint stays exact. Display already strips their system-reminder (sanitizeHistoryForDisplay); they were never persisted.
    if (resolveKeepMentorMessages()) return;
    const beforeCount = this.messageHistory.length;
    this.messageHistory = this.messageHistory.filter(
      (msg: any) => !msg.metadata?.ephemeral
    );
    const removedCount = beforeCount - this.messageHistory.length;

    if (removedCount > 0 && this.config.debug) {
      console.log(`[Orchestrator Context] Cleaned up ${removedCount} ephemeral mentorship message(s)`);
    }
  }

  /**
   * Detect mentorship keywords in user message
   *
   * Reactive Mentorship: Phase 1 - Keyword Detection
   */
  private detectMentorshipKeyword(content: string | any[]): string | null {
    if (!this.config.reactiveMentorship?.enabled || !this.config.reactiveMentorship?.enableKeywords) {
      return null;
    }

    // Convert to string for keyword detection
    // Handles: plain string, content block arrays [{type:'text', text:'...'}],
    // and message arrays [{role:'user', content:'...'}] (from server route)
    const textContent = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map(block => {
            if (typeof block === 'string') return block;
            if (typeof block === 'object') {
              // Content block format: {type: 'text', text: '...'}
              if (block.type === 'text' && block.text) return block.text;
              // Message format: {role: 'user', content: '...'}
              if (block.role && block.content) return typeof block.content === 'string' ? block.content : '';
            }
            return '';
          }).join(' ')
        : '';

    // Check for default keywords
    const keywords = ['@ultrathink', '@analyze', '@rethink', '@mentor'];

    // Add custom keywords if configured
    if (this.config.reactiveMentorship.customKeywords) {
      keywords.push(...this.config.reactiveMentorship.customKeywords);
    }

    for (const keyword of keywords) {
      if (textContent.includes(keyword)) {
        return keyword;
      }
    }

    return null;
  }

  /**
   * Remove keyword from content
   *
   * Reactive Mentorship: Phase 1 - Keyword Removal
   */
  private removeKeyword(content: string | any[], keyword: string): string | any[] {
    if (typeof content === 'string') {
      return content.replace(keyword, '').trim();
    }

    if (Array.isArray(content)) {
      return content.map(block => {
        if (typeof block === 'object') {
          // Content block format: {type: 'text', text: '...'}
          if (block.type === 'text' && block.text) {
            return { ...block, text: block.text.replace(keyword, '').trim() };
          }
          // Message format: {role: 'user', content: '...'}
          if (block.role && typeof block.content === 'string') {
            return { ...block, content: block.content.replace(keyword, '').trim() };
          }
        }
        return block;
      });
    }

    return content;
  }

  // ============================================================
  // Phase 2 Mentorship Features
  // ============================================================

  /**
   * Check if periodic review should trigger (Phase 2)
   */
  private shouldTriggerPeriodicReview(): boolean {
    if (!this.config.reactiveMentorship?.enabled || !this.config.reactiveMentorship?.turnBasedEnabled) {
      return false;
    }

    const interval = this.config.reactiveMentorship.turnInterval || 10;

    // Trigger every N turns (but not at turn 0)
    return this.turnNumber > 0 && this.turnNumber % interval === 0;
  }

  /**
   * Handle periodic review (Phase 2)
   */
  private async handlePeriodicReview(): Promise<void> {
    if (this.config.debug) {
      console.log(`[Orchestrator Mentorship] Periodic review triggered (turn ${this.turnNumber})`);
    }

    try {
      const includeAdvice = true; // Default to strategic review

      const guidance = await this.helperMiddleware.generatePeriodicReview({
        turnNumber: this.turnNumber,
        recentHistory: this.messageHistory,
        includeStrategicAdvice: includeAdvice,
        helperModelId: this.config.reactiveMentorship?.helperModelId
      });

      await this.injectThinkingBlock(guidance, 'keyword'); // Use 'keyword' type for periodic reviews

      if (this.config.debug) console.log(`[Orchestrator Mentorship] Periodic review injected (turn ${this.turnNumber})`);
    } catch (error: any) {
      console.error(`[Orchestrator Mentorship] Failed to generate periodic review:`, error.message);
    }
  }

  /**
   * Track error pattern for pattern detection (Phase 2)
   */
  private trackErrorPattern(errorMessage: string): void {
    if (!this.config.reactiveMentorship?.enabled || !this.config.reactiveMentorship?.patternDetection) {
      return;
    }

    // Extract error pattern (simplified - could be enhanced with ML)
    const pattern = this.extractErrorPattern(errorMessage);

    // Increment pattern count
    const currentCount = this.errorPatterns.get(pattern) || 0;
    this.errorPatterns.set(pattern, currentCount + 1);

    if (this.config.debug) {
      console.log(`[Orchestrator Mentorship] Error pattern tracked: "${pattern}" (count: ${currentCount + 1})`);
    }
  }

  /**
   * Extract error pattern from error message
   */
  private extractErrorPattern(errorMessage: string): string {
    // Simple pattern extraction: take first 100 chars and normalize
    const normalized = errorMessage
      .substring(0, 100)
      .replace(/[0-9]+/g, 'N') // Replace numbers with N
      .replace(/['"]/g, '') // Remove quotes
      .toLowerCase();
    return normalized;
  }

  /**
   * Check if pattern detection should trigger (Phase 2)
   */
  private shouldTriggerPatternDetection(errorPattern: string): boolean {
    if (!this.config.reactiveMentorship?.enabled || !this.config.reactiveMentorship?.patternDetection) {
      return false;
    }

    const threshold = this.config.reactiveMentorship.patternThreshold || 3;
    const count = this.errorPatterns.get(errorPattern) || 0;

    return count >= threshold;
  }

  /**
   * Handle pattern detection (Phase 2)
   */
  private async handlePatternDetection(errorPattern: string): Promise<void> {
    const occurrences = this.errorPatterns.get(errorPattern) || 0;

    if (this.config.debug) {
      console.log(`[Orchestrator Mentorship] Pattern detected: "${errorPattern}" (${occurrences} occurrences)`);
    }

    try {
      const guidance = await this.helperMiddleware.generatePatternDetectionGuidance({
        errorPattern,
        occurrences,
        recentHistory: this.messageHistory,
        helperModelId: this.config.reactiveMentorship?.helperModelId
      });

      await this.injectThinkingBlock(guidance, 'error');

      if (this.config.debug) console.log(`[Orchestrator Mentorship] Pattern detection guidance injected`);

      // Reset pattern count after intervention
      this.errorPatterns.set(errorPattern, 0);
    } catch (error: any) {
      console.error(`[Orchestrator Mentorship] Failed to generate pattern detection guidance:`, error.message);
    }
  }

  /**
   * Check if interleaved thinking should be provided (Phase 2)
   */
  private shouldUseInterleavedThinking(): boolean {
    if (!this.config.reactiveMentorship?.enabled || !this.config.reactiveMentorship?.interleavedThinking) {
      return false;
    }

    const model = this.getModel(this.currentModelId);

    // Only provide mentorship thinking for models WITHOUT native interleaved thinking
    //
    // Model Categories:
    // 1. Interleaved thinking models (grok-code-fast-1, claude reasoning, kimi-k2-thinking, minimax-m2):
    //    - Think WHILE acting (tool calls during reasoning)
    //    - NO mentorship needed [ERROR]
    //
    // 2. Upfront thinking models (o1, o3):
    //    - Think BEFORE acting (all reasoning upfront)
    //    - YES mentorship helpful [OK] (can't think during tool use)
    //
    // 3. Non-thinking models (gpt-4, gemini-flash, claude-haiku):
    //    - No native reasoning
    //    - YES mentorship helpful [OK]

    const hasInterleavedThinking = model.reasoning?.supported === true
                                  && model.reasoning?.pattern === 'interleaved';

    return !hasInterleavedThinking;
  }

  /**
   * Handle interleaved thinking (Phase 2)
   */
  private async handleInterleavedThinking(userMessage: string): Promise<void> {
    if (this.config.debug) {
      console.log(`[Orchestrator Mentorship] Providing interleaved thinking for non-reasoning model`);
    }

    try {
      const guidance = await this.helperMiddleware.generateInterleavedThinking({
        userMessage,
        recentHistory: this.messageHistory,
        helperModelId: this.config.reactiveMentorship?.helperModelId
      });

      await this.injectThinkingBlock(guidance, 'interleaved');

      if (this.config.debug) console.log(`[Orchestrator Mentorship] Interleaved thinking injected`);
    } catch (error: any) {
      console.error(`[Orchestrator Mentorship] Failed to generate interleaved thinking:`, error.message);
    }
  }

  /**
   * Extract file paths from Read tool results in message history
   * Used by Active Discovery to know what files have been read
   */
  private extractFilesReadFromHistory(history: Message[]): string[] {
    const files: string[] = [];
    for (const msg of history) {
      if (msg.type === 'user' && Array.isArray(msg.message.content)) {
        for (const block of msg.message.content as any[]) {
          if (block.type === 'tool_result' && block.tool_name === 'Read' && !block.is_error) {
            if (block.metadata?.file_path) {
              files.push(block.metadata.file_path);
            }
          }
        }
      }
    }
    return [...new Set(files)]; // deduplicate
  }

  /**
   * Get model by ID (Phase 2.1 - Real ModelRegistry)
   */
  private getModel(modelId: string): ModelConfig {
    // The registry resolves back-compat aliases internally (e.g. deepseek-chat →
    // deepseek-v4-flash) and throws on a genuine miss.
    const model = this.modelRegistry.getModel(modelId);
    if (!model) {
      throw new Error(
        `Model not found: ${modelId}. Available models: ${this.modelRegistry.listModels().join(', ')}`
      );
    }
    return model;
  }

  /**
   * The one tool call / result repair every request goes through (adapters/toolPairing.ts): each result directly behind its
   * call, a result without a call as a note, a call without a result answered, doubles dropped. Request copy only; a history
   * with nothing wrong is returned as it is. `chainedSlice`: the messages are what came after a held Responses response, so
   * the results in front of them answer calls the provider holds.
   */
  private validateAndRepairMessages(messages: CanonicalMessage[], chainedSlice = false): CanonicalMessage[] {
    let historyCalls: Set<string> | null = null;
    const { messages: repaired, stats } = repairToolPairing(messages, {
      syntheticResult: (call) => this.syntheticToolResult(call),
      // `messages` can also be a part of the history (the summarizer gets the dropped messages only)
      isExternalCall: (id, afterAssistant) => (chainedSlice && !afterAssistant) || (historyCalls ??= this.historyToolCallIds()).has(id),
    });
    this.logToolPairingRepair(stats);
    return repaired;
  }

  private historyToolCallIds(): Set<string> {
    const ids = new Set<string>();
    for (const m of (this.messageHistory ?? []) as any[]) {
      const content = m?.message?.content ?? m?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) if (b?.type === 'tool_use') ids.add(b.toolUse?.id ?? b.id);
    }
    return ids;
  }

  /** The result for a call that has none in the history (a crash or an interrupt between the call and its result). */
  private syntheticToolResult(toolUse: { id: string; name: string }): any {
    // R30: a sub-agent that finished after its turn was interrupted left its result in the durable store
    const persisted = this.currentSessionId
      ? SubAgentProcessManager.loadPersistedResult(this.currentSessionId, toolUse.id, this.config.projectPath)
      : null;
    if (persisted) {
      if (process.env.DEBUG === 'true') {
        console.log(`[Orchestrator] R30 recovery: found persisted sub-agent result for tool_use_id=${toolUse.id}`);
      }
      return {
        type: 'tool_result',
        toolResult: {
          tool_use_id: toolUse.id,
          content: maskSecretText(this.formatSubAgentResultForLLM(persisted)), // secrets vault Phase 2
          is_error: persisted.status !== 'completed',
          metadata: { functionName: toolUse.name },
        },
      };
    }
    if (!this.closedCallAllowed(toolUse.name)) {
      return { type: 'tool_result', toolResult: { tool_use_id: toolUse.id, content: closedRefusal(toolUse.name), is_error: true, metadata: { functionName: toolUse.name } } };
    }
    return {
      type: 'tool_result',
      toolResult: {
        tool_use_id: toolUse.id,
        content: `Tool execution was interrupted (session crash recovery). Tool "${toolUse.name}" was not executed.`,
        is_error: true,
        metadata: { functionName: toolUse.name },
      },
    };
  }

  /** Debug: say once per session what had to be repaired (the pass runs on every request). */
  private logToolPairingRepair(stats: ToolPairingStats): void {
    if (!(this.config?.debug || process.env.DEBUG === 'true')) return;
    if (Object.values(stats).every((n) => n === 0)) return;
    const session = this.currentSessionId ?? '';
    if (this.toolPairingLoggedSession === session) return;
    this.toolPairingLoggedSession = session;
    console.warn(
      `[Orchestrator] Tool call pairing repaired in the request (the stored history is unchanged): ${stats.synthetic} call(s) without a result, ` +
      `${stats.moved} round(s) with results out of place, ${stats.orphaned} result(s) without a call, ${stats.duplicates} second result(s), ` +
      `${stats.merged} split assistant turn(s) joined`,
    );
  }
  private toolPairingLoggedSession: string | null = null;

  /**
   * Round 5 (parallel-bench output): per-uuid canonical conversion cache.
   *
   * `convertToCanonicalMessages` runs from 4 call sites (sendMessage initial,
   * sendMessage continuation, streamMessage initial, streamMessage
   * continuation), each pass rebuilding canonical blocks for every message
   * in history. Messages 0..N-2 are immutable (persisted append-only JSONL,
   * uuid-keyed) — their canonical form never changes, so we cache by uuid.
   *
   * The LAST message (N-1) is intentionally excluded from the cache. Three
   * reasons:
   *   1. Last message can be substituted with an injected-content variant
   *      (see `userMessageForApi`) carrying per-turn `cache_control` markers
   *      that differ from the persisted message.
   *   2. Budget/diversity signals are appended in-place to the trailing
   *      tool_result block between tool iterations.
   *   3. The pairing repair below may replace content when it adds or moves
   *      tool_results.
   *
   * Repair always runs on the merged array — never cached past repair, since
   * orphan detection needs full-history visibility.
   */
  private canonicalConversionCache = new Map<string, CanonicalMessage>();

  /**
   * Convert Message[] to CanonicalMessage[]
   *
   * Also validates and repairs the message history to handle crash recovery scenarios
   * where tool_use blocks might be orphaned without matching tool_results.
   */
  /** R223 (CORTEX_PERSIST_INJECTED, dark): uuid → the injected user content the first request of that turn sent. The message in
   *  messageHistory keeps the RAW content (storage, display, title, judges and every text reader see the raw text); only the API
   *  conversion swaps the injected content in, so every request of the session carries the same bytes for that message. */
  private injectedApiContent = new Map<string, string | any[]>();
  /** Lifecycle-hook context delivered with a user message (uuid → the text block); re-attached to that message in every later request. */
  private hookContextByUuid = new Map<string, string>();

  private rememberInjectedContent(uuid: string, injected: string | any[]): void {
    if (resolvePersistInjected()) this.injectedApiContent.set(uuid, injected);
  }

  /** The record convertSingleMessage sees for the API (R223 swap; identity when off / not injected). */
  private apiViewOf(msg: Message): Message {
    if (!msg?.uuid || (this.injectedApiContent.size === 0 && this.hookContextByUuid.size === 0)) return msg;
    const injected = this.injectedApiContent.get(msg.uuid);
    const view = injected === undefined ? msg : ({ ...msg, message: { ...(msg as any).message, content: injected } } as Message);
    const hook = this.hookContextByUuid.get(msg.uuid);
    if (hook === undefined) return view;
    const content = (view as any).message?.content;
    const has = Array.isArray(content) ? content.some((b: any) => b?.type === 'text' && b.text === hook) : typeof content === 'string' && content.includes(hook);
    if (has) return view;
    const withHook = Array.isArray(content) ? [{ type: 'text', text: hook }, ...content] : [{ type: 'text', text: hook }, { type: 'text', text: String(content ?? '') }];
    return { ...view, message: { ...(view as any).message, content: withHook } } as Message;
  }

  /** R221 general safety net (CORTEX_WALL_CACHE_FIX=on, dark; off = no-op): drop the cached canonical conversion of
   *  messages mutated in place, so the next request converts them fresh instead of re-sending a stale copy. */
  private invalidateConversions(msgs: readonly any[]): void {
    if (!resolveWallCacheFix()) return;
    for (const m of msgs) if (m?.uuid) this.canonicalConversionCache.delete(m.uuid);
  }

  /** R221 safety net for the steering carriers (all of them write into the messages after the newest assistant turn). */
  private invalidateTailUnitConversions(): void {
    if (!resolveWallCacheFix()) return;
    this.invalidateConversions(tailUnitAfterLastAssistant(this.messageHistory));
  }

  /** R228 (CORTEX_RESPONSES_SLICE_ALL, dark): history for a request that chains previous_response_id — only the items added since the
   *  held response. Off / not Responses / no chain / no checkpoint → the full history (the pre-existing behaviour). */
  private chainedHistoryForApi(model: ModelConfig): Message[] {
    const h = [...this.messageHistory];
    if (!resolveResponsesSliceAll() || !this.chainUsableFor(model) || model.api.pattern !== 'responses') return h;
    const from = chainedSliceStart(this.messageCountAtLastResponse, h.length);
    return from > 0 ? h.slice(from) : h;
  }

  /** R228 (CORTEX_RESPONSES_SLICE_ALL) fallback: when the held response is gone (store off / expired / error naming it), drop the chain
   *  and resend ONCE with the FULL history and NO previous_response_id — never both. `rebuildFull` is called AFTER the chain reset, so
   *  every builder that reads this.lastResponseId / chainedHistoryForApi produces the unchained full-history request. Off, unchained, or
   *  any other error → rethrown untouched (byte-identical). */
  private async sendWithChainFallback(
    req: PreparedRequest,
    send: (r: PreparedRequest) => Promise<APIResponse>,
    rebuildFull: () => PreparedRequest,
    label: string,
  ): Promise<APIResponse> {
    try {
      return await send(req);
    } catch (err: any) {
      if (!req.previousResponseId || !resolveResponsesSliceAll() || !isPreviousResponseUnavailable(err)) throw err;
      const lost = req.previousResponseId;
      this.lastResponseId = null;
      this.lastResponseIdProvider = null;
      this.messageCountAtLastResponse = 0;
      const full = rebuildFull();
      delete full.previousResponseId; // never both: full history XOR a chain id
      console.warn(`[Orchestrator] R228: previous response ${lost} unavailable on ${label} — chain dropped, resending the full history once.`);
      const store = this.getDecisionStore();
      if (store) void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'responses_chain_fallback', detail: { label, reason: String(err?.message ?? err).slice(0, 160) } }).catch(() => {});
      return await send(full);
    }
  }

  /** R228: a chained non-continuation response (gate / retries / synthesis) was pushed — the server now holds everything up to here. */
  private markChainedResponseCheckpoint(model: ModelConfig): void {
    if (resolveResponsesSliceAll() && model.api.pattern === 'responses') this.messageCountAtLastResponse = this.messageHistory.length;
  }

  private convertToCanonicalMessages(rawMessages: Message[]): CanonicalMessage[] {
    const messages = this.injectedApiContent.size > 0 || this.hookContextByUuid.size > 0 ? rawMessages.map((m) => this.apiViewOf(m)) : rawMessages;
    const tailIdx = messages.length - 1;
    const converted = messages.map((msg, i) => {
      // Tail is recomputed every call (see cache doc-comment above).
      if (i === tailIdx) return this.convertSingleMessage(msg);
      // No uuid → can't cache; fall through to fresh compute.
      if (!msg.uuid) return this.convertSingleMessage(msg);
      const cached = this.canonicalConversionCache.get(msg.uuid);
      if (cached) {
        // Shallow-clone the cached wrapper so the downstream repair pass
        // (line 5775) can reassign `.content` in place without poisoning
        // the cache. The `content` array reference itself stays shared —
        // repair never mutates individual blocks, only swaps the array.
        return { ...cached };
      }
      const fresh = this.convertSingleMessage(msg);
      this.canonicalConversionCache.set(msg.uuid, fresh);
      // Return a shallow clone of the freshly-cached object for the same
      // reason — repair on this call must not affect the cache entry.
      return { ...fresh };
    });

    // Tool call / result pairing (the one repair every send path shares). A chained Responses request carries a tail of the
    // history: its first results answer calls the provider holds.
    const history = this.messageHistory ?? [];
    const chainedSlice = !!this.lastResponseId && rawMessages.length > 0 && rawMessages.length < history.length
      && rawMessages[0]?.uuid === history[history.length - rawMessages.length]?.uuid;
    const repaired = this.validateAndRepairMessages(converted, chainedSlice);
    if (this.closedTools) return repaired;   // closed list: the history is sent whole; no stubs stand in for results or images
    // Image TTL eviction (item 7 addendum): stale images forfeit the whole
    // request's cache reads on vision-exp — stub them out of the REQUEST copy
    // after CORTEX_IMAGE_TTL_TURNS. Always-on (not utilization-gated); pure;
    // swaps content arrays only (cache contract).
    const imageAged = applyImageTtlForRequest(repaired);
    // Age-tiered tool-result pruning on the outgoing request copy (all
    // request-build call sites flow through here). No-op below the
    // utilization gate; never touches the cache (pruner clones).
    return this.pruneAgedForRequest(imageAged);
  }

  /**
   * Apply age-tiered tool-result pruning to an outgoing canonical request
   * copy (grok-build port, 2026-08-01). Gated on estimated context
   * utilization > 50% — below that, the identity function, so ordinary
   * conversations keep byte-stable request prefixes for prompt caching. At
   * high utilization the trade inverts: pruning old tool results is strictly
   * gentler than the compaction it defers (which rewrites the whole history).
   *
   * The context window is captured by ensureHistoryFitsModel (which every
   * request path calls before converting); when it has not run yet, this is
   * a no-op.
   */
  private pruneAgedForRequest(messages: CanonicalMessage[]): CanonicalMessage[] {
    const window = this.lastKnownContextWindow;
    if (!window || window <= 0) return messages;

    let approxChars = 0;
    for (const m of messages) {
      for (const b of m.content) {
        if (b.type === 'text' && b.text) approxChars += b.text.length;
        else if (b.type === 'thinking' && b.thinking) approxChars += b.thinking.length;
        else approxChars += JSON.stringify(b)?.length ?? 0;
      }
    }
    const approxTokens = Math.ceil(approxChars / 4) + (this.currentToolTokens || 0);
    // R258: gate on a fraction of the COMPACTION THRESHOLD (default 0.5), not 50 % of the raw window — on the 393 K-output DeepSeek card
    // the old gate (500 K) sat above the 470 K threshold, so the pruner never ran before compaction (payments, t4in).
    const gate = resolveToolResultPruneGate();
    if (approxTokens < pruneGateTokens(gate, this.lastCompactionThreshold, window)) return messages;

    const pruned = pruneAgedToolResults(messages, { keepLastNTurns: gate.keepLastNTurns, hardClearAgeTurns: gate.hardClearAgeTurns });
    if (pruned.prunedCount > 0 && this.lastPruneEventTurn !== this.turnNumber) { // one event per turn: engagement evidence for the bench
      this.lastPruneEventTurn = this.turnNumber;
      try { const st = this.getDecisionStore(); if (st) void st.recordEvent({ kind: 'tool_result_prune', toolName: '', inputHash: '', inputSummary: '', success: true, detail: { turn: this.turnNumber, prunedCount: pruned.prunedCount, savedChars: pruned.savedChars, approxTokens, gateTokens: pruneGateTokens(gate, this.lastCompactionThreshold, window), threshold: this.lastCompactionThreshold ?? null, keepLastNTurns: gate.keepLastNTurns, hardClearAgeTurns: gate.hardClearAgeTurns } } as any); } catch { /* best-effort */ }
    }
    if (pruned.prunedCount > 0 && this.config.debug) {
      console.log(
        `[Orchestrator Context] Aged tool-result pruning: ${pruned.prunedCount} results, ` +
        `~${pruned.savedChars} chars removed from request copy (history unchanged)`,
      );
    }
    return pruned.messages;
  }

  /**
   * Pure conversion of a single Message to its CanonicalMessage form.
   * Extracted from the original `.map(...)` body so both the cache hit/miss
   * paths and the always-recompute tail path call the same code.
   */
  private convertSingleMessage(msg: Message): CanonicalMessage {
      // Extract content from message structure. Closed list: a message with a record of its own content is converted from the record,
      // and only those blocks are marked to be sent (ownContentOnly, applied where the request is built).
      const owned = this.closedTools ? (msg as any).embeddedOwn : undefined;
      const content = owned !== undefined ? owned : msg.type === 'user' || msg.type === 'assistant'
        ? (msg as any).message.content
        : (msg as any).content;

      // Ensure content is array of blocks, converting ContentBlock to CanonicalContentBlock
      const contentBlocks = typeof content === 'string'
        ? [{ type: 'text' as const, text: content }]
        : Array.isArray(content)
          ? content.map(block => {
              if (typeof block === 'string') {
                return { type: 'text' as const, text: block };
              }
              // Convert ContentBlock to CanonicalContentBlock
              if (block.type === 'text') {
                // #29: preserve cache_control breakpoint marker if present.
                // SystemMessageMiddleware sets this on the last prepend
                // reminder for Anthropic/XAI providers; stripping it here
                // would silently defeat prompt caching across requests.
                const out: any = { type: 'text' as const, text: block.text };
                if ((block as any).cache_control) {
                  out.cache_control = (block as any).cache_control;
                }
                return out;
              } else if (block.type === 'tool_use') {
                // Handle both flat (ContentBlock) and nested (CanonicalContentBlock) structures
                // This is needed because Message.content can contain either structure depending
                // on how the message was created.
                // R19c: MUST preserve `metadata` — adapters store provider-
                // specific round-trip data here (e.g. Gemini 3 thoughtSignature,
                // OpenAI Responses call_id, source provider). Dropping it broke
                // Gemini 3 multi-turn tool calling with "missing thought_signature".
                const toolUseData: any = 'toolUse' in block && block.toolUse
                  ? {  // Already CanonicalContentBlock with nested toolUse
                      id: block.toolUse.id,
                      name: block.toolUse.name,
                      input: block.toolUse.input,
                      ...(block.toolUse.metadata ? { metadata: block.toolUse.metadata } : {})
                    }
                  : {  // ContentBlock with flat structure
                      id: (block as any).id,
                      name: (block as any).name,
                      input: (block as any).input,
                      ...((block as any).metadata ? { metadata: (block as any).metadata } : {})
                    };

                return {
                  type: 'tool_use' as const,
                  toolUse: toolUseData
                };
              } else if (block.type === 'tool_result') {
                // Handle both flat (ContentBlock) and nested (CanonicalContentBlock) structures
                // R19c: same metadata-preservation reasoning as tool_use. Gemini
                // tool_result needs metadata.functionName for the functionResponse
                // name field — without it, the adapter emits "unknown" and the
                // model can't correlate the response to its call. tool_name lives
                // on the flat block at construction time (see orchestrator
                // line ~1359); hoist it into metadata.functionName so adapters
                // that need it (GenerateContentAPIAdapter) can read it.
                const flatToolName = (block as any).tool_name as string | undefined;
                const nestedMeta = ('toolResult' in block && block.toolResult)
                  ? block.toolResult.metadata
                  : (block as any).metadata;
                const mergedMeta = (nestedMeta || flatToolName)
                  ? { ...(nestedMeta || {}), ...(flatToolName && !(nestedMeta as any)?.functionName ? { functionName: flatToolName } : {}) }
                  : undefined;
                const toolResultData: any = 'toolResult' in block && block.toolResult
                  ? {  // Already CanonicalContentBlock with nested toolResult
                      tool_use_id: block.toolResult.tool_use_id,
                      content: block.toolResult.content,
                      is_error: block.toolResult.is_error,
                      ...(mergedMeta ? { metadata: mergedMeta } : {})
                    }
                  : {  // ContentBlock with flat structure
                      tool_use_id: (block as any).tool_use_id,
                      content: (block as any).content,
                      is_error: (block as any).is_error,
                      ...(mergedMeta ? { metadata: mergedMeta } : {})
                    };

                return {
                  type: 'tool_result' as const,
                  toolResult: toolResultData
                };
              } else if (block.type === 'thinking') {
                // Phase 2.8: Preserve thinking blocks during history conversion
                // Critical fix: thinking blocks were being stringified into text
                // IMPORTANT: Must preserve signature for Claude extended thinking continuations
                // Without signature, adapter filters out thinking blocks and Claude API errors:
                // "Expected thinking or redacted_thinking, but found tool_use"
                //
                // #19 (2026-05-11): Also preserve `thinkingMetadata` so the
                // adapter's source-aware drop-on-missing-signature logic
                // (MessagesAPIAdapter, #16) sees `source === 'extended'`.
                // Without this, in-memory continuations end up classified
                // as native and the signature-less block is sent to
                // Anthropic, which rejects with `thinking.signature:
                // Field required`.
                const thinkingBlock: any = {
                  type: 'thinking' as const,
                  thinking: (block as any).thinking || ''
                };
                // Preserve signature if present (required for Claude continuations)
                if ((block as any).signature) {
                  thinkingBlock.signature = (block as any).signature;
                }
                // Preserve source classification so the adapter can drop
                // signature-less extended-thinking blocks correctly.
                if ((block as any).thinkingMetadata) {
                  thinkingBlock.thinkingMetadata = (block as any).thinkingMetadata;
                }
                return thinkingBlock;
              } else if (block.type === 'image') {
                // Item 7 (image-path bridge): pass image blocks through
                // untouched — the unknown-type fallback below stringifies,
                // which delivered the base64 as TEXT to the model (live-probe
                // finding 2026-08-25: "attached base64 blob").
                return { type: 'image' as const, image: (block as any).image };
              } else if (block.type === 'redacted_thinking') {
                // XAI grok-4/4.1 encrypted reasoning — preserve opaquely
                return {
                  type: 'redacted_thinking' as const,
                  data: (block as any).data || ''
                };
              }
              return { type: 'text' as const, text: JSON.stringify(block) };
            })
          : [{ type: 'text' as const, text: JSON.stringify(content) }];

      // Stateless OpenAI Responses: the kept output items ride on a block; the block rebuild above drops unknown fields.
      if (this.responsesStateless && Array.isArray(content)) {
        content.forEach((b: any, i: number) => { if (b?.providerReplay) (contentBlocks[i] as any).providerReplay = b.providerReplay; });
      }
      if (owned !== undefined) for (const b of contentBlocks) (b as any).own = true;

      return {
        uuid: msg.uuid,
        timestamp: msg.timestamp,
        timeline: msg.timeline || {
          sessionId: '',
          conversationId: '',
          turnNumber: 0
        },
        role: msg.type === 'user' ? 'user' : msg.type === 'assistant' ? 'assistant' : 'system',
        type: msg.type === 'user' ? 'text' : msg.type === 'assistant' ? 'text' : 'text',
        content: contentBlocks,
        model: msg.model
      } as CanonicalMessage;
  }

  // ============================================
  // APPROVAL MODE API
  // ============================================

  /**
   * R145 HB-HERDR-LIFECYCLE: report a lifecycle transition to herdr when running inside a
   * herdr pane (HERDR_ENV=1 + herdr on PATH; CORTEX_HERDR_REPORTING=false disables). Resolved
   * once, lazily; fire-and-forget; never throws; the approval wait is observed via the
   * permissions middleware so herdr sees blocked while a prompt is pending.
   */
  private herdrReport(state: HerdrState, summary?: string): void {
    if (this.herdrReporter === undefined) {
      const r = resolveHerdrReporting();
      this.herdrReporter = r.enabled && r.bin && r.paneId
        ? new HerdrReporter({ binary: r.bin, paneId: r.paneId, agentName: r.agentName })
        : null;
      if (this.herdrReporter && this.config.debug) {
        console.log(`[Orchestrator] herdr lifecycle reporting on (pane ${r.paneId}, agent ${r.agentName}, bin ${r.bin})`);
      }
      if (this.herdrReporter) {
        this.permissionsMiddleware?.setApprovalWaitListener((phase, toolName) => {
          if (phase === 'start') this.herdrReporter?.report('blocked', 'waiting-approval');
          else this.herdrReporter?.report('working', `tool:${toolName}`);
        });
      }
    }
    this.herdrReporter?.report(state, summary);
  }

  /**
   * Get current approval mode settings
   *
   * @returns Current approval mode configuration
   */
  /** How this session's starting auto-approve mode was decided (source + any ignored project key). */
  getInitialApprovalMode(): InitialApprovalMode {
    return { ...this.initialApproval };
  }

  getApprovalMode(): { autoApproveActions: boolean } {
    return { ...this.approvalMode };
  }

  /**
   * Set approval mode for session
   *
   * @param mode - Approval mode configuration
   */
  setApprovalMode(mode: { autoApproveActions: boolean }): void {
    this.approvalMode = mode;
    if (this.config.debug) {
      console.log(
        `[Orchestrator] Approval mode updated: auto approve actions ${mode.autoApproveActions ? 'ON' : 'OFF'}`
      );
    }
  }

  /**
   * Enable YOLO mode - auto-approve ALL operations (white/gray/blacklist)
   *
   * WARNING: This bypasses all security checks. Use with caution.
   */
  async enableYoloMode(): Promise<void> {
    if (!this.permissionsMiddleware) {
      throw new Error('Permissions middleware not available');
    }

    // Import and create AutoApproveHandler
    const { AutoApproveHandler } = await import('../middleware/permissions/AutoApproveHandler.js');
    const autoApprover = new AutoApproveHandler({ enableLogging: this.config.debug || false });

    // Swap the approval handler
    this.permissionsMiddleware.setApprovalHandler(autoApprover);

    if (this.config.debug) {
      console.log('[Orchestrator]  YOLO MODE ENABLED - Auto-approving ALL operations');
    }
  }

  /**
   * Disable YOLO mode - return to interactive approval
   */
  async disableYoloMode(): Promise<void> {
    if (!this.permissionsMiddleware) {
      throw new Error('Permissions middleware not available');
    }

    // Import and create CLIApprovalHandler
    const { CLIApprovalHandler } = await import('../middleware/permissions/CLIApprovalHandler.js');
    const cliApprover = new CLIApprovalHandler({
      showToolInput: true
      // No timeout - wait indefinitely for user to return and respond
    });

    // Swap back to interactive approval
    this.permissionsMiddleware.setApprovalHandler(cliApprover);

    if (this.config.debug) {
      console.log('[Orchestrator]   YOLO MODE DISABLED - Interactive approval restored');
    }
  }

  /**
   * Check if YOLO mode is active
   */
  isYoloModeActive(): boolean {
    if (!this.permissionsMiddleware) {
      return false;
    }

    const handler = this.permissionsMiddleware.getApprovalHandler();
    // Check if it's an AutoApproveHandler (YOLO mode)
    return handler?.constructor.name === 'AutoApproveHandler';
  }

  updateRuntimeConfig(updates: Partial<Pick<OrchestratorConfig,
    'debug' | 'autoCompact' | 'useHelperModels' | 'reactiveMentorship' | 'loopControl' | 'modelRouter'
  >>): void {
    if (updates.debug !== undefined) {
      this.config.debug = updates.debug;
      process.env.DEBUG = updates.debug ? 'true' : 'false';
    }
    if (updates.autoCompact !== undefined) {
      this.config.autoCompact = updates.autoCompact;
    }
    if (updates.useHelperModels !== undefined) {
      this.config.useHelperModels = updates.useHelperModels;
    }
    if (updates.reactiveMentorship !== undefined) {
      this.config.reactiveMentorship = {
        ...this.config.reactiveMentorship,
        ...updates.reactiveMentorship,
      } as OrchestratorConfig['reactiveMentorship'];
    }
    if (updates.loopControl !== undefined) {
      this.config.loopControl = {
        ...this.config.loopControl,
        ...updates.loopControl,
      };
    }
    if (updates.modelRouter !== undefined) {
      this.config.modelRouter = {
        ...this.config.modelRouter,
        ...updates.modelRouter,
      } as OrchestratorConfig['modelRouter'];
    }
  }

  /**
   * Set a custom approval handler for tool permissions
   *
   * This allows UI frameworks (like React/Ink) to provide their own
   * approval dialog implementation instead of using the default CLI handler.
   *
   * @param handler - Custom ApprovalHandler implementation
   */
  setApprovalHandler(handler: ApprovalHandler): void {
    if (this.permissionsMiddleware) {
      this.permissionsMiddleware.setApprovalHandler(handler);
      if (this.config.debug) {
        console.log('[Orchestrator] Custom approval handler set');
      }
    }
  }

  /**
   * Get the current approval handler
   */
  getApprovalHandler(): ApprovalHandler | undefined {
    return this.permissionsMiddleware?.getApprovalHandler();
  }

  /**
   * Set sub-agent event callback for real-time UI updates.
   * This allows UI frameworks (like React/Ink) to display sub-agent progress.
   *
   * @param callback - Function to receive sub-agent events
   */
  /**
   * Where one-line notices for the USER go (a TUI shows them above the prompt). The automatic project library (NEXUS_LIBRARIAN=auto) is the only source today;
   * notices that arrived before a callback was set are delivered now. Never throws.
   */
  setNoticeCallback(callback: ((text: string) => void) | undefined): void {
    this.noticeCallback = callback;
    if (!callback) return;
    const waiting = this.pendingNotices.splice(0);
    for (const t of waiting) { try { callback(t); } catch { /* a display problem never breaks a session */ } }
  }

  /**
   * The retry line (orchestrator/retryNotice.ts): `callback(notice)` when a provider call is waiting to be retried (a rate limit, a transient server or connection
   * error), `callback(null)` when that retry starts. Both the non-streaming middleware retry and the provider SDKs' own retry (the only one a streamed turn has,
   * observed through the SDK fetch) arrive here. Display only; the callback never throws into a request.
   */
  setRetryCallback(callback: ((notice: RetryNotice | null) => void) | undefined): void {
    this.retryUnsubscribe?.(); this.retryUnsubscribe = undefined;
    this.retryCallback = callback;
    if (callback) this.retryUnsubscribe = subscribeRetryNotices((n) => this.emitRetryNotice(n));
  }
  private retryCallback?: (notice: RetryNotice | null) => void;
  private retryUnsubscribe?: () => void;
  private emitRetryNotice(n: RetryNotice | null): void {
    try { this.retryCallback?.(n); } catch { /* a display problem never breaks a request */ }
  }
  /** What the middleware's `onRetry` is given: undefined while nobody listens (the middleware then adds nothing). */
  private retryHook(): ((n: RetryNotice | null) => void) | undefined {
    return this.retryCallback ? (n) => this.emitRetryNotice(n) : undefined;
  }

  private emitUserNotice(text: string): void {
    if (!this.noticeCallback) { if (this.pendingNotices.length < 5) this.pendingNotices.push(text); return; }
    try { this.noticeCallback(text); } catch { /* a display problem never breaks a session */ }
  }

  /** The in-process librarian server as a caller, or null (no MCP manager / the server is not connected). */
  private libraryCaller(): LibraryCaller | null {
    const m = this.mcpManager; if (!m) return null;
    try { if (!m.isServerConnected(LIBRARIAN_SERVER)) return null; } catch { return null; }
    return mcpLibraryCaller(m);
  }

  /**
   * AUTOMATIC PROJECT LIBRARY (NEXUS_LIBRARIAN=auto; config/projectLibrary.ts). Called right after the MCP surface is connected (createSession / resumeSession): the
   * in-process librarian server must exist for the call, and this is the moment the other surfaces connect. Fire-and-forget — the first prompt never waits for it.
   * Gated to a MAIN, INTERACTIVE session (see projectLibraryAutoGate); any "no" is silent. The ONE place the harness itself calls corpus_add: with the working
   * directory only (never a model-supplied path), never forced. Banks `library_auto {dir_hash, action, reason, files, ms}` (no path, no file name, no text).
   */
  private startProjectLibrary(projectPath: string, source: string | null | undefined): void {
    if (this.closedTools) return;
    try {
      if (librarianMode(process.env.NEXUS_LIBRARIAN) !== 'auto') return;   // dark: two string compares
      const gate = projectLibraryAutoGate({ surface: this.config.surface ?? process.env.CORTEX_SURFACE, source });
      if (!gate.ok) return;
      const call = this.libraryCaller(); if (!call) return;
      const sessionId = this.currentSessionId ?? 'unknown';
      void runProjectLibraryAuto({ cwd: projectPath, call }).then((o) => {
        try {
          const store = this.getDecisionStore();
          if (store) void store.recordEvent({ sessionId, kind: 'library_auto' as any, detail: { dir_hash: libraryDirHash(projectPath), action: o.action, reason: o.reason, files: o.files, ms: o.ms } as any }).catch(() => {});
          if (o.notice) this.emitUserNotice(o.notice);
        } catch { /* observability never breaks a session */ }
      }).catch(() => {});
    } catch { /* the automatic library never breaks a session */ }
  }

  /** The names of data sources the ontology surface sees in this directory, for the CORTEX.md Library section — only when a library is in scope here and NEXUS_ONTOLOGY is on; never connects, never values. */
  private async dataSourcesForInit(projectPath: string, input: { scope?: string } | undefined): Promise<string[]> {
    try {
      if (input?.scope === 'global' || !resolveOntology().using) return [];
      const m = this.mcpManager; if (!m || !m.isServerConnected('nexus-ontology')) return [];
      if (projectLibrarySection(projectPath) === null) return [];   // no library in scope: nothing is added, so nothing is asked
      const r = await Promise.race([mcpLibraryCaller(m, 'nexus-ontology')('data_detect', { dir: projectPath }), new Promise<null>((res) => setTimeout(() => res(null), 3000).unref?.())]);
      return r && !r.isError ? dataSourceNames(r.text) : [];
    } catch { return []; }
  }

  setSubAgentEventCallback(callback: SubAgentEventCallback): void {
    this.config.onSubAgentEvent = callback;
    // Callback is read dynamically when events are emitted,
    // so just updating the config is sufficient
    if (this.config.debug) {
      console.log('[Orchestrator] Sub-agent event callback set');
    }
  }

  /**
   * Get all registered permission policies
   *
   * @returns Array of registered policies
   */
  getPolicies(): ReadonlyArray<PermissionPolicy> {
    if (!this.permissionsMiddleware) {
      return [];
    }
    return this.permissionsMiddleware.getPolicies();
  }

  /**
   * Get audit log for current session or specific session
   *
   * @param sessionId - Optional session ID (defaults to current session)
   * @returns Array of audit entries
   */
  getAuditLog(sessionId?: string): PermissionAuditEntry[] {
    if (!this.permissionsMiddleware) {
      return [];
    }
    const sid = sessionId || this.currentSessionId;
    return this.permissionsMiddleware.getAuditLog(sid);
  }

  /**
   * Get audit statistics
   *
   * @returns Audit statistics or null if not available
   */
  async getAuditStatistics() {
    if (!this.permissionsMiddleware) {
      return null;
    }
    return await this.permissionsMiddleware.getStatistics();
  }

  /**
   * Get all denied operations across all sessions
   *
   * @returns Array of denied operations
   */
  async getAllDeniedOperations(): Promise<PermissionAuditEntry[]> {
    if (!this.permissionsMiddleware) {
      return [];
    }
    return await this.permissionsMiddleware.getAllDeniedOperations();
  }

  /**
   * Register a new permission policy
   *
   * @param policy - Policy to register
   */
  registerPolicy(policy: PermissionPolicy): void {
    if (!this.permissionsMiddleware) {
      throw new Error('Permissions middleware not available');
    }
    this.permissionsMiddleware.registerPolicy(policy);
    if (this.config.debug) {
      console.log(`[Orchestrator] Registered policy: ${policy.name}`);
    }
  }

  /**
   * Unregister a permission policy
   *
   * @param policyName - Name of policy to unregister
   * @returns True if policy was found and removed
   */
  unregisterPolicy(policyName: string): boolean {
    if (!this.permissionsMiddleware) {
      return false;
    }
    const result = this.permissionsMiddleware.unregisterPolicy(policyName);
    if (this.config.debug && result) {
      console.log(`[Orchestrator] Unregistered policy: ${policyName}`);
    }
    return result;
  }

  // ============================================================
  // LIFECYCLE HOOKS (docs/hooks.md) — the one place every surface reaches them
  // ============================================================

  /**
   * End the current session for the lifecycle hooks (SessionEnd, once per started session) without discarding it — a later turn on it
   * fires SessionStart(resume). The server's one-shot route calls this after each `cortex "…"` reply; cleanup() calls it on exit.
   */
  async endSession(reason: string = 'other'): Promise<void> {
    try { await this.hooks.endSession(reason); } catch { /* hooks never break a session */ }
  }

  /** Deferred SessionStart + UserPromptSubmit. Returns the block reason, or null to proceed. */
  private async runTurnStartHooks(content: string | any[]): Promise<string | null> {
    if (!this.hooks.enabled()) return null;
    try {
      await this.hooks.ensureStarted();
      if (process.env.CORTEX_RECALL === 'true') await this.queueRecallContext(content);   // built-in UserPromptSubmit source (dark)
      if (!this.hooks.has('UserPromptSubmit')) return null;
      const r = await this.hooks.fire('UserPromptSubmit', { prompt: flattenPromptText(content) });
      return r.blocked ? r.blocked.reason : null;
    } catch (e: any) {
      if (this.config.debug) console.warn(`[hooks] turn-start hooks failed: ${e?.message ?? e}`);
      return null;
    }
  }

  /** A finished commit-docs build (CORTEX_RECALL_COMMITS): numbers only, never a hash, path or message. */
  private recordCommitsBuild(r: { commits: number; weeks: number; ms: number; incremental: boolean; added: number }): void {
    try {
      const store = this.getDecisionStore(); if (!store) return;
      void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'recall_commits_build' as any, detail: { commits: r.commits, weeks: r.weeks, ms: r.ms, incremental: r.incremental, added: r.added } as any }).catch(() => {});
    } catch { /* observability never breaks recall */ }
  }

  /** The recall library slot for this prompt (NEXUS_LIBRARIAN=auto + the librarian server connected), or undefined. */
  private recallLibrarySlot(): ((query: string) => ReturnType<typeof librarySlotSearch>) | undefined {
    if (librarianMode(process.env.NEXUS_LIBRARIAN) !== 'auto') return undefined;   // dark: one string compare
    const call = this.libraryCaller(); if (!call) return undefined;
    const cwd = this.config.projectPath || process.cwd();
    const guard = (this.librarySlotGuard ??= new LibrarySlotGuard());
    const timeoutMs = librarySlotTimeoutMs();
    return async (query) => {
      const why = guard.allow(); if (why) return { hits: [], ms: 0, asked: false, skipped: why };
      const r = await librarySlotSearch({ query, cwd, call, timeoutMs });
      guard.record(r.ms, timeoutMs);
      return r;
    };
  }

  /** Prompt-time recall (docs/RECALL_STANDING_RULES_SPEC.md §3): queue the ranked memory hits as hook context for THIS turn. Fails open. */
  private async queueRecallContext(content: string | any[]): Promise<void> {
    try {
      this.recallSession ??= new RecallSession(recallMaxInjections(), recallMinScore());
      const librarySlot = this.recallLibrarySlot();
      const text = await recallForPrompt(flattenPromptText(content), this.hooks.sessionSource, this.recallSession, {
        projectDir: this.config.projectPath,
        // Engagement evidence banked per session (bench doctrine: an arm that cannot show its treatment fired is a second control). NO content: names, scores, sizes.
        onChosen: (hits, chars, mode, warm, ms, library) => {
          this.researchGateFor()?.engineSearch(stripMachineText(flattenPromptText(content)).replace(/\s+/g, ' ').slice(0, 500), hits.length);
          const store = this.getDecisionStore();
          if (!store) return;
          void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', detail: recallInjectedDetail(hits, chars, mode, warm, ms, library) as any }).catch(() => {});
        },
        // The library slot (NEXUS_LIBRARIAN=auto, the in-process server connected): one cited pointer into the project's own document library. Absent otherwise = no slot.
        ...(librarySlot ? { library: librarySlot } : {}),
        // Why NOTHING was injected (operator 12-08: "no event" must not be ambiguous): cap | no-hits | below-floor | cooldown | ineligible | error. No content.
        onSkipped: (reason, detail) => {
          const store = this.getDecisionStore();
          if (!store) return;
          void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'recall_skipped' as any, detail: recallSkippedDetail(reason, detail) as any }).catch(() => {});
        },
        onPointer: (chars, terms) => {
          const store = this.getDecisionStore();
          if (!store) return;
          void store.recordEvent({ sessionId: this.currentSessionId ?? 'unknown', kind: 'steering_injected', detail: { kind: 'recall-history-pointer', chars, terms } }).catch(() => {});
        },
        onCommitsBuild: (r) => this.recordCommitsBuild(r),
      });
      if (text) this.hooks.queueContext('UserPromptSubmit', text);
    } catch { /* recall never breaks a turn */ }
  }

  private hookBlockedText(reason: string): string {
    return `Prompt blocked by a UserPromptSubmit hook: ${reason}`;
  }

  /** The response for a prompt a UserPromptSubmit hook blocked: nothing reached the model or the history. */
  private hookBlockedResponse(reason: string): OrchestratorResponse {
    const model = this.getCurrentModel();
    return {
      messageId: uuidv4(),
      content: [{ type: 'text', text: this.hookBlockedText(reason) }],
      toolUses: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      model: { id: model?.id ?? this.currentModelId, provider: model?.provider ?? 'unknown' },
      metadata: { conversationId: this.currentConversationId, usedHelperModel: false, compactionTriggered: false, hookBlocked: { event: 'UserPromptSubmit', reason } },
    };
  }

  /**
   * Put queued hook context into this turn's user content (same channel as the repo-state / MCP harness notes), and REMEMBER it for that
   * message: every later request of the session carries it again on the same message (apiViewOf), the way Claude Code keeps hook context
   * in the conversation. Before (4.139.0) it rode only the turn's first request, so a session's 2nd turn no longer saw its SessionStart
   * block (m2 11-17). The stored history keeps the raw text; a resumed session gets SessionStart(resume) again instead.
   */
  private deliverHookContext(injectedContent: string | any[], uuid?: string): string | any[] {
    if (!this.hooks.hasPending()) return injectedContent;
    const text = this.hooks.drain();
    if (!text) return injectedContent;
    if (uuid) this.hookContextByUuid.set(uuid, text);
    if (Array.isArray(injectedContent)) { injectedContent.unshift({ type: 'text', text }); return injectedContent; }
    return [{ type: 'text', text }, { type: 'text', text: String(injectedContent) }];
  }

  /** Stop hooks at turn end (context waits for the next request). */
  private async runStopHooks(): Promise<void> {
    if (!this.hooks.has('Stop')) return;
    try { await this.hooks.fire('Stop', { stop_hook_active: false }); } catch { /* never breaks a turn */ }
  }

  /** The canonical (registry) name of a tool the model called — `grep` → `Grep`; MCP / unknown names unchanged. Matchers test this. */
  private canonicalToolName(name: string): string {
    const n = normalizeToolName(name);
    return toolFactory.getAllTools().find((t) => normalizeToolName(t.name) === n)?.name ?? name;
  }

  private researchGate: ResearchGateShadow | undefined;
  private researchGateSession = '';

  /**
   * CORTEX_RESEARCH_GATE (shadow): this session's gate, made on first use. Undefined, and nothing at all happens, when the lever is off, in a
   * sub-agent, with a closed tool list, or with no decision store to record into. It never changes what a loop sends, returns or stores.
   */
  private researchGateFor(): ResearchGateShadow | undefined {
    if (researchGateMode(process.env) === 'off') return undefined;
    if (this.closedTools || agentDepth() > 0 || process.env.CORTEX_SUBAGENT === '1') return undefined;
    const sessionId = this.currentSessionId || 'unknown';
    if (this.researchGate && this.researchGateSession === sessionId) return this.researchGate;
    if (!this.isRecordingEnabled() && !this.isLookupEnabled()) return undefined;
    try {
      // The gate's own writer on the same file: opening the shared `decisionStore` earlier than the session would makes other events appear
      // that are otherwise not recorded (the wall ladder writes only when the store is already open).
      let store: DecisionStore | undefined;
      this.researchGate = new ResearchGateShadow({
        projectPath: this.config.projectPath || this.config.workingDirectory || process.cwd(),
        record: (detail) => { void (store ??= new DecisionStore(this.decisionsStorePath(), undefined, this.pendingWrites)).recordEvent({ sessionId, kind: 'research_gate', detail }).catch(() => {}); },
        loadParser: async () => ((await import('@nexus-cortex/executors')) as { parseBashFileAccess?: ShellReadParser }).parseBashFileAccess,
      });
      this.researchGateSession = sessionId;
      return this.researchGate;
    } catch { return undefined; }
  }

  private researchGateTurnStart(): void {
    const gate = this.researchGateFor();
    if (!gate) return;
    gate.beginTurn();
    if (workRecallEnabled(process.env)) gate.notWired('engine: not wired (work recall)');
  }

  /** The calls of a batch that will really run: a format-rejected batch runs nothing; a plan-field reject, an armed loop block or the tool
   *  profile (the first request's orient step) stops its call. */
  private callsThatWillRun<T extends { id: string; name: string }>(calls: T[]): T[] {
    if (this.pendingFormatReject) return [];
    let loopBlocked = this.loopBlockTool;
    return calls.filter((c) => {
      if (this.pendingPlanFieldRejects.has(c.id)) return false;
      if (loopBlocked && c.name === loopBlocked) { loopBlocked = null; return false; }
      if (/^(?:bash|read|write|edit|multiedit|notebookedit)$/.test(normalizeToolName(c.name))
        && !isToolAllowedByProfile(c.name, (n) => toolFactory.getTool(n)?.discoveryTier, this.effectiveGuardProfile())) return false;
      return true;
    });
  }

  /**
   * handleToolCalls wrapped in PreToolUse / PostToolUse. Without tool hooks (and no queued context) this IS handleToolCalls.
   * PreToolUse runs for every call of the batch before the batch executes; a block (exit 2) returns stderr as that call's error result.
   * Context from tool hooks (and anything queued mid-turn, e.g. after a compaction) is appended to the batch's last tool result — the
   * same channel the decision-prior reminders use — so it reaches the very next request.
   */
  private async handleToolCallsWithHooks(
    toolUseBlocks: Array<{ id: string; name: string; input: any }>,
    signal: AbortSignal,
    structuredOutputState?: StructuredOutputTurnState,
  ): Promise<Array<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }>> {
    // Closed list: its own dispatch, ahead of every branch and guard below.
    if (this.closedTools) return this.runClosedCalls(toolUseBlocks, signal);
    const pre = this.hooks.has('PreToolUse');
    const post = this.hooks.has('PostToolUse');
    const gate = this.researchGateFor(); // shadow: judges the batch before it runs and reads its results; changes neither
    const execute = (calls: typeof toolUseBlocks) => (gate
      ? gate.around(this.callsThatWillRun(calls), () => this.handleToolCalls(calls, signal, structuredOutputState))
      : this.handleToolCalls(calls, signal, structuredOutputState));
    if (!pre && !post && !this.hooks.hasPending()) return execute(toolUseBlocks);
    const blocked: Array<{ tool_use_id: string; tool_name: string; content: string; is_error?: boolean; metadata?: any }> = [];
    const allowed: typeof toolUseBlocks = [];
    for (const b of toolUseBlocks) {
      if (pre) {
        const tool = this.canonicalToolName(b.name);
        const r = await this.hooks.fire('PreToolUse', { tool_name: tool, tool_input: b.input ?? {}, tool_use_id: b.id }, tool);
        if (r.blocked) {
          blocked.push({ tool_use_id: b.id, tool_name: b.name, content: `Blocked by a PreToolUse hook: ${r.blocked.reason}`, is_error: true, metadata: { hookBlocked: true } });
          continue;
        }
      }
      allowed.push(b);
    }
    const ran = allowed.length ? await execute(allowed) : [];
    if (post) {
      for (const r of ran) {
        const block = allowed.find((b) => b.id === r.tool_use_id);
        const tool = this.canonicalToolName(r.tool_name);
        await this.hooks.fire('PostToolUse', {
          tool_name: tool, tool_input: block?.input ?? {}, tool_use_id: r.tool_use_id,
          tool_response: truncateForPayload(String(r.content ?? '')), is_error: !!r.is_error,
        }, tool);
      }
    }
    const order = new Map(toolUseBlocks.map((b, i) => [b.id, i]));
    const all = [...blocked, ...ran].sort((a, b) => (order.get(a.tool_use_id) ?? 1e9) - (order.get(b.tool_use_id) ?? 1e9));
    const ctx = this.hooks.drain();
    if (ctx && all.length) {
      const last = all[all.length - 1]!;
      all[all.length - 1] = { ...last, content: `${last.content ?? ''}\n\n${ctx}` };
    }
    return all;
  }

  /**
   * Inject the per-turn "Repository State" harness-note (git branch / uncommitted
   * changes / recent commits + cross-agent staleness). Fires EVERY turn (git
   * state is turn-varying), unlike the turn-0-only MCP/command announcements.
   * Cache-safe: unshifted into the ephemeral user-turn content (uncached tail).
   */
  private injectRepoStateNote(injectedContent: unknown): void {
    if (!Array.isArray(injectedContent)) return;
    const gitRoot =
      process.env.PROJECT_ROOT ||
      this.config.projectPath ||
      this.config.workingDirectory ||
      process.cwd();
    const note = this.systemReminderInjector.buildGitContextSection(gitRoot);
    if (note) (injectedContent as any[]).unshift({ type: 'text', text: note });
  }

  /**
   * Inject the PM delegation hint for the auto-research subagent feature
   * (AUTORESEARCH_AGENTS). No-op when off or inside a subagent — the injector gates it.
   * Keeps the main model a clean PM: it learns it can delegate, not the tool surface.
   */
  private injectAutoResearchCapability(injectedContent: unknown): void {
    if (!Array.isArray(injectedContent)) return;
    const note = this.systemReminderInjector.buildAutoResearchCapabilitySection();
    if (note) (injectedContent as any[]).unshift({ type: 'text', text: note });
  }

  private buildDeferredToolAnnouncement(convention: 'snake_case' | 'PascalCase'): string | null {
    // Source from the SAME superset the SearchTools index uses — toolFactory PLUS the
    // separately-gathered MCP-management and context tools — or the harness-note never
    // tells the model that deferred setup tools (InitMcpConfig, InitCortexContext) exist.
    const allDiscoverable = [
      ...toolFactory.getAllTools(),
      ...this.getMcpManagementTools(),
      ...this.getContextManagementTools(),
    ];
    const deferred = this.toolFilter.getDeferredTools(allDiscoverable);
    if (deferred.length === 0) return null;

    const namingHandler = new ToolNamingHandler();
    const convert = (n: string) => namingHandler.convertName(n, convention);

    const TOOL_GROUPS: Record<string, string[]> = {
      'Session & History': [
        'ListSessions', 'LoadSession', 'SearchConversationHistory',
        'GetConversationSegment', 'ListCompactionBoundaries', 'RequestHistoricalContext',
        'CanonListSessions', 'CanonPullSession', 'SecretsList', 'SecretsSet',
      ],
      'Sandbox & Artifacts': [
        'CreateArtifactTool', 'InteractWithSandbox', 'ModifySandbox',
        'InspectSandbox', 'StopSandbox', 'SandboxTransfer',
      ],
      'Development': [
        'WorkspaceManager', 'PRAgent', 'TmuxSession', 'CodeExecute', 'NotebookEdit',
      ],
      'Workflow': [
        'TodoCreate', 'TodoUpdate', 'TodoList', 'ExitPlanMode',
        'AskUserQuestion', 'SlashCommand', 'Skill', 'EndTurn',
      ],
      'Web & Browse': [
        'WebSearch', 'WebFetch', 'Browse',
      ],
      'MCP Servers': [
        'InitMcpConfig', 'EnableMcpServer', 'DisableMcpServer', 'ConfigureMcpServer',
        'GetMcpConfig', 'ListAvailableMcpServers', 'SearchMcpServers',
      ],
      'Project Context': [
        'InitCortexContext',
      ],
    };

    const deferredSet = new Set(deferred.map(d => d.name));
    const descMap = new Map(deferred.map(d => [d.name, d.description]));
    const listed = new Set<string>();
    const lines: string[] = [];

    for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
      const groupTools = tools.filter(t => deferredSet.has(t));
      if (groupTools.length === 0) continue;
      lines.push(`\n${group}:`);
      for (const t of groupTools) {
        const desc = descMap.get(t) ?? '';
        const firstSentence = (desc.split('.')[0] ?? '').trim();
        lines.push(`- ${convert(t)} — ${firstSentence}`);
        listed.add(t);
      }
    }

    const ungrouped = deferred.filter(d => !listed.has(d.name));
    if (ungrouped.length > 0) {
      lines.push('\nOther:');
      for (const d of ungrouped) {
        const firstSentence = (d.description.split('.')[0] ?? '').trim();
        lines.push(`- ${convert(d.name)} — ${firstSentence}`);
      }
    }

    return `<harness-note source="automated-harness" from-user="false">\nThe following is automated context injected by the harness — NOT a message from the user. The tools below are available but their schemas are NOT loaded yet. To use any of them, call ${convert('SearchTools')} first to load the schema, then call the tool.\n${lines.join('\n')}\n</harness-note>`;
  }
}

/** True when a stored session already contains a tool result (any provider shape the history store keeps). Exported for tests. */
export function resumedHistoryHasToolResult(messages: readonly unknown[]): boolean {
  for (const raw of messages) {
    const m = raw as { type?: string; role?: string; message?: { role?: string; content?: unknown } ; content?: unknown };
    if (m?.type === 'tool' || m?.role === 'tool' || m?.message?.role === 'tool') return true;
    const content = m?.message?.content ?? m?.content;
    if (Array.isArray(content) && content.some((b) => (b as { type?: string })?.type === 'tool_result')) return true;
  }
  return false;
}

/** The server an MCP tool belongs to, for the turn-0 announcement (moved to ./mcpAnnouncement.ts; re-exported here for existing imports). */
export { mcpServerOfTool };
