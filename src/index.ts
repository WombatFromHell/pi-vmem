import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CompactionResult,
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { hasExplicitOverride, parseVmemConfig, resolveVmemConfig } from "./core/config.ts";
import {
  computeAdaptiveMinBatchTokens,
  DEFAULT_ENGINE_SETTINGS,
  detectGateMode,
  estimateMessagesTokens,
  estimateTextTokens,
  OwnCacheMeter,
  VirtualContextEngine,
  VirtualContextStore,
  type EngineConfigInput,
  type GateDecisionReason,
  type RuntimeContextInfo,
  type VmemMessageLike,
} from "./core/index.ts";
import { buildDeterministicSummary, summaryBudgetChars } from "./core/compaction-summary.ts";
import { calibrateCharsPerToken, estimateMessageContentChars } from "./core/token-estimate.ts";
import { recallExpand, recallRowNumbers, recallSearch } from "./core/recall.ts";

const CHECKPOINT_ENTRY_TYPE = "vmem-checkpoint";
// shortcut: sessions written before the vctx -> vmem rename carry the old customType; still read
// them so resumed sessions keep their fold state. Drop once no live session predates the rename.
const LEGACY_CHECKPOINT_ENTRY_TYPES = new Set(["vctx-checkpoint"]);
const STATUS_KEY = "vmem";
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;
const MS_PER_DAY = 86_400_000;

const ReadRefParams = Type.Object({
  id: Type.String({
    description:
      'Reference ID to retrieve (e.g. "obs_001") or "manifest" for the L2 session event ledger.',
  }),
  startLine: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: "Optional 1-indexed inclusive starting line number.",
    }),
  ),
  endLine: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: "Optional 1-indexed inclusive ending line number.",
    }),
  ),
});

const RecallParams = Type.Object({
  query: Type.Optional(
    Type.String({
      description:
        "OR search terms over the session's recallable rows (active lineage). Use either query or expand, not both.",
    }),
  ),
  expand: Type.Optional(
    Type.Array(Type.Integer({ minimum: 1 }), {
      maxItems: 5,
      description:
        "Row numbers (#N from a previous search) to expand to full text. Max 5 rows per call.",
    }),
  ),
  startLine: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: "Optional 1-indexed starting line within each expanded row.",
    }),
  ),
  endLine: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: "Optional 1-indexed ending line within each expanded row.",
    }),
  ),
});

const CONFIG_PATH =
  process.env.VMEM_CONFIG_PATH?.trim() ||
  path.join(os.homedir(), ".pi", "agent", "pi-vmem-config.json");

function loadFileConfig() {
  try {
    return parseVmemConfig(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

const FILE_CONFIG = loadFileConfig();
const vmemConfig = () => resolveVmemConfig(FILE_CONFIG, process.env);
function buildConfig(sessionId: string, cwd: string): EngineConfigInput {
  return {
    sessionId,
    storageRoot: path.join(cwd, ".pi", "vmem"),
    hotWindowTurns: vmemConfig().hotWindowTurns,
    minBatchTokens: vmemConfig().minBatchTokens,
    cachePriceRatio: vmemConfig().cachePriceRatio,
    localHighWaterRatio: vmemConfig().localHighWaterRatio,
    estimatedRemainingTurns: vmemConfig().estimatedRemainingTurns,
    hardCeilingRatio: vmemConfig().hardCeilingRatio,
    mode: vmemConfig().mode,
    enableHsaEmptyWrap: vmemConfig().enableHsaEmptyWrap,
    maxReadRefBytes: vmemConfig().maxReadRefBytes,
  };
}

function deriveModelCachePricing(ctx: ExtensionContext): {
  cachePriceRatio?: number;
  cacheWriteMultiplier?: number;
  source: "env" | "model" | "default";
} {
  // Explicit VMEM_CACHE_PRICE_RATIO env override always wins.
  const hasOverride = hasExplicitOverride("cachePriceRatio", FILE_CONFIG, process.env);

  const cost = ctx.model?.cost;
  const inputRate = cost?.input ?? 0;
  const cacheReadRate = cost?.cacheRead ?? 0;
  const cacheWriteRate = cost?.cacheWrite ?? 0;

  const cacheWriteMultiplier =
    inputRate > 0 && cacheWriteRate > inputRate ? cacheWriteRate / inputRate : 1.0;

  if (hasOverride) {
    return { cacheWriteMultiplier, source: "env" };
  }

  if (inputRate > 0 && cacheReadRate > 0) {
    return {
      cachePriceRatio: Math.max(0, Math.min(1, cacheReadRate / inputRate)),
      cacheWriteMultiplier,
      source: "model",
    };
  }

  return { cacheWriteMultiplier, source: "default" };
}

function resolveEffectiveContextWindow(pi: ExtensionAPI, ctx: ExtensionContext): number {
  const model = ctx.model;
  const rawWindow = model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;

  let reserveTokens = DEFAULT_COMPACTION_RESERVE_TOKENS;
  try {
    const compaction = pi.getSettings().compaction;
    const modelKey = model ? `${model.provider}/${model.id}` : undefined;
    const overrideReserve = modelKey
      ? compaction?.modelOverrides?.[modelKey]?.reserveTokens
      : undefined;
    const configuredReserve = overrideReserve ?? compaction?.reserveTokens;
    if (
      typeof configuredReserve === "number" &&
      Number.isFinite(configuredReserve) &&
      configuredReserve >= 0
    ) {
      reserveTokens = configuredReserve;
    }
  } catch {
    // Fallback to default reserveTokens if settings are unavailable before runner bind.
  }

  const usableWindow = Math.max(8_192, rawWindow - reserveTokens);
  const cap = vmemConfig().contextWindow;
  if (cap !== undefined) return Math.min(usableWindow, cap);
  return usableWindow;
}

function buildRuntimeInfo(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  charsPerToken = 4,
): RuntimeContextInfo {
  const model = ctx.model;
  const pricing = deriveModelCachePricing(ctx);
  const effectiveContextWindow = resolveEffectiveContextWindow(pi, ctx);
  const hasExplicitMinBatch = hasExplicitOverride("minBatchTokens", FILE_CONFIG, process.env);
  const cost = model?.cost;
  const hasModelCost = (cost?.input ?? 0) > 0 || (cost?.cacheRead ?? 0) > 0;
  const branch = ctx.sessionManager.getBranch();
  const hasRawMessages = branch.some((entry) => entry.type === "message");
  // Compaction can remove old user messages from the projection, but not from Pi's raw branch.
  const sessionUserMessageCount = hasRawMessages
    ? branch.filter((entry) => entry.type === "message" && entry.message.role === "user").length
    : undefined;
  return {
    contextWindow: effectiveContextWindow,
    provider: model?.provider,
    baseUrl: model?.baseUrl,
    modelId: model?.id,
    systemPromptTokens: estimateTextTokens(ctx.getSystemPrompt(), charsPerToken),
    toolTokens: estimateToolTokens(pi, charsPerToken),
    cachePriceRatio: pricing.cachePriceRatio,
    cacheWriteMultiplier: pricing.cacheWriteMultiplier,
    minBatchTokens: hasExplicitMinBatch
      ? undefined
      : computeAdaptiveMinBatchTokens(
          effectiveContextWindow,
          DEFAULT_ENGINE_SETTINGS.minBatchTokens,
        ),
    charsPerToken,
    hasModelCost,
    sessionUserMessageCount,
  };
}

/**
 * Tool-definition tokens: schemas and descriptions are billed by the provider but live
 * outside the system prompt, so a gate that ignores them under-counts the prompt by every
 * plugin that registers tools. Best-effort by design.
 */
export function estimateToolTokens(pi: ExtensionAPI, charsPerToken: number): number {
  const tools = pi.getAllTools?.() ?? [];
  let chars = 0;
  for (const tool of tools) {
    chars += (tool.name?.length ?? 0) + (tool.description?.length ?? 0);
    if (tool.parameters) chars += JSON.stringify(tool.parameters).length;
    const guidelines = (tool as { promptGuidelines?: unknown }).promptGuidelines;
    if (Array.isArray(guidelines)) chars += JSON.stringify(guidelines).length;
  }
  return Math.ceil(chars / charsPerToken);
}

function computeProjectedEquivChars(
  messages: readonly VmemMessageLike[],
  systemPrompt: string,
  toolTokens: number,
): number {
  const nonSystem = messages.filter((msg) => msg.role !== "system");
  const baseTokens =
    estimateMessagesTokens(nonSystem, 4) + estimateTextTokens(systemPrompt, 4) + toolTokens;
  return baseTokens * 4;
}

function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatFlushReason(reason: GateDecisionReason): string {
  switch (reason) {
    case "break_even":
      return "break-even";
    case "hard_ceiling":
      return "safety ceiling";
    case "local_high_water":
      return "local high-water";
    default:
      return reason.replace(/_/g, " ");
  }
}

export function formatAutoFlushNotification(
  foldedInBatch: number,
  reclaimedTokens: number,
  reason: GateDecisionReason,
): string {
  const itemLabel = foldedInBatch === 1 ? "tool result" : "tool results";
  return `⚡ pi-vmem folded ${foldedInBatch} ${itemLabel} (~${reclaimedTokens.toLocaleString()} tokens reclaimed, ${formatFlushReason(reason)})`;
}

function recallRefsForCompaction(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  skipCustomTypes: readonly string[],
): number[] {
  const sessionFile = ctx.sessionManager.getSessionFile();
  const firstKeptEntryId = event.preparation?.firstKeptEntryId;
  const branchEntries = event.branchEntries ?? [];
  if (!sessionFile || !firstKeptEntryId) return [];
  const cutIndex = branchEntries.findIndex((entry) => entry.id === firstKeptEntryId);
  if (cutIndex <= 0) return [];
  const entryIds = branchEntries.slice(0, cutIndex).map((entry) => entry.id);
  return recallRowNumbers(sessionFile, entryIds, {
    skipCustomTypes,
    leafId: ctx.sessionManager.getLeafId(),
  });
}

/**
 * Folding could not clear the ceiling, so Pi would compact. Hand it a
 * deterministic summary instead of an LLM round-trip: same cut
 * (`preparation.firstKeptEntryId`), no model call, byte-stable output.
 * Every failure path returns undefined so Pi's own compaction still runs.
 */
function deterministicCompaction(
  event: SessionBeforeCompactEvent,
  config: ReturnType<typeof resolveVmemConfig>,
  fallbackCharsPerToken: number | undefined,
  ctx: ExtensionContext,
): { compaction: CompactionResult } | undefined {
  if (config.compaction.mode === "delegate") return undefined;
  const preparation = event.preparation;
  if (!preparation?.firstKeptEntryId) return undefined;

  // Calibrate from what Pi just measured, so the budget is in real tokens.
  const sourceChars =
    preparation.messagesToSummarize.reduce(
      (sum, m) => sum + estimateMessageContentChars((m as { content?: unknown }).content),
      0,
    ) + (preparation.previousSummary?.length ?? 0);
  const calibration = calibrateCharsPerToken(sourceChars, preparation.tokensBefore);
  const charsPerToken =
    calibration.mode === "calibrated" ? calibration.charsPerToken : (fallbackCharsPerToken ?? 4);

  const summary = buildDeterministicSummary({
    messagesToSummarize: preparation.messagesToSummarize as VmemMessageLike[],
    turnPrefixMessages: preparation.turnPrefixMessages as VmemMessageLike[],
    isSplitTurn: preparation.isSplitTurn,
    previousSummary: preparation.previousSummary,
    fileOps: preparation.fileOps,
    charsPerToken,
    skipCustomTypes: config.skipCustomTypes,
    maxChars: summaryBudgetChars(preparation.messagesToSummarize.length, charsPerToken),
    recallRefs: recallRefsForCompaction(event, ctx, config.skipCustomTypes),
  });
  if (!summary.trim()) return undefined;

  return {
    compaction: {
      summary,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      details: {
        compactor: "pi-vmem",
        charsPerToken: calibration,
        summarizedMessages: preparation.messagesToSummarize.length,
      },
    },
  };
}

export default function piVmemExtension(pi: ExtensionAPI): void {
  let engine: VirtualContextEngine | undefined;
  let meter: OwnCacheMeter | undefined;
  let pendingFlushForMeter = false;
  let observedCharsPerToken = 4;
  let lastProjectedEquivChars = 0;
  // Loop guard state: consecutive pass-throughs whose measured count did not drop.
  let lastPassedTokensBefore: number | undefined;
  let compactionNoProgress = 0;
  let stallWarned = false;

  // Economics travel inside the checkpoint entry so a restart keeps the calibration
  // and the stall guard instead of forgetting them and re-learning from scratch.
  const economicsSnapshot = () => ({
    observedCharsPerToken,
    lastPassedTokensBefore,
    compactionNoProgress,
    stallWarned,
  });

  // One entry per decision, so "did vmem fold, and what did it cost" is readable
  // from the session log. Never throws into the request path.
  const JOURNAL_ENTRY_TYPE = "vmem-journal";
  const journal = (entry: Record<string, unknown>): void => {
    try {
      pi.appendEntry(JOURNAL_ENTRY_TYPE, entry);
    } catch (error) {
      console.error(
        `[pi-vmem] journal write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const journalFold = (
    source: string,
    refs: readonly {
      refId: string;
      artifactKey: string;
      contentSha256?: string;
      bytes: number;
      lines: number;
    }[],
    reclaimedTokens: number,
    reason: string,
  ): void => {
    journal({
      kind: "fold",
      source,
      reason,
      reclaimedTokens,
      artifacts: refs.map((ref) => ({
        refId: ref.refId,
        artifactKey: ref.artifactKey,
        sha256: ref.contentSha256,
        bytes: ref.bytes,
        lines: ref.lines,
      })),
    });
  };

  const appendCheckpoint = (checkpoint: unknown): void => {
    pi.appendEntry(CHECKPOINT_ENTRY_TYPE, {
      ...(checkpoint as Record<string, unknown> | undefined),
      economics: economicsSnapshot(),
    });
  };

  const applyEconomics = (entry: unknown): void => {
    const economics = (entry as { economics?: unknown } | undefined)?.economics;
    if (!economics || typeof economics !== "object") return;
    const e = economics as Record<string, unknown>;
    if (typeof e.observedCharsPerToken === "number" && e.observedCharsPerToken > 0) {
      observedCharsPerToken = e.observedCharsPerToken;
    }
    if (typeof e.compactionNoProgress === "number") compactionNoProgress = e.compactionNoProgress;
    if (typeof e.stallWarned === "boolean") stallWarned = e.stallWarned;
    if (typeof e.lastPassedTokensBefore === "number")
      lastPassedTokensBefore = e.lastPassedTokensBefore;
  };

  const ensureEngine = (ctx: ExtensionContext): VirtualContextEngine => {
    const sessionId = ctx.sessionManager.getSessionId() || "default";
    if (!engine || engine.config.sessionId !== sessionId) {
      const config = buildConfig(sessionId, ctx.cwd);
      engine = new VirtualContextEngine(config);
      meter = new OwnCacheMeter({
        metricsPath: engine.store.metricsPath,
        safeRoot: engine.store.storageRoot,
      });
      pendingFlushForMeter = false;
      observedCharsPerToken = 4;
      lastProjectedEquivChars = 0;
    }
    return engine;
  };

  const updateStatusBar = (ctx: ExtensionContext): void => {
    if (!ctx.hasUI || !engine || !meter) return;
    const stats = engine.getStats();
    const m = meter.getStats();
    const mode = detectGateMode(
      buildRuntimeInfo(pi, ctx, observedCharsPerToken),
      engine.config.mode,
    );
    const cacheText = m.warmTurns > 0 ? formatPercent(m.warmCumulativeHitRate) : "--";
    ctx.ui.setStatus(
      STATUS_KEY,
      `vmem[${mode}] cache:${cacheText} folded:${stats.foldedCount} pins:${stats.pinnedCount} flushes:${stats.flushCount}`,
    );
  };

  const rehydrateFromSession = (ctx: ExtensionContext, pruneOldSessions = false): void => {
    const sessionId = ctx.sessionManager.getSessionId() || "default";
    const config = buildConfig(sessionId, ctx.cwd);
    if (pruneOldSessions) {
      const retentionDays = vmemConfig().retentionDays;
      if (retentionDays > 0) {
        try {
          VirtualContextStore.pruneExpiredSessions(
            config.storageRoot,
            retentionDays * MS_PER_DAY,
            sessionId,
          );
        } catch {
          // Never abort session startup on cleanup errors.
        }
      }
    }
    engine = new VirtualContextEngine(config);
    meter = new OwnCacheMeter({
      metricsPath: engine.store.metricsPath,
      safeRoot: engine.store.storageRoot,
    });
    pendingFlushForMeter = false;
    observedCharsPerToken = 4;
    lastProjectedEquivChars = 0;

    const checkpoints: unknown[] = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      if (
        entry.type === "custom" &&
        (entry.customType === CHECKPOINT_ENTRY_TYPE ||
          LEGACY_CHECKPOINT_ENTRY_TYPES.has(entry.customType))
      ) {
        checkpoints.push(entry.data);
      }
    }
    engine.restoreFromCheckpoints(checkpoints);
    for (const entry of checkpoints) applyEconomics(entry);
    updateStatusBar(ctx);
  };

  pi.on("session_start", (_event, ctx) => {
    rehydrateFromSession(ctx, true);
  });

  pi.on("session_tree", (_event, ctx) => {
    rehydrateFromSession(ctx, false);
  });

  pi.on("tool_result", (event, ctx) => {
    const active = ensureEngine(ctx);
    const result = active.recordAndWrapToolResult({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: event.input,
      content: event.content,
      isError: event.isError,
      parentToolCallId: event.parentToolCallId,
    });

    if (result.detectedFault) {
      appendCheckpoint(active.exportCheckpoint());
      updateStatusBar(ctx);
    }

    if (result.didWrapHsa && result.wrappedContent) {
      return { content: result.wrappedContent };
    }
  });

  // Paged-out content is reachable from inside a codemode script, and a model that does not
  // know that will re-run the tool instead. Declared only while codemode is active, so the
  // guideline costs nothing for the rest of the population.
  pi.on("before_agent_start", (event) => {
    const codemodeActive = (pi.getActiveTools?.() ?? []).some(
      (name) => name.toLowerCase() === "codemode",
    );
    if (!codemodeActive) return;
    const guideline =
      'Tool outputs pi-vmem paged out stay recoverable inside a codemode script via `await tools.read_ref({ id: "obs_XXX" })`; return a short summary and let pi-vmem page the rest.';
    if (!event.systemPromptOptions.promptGuidelines.includes(guideline)) {
      event.systemPromptOptions.promptGuidelines.push(guideline);
    }
  });
  // Use context_with_system so Pi preserves mid-conversation system messages verbatim
  // even on turns after folding modifies historical toolResult objects.
  pi.on("context_with_system", (event, ctx) => {
    const active = ensureEngine(ctx);
    const runtimeInfo = buildRuntimeInfo(pi, ctx, observedCharsPerToken);
    const projected = active.projectMessages(event.messages, runtimeInfo);

    // Calibrate charsPerToken from the exact message+system estimator used by the gate,
    // never from JSON-serialized provider wire payloads.
    lastProjectedEquivChars = computeProjectedEquivChars(
      projected.messages,
      ctx.getSystemPrompt(),
      runtimeInfo.toolTokens ?? 0,
    );

    if (projected.didFlush) {
      journalFold(
        "projection",
        projected.foldedRefs,
        projected.reclaimedTokens,
        projected.gateDecision.reason,
      );
    }

    if (projected.didFlush && projected.checkpoint) {
      pendingFlushForMeter = true;
      appendCheckpoint(projected.checkpoint);
      updateStatusBar(ctx);
      if (ctx.hasUI) {
        ctx.ui.notify(
          formatAutoFlushNotification(
            projected.foldedInBatch,
            projected.reclaimedTokens,
            projected.gateDecision.reason,
          ),
          "info",
        );
      }
    }

    if (!projected.didModify) {
      return undefined;
    }
    return { messages: projected.messages };
  });

  pi.on("before_provider_request", (event, ctx) => {
    const active = ensureEngine(ctx);
    if (!meter) {
      meter = new OwnCacheMeter({
        metricsPath: active.store.metricsPath,
        safeRoot: active.store.storageRoot,
      });
    }
    const stats = active.getStats();
    try {
      meter.recordRequest(event.payload, {
        didFlush: pendingFlushForMeter,
        flushCount: stats.flushCount,
        faultCount: stats.faultCount,
        pinnedCount: stats.pinnedCount,
        foldedCount: stats.foldedCount,
      });
    } catch {
      // Never abort an outbound provider request if metrics persistence fails.
    }
    pendingFlushForMeter = false;
    updateStatusBar(ctx);
  });

  pi.on("message_end", (event) => {
    const msg = event.message;
    if (msg.role !== "assistant" || !msg.usage || lastProjectedEquivChars < 4_000) {
      return;
    }
    const actualInputTokens = msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite;
    if (actualInputTokens >= 1_000) {
      const sampleRatio = Math.max(2.0, Math.min(5.5, lastProjectedEquivChars / actualInputTokens));
      // Smooth update so tokenizer density adapts to the active model & repo without jitter.
      observedCharsPerToken = observedCharsPerToken * 0.4 + sampleRatio * 0.6;
    }
  });

  pi.on("session_before_compact", (event, ctx) => {
    if (!vmemConfig().compaction.enabled) {
      return undefined;
    }
    // Manual /compact and retries never *cancel* (invariant 6), but they still get our
    // summary: passing them through is what sent an explicit /compact to the LLM.
    const neverCancel = event.reason === "manual" || event.willRetry;

    const active = ensureEngine(ctx);
    const runtimeInfo = buildRuntimeInfo(pi, ctx, observedCharsPerToken);
    const messages = ctx.sessionManager.buildSessionProjection().messages;
    // Pi's own pre-compaction count is the only authority for "are we over the line"; it is the
    // number Pi's threshold rule uses. vmem's chars/4 estimate only says how much folding could
    // reclaim. Cancelling on the estimate alone is what wedged the session: every turn cancelled,
    // nothing ever shrank.
    const estimate = active.canEmergencyFold(
      messages,
      runtimeInfo,
      event.preparation?.tokensBefore,
    );

    // Nothing eligible, or folding cannot clear Pi's count -> summarize deterministically.
    if (neverCancel || !estimate.canFold) {
      // Loop guard: a pass-through at the same count means compaction ran and reclaimed nothing.
      // Compaction is lossy, so warn once per stall episode instead of looping silently.
      const before = event.preparation?.tokensBefore;
      if (typeof before === "number" && before > 0) {
        compactionNoProgress =
          lastPassedTokensBefore !== undefined && before >= lastPassedTokensBefore
            ? compactionNoProgress + 1
            : 0;
        if (compactionNoProgress === 0) stallWarned = false; // real progress re-arms the guard
        lastPassedTokensBefore = before;
      }
      if (compactionNoProgress >= 1 && !stallWarned) {
        stallWarned = true;
        if (ctx.hasUI) {
          ctx.ui.notify(
            `pi-vmem: compaction ran ${compactionNoProgress + 1} times without shrinking the context (~${Math.round(event.preparation?.tokensBefore ?? 0).toLocaleString()} tokens). Raising compaction.reserveTokens or starting a fresh session stops the lossy loop.`,
            "warning",
          );
        }
      }
      const result = deterministicCompaction(event, vmemConfig(), observedCharsPerToken, ctx);
      journal({
        kind: "compact",
        reason: event.reason,
        willRetry: event.willRetry,
        tokensBefore: event.preparation?.tokensBefore,
        summaryChars: result?.compaction.summary.length ?? 0,
        compactor: result ? "pi-vmem" : "pi-default",
      });
      return result;
    }

    // One atomic batch fold frees real headroom below Pi's count.
    const folded = active.forceBatchFold(messages, runtimeInfo);
    if (!folded.didFlush || !folded.checkpoint) {
      return undefined;
    }
    journalFold("emergency", folded.foldedRefs, folded.reclaimedTokens, "emergency_fold");

    compactionNoProgress = 0;
    lastPassedTokensBefore = undefined;
    stallWarned = false;
    pendingFlushForMeter = true;
    appendCheckpoint(folded.checkpoint);
    updateStatusBar(ctx);

    if (ctx.hasUI) {
      ctx.ui.notify(
        `pi-vmem folded ${folded.foldedCount} cold tool result(s) (~${folded.reclaimedTokens.toLocaleString()} tokens), skipping LLM compaction.`,
        "info",
      );
    }

    return { cancel: true };
  });

  pi.registerTool({
    name: "read_ref",
    label: "Read Ref",
    description:
      'Retrieve paged-out raw tool output by reference ID (e.g. "obs_001") or pass "manifest" to inspect the L2 session ledger. Reading a ref pins its artifact so future flushes keep fresh copies resident.',
    promptSnippet:
      'Retrieve paged-out tool outputs by ref ID (e.g. "obs_001") or inspect the L2 manifest with "manifest".',
    parameters: ReadRefParams,
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const active = ensureEngine(ctx);
      const paged = active.pageInAndPin(params.id, params.startLine, params.endLine);

      if (paged.checkpoint) {
        appendCheckpoint(paged.checkpoint);
        updateStatusBar(ctx);
      }

      return {
        content: [{ type: "text", text: paged.text }],
        details: {
          refId: paged.refId,
          found: paged.found,
          isManifest: paged.isManifest,
          pinned: paged.pinned,
          faultRecorded: paged.faultRecorded,
          artifactKey: paged.artifactKey,
          truncated: paged.truncated,
          nextStartLine: paged.nextStartLine,
        },
        isError: !paged.found,
      };
    },
  });

  pi.registerTool({
    name: "vmem_recall",
    label: "Recall Session",
    description:
      "Deterministic search of this session's history (active lineage), including content folded or compacted out of context. query: OR terms -> ranked #N hits with snippets. expand:[#N,...]: full row text (max 5 rows). Use either query or expand.",
    promptSnippet: "Search session history with query terms, or expand rows by #N with expand:[N].",
    parameters: RecallParams,
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const query = typeof params.query === "string" ? params.query.trim() : "";
      const expand = Array.isArray(params.expand) ? (params.expand as number[]) : [];
      const fail = (text: string) => ({
        content: [{ type: "text" as const, text }],
        details: { action: "error" },
        isError: true,
      });
      if (query.length > 0 === expand.length > 0) {
        return fail("Use either query or expand, not both, and provide exactly one.");
      }
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) {
        return fail("No session file is available for this session; recall is unavailable.");
      }
      const skipCustomTypes = vmemConfig().skipCustomTypes;
      if (query.length > 0) {
        const result = await recallSearch(sessionFile, {
          query,
          skipCustomTypes,
          leafId: ctx.sessionManager.getLeafId(),
        });
        const lines = [
          `Recall search over the session file (${result.totalRows} recallable rows, active lineage).`,
        ];
        if (result.note) lines.push(result.note);
        for (const hit of result.hits) {
          lines.push(
            `#${hit.n} ${hit.role}${hit.toolName ? ` ${hit.toolName}` : ""} (score ${hit.score}): ${hit.snippet}`,
          );
        }
        if (result.totalHits === 0) {
          lines.push("No rows matched; refine the query or expand a row by #N.");
        } else if (result.hitsCapped) {
          lines.push(
            `Showing ${result.hits.length} of ${result.totalHits} matches; refine the query to narrow.`,
          );
        }
        lines.push("Expand full text with expand:[#N].");
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            action: "search",
            query,
            totalHits: result.totalHits,
            hitsCapped: result.hitsCapped,
            totalRows: result.totalRows,
            hits: result.hits.map((h) => ({ n: h.n, role: h.role, score: h.score })),
          },
        };
      }
      const parts: string[] = [];
      const rows: Array<Record<string, unknown>> = [];
      let totalRows = 0;
      for (const n of expand) {
        const r = await recallExpand(sessionFile, n, {
          leafId: ctx.sessionManager.getLeafId(),
          maxBytes: vmemConfig().maxReadRefBytes,
          startLine: typeof params.startLine === "number" ? params.startLine : undefined,
          endLine: typeof params.endLine === "number" ? params.endLine : undefined,
          skipCustomTypes,
        });
        totalRows = r.totalRows;
        parts.push(r.text);
        rows.push({
          n: r.n,
          found: r.found,
          truncated: r.truncated,
          startLine: r.startLine,
          endLine: r.endLine,
        });
      }
      return {
        content: [{ type: "text", text: parts.join("\n\n") }],
        details: { action: "expand", totalRows, rows },
      };
    },
  });

  pi.registerCommand("vmem", {
    description:
      "Inspect or control the Virtual Context Engine (status | manifest | flush | pins | unpin <key>)",
    getArgumentCompletions: (prefix) => {
      const subcommands = ["status", "manifest", "flush", "pins", "unpin"];
      return subcommands
        .filter((cmd) => cmd.startsWith(prefix.trim().toLowerCase()))
        .map((cmd) => ({ value: cmd, label: cmd }));
    },
    handler: async (args, ctx) => {
      const active = ensureEngine(ctx);
      const trimmed = args.trim();
      const [subcommand = "status", ...rest] = trimmed.split(/\s+/);
      const arg = rest.join(" ").trim();

      switch (subcommand.toLowerCase()) {
        case "":
        case "status": {
          const stats = active.getStats();
          const m = meter?.getStats();
          const runtime = buildRuntimeInfo(pi, ctx, observedCharsPerToken);
          const pricing = deriveModelCachePricing(ctx);
          const mode = detectGateMode(runtime, active.config.mode);
          const effectiveC = runtime.cachePriceRatio ?? active.config.cachePriceRatio;
          const effectiveW = runtime.cacheWriteMultiplier ?? 1.0;
          const effectiveMinBatch = runtime.minBatchTokens ?? active.config.minBatchTokens;
          const lines = [
            `pi-vmem status (session ${stats.sessionId})`,
            `  mode: ${mode} (configured: ${stats.mode}) | window: ${runtime.contextWindow.toLocaleString()} | minBatch: ${effectiveMinBatch.toLocaleString()}`,
            `  pricing: c=${effectiveC.toFixed(3)} (${pricing.source}), w=${effectiveW.toFixed(2)}`,
            `  refs: ${stats.refsCount} | folded: ${stats.foldedCount} | pinned: ${stats.pinnedCount}`,
            `  flushes: ${stats.flushCount} | faults: ${stats.faultCount} | saved: ~${stats.tokensSavedTotal.toLocaleString()} tokens`,
            `  own-cache: turns=${m?.turns ?? 0} warmHit=${formatPercent(m?.warmCumulativeHitRate ?? 0)} overallHit=${formatPercent(m?.cumulativeHitRate ?? 0)}`,
          ];
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }
        case "manifest": {
          ctx.ui.notify(active.getManifestText(), "info");
          return;
        }
        case "flush": {
          const messages = ctx.sessionManager.buildSessionProjection().messages;
          const folded = active.forceBatchFold(
            messages,
            buildRuntimeInfo(pi, ctx, observedCharsPerToken),
          );
          if (!folded.didFlush || !folded.checkpoint) {
            ctx.ui.notify("pi-vmem: no eligible cold tool outputs to fold.", "info");
            return;
          }
          pendingFlushForMeter = true;
          appendCheckpoint(folded.checkpoint);
          updateStatusBar(ctx);
          ctx.ui.notify(
            `pi-vmem flushed ${folded.foldedCount} tool result(s), reclaiming ~${folded.reclaimedTokens.toLocaleString()} tokens.`,
            "info",
          );
          return;
        }
        case "pins": {
          const pins = active.getPinnedArtifacts();
          ctx.ui.notify(
            pins.length > 0 ? `Pinned artifacts:\n${pins.join("\n")}` : "No pinned artifacts.",
            "info",
          );
          return;
        }
        case "unpin": {
          if (!arg) {
            ctx.ui.notify("Usage: /vmem unpin <artifactKey>", "warning");
            return;
          }
          const removed = active.unpinArtifact(arg);
          if (removed) {
            appendCheckpoint(active.exportCheckpoint());
            updateStatusBar(ctx);
            ctx.ui.notify(`Unpinned ${arg}.`, "info");
          } else {
            ctx.ui.notify(`Artifact not pinned: ${arg}`, "warning");
          }
          return;
        }
        default: {
          ctx.ui.notify(
            `Unknown /vmem subcommand "${subcommand}". Use: status | manifest | flush | pins | unpin <key>`,
            "warning",
          );
        }
      }
    },
  });
}
