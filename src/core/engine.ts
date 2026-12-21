import {
  DEFAULT_ENGINE_SETTINGS,
  estimateMessageTokens,
  estimateTextTokens,
  evaluateGate,
} from "./gate.ts";
import { applyHsaEmptyWrapper } from "./hsa.ts";
import {
  extractArtifactInfo,
  formatPagedOutHandle,
  formatRefId,
  VirtualContextStore,
} from "./store.ts";
import type {
  EmergencyFoldEstimate,
  EngineCheckpoint,
  EngineConfig,
  EngineConfigInput,
  EngineStats,
  ForceBatchFoldResult,
  ManifestEntry,
  PageInResult,
  ProjectMessagesResult,
  RecordToolResultInput,
  RecordToolResultOutput,
  RefRecord,
  RuntimeContextInfo,
  VctxContentBlock,
  VctxMessageLike,
  VctxTextBlock,
  VctxToolResultLike,
} from "./types.ts";

const SHELL_ERROR_PATTERN = /\b(?:command exited with code|exit code:)\s+[1-9]\d*\b/i;
const SHELL_TOOLS = new Set(["bash", "powershell", "exec", "shell"]);

function isToolResultMessage(message: VctxMessageLike): message is VctxToolResultLike {
  return message.role === "toolResult" && typeof message.toolCallId === "string" && message.toolCallId.length > 0;
}

function isTextBlock(block: unknown): block is VctxTextBlock {
  return (
    block !== null &&
    typeof block === "object" &&
    (block as Record<string, unknown>).type === "text" &&
    typeof (block as Record<string, unknown>).text === "string"
  );
}

function extractTextAndMedia(content: unknown): { text: string; hasNonText: boolean } {
  if (typeof content === "string") {
    return { text: content, hasNonText: false };
  }
  if (!Array.isArray(content)) {
    return { text: "", hasNonText: false };
  }
  const parts: string[] = [];
  let hasNonText = false;
  for (const item of content) {
    if (isTextBlock(item)) {
      parts.push(item.text);
    } else {
      hasNonText = true;
    }
  }
  return { text: parts.join("\n"), hasNonText };
}

function isShellErrorOutput(toolName: string, text: string): boolean {
  if (!SHELL_TOOLS.has(toolName.trim().toLowerCase())) {
    return false;
  }
  return SHELL_ERROR_PATTERN.test(text);
}

export interface HotWindowOptions {
  projectedTokensPerMessage?: readonly number[];
  maxHotTokens?: number;
  minHotTurns?: number;
}

/**
 * Returns the first index belonging to the hot recency window.
 * Bounded by BOTH `hotWindowTurns` AND optional `maxHotTokens` (while always protecting
 * at least `minHotTurns` trailing assistant turns) so large tool payloads on tight windows
 * cannot lock 90%+ of the context inside the hot zone.
 */
export function computeHotStartIndex(
  messages: readonly VctxMessageLike[],
  hotWindowTurns: number,
  options: HotWindowOptions = {},
): number {
  if (hotWindowTurns <= 0) {
    return messages.length;
  }

  const minHotTurns = Math.min(hotWindowTurns, Math.max(1, options.minHotTurns ?? 2));
  const maxHotTokens =
    options.maxHotTokens !== undefined &&
    Number.isFinite(options.maxHotTokens) &&
    options.maxHotTokens > 0
      ? options.maxHotTokens
      : undefined;

  let turnsSeen = 0;
  let hotTokens = 0;
  let lastTurnStartIndex = messages.length;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    hotTokens += options.projectedTokensPerMessage?.[i] ?? 0;

    if (msg && msg.role === "assistant") {
      // If including this older turn would exceed maxHotTokens and we already protected
      // at least minHotTurns newer turns, keep the cut at the newer turn boundary.
      if (
        maxHotTokens !== undefined &&
        turnsSeen >= minHotTurns &&
        hotTokens > maxHotTokens &&
        lastTurnStartIndex < messages.length
      ) {
        return lastTurnStartIndex;
      }

      turnsSeen += 1;
      lastTurnStartIndex = i;

      if (turnsSeen >= hotWindowTurns) {
        return i;
      }
    }
  }

  return 0;
}

interface ColdCandidate {
  index: number;
  toolCallId: string;
  ref: RefRecord;
  rawTokens: number;
  savingsTokens: number;
}

function isCheckpointObject(value: unknown): value is EngineCheckpoint {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    obj.version === 1 &&
    typeof obj.sessionId === "string" &&
    typeof obj.nextRefSeq === "number" &&
    obj.foldedMap !== null &&
    typeof obj.foldedMap === "object" &&
    Array.isArray(obj.pinnedArtifacts) &&
    obj.refs !== null &&
    typeof obj.refs === "object" &&
    obj.toolCallToRef !== null &&
    typeof obj.toolCallToRef === "object" &&
    Array.isArray(obj.manifest)
  );
}

export class VirtualContextEngine {
  readonly config: EngineConfig;
  readonly store: VirtualContextStore;

  private nextRefSeq = 1;
  private foldedMap: Record<string, string> = {};
  private pinnedArtifacts = new Set<string>();
  private refs: Record<string, RefRecord> = {};
  private toolCallToRef: Record<string, string> = {};
  private manifest: ManifestEntry[] = [];
  private flushCount = 0;
  private faultCount = 0;
  private tokensSavedTotal = 0;

  constructor(configInput: EngineConfigInput) {
    this.config = {
      ...DEFAULT_ENGINE_SETTINGS,
      ...configInput,
    };
    this.store = new VirtualContextStore(this.config.storageRoot, this.config.sessionId);
  }

  recordAndWrapToolResult(input: RecordToolResultInput): RecordToolResultOutput {
    let effectiveContent: readonly VctxContentBlock[] = input.content;
    let wrappedTextContent: VctxTextBlock[] | undefined;
    let didWrapHsa = false;

    if (this.config.enableHsaEmptyWrap) {
      const hsa = applyHsaEmptyWrapper(input.toolName, input.content, input.isError);
      if (hsa.wrapped && hsa.content) {
        effectiveContent = hsa.content;
        wrappedTextContent = hsa.content;
        didWrapHsa = true;
      }
    }

    // Nested calls (e.g. inside codemode) never appear as top-level transcript toolResults.
    if (input.parentToolCallId) {
      return {
        wrappedContent: wrappedTextContent,
        didWrapHsa,
        detectedFault: false,
      };
    }

    // read_ref results are demand-paged tail payloads and must never be recursively folded.
    if (input.toolName === "read_ref") {
      return {
        wrappedContent: wrappedTextContent,
        didWrapHsa,
        detectedFault: false,
      };
    }

    const { text: rawText, hasNonText } = extractTextAndMedia(effectiveContent);
    const { artifactKey, summaryTarget } = extractArtifactInfo(input.toolName, input.input);

    // Fault detection: re-reading an artifact that was previously folded pins it without
    // mutating the historical folded handle.
    let detectedFault = false;
    if (this.hasFoldedArtifact(artifactKey)) {
      detectedFault = true;
      this.faultCount += 1;
      this.pinnedArtifacts.add(artifactKey);
    }

    const existingRefId = this.toolCallToRef[input.toolCallId];
    if (existingRefId && this.refs[existingRefId]) {
      return {
        refRecord: this.refs[existingRefId],
        wrappedContent: wrappedTextContent,
        didWrapHsa,
        detectedFault,
        pinnedArtifactKey: detectedFault ? artifactKey : undefined,
      };
    }

    const seq = this.nextRefSeq++;
    const refId = formatRefId(seq);
    const written = this.store.writeRef(refId, rawText);
    const estimatedTokens = estimateTextTokens(rawText);
    const isErrorPayload = input.isError || isShellErrorOutput(input.toolName, rawText);
    const handle = formatPagedOutHandle(
      refId,
      input.toolName,
      summaryTarget,
      written.lines,
      written.bytes,
    );
    const handleTokens = estimateTextTokens(handle);
    const foldable =
      !isErrorPayload &&
      !hasNonText &&
      estimatedTokens >= this.config.minFoldableTokens &&
      estimatedTokens > handleTokens;

    const timestamp = new Date().toISOString();
    const record: RefRecord = {
      refId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      artifactKey,
      summaryTarget,
      filePath: written.filePath,
      lines: written.lines,
      bytes: written.bytes,
      estimatedTokens,
      isError: isErrorPayload,
      foldable,
      createdAt: timestamp,
      handle,
    };

    this.refs[refId] = record;
    this.toolCallToRef[input.toolCallId] = refId;
    this.manifest.push({
      seq,
      refId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      artifactKey,
      summaryTarget,
      lines: written.lines,
      bytes: written.bytes,
      isError: isErrorPayload,
      status: isErrorPayload ? "error" : this.pinnedArtifacts.has(artifactKey) ? "pinned" : "resident",
      timestamp,
    });

    return {
      refRecord: record,
      wrappedContent: wrappedTextContent,
      didWrapHsa,
      detectedFault,
      pinnedArtifactKey: detectedFault ? artifactKey : undefined,
    };
  }

  projectMessages<TMessage extends VctxMessageLike>(
    messages: readonly TMessage[],
    runtimeInfo: RuntimeContextInfo,
  ): ProjectMessagesResult<TMessage> {
    let analysis = this.analyzeColdCandidates(messages, runtimeInfo);
    let gateDecision = this.evaluateCandidatesGate(analysis, runtimeInfo);

    // When forced by a hard ceiling or local high-water mark (not normal break-even),
    // fold more deeply in that single forced flush (narrowing the hot token cap to 15%
    // while strictly preserving minHotWindowTurns, errors, and pinned artifacts) so tight
    // budgets take fewer deep flushes instead of bouncing off the ceiling repeatedly.
    const deepHotRatio = Math.min(this.config.hotWindowMaxRatio, 0.15);
    const atForcedCeiling =
      gateDecision.reason === "hard_ceiling" ||
      gateDecision.reason === "local_high_water" ||
      (gateDecision.reason === "below_min_batch" &&
        runtimeInfo.contextWindow > 0 &&
        ((gateDecision.mode === "api" &&
          analysis.totalTokens >= runtimeInfo.contextWindow * this.config.hardCeilingRatio) ||
          (gateDecision.mode === "local" &&
            analysis.totalTokens / runtimeInfo.contextWindow >= this.config.localHighWaterRatio)));

    if (atForcedCeiling && deepHotRatio < this.config.hotWindowMaxRatio) {
      const deepAnalysis = this.analyzeColdCandidates(messages, runtimeInfo, deepHotRatio);
      const deepDecision = this.evaluateCandidatesGate(deepAnalysis, runtimeInfo);
      if (deepDecision.shouldFlush && deepAnalysis.candidates.length > 0) {
        analysis = deepAnalysis;
        gateDecision = deepDecision;
      }
    }

    let didFlush = false;
    let foldedInBatch = 0;
    let reclaimedTokens = 0;

    if (gateDecision.shouldFlush && analysis.candidates.length > 0) {
      for (const candidate of analysis.candidates) {
        this.foldedMap[candidate.toolCallId] = candidate.ref.handle;
        this.updateManifestStatus(candidate.ref.refId, "folded");
        reclaimedTokens += candidate.savingsTokens;
        foldedInBatch += 1;
      }
      this.flushCount += 1;
      this.tokensSavedTotal += reclaimedTokens;
      didFlush = true;
    }

    const applied = this.applyFoldedMap(messages);

    return {
      messages: applied.messages,
      didFlush,
      didModify: applied.didModify,
      foldedInBatch,
      reclaimedTokens,
      gateDecision,
      checkpoint: didFlush ? this.exportCheckpoint() : undefined,
    };
  }

  pageInAndPin(refId: string, startLine?: number, endLine?: number): PageInResult {
    const trimmed = refId.trim();
    if (trimmed === "manifest") {
      const formatted = this.store.formatManifest(this.manifest, startLine, endLine);
      const rangeHeader =
        startLine !== undefined || endLine !== undefined
          ? `[L2 Manifest | lines ${formatted.startLine}-${formatted.endLine} of ${formatted.totalLines}]\n`
          : `[L2 Manifest | ${this.manifest.length} entries]\n`;
      return {
        found: true,
        isManifest: true,
        refId: "manifest",
        text: `${rangeHeader}${formatted.text}`,
        pinned: false,
        faultRecorded: false,
      };
    }

    const ref = this.refs[trimmed];
    const readResult = this.store.readRef(trimmed, startLine, endLine);
    if (!readResult.found) {
      return {
        found: false,
        isManifest: false,
        refId: trimmed,
        text: readResult.error ?? `Reference "${trimmed}" not found.`,
        pinned: false,
        faultRecorded: false,
      };
    }

    let pinned = false;
    let faultRecorded = false;
    let artifactKey: string | undefined;

    if (ref) {
      artifactKey = ref.artifactKey;
      // Cache-safe fault pinning: NEVER remove ref.toolCallId from foldedMap.
      this.pinnedArtifacts.add(ref.artifactKey);
      pinned = true;
      if (Object.prototype.hasOwnProperty.call(this.foldedMap, ref.toolCallId)) {
        this.faultCount += 1;
        faultRecorded = true;
      }
      this.updateManifestStatus(ref.refId, "pinned");
    }

    const headerLabel = ref ? `${ref.toolName} ${ref.summaryTarget}` : trimmed;
    const header = `[Ref #${trimmed} | ${headerLabel} | lines ${readResult.startLine}-${readResult.endLine} of ${readResult.totalLines}]`;

    return {
      found: true,
      isManifest: false,
      refId: trimmed,
      text: `${header}\n${readResult.text}`,
      ref,
      artifactKey,
      pinned,
      faultRecorded,
      checkpoint: pinned ? this.exportCheckpoint() : undefined,
    };
  }

  canEmergencyFold<TMessage extends VctxMessageLike>(
    messages: readonly TMessage[],
    runtimeInfo: RuntimeContextInfo,
  ): EmergencyFoldEstimate {
    const { candidates, totalTokens } = this.analyzeColdCandidates(messages, runtimeInfo);
    let reclaimableTokens = 0;
    for (const candidate of candidates) {
      reclaimableTokens += candidate.savingsTokens;
    }
    const projectedTokensAfter = Math.max(0, totalTokens - reclaimableTokens);
    const minBatch = runtimeInfo.minBatchTokens ?? this.config.minBatchTokens;
    const ceiling = runtimeInfo.contextWindow > 0 ? runtimeInfo.contextWindow * 0.92 : Infinity;
    const meaningfulBatch = reclaimableTokens >= minBatch || totalTokens >= runtimeInfo.contextWindow * 0.95;
    return {
      canFold: candidates.length > 0 && reclaimableTokens > 0 && meaningfulBatch && projectedTokensAfter < ceiling,
      candidateCount: candidates.length,
      reclaimableTokens,
      projectedTokensBefore: totalTokens,
      projectedTokensAfter,
    };
  }

  forceBatchFold<TMessage extends VctxMessageLike>(
    messages: readonly TMessage[],
    runtimeInfo: RuntimeContextInfo,
  ): ForceBatchFoldResult<TMessage> {
    const { candidates } = this.analyzeColdCandidates(messages, runtimeInfo);
    let foldedCount = 0;
    let reclaimedTokens = 0;

    if (candidates.length > 0) {
      for (const candidate of candidates) {
        this.foldedMap[candidate.toolCallId] = candidate.ref.handle;
        this.updateManifestStatus(candidate.ref.refId, "folded");
        reclaimedTokens += candidate.savingsTokens;
        foldedCount += 1;
      }
      this.flushCount += 1;
      this.tokensSavedTotal += reclaimedTokens;
    }

    const applied = this.applyFoldedMap(messages);
    return {
      messages: applied.messages,
      didFlush: foldedCount > 0,
      foldedCount,
      reclaimedTokens,
      checkpoint: foldedCount > 0 ? this.exportCheckpoint() : undefined,
    };
  }

  pinArtifact(artifactKey: string): boolean {
    const trimmed = artifactKey.trim();
    if (!trimmed) {
      return false;
    }
    const alreadyPinned = this.pinnedArtifacts.has(trimmed);
    this.pinnedArtifacts.add(trimmed);
    return !alreadyPinned;
  }

  unpinArtifact(artifactKey: string): boolean {
    return this.pinnedArtifacts.delete(artifactKey.trim());
  }

  isPinned(artifactKey: string): boolean {
    return this.pinnedArtifacts.has(artifactKey);
  }

  getPinnedArtifacts(): string[] {
    return [...this.pinnedArtifacts].sort();
  }

  getFoldedMap(): Readonly<Record<string, string>> {
    return { ...this.foldedMap };
  }

  getManifestText(startLine?: number, endLine?: number): string {
    return this.store.formatManifest(this.manifest, startLine, endLine).text;
  }

  getStats(): EngineStats {
    return {
      sessionId: this.config.sessionId,
      mode: this.config.mode,
      refsCount: Object.keys(this.refs).length,
      foldedCount: Object.keys(this.foldedMap).length,
      pinnedCount: this.pinnedArtifacts.size,
      flushCount: this.flushCount,
      faultCount: this.faultCount,
      tokensSavedTotal: this.tokensSavedTotal,
      pinnedArtifacts: this.getPinnedArtifacts(),
    };
  }

  exportCheckpoint(): EngineCheckpoint {
    const refsCopy: Record<string, RefRecord> = {};
    for (const [id, record] of Object.entries(this.refs)) {
      refsCopy[id] = { ...record };
    }
    return {
      version: 1,
      sessionId: this.config.sessionId,
      nextRefSeq: this.nextRefSeq,
      foldedMap: { ...this.foldedMap },
      pinnedArtifacts: this.getPinnedArtifacts(),
      refs: refsCopy,
      toolCallToRef: { ...this.toolCallToRef },
      manifest: this.manifest.map((entry) => ({ ...entry })),
      flushCount: this.flushCount,
      faultCount: this.faultCount,
      tokensSavedTotal: this.tokensSavedTotal,
    };
  }

  restoreFromCheckpoints(entries: readonly unknown[]): boolean {
    let latest: EngineCheckpoint | undefined;
    for (const entry of entries) {
      if (isCheckpointObject(entry)) {
        latest = entry;
      }
    }
    if (!latest) {
      return false;
    }

    this.nextRefSeq = latest.nextRefSeq;
    this.foldedMap = { ...latest.foldedMap };
    this.pinnedArtifacts = new Set(latest.pinnedArtifacts);
    this.refs = {};
    for (const [id, record] of Object.entries(latest.refs)) {
      this.refs[id] = { ...record };
    }
    this.toolCallToRef = { ...latest.toolCallToRef };
    this.manifest = latest.manifest.map((entry) => ({ ...entry }));
    this.flushCount = latest.flushCount;
    this.faultCount = latest.faultCount;
    this.tokensSavedTotal = latest.tokensSavedTotal;
    return true;
  }

  private hasFoldedArtifact(artifactKey: string): boolean {
    for (const toolCallId of Object.keys(this.foldedMap)) {
      const refId = this.toolCallToRef[toolCallId];
      if (!refId) continue;
      const ref = this.refs[refId];
      if (ref && ref.artifactKey === artifactKey) {
        return true;
      }
    }
    return false;
  }

  private updateManifestStatus(refId: string, status: ManifestEntry["status"]): void {
    const entry = this.manifest.find((item) => item.refId === refId);
    if (entry && entry.status !== "error") {
      entry.status = status;
    }
  }

  private ensureColdRefForHistoricalMessage(message: VctxToolResultLike): RefRecord | undefined {
    const existingId = this.toolCallToRef[message.toolCallId];
    if (existingId && this.refs[existingId]) {
      return this.refs[existingId];
    }

    const toolName = message.toolName ?? "tool";
    if (toolName === "read_ref" || message.isError === true) {
      return undefined;
    }

    const { text, hasNonText } = extractTextAndMedia(message.content);
    if (hasNonText || isShellErrorOutput(toolName, text)) {
      return undefined;
    }

    const estimatedTokens = estimateTextTokens(text);
    if (estimatedTokens < this.config.minFoldableTokens) {
      return undefined;
    }

    const recorded = this.recordAndWrapToolResult({
      toolCallId: message.toolCallId,
      toolName,
      input: {},
      content: [{ type: "text", text }],
      isError: false,
    });
    return recorded.refRecord;
  }

  private evaluateCandidatesGate(
    analysis: {
      candidates: ColdCandidate[];
      projectedTokensPerMessage: number[];
      totalTokens: number;
    },
    runtimeInfo: RuntimeContextInfo,
  ) {
    let coldTokensB = 0;
    let suffixTokensS = 0;

    if (analysis.candidates.length > 0) {
      for (const candidate of analysis.candidates) {
        coldTokensB += candidate.savingsTokens;
      }
      const earliestIndex = analysis.candidates[0]!.index;
      for (let j = earliestIndex + 1; j < analysis.projectedTokensPerMessage.length; j++) {
        suffixTokensS += analysis.projectedTokensPerMessage[j] ?? 0;
      }
    }

    return evaluateGate({
      coldTokensB,
      suffixTokensS,
      totalTokens: analysis.totalTokens,
      runtime: runtimeInfo,
      config: this.config,
    });
  }

  private analyzeColdCandidates<TMessage extends VctxMessageLike>(
    messages: readonly TMessage[],
    runtimeInfo: RuntimeContextInfo,
    hotWindowMaxRatioOverride?: number,
  ): {
    candidates: ColdCandidate[];
    projectedTokensPerMessage: number[];
    totalTokens: number;
  } {
    const charsPerToken = runtimeInfo.charsPerToken ?? 4;
    const projectedTokensPerMessage = new Array<number>(messages.length);
    let totalTokens = runtimeInfo.systemPromptTokens ?? 0;

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      let msgTokens: number;
      if (
        isToolResultMessage(msg) &&
        Object.prototype.hasOwnProperty.call(this.foldedMap, msg.toolCallId)
      ) {
        const handle = this.foldedMap[msg.toolCallId]!;
        msgTokens = estimateTextTokens(handle, charsPerToken) + 4;
      } else {
        msgTokens = estimateMessageTokens(msg, charsPerToken);
      }
      projectedTokensPerMessage[i] = msgTokens;
      totalTokens += msgTokens;
    }

    const effectiveHotRatio = hotWindowMaxRatioOverride ?? this.config.hotWindowMaxRatio;
    const maxHotTokens =
      runtimeInfo.contextWindow > 0 && effectiveHotRatio > 0
        ? Math.floor(runtimeInfo.contextWindow * effectiveHotRatio)
        : undefined;
    const hotStartIndex = computeHotStartIndex(messages, this.config.hotWindowTurns, {
      projectedTokensPerMessage,
      maxHotTokens,
      minHotTurns: this.config.minHotWindowTurns,
    });
    const candidates: ColdCandidate[] = [];

    for (let i = 0; i < hotStartIndex; i++) {
      const msg = messages[i]!;
      if (!isToolResultMessage(msg)) {
        continue;
      }
      if (msg.isError === true) {
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(this.foldedMap, msg.toolCallId)) {
        continue;
      }
      if (msg.toolName === "read_ref") {
        continue;
      }

      const ref = this.ensureColdRefForHistoricalMessage(msg);
      if (!ref || !ref.foldable || ref.isError) {
        continue;
      }
      if (this.pinnedArtifacts.has(ref.artifactKey)) {
        continue;
      }

      const rawTokens = projectedTokensPerMessage[i] ?? 0;
      const handleTokens = estimateTextTokens(ref.handle, charsPerToken) + 4;
      const savingsTokens = rawTokens - handleTokens;
      if (savingsTokens <= 0) {
        continue;
      }

      candidates.push({
        index: i,
        toolCallId: msg.toolCallId,
        ref,
        rawTokens,
        savingsTokens,
      });
    }

    return { candidates, projectedTokensPerMessage, totalTokens };
  }

  private applyFoldedMap<TMessage extends VctxMessageLike>(
    messages: readonly TMessage[],
  ): { messages: TMessage[]; didModify: boolean } {
    let didModify = false;
    const projected = messages.map((msg) => {
      if (
        isToolResultMessage(msg) &&
        Object.prototype.hasOwnProperty.call(this.foldedMap, msg.toolCallId)
      ) {
        didModify = true;
        const handle = this.foldedMap[msg.toolCallId]!;
        const replacement: VctxTextBlock[] = [{ type: "text", text: handle }];
        return {
          ...msg,
          content: replacement,
        } as TMessage;
      }
      return msg;
    });

    return { messages: projected, didModify };
  }
}
