/**
 * nexus-canon — portable agent memory in a git repo you own.
 *
 * The canonical agent history & memory store pipeline, standalone:
 * init (scaffold) → sync (native harness sessions → store, secret-scrubbed) →
 * translate (native → canonical line + projections, deterministic/incremental)
 * → list/pull (rehydrate anywhere) + artifacts (capability manifests) + graph
 * (project-scoped knowledge graphs). Dependency-free (Node built-ins; the
 * canonical record types come from @nexus-cortex/types — one type authority,
 * the format never forks). The nexus-cortex harness re-exports this package —
 * the CLI, any cron, and standalone users run ONE implementation.
 *
 * Spec: https://github.com/Spitfire-Products/nexus-cortex/blob/main/docs/CANON.md
 */
export { canonInit } from './canonInit.js';
export type { CanonInitOptions, CanonInitResult } from './canonInit.js';
export { canonSync } from './canonSync.js';
export type { CanonSyncOptions, CanonSyncResult } from './canonSync.js';
export { canonTranslate } from './canonTranslate.js';
export { IdleCollapser, SCHEDULED_TAGS, loadIdleTags, IDLE_RULE_VERSION, resolveIdleOptions, isReadOnlyShell, isReadOnlyToolUse, renderSpanText } from './canonIdle.js';
export type { IdleOptions, IdleStats } from './canonIdle.js';
export type { CanonTranslateOptions, CanonTranslateResult } from './canonTranslate.js';
export { canonList, canonPull, canonPullNative, canonPullNativeAll, canonSegments, claudeProjectSlug, discoverCanonSessions, findNativeSessions, stripThinkingSignatures } from './canonPull.js';
export type { CanonSegmentsOptions, CanonSegmentsResult } from './canonPull.js';
// Segments by compaction (2026-11-15): the segmented store layout, its index, detection and retrieval.
export {
  SegmentScanner, SegmentedWriter, writeSegmentedFromFiles, registerSegmentDetector, segmentDetectorFor, claudeCodeBoundary,
  chunkInfo, logicalPathOf, orderChunks, groupChunkFiles, isSegmentChunk, segmentIndexPath, readSegmentIndex, hasOldParts,
  segmentsOfFiles, segmentBytesOfFiles, segmentsOfStream, segmentLinesOfStream, fileLinesExact, renderSegments,
  SEGMENT_INDEX_FORMAT, DEFAULT_PART_BYTES,
  PlainPartWriter, DEFAULT_SEAL_BYTES, resolveSealBytes, compareChunkNames, oldPartsOf, renderSegmentIndex,
} from './canonSegments.js';
export type { BoundaryDetector, BoundaryInfo, SegmentFile, SegmentMeta, SegmentIndex, SegmentedWriteOptions, SegmentedWriteResult, ChunkInfo, StoredPart, AppendStats, PlainWriteOptions, PlainWriteResult } from './canonSegments.js';
export { canonRechunk } from './canonRechunk.js';
export type { CanonRechunkOptions, CanonRechunkResult } from './canonRechunk.js';
export type { CanonStoreOptions, CanonSession, CanonPullOptions, CanonPullResult, CanonPullNativeOptions, CanonPullNativeResult, CanonPullNativeAllOptions, CanonPullNativeAllResult } from './canonPull.js';
export { canonArtifacts } from './canonArtifacts.js';
export type { CanonArtifactsOptions, CanonArtifactsResult } from './canonArtifacts.js';
export { canonGraph, deriveProjectSessionMap, sessionProject } from './canonGraph.js';
export type { CanonGraphOptions, CanonGraphResult, ProjectEntry } from './canonGraph.js';
export { CANON_VERIFY_MJS, GITATTRIBUTES, STORE_DIRS, STORE_README, VERIFY_YML } from './scaffoldAssets.js';
export { buildTouchedIndex } from './canonTouched.js';
export { discoverArchivedCanonSessions, sessionLines, sidecarLines, type ArchivedSessionRef } from './canonArchiveRead.js';
export type { TouchedIndex } from './canonTouched.js';
export { extractCognition, readSessionCognitionRecords } from './canonCognition.js';
export type { CognitionOptions, CognitionNode, CognitionEdge, CognitionResult } from './canonCognition.js';
export { scrubSecrets } from './canonSync.js';
export { deriveToolInventory, toolCompatibility, sessionToolNames, sessionToolCalls, renderCompat, renderCapsule, morphToolCall, TOOL_CONCEPTS, ARG_MORPHISMS, HARNESSES } from './canonTools.js';
export type { ToolInventory, ToolCompatReport, ToolCallSamples, HarnessName, ArgMorph, MorphResult } from './canonTools.js';
export { loadHarnessSources } from './canonSync.js';
export type { HarnessSource } from './canonSync.js';
// Reactive canon capture: the in-process turn hook (browser analog) + the
// external-harness fs-watcher. Both ride the one canonSync spine.
export { scheduleCanonSync, flushCanonSync, canonAutoSyncConfig, __setCanonSyncRunner } from './canonSyncScheduler.js';
export type { CanonAutoSyncConfig } from './canonSyncScheduler.js';
export { canonWatch } from './canonWatch.js';
export { defaultCanonStore, LEGACY_CANON_STORE } from './storePath.js';
export type { CanonWatchOptions } from './canonWatch.js';
export { canonPipeline } from './canonPipeline.js';
export { DEFAULT_GRAPH_MIN_INTERVAL_MS, graphMinIntervalMs, lastGraphBuild, recordGraphBuild } from './canonPipeline.js';
export type { CanonPipelineResult, CanonPipelineOptions } from './canonPipeline.js';
// History docs + read-only search/graph queries (2026-12-08): the canon store as a recall corpus, usable without any harness.
export { buildHistoryDocs, defaultHistoryDir, listNativeStreams, nativeLines, projectRecord, parseHistoryDocName, historyShard, HISTORY_SHARDS, HISTORY_FORMAT } from './canonHistory.js';
export type { BuildHistoryOptions, BuildHistoryResult, NativeStream, Projected, RecordKind } from './canonHistory.js';
export { canonFind, parseTerms, renderFind } from './canonFind.js';
export type { FindOptions, FindHit, FindResult } from './canonFind.js';
export { openGraphQuery, graphWho, graphRelated, graphTimeline, loadGraphIndex, graphIds, sessionSpan, MEGA_SESSION_FILES } from './canonGraphQuery.js';
export type { GraphIndex, GraphQueryEnv, WhoResult, RelatedResult, TimelineResult } from './canonGraphQuery.js';
export { canonHistoryDocsCmd, canonFindCmd, canonWhoCmd, canonRelatedCmd, canonTimelineCmd } from './canonQueryCmd.js';
