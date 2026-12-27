export type GateMode = "auto" | "api" | "local";
export type ResolvedGateMode = "api" | "local";

export interface VmemTextBlock {
  readonly type: "text";
  readonly text: string;
}

export interface VmemImageBlock {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

export interface VmemGenericBlock {
  readonly type: string;
}

export type VmemContentBlock = VmemTextBlock | VmemImageBlock | VmemGenericBlock;

export interface VmemMessageLike {
  readonly role: string;
  readonly content?: unknown;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  /** Per-turn boilerplate marker; skipped from summarizer input when configured. */
  readonly customType?: string;
  /** Nested calls a codemode script made; used only to describe a folded handle. */
  readonly nestedCalls?: { calls?: Array<{ name?: string }> };
}

export interface VmemToolResultLike extends VmemMessageLike {
  readonly role: "toolResult";
  readonly toolCallId: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  readonly content?: unknown;
}

export interface EngineConfig {
  sessionId: string;
  storageRoot: string;
  hotWindowTurns: number;
  minHotWindowTurns: number;
  hotWindowMaxRatio: number;
  minBatchTokens: number;
  estimatedRemainingTurns: number;
  minimumRequestsSinceCompaction: number;
  firstCompactionRequestScale: number;
  cachePriceRatio: number;
  hardCeilingRatio: number;
  localHighWaterRatio: number;
  minFoldableTokens: number;
  mode: GateMode;
  enableHsaEmptyWrap: boolean;
  /** Maximum UTF-8 bytes returned by a single read_ref call (0 disables cap). */
  maxReadRefBytes: number;
  /** Economic folds stay within one generation until a new user boundary. */
  stableGeneration: boolean;
}

export type EngineConfigInput = Partial<EngineConfig> & {
  sessionId: string;
  storageRoot: string;
};

export interface RefRecord {
  refId: string;
  toolCallId: string;
  toolName: string;
  artifactKey: string;
  summaryTarget: string;
  filePath: string;
  lines: number;
  bytes: number;
  estimatedTokens: number;
  isError: boolean;
  foldable: boolean;
  createdAt: string;
  handle: string;
  contentSha256?: string;
}

export type ManifestStatus = "resident" | "folded" | "pinned" | "error";

export interface ManifestEntry {
  seq: number;
  refId: string;
  toolCallId: string;
  toolName: string;
  artifactKey: string;
  summaryTarget: string;
  lines: number;
  bytes: number;
  isError: boolean;
  status: ManifestStatus;
  timestamp: string;
}

export interface FoldedState {
  foldedMap: Record<string, string>;
  pinnedArtifacts: string[];
}

export interface EngineCheckpoint extends FoldedState {
  version: 1;
  sessionId: string;
  nextRefSeq: number;
  refs: Record<string, RefRecord>;
  toolCallToRef: Record<string, string>;
  manifest: ManifestEntry[];
  flushCount: number;
  faultCount: number;
  tokensSavedTotal: number;
  /** Measured request horizon, so a restart keeps what the session already showed. */
  horizon?: { intervals: number[]; sinceBoundary: number; window: number };
  cacheDebt?: { tokens: number };
  requestsSinceFlush?: number;
  userMessageCount?: number;
  /** Whether zero is an observed count, rather than an unknown legacy checkpoint. */
  userMessageCountKnown?: boolean;
}

export interface RuntimeContextInfo {
  contextWindow: number;
  provider?: string;
  baseUrl?: string;
  modelId?: string;
  systemPromptTokens?: number;
  /** Tool-definition tokens (schemas + descriptions): billed by the provider, absent from the system prompt. */
  toolTokens?: number;
  /** Optional runtime cache-read / input price ratio (e.g. model.cost.cacheRead / model.cost.input). */
  cachePriceRatio?: number;
  /** Optional runtime cache-write / input multiplier (e.g. 1.25 on Anthropic; defaults to 1.0). */
  cacheWriteMultiplier?: number;
  /** Optional adaptive minBatchTokens override derived from the active effective context window. */
  minBatchTokens?: number;
  /** Optional empirical chars-per-token ratio calibrated from provider usage (defaults to 4.0). */
  charsPerToken?: number;
  /** True when the active model reports non-zero API billing rates (distinguishes LAN proxies from free local rigs). */
  hasModelCost?: boolean;
  /** Raw active-session user count; projected messages can omit compacted history. */
  sessionUserMessageCount?: number;
}

export type GateDecisionReason =
  | "break_even"
  | "hard_ceiling"
  | "local_high_water"
  | "below_min_batch"
  | "not_profitable"
  | "below_high_water"
  | "no_candidates";

export interface GateDecision {
  shouldFlush: boolean;
  mode: ResolvedGateMode;
  reason: GateDecisionReason;
  coldTokensB: number;
  suffixTokensS: number;
  totalTokens: number;
  contextWindow: number;
  expectedSavings: number;
  recomputePenalty: number;
  /** Set when the gate said flush but the engine suppressed it. */
  suppressedBy?: "debt" | "cooldown" | "generation";
}

export interface RecordToolResultInput {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  content: readonly VmemContentBlock[];
  isError: boolean;
  parentToolCallId?: string;
}

export interface RecordToolResultOutput {
  refRecord?: RefRecord;
  wrappedContent?: VmemTextBlock[];
  didWrapHsa: boolean;
  detectedFault: boolean;
  pinnedArtifactKey?: string;
}

export interface ProjectMessagesResult<TMessage extends VmemMessageLike> {
  messages: TMessage[];
  didFlush: boolean;
  didModify: boolean;
  foldedInBatch: number;
  reclaimedTokens: number;
  gateDecision: GateDecision;
  foldedRefs: RefRecord[];
  checkpoint?: EngineCheckpoint;
}

export interface EmergencyFoldEstimate {
  canFold: boolean;
  candidateCount: number;
  reclaimableTokens: number;
  projectedTokensBefore: number;
  projectedTokensAfter: number;
}

export interface ForceBatchFoldResult<TMessage extends VmemMessageLike> {
  messages: TMessage[];
  didFlush: boolean;
  foldedCount: number;
  reclaimedTokens: number;
  foldedRefs: RefRecord[];
  checkpoint?: EngineCheckpoint;
}

export interface PageInResult {
  found: boolean;
  isManifest: boolean;
  refId: string;
  text: string;
  ref?: RefRecord;
  artifactKey?: string;
  pinned: boolean;
  faultRecorded: boolean;
  truncated?: boolean;
  nextStartLine?: number;
  checkpoint?: EngineCheckpoint;
}

export interface EngineStats {
  sessionId: string;
  mode: GateMode;
  refsCount: number;
  foldedCount: number;
  pinnedCount: number;
  flushCount: number;
  faultCount: number;
  tokensSavedTotal: number;
  horizonSamples: number;
  cacheDebtTokens: number;
  pinnedArtifacts: string[];
}

export interface MeterSnapshotInput {
  didFlush?: boolean;
  flushCount?: number;
  faultCount?: number;
  pinnedCount?: number;
  foldedCount?: number;
}

export interface MeterTurnRecord {
  turn: number;
  timestamp: string;
  promptTokens: number;
  lcpTokens: number;
  cacheHitTokens: number;
  hitRate: number;
  isFirstTurn: boolean;
  didFlush: boolean;
  cumulativePromptTokens: number;
  cumulativeCacheHitTokens: number;
  cumulativeHitRate: number;
  flushCount: number;
  faultCount: number;
  pinnedCount: number;
  foldedCount: number;
}

export interface MeterStats {
  turns: number;
  lastTurnHitRate: number;
  cumulativePromptTokens: number;
  cumulativeCacheHitTokens: number;
  cumulativeHitRate: number;
  warmTurns: number;
  warmCumulativeHitRate: number;
  flushCount: number;
  faultCount: number;
  pinnedCount: number;
  foldedCount: number;
}
