import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { VirtualContextStore } from "../src/core/store.ts";
import piVmemExtension, {
  formatAutoFlushNotification,
  formatFlushReason,
  estimateToolTokens,
} from "../src/index.ts";
import { estimateMessagesTokens, estimateTextTokens } from "../src/core/gate.ts";

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;
type RegisteredTool = {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: unknown,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ) => Promise<{
    content: Array<{ type: string; text: string }>;
    details: Record<string, unknown>;
    isError?: boolean;
  }>;
};
type RegisteredCommand = {
  handler: (args: string, ctx: ExtensionContext) => Promise<void>;
};

interface MockHarnessOptions {
  cwd: string;
  sessionId: string;
  hasUI: boolean;
  contextWindow?: number;
  provider?: string;
  baseUrl?: string;
  cost?: { input: number; cacheRead: number; cacheWrite: number };
  branchEntries?: Array<Record<string, unknown>>;
  sessionFile?: string | undefined;
  leafId?: string | null;
  projectionMessages?: Array<Record<string, unknown>>;
  activeTools?: string[];
  /** Entry types whose appendEntry throws, to prove the journal fails open. */
  failAppends?: string[];
}

function createMockHarness(options: MockHarnessOptions) {
  const handlers = new Map<string, EventHandler>();
  const tools = new Map<string, RegisteredTool>();
  const commands = new Map<string, RegisteredCommand>();
  const notifications: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; text: string }> = [];
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];

  let currentSessionId = options.sessionId;
  let branchEntries = options.branchEntries ?? [];
  let projectionMessages = options.projectionMessages ?? [];

  const pi = {
    on(event: string, handler: EventHandler) {
      handlers.set(event, handler);
    },
    appendEntry(customType: string, data: unknown) {
      if (options.failAppends?.includes(customType))
        throw new Error(`simulated append failure: ${customType}`);
      appendedEntries.push({ customType, data });
    },
    getSettings() {
      return { compaction: { reserveTokens: 0 } };
    },
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, cmd: RegisteredCommand) {
      commands.set(name, cmd);
    },
    getAllTools() {
      return [...tools.values()].map((tool) => ({
        name: tool.name,
        description: `description of ${tool.name}`,
        parameters: { type: "object", properties: { arg: { type: "string" } } },
      }));
    },
    getActiveTools() {
      return options.activeTools ?? [...tools.keys()];
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: options.cwd,
    hasUI: options.hasUI,
    model: {
      provider: options.provider ?? "anthropic",
      baseUrl: options.baseUrl,
      id: "claude-test",
      contextWindow: options.contextWindow ?? 40_000,
      cost: options.cost ?? { input: 3, cacheRead: 0.3, cacheWrite: 3.75 },
    },
    getSystemPrompt() {
      return "You are a coding assistant.";
    },
    sessionManager: {
      getSessionId() {
        return currentSessionId;
      },
      getBranch() {
        return branchEntries;
      },
      buildSessionProjection() {
        return { messages: projectionMessages };
      },
      getSessionFile() {
        return options.sessionFile;
      },
      getLeafId() {
        return options.leafId;
      },
    },
    ui: {
      setStatus(key: string, text: string) {
        statuses.push({ key, text });
      },
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
    },
  } as unknown as ExtensionContext;

  piVmemExtension(pi);

  return {
    pi,
    emit(eventName: string, event: unknown) {
      const handler = handlers.get(eventName);
      assert.ok(handler, `expected handler for ${eventName}`);
      return handler(event, ctx);
    },
    async callTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool, `expected tool ${name}`);
      return tool.execute("tc_tool", params, undefined, undefined, ctx);
    },
    async runCommand(name: string, args: string) {
      const cmd = commands.get(name);
      assert.ok(cmd, `expected command ${name}`);
      return cmd.handler(args, ctx);
    },
    setSessionId(id: string) {
      currentSessionId = id;
    },
    setBranchEntries(entries: Array<Record<string, unknown>>) {
      branchEntries = entries;
    },
    setProjectionMessages(msgs: Array<Record<string, unknown>>) {
      projectionMessages = msgs;
    },
    notifications,
    statuses,
    appendedEntries,
  };
}

const checkpointCount = (h: { appendedEntries: Array<{ customType: string }> }): number =>
  h.appendedEntries.filter((e) => e.customType === "vmem-checkpoint").length;

function buildFlushMessages(turns: number, linesPerTool: number) {
  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: "Leading system prompt" },
    { role: "user", content: [{ type: "text", text: "Inspect the codebase" }] },
  ];
  const toolEvents: Array<Record<string, unknown>> = [];

  for (let i = 1; i <= turns; i++) {
    const toolCallId = `tc_${i}`;
    const body = Array.from(
      { length: linesPerTool },
      (_, line) => `file_${i}.ts line ${line + 1}: ${"x".repeat(60)}`,
    ).join("\n");

    messages.push({
      role: "assistant",
      content: [{ type: "text", text: `Reading file_${i}.ts` }],
    });
    const content = [{ type: "text", text: body }];
    toolEvents.push({
      toolCallId,
      toolName: "read",
      input: { path: `src/file_${i}.ts` },
      content,
      isError: false,
    });
    messages.push({
      role: "toolResult",
      toolCallId,
      toolName: "read",
      content,
      isError: false,
    });
  }

  return { messages, toolEvents };
}

function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res && typeof (res as Promise<void>).finally === "function") {
      return (res as Promise<void>).finally(restore);
    }
    restore();
  } catch (err) {
    restore();
    throw err;
  }
}

describe("automatic flush notifications and context_with_system", () => {
  it("formats singular, plural, and gate reasons cleanly", () => {
    assert.equal(formatFlushReason("break_even"), "break-even");
    assert.equal(formatFlushReason("hard_ceiling"), "safety ceiling");
    assert.equal(formatFlushReason("local_high_water"), "local high-water");

    assert.equal(
      formatAutoFlushNotification(1, 5200, "break_even"),
      `⚡ pi-vmem folded 1 tool result (~${(5200).toLocaleString()} tokens reclaimed, break-even)`,
    );
    assert.equal(
      formatAutoFlushNotification(80, 104768, "hard_ceiling"),
      `⚡ pi-vmem folded 80 tool results (~${(104768).toLocaleString()} tokens reclaimed, safety ceiling)`,
    );
  });

  it("notifies once on automatic flush when UI is available, preserves system messages, and stays silent on subsequent non-flush turns", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-notify-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "auto-flush-ui",
        hasUI: true,
        contextWindow: 40_000,
      });

      const { messages, toolEvents } = buildFlushMessages(18, 120);
      const midSystem = { role: "system", content: "Mid-conversation tool delta" };
      messages.splice(6, 0, midSystem);

      for (const toolEvent of toolEvents) {
        harness.emit("tool_result", toolEvent);
      }

      const firstProjection = harness.emit("context_with_system", { messages }) as
        | { messages: unknown[] }
        | undefined;
      assert.ok(
        firstProjection,
        "expected context_with_system projection to modify messages on flush",
      );
      assert.equal(firstProjection.messages[0], messages[0], "leading system message preserved");
      assert.equal(
        firstProjection.messages[6],
        midSystem,
        "mid-conversation system message preserved",
      );
      assert.equal(harness.notifications.length, 1);
      assert.equal(harness.notifications[0]!.level, "info");
      assert.match(
        harness.notifications[0]!.message,
        /^⚡ pi-vmem folded \d+ tool results? \(~[\d,]+ tokens reclaimed, (?:break-even|safety ceiling|local high-water)\)$/,
      );

      // Next turn with no new flush must not re-notify.
      const followUpMessages = [
        ...messages,
        { role: "assistant", content: [{ type: "text", text: "Continuing work." }] },
        { role: "user", content: [{ type: "text", text: "Next step?" }] },
      ];
      harness.emit("context_with_system", { messages: followUpMessages });
      assert.equal(harness.notifications.length, 1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not call ctx.ui.notify when hasUI is false", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-headless-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "auto-flush-headless",
        hasUI: false,
        contextWindow: 40_000,
      });

      const { messages, toolEvents } = buildFlushMessages(18, 120);
      for (const toolEvent of toolEvents) {
        harness.emit("tool_result", toolEvent);
      }

      const projected = harness.emit("context_with_system", { messages }) as
        | { messages: unknown[] }
        | undefined;
      assert.ok(projected, "expected flush to still occur in headless mode");
      assert.equal(harness.notifications.length, 0);
      assert.equal(checkpointCount(harness), 1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("extension integration hooks (read_ref, compaction, rehydration, calibration, toggles)", () => {
  it("executes read_ref with byte cap, pagination, manifest view, and checkpoint pinning", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-ext-readref-"));
    try {
      await withEnv({ VMEM_READ_REF_MAX_BYTES: "512" }, async () => {
        const harness = createMockHarness({
          cwd: tempDir,
          sessionId: "read-ref-int",
          hasUI: true,
          contextWindow: 40_000,
        });

        const { messages, toolEvents } = buildFlushMessages(18, 120);
        for (const te of toolEvents) harness.emit("tool_result", te);
        harness.emit("context_with_system", { messages });

        const manifestRes = await harness.callTool("read_ref", { id: "manifest" });
        assert.equal(manifestRes.isError, false);
        assert.match(manifestRes.content[0]!.text, /#obs_001 \| read \| src\/file_1\.ts/);

        const entriesBeforePin = harness.appendedEntries.length;
        const page1 = await harness.callTool("read_ref", { id: "obs_001" });
        assert.equal(page1.isError, false);
        assert.equal(page1.details.pinned, true);
        assert.equal(page1.details.faultRecorded, true);
        assert.equal(page1.details.truncated, true);
        assert.ok(typeof page1.details.nextStartLine === "number");
        assert.match(page1.content[0]!.text, /truncated at 512B/);
        assert.equal(harness.appendedEntries.length, entriesBeforePin + 1);

        const missing = await harness.callTool("read_ref", { id: "obs_999" });
        assert.equal(missing.isError, true);
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("returns a deterministic compaction when folding cannot clear the ceiling", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-det-compact-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "det-compact",
        hasUI: false,
        contextWindow: 40_000,
      });
      const preparation = {
        firstKeptEntryId: "entry-keep-1",
        messagesToSummarize: [
          { role: "user", content: "fix the compaction deadlock" },
          { role: "assistant", content: "changed the gate math" },
        ],
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 120_000,
        previousSummary: "prior summary",
        fileOps: { read: new Set(["src/core/gate.ts"]), written: new Set(), edited: new Set() },
        settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      };

      const res = harness.emit("session_before_compact", {
        reason: "threshold",
        willRetry: false,
        preparation,
      }) as { compaction?: Record<string, unknown>; cancel?: boolean } | undefined;

      assert.ok(res?.compaction, "expected a deterministic compaction");
      assert.equal(res!.cancel, undefined, "must not cancel");
      assert.equal(res!.compaction!.firstKeptEntryId, "entry-keep-1", "keeps Pi's cut");
      assert.equal(res!.compaction!.tokensBefore, 120_000, "reports Pi's measured count");
      assert.ok(String(res!.compaction!.summary).includes("fix the compaction deadlock"));
      assert.equal((res!.compaction!.details as { compactor: string }).compactor, "pi-vmem");
      assert.equal(checkpointCount(harness), 0, "no checkpoint entry on the pass-through path");

      // delegate mode reproduces Pi's own compaction byte-for-byte
      withEnv({ VMEM_COMPACTION: "delegate" }, () => {
        assert.equal(
          harness.emit("session_before_compact", {
            reason: "threshold",
            willRetry: false,
            preparation,
          }),
          undefined,
        );
      });

      // no preparation -> nothing to summarize, Pi handles it
      assert.equal(
        harness.emit("session_before_compact", { reason: "threshold", willRetry: false }),
        undefined,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("handles session_before_compact Cases A, B, C, deterministic manual/retry, and VMEM_INTERCEPT_COMPACT=0", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-ext-compact-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "compact-int",
        hasUI: true,
        contextWindow: 40_000,
      });

      const { messages, toolEvents } = buildFlushMessages(14, 120);
      for (const te of toolEvents) harness.emit("tool_result", te);
      harness.setProjectionMessages(messages);

      // Manual /compact and retries must NOT reach Pi's LLM summarizer: they get our
      // deterministic summary, and never a cancel (invariant 6).
      const prep = {
        firstKeptEntryId: "entry-keep",
        messagesToSummarize: [{ role: "user", content: "manual compaction target" }],
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 120_000,
        fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
        settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      };
      for (const reason of ["manual", "threshold", "overflow"] as const) {
        for (const willRetry of [false, true]) {
          const res = harness.emit("session_before_compact", {
            reason,
            willRetry,
            preparation: prep,
          }) as
            | {
                cancel?: boolean;
                compaction?: { firstKeptEntryId: string; details?: { compactor: string } };
              }
            | undefined;
          assert.equal(res?.cancel, undefined, `${reason}/retry=${willRetry} must not cancel`);
          assert.equal(
            res?.compaction?.firstKeptEntryId,
            "entry-keep",
            `${reason}/retry=${willRetry} must use Pi's own cut`,
          );
          assert.equal(
            res?.compaction?.details?.compactor,
            "pi-vmem",
            `${reason} must be deterministic`,
          );
        }
      }
      // No preparation at all -> nothing to summarize, fall through to Pi.
      assert.equal(
        harness.emit("session_before_compact", { reason: "manual", willRetry: false }),
        undefined,
      );

      // VMEM_INTERCEPT_COMPACT=0 disables interception completely.
      withEnv({ VMEM_INTERCEPT_COMPACT: "0" }, () => {
        assert.equal(
          harness.emit("session_before_compact", { reason: "threshold", willRetry: false }),
          undefined,
        );
      });

      // Case B: emergency batch fold reclaims headroom and cancels Pi compaction.
      const resB = harness.emit("session_before_compact", {
        reason: "threshold",
        willRetry: false,
      }) as { cancel: boolean } | undefined;
      assert.deepEqual(resB, { cancel: true });
      assert.equal(checkpointCount(harness), 1);

      // Second threshold compaction with nothing left to fold: vmem must NOT cancel on its
      // own estimate. Cancelling here with zero folds is what used to wedge the session.
      // A preparation is supplied so this proves the no-cancel invariant on the real path,
      // not just the "nothing to summarize" bail-out.
      const resA = harness.emit("session_before_compact", {
        reason: "threshold",
        willRetry: false,
        preparation: {
          firstKeptEntryId: "entry-keep",
          messagesToSummarize: [{ role: "user", content: "nothing foldable left" }],
          turnPrefixMessages: [],
          isSplitTurn: false,
          tokensBefore: 120_000,
          fileOps: {
            read: new Set<string>(),
            written: new Set<string>(),
            edited: new Set<string>(),
          },
          settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
        },
      }) as { cancel?: boolean; compaction?: { firstKeptEntryId: string } } | undefined;
      assert.equal(resA?.cancel, undefined, "never cancels on vmem's own estimate");
      assert.equal(resA?.compaction?.firstKeptEntryId, "entry-keep", "hands Pi its own cut back");
      assert.equal(checkpointCount(harness), 1, "no checkpoint appended for a summary");
      // Case C: fresh harness with tiny cold batch below minBatch -> falls back to Pi compaction.
      const harnessC = createMockHarness({
        cwd: tempDir,
        sessionId: "compact-case-c",
        hasUI: false,
        contextWindow: 40_000,
      });
      const tiny = buildFlushMessages(3, 10);
      for (const te of tiny.toolEvents) harnessC.emit("tool_result", te);
      harnessC.setProjectionMessages(tiny.messages);
      assert.equal(
        harnessC.emit("session_before_compact", { reason: "threshold", willRetry: false }),
        undefined,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("never cancels compaction on its own estimate: Pi's tokensBefore decides, folding must clear it", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-ext-deadlock-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "compact-deadlock",
        hasUI: false,
        contextWindow: 40_000,
      });

      // Fold a first batch so foldedCount > 0 (the sticky premise Case A used to trust).
      const first = buildFlushMessages(14, 120);
      for (const te of first.toolEvents) harness.emit("tool_result", te);
      harness.setProjectionMessages(first.messages);
      void harness.runCommand("vmem", "flush");
      assert.ok(harness.appendedEntries.length > 0, "expected a fold checkpoint");

      // Fresh cold batch: small by vmem's own estimate, but Pi reports the real count.
      const freshBody = Array.from(
        { length: 120 },
        (_, line) => `fresh.ts line ${line + 1}: ${"x".repeat(60)}`,
      ).join("\n");
      const freshContent = [{ type: "text", text: freshBody }];
      // Tail turns push the fresh results out of the protected hot window.
      const tail = Array.from({ length: 10 }, (_, i) => ({
        role: "assistant",
        content: [{ type: "text", text: `turn ${i}: continuing` }],
      }));
      harness.setProjectionMessages([
        { role: "system", content: "Leading system prompt" },
        { role: "user", content: [{ type: "text", text: "Keep going" }] },
        { role: "assistant", content: [{ type: "text", text: "Reading" }] },
        {
          role: "toolResult",
          toolCallId: "tc_a1",
          toolName: "read",
          content: freshContent,
          isError: false,
        },
        { role: "assistant", content: [{ type: "text", text: "Reading" }] },
        {
          role: "toolResult",
          toolCallId: "tc_a2",
          toolName: "read",
          content: freshContent,
          isError: false,
        },
        ...tail,
      ]);
      // Pi is over the line (threshold 40_000) and the cold batch cannot clear it:
      // 45_000 - 0.8 * reclaim stays above the 36_800 ceiling, so Pi must compact.
      const cannotClear = harness.emit("session_before_compact", {
        reason: "threshold",
        willRetry: false,
        preparation: { tokensBefore: 45_000 },
      });
      assert.notDeepEqual(
        cannotClear,
        { cancel: true },
        "vmem must not cancel a compaction it cannot actually clear",
      );

      // Same cold batch, but Pi's count is close enough that folding clears the ceiling.
      assert.deepEqual(
        harness.emit("session_before_compact", {
          reason: "threshold",
          willRetry: false,
          preparation: { tokensBefore: 38_500 },
        }),
        { cancel: true },
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("appends the read_ref guideline only while codemode is active, and counts tool schemas", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-ext-codemode-"));
    try {
      const inactive = createMockHarness({ cwd: tempDir, sessionId: "cm-off", hasUI: false });
      const off = { systemPromptOptions: { promptGuidelines: [] as string[] } };
      inactive.emit("before_agent_start", off);
      assert.deepEqual(off.systemPromptOptions.promptGuidelines, []);

      const active = createMockHarness({
        cwd: tempDir,
        sessionId: "cm-on",
        hasUI: false,
        activeTools: ["codemode", "read"],
      });
      const on = { systemPromptOptions: { promptGuidelines: [] as string[] } };
      active.emit("before_agent_start", on);
      active.emit("before_agent_start", on); // idempotent
      assert.equal(on.systemPromptOptions.promptGuidelines.length, 1);
      assert.match(on.systemPromptOptions.promptGuidelines[0]!, /read_ref/);

      // Tool definitions are billed but were invisible to the gate before.
      assert.ok(estimateToolTokens(active.pi as never, 4) > 0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rehydrates safely across session_start/session_tree, ignores foreign checkpoints, and prunes expired sessions", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-ext-rehydrate-"));
    try {
      const storageRoot = path.join(tempDir, ".pi", "vmem");
      // Create an expired session older than 7 days.
      const expiredStore = new VirtualContextStore(storageRoot, "expired-session");
      expiredStore.writeRef("obs_001", "stale payload");
      const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
      utimesSync(expiredStore.refsDir, tenDaysAgo, tenDaysAgo);
      utimesSync(expiredStore.sessionDir, tenDaysAgo, tenDaysAgo);

      // Pre-existing obs_001 on disk for active session (e.g. from another branch).
      const activeStore = new VirtualContextStore(storageRoot, "sess-main");
      activeStore.writeRef("obs_001", "branch-1 original payload");

      const foreignCheckpoint = {
        version: 1,
        sessionId: "other-session",
        nextRefSeq: 2,
        foldedMap: { tc_foreign: "[Paged out #obs_001]" },
        pinnedArtifacts: ["file:foreign.ts"],
        refs: {},
        toolCallToRef: {},
        manifest: [],
        flushCount: 1,
        faultCount: 0,
        tokensSavedTotal: 1000,
      };

      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "sess-main",
        hasUI: true,
        contextWindow: 40_000,
        branchEntries: [{ type: "custom", customType: "vmem-checkpoint", data: foreignCheckpoint }],
      });

      harness.emit("session_start", {});
      // Expired session was pruned on session_start.
      assert.equal(expiredStore.readRef("obs_001").found, false);

      // Foreign checkpoint was ignored, and next fold must NOT overwrite obs_001 on disk!
      const { messages, toolEvents } = buildFlushMessages(18, 120);
      for (const te of toolEvents) harness.emit("tool_result", te);
      const projected = harness.emit("context_with_system", { messages }) as
        | { messages: Array<{ toolCallId?: string; content?: Array<{ text: string }> }> }
        | undefined;
      assert.ok(projected);
      const firstFolded = projected.messages.find((m) => m.toolCallId === "tc_1");
      assert.match(firstFolded!.content![0]!.text, /^\[Paged out #obs_002 \|/);
      assert.equal(activeStore.readRef("obs_001").text, "branch-1 original payload");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("still reads checkpoints written before the vctx -> vmem rename", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-legacy-ckpt-"));
    try {
      const storageRoot = path.join(tempDir, ".pi", "vmem");
      const store = new VirtualContextStore(storageRoot, "sess-legacy");
      store.writeRef("obs_001", "pre-rename payload");
      const legacyCheckpoint = {
        version: 1,
        sessionId: "sess-legacy",
        nextRefSeq: 2,
        foldedMap: { tc_legacy: "[Paged out #obs_001]" },
        pinnedArtifacts: [],
        refs: {},
        toolCallToRef: {},
        manifest: [],
        flushCount: 1,
        faultCount: 0,
        tokensSavedTotal: 100,
      };
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "sess-legacy",
        hasUI: true,
        contextWindow: 40_000,
        branchEntries: [{ type: "custom", customType: "vctx-checkpoint", data: legacyCheckpoint }],
      });
      harness.emit("session_start", {});

      // The legacy ref sequence survived, so the next fold continues at obs_002 and must not
      // clobber the pre-rename artifact.
      const { messages, toolEvents } = buildFlushMessages(18, 120);
      for (const te of toolEvents) harness.emit("tool_result", te);
      const projected = harness.emit("context_with_system", { messages }) as
        | { messages: Array<{ toolCallId?: string; content?: Array<{ text: string }> }> }
        | undefined;
      assert.ok(projected);
      assert.match(
        projected.messages.find((m) => m.toolCallId === "tc_1")!.content![0]!.text,
        /^\[Paged out #obs_002 \|/,
      );
      assert.equal(store.readRef("obs_001").text, "pre-rename payload");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("calibrates charsPerToken from message content rather than inflated JSON payloads in local mode", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-ext-calib-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "local-calib",
        hasUI: false,
        contextWindow: 32_000,
        provider: "llama.cpp",
        baseUrl: "http://127.0.0.1:8080/v1",
        cost: { input: 0, cacheRead: 0, cacheWrite: 0 },
      });

      // Turn 1: ~14k tokens of message text (below 0.65 * 32k = 20.8k).
      const turn1 = buildFlushMessages(8, 100);
      for (const te of turn1.toolEvents) harness.emit("tool_result", te);
      assert.equal(harness.emit("context_with_system", { messages: turn1.messages }), undefined);

      // Simulate a bloated JSON provider request (huge tool schemas, 3x the raw text chars!)
      const hugeToolSchemas = Array.from({ length: 40 }, (_, i) => ({
        name: `tool_${i}`,
        description: "x".repeat(2_000),
      }));
      harness.emit("before_provider_request", {
        payload: { model: "local", tools: hugeToolSchemas, messages: turn1.messages },
      });

      // Provider reports realistic ~14,500 input tokens (matching ~4 chars/token on messages).
      // Before the fix, lastOutboundPayloadChars included hugeToolSchemas and pushed
      // observedCharsPerToken up to ~7-8, causing 0.65 local flush to miss!
      harness.emit("message_end", {
        message: {
          role: "assistant",
          usage: { input: 14_500, cacheRead: 0, cacheWrite: 0 },
        },
      });

      // Turn 2: ~22k tokens of message text (> 0.65 * 32k = 20.8k) MUST trigger local flush now!
      const turn2 = buildFlushMessages(13, 100);
      for (const te of turn2.toolEvents.slice(8)) harness.emit("tool_result", te);
      const projected = harness.emit("context_with_system", { messages: turn2.messages }) as
        | { messages: unknown[] }
        | undefined;
      assert.ok(
        projected,
        "local high-water flush must not be delayed by bloated JSON payload calibration",
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports VMEM_HSA_EMPTY_WRAP=0 and never crashes before_provider_request if metrics path is a symlink", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-ext-toggles-"));
    try {
      withEnv({ VMEM_HSA_EMPTY_WRAP: "0" }, () => {
        const harness = createMockHarness({
          cwd: tempDir,
          sessionId: "hsa-disabled",
          hasUI: false,
        });
        const res = harness.emit("tool_result", {
          toolCallId: "tc_empty",
          toolName: "grep",
          input: { pattern: "missing" },
          content: [{ type: "text", text: "" }],
          isError: false,
        });
        assert.equal(res, undefined, "HSA empty wrap must be skipped when VMEM_HSA_EMPTY_WRAP=0");
      });

      // Symlinked metrics.jsonl must not crash before_provider_request.
      const outside = path.join(tempDir, "outside.txt");
      writeFileSync(outside, "safe", "utf8");
      const sessDir = path.join(tempDir, ".pi", "vmem", "symlink-metrics");
      mkdirSync(sessDir, { recursive: true });
      symlinkSync(outside, path.join(sessDir, "metrics.jsonl"));

      const harness2 = createMockHarness({
        cwd: tempDir,
        sessionId: "symlink-metrics",
        hasUI: false,
      });
      assert.doesNotThrow(() => {
        harness2.emit("before_provider_request", { payload: { messages: [] } });
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("local-model prompt-boundary budget (radiance truncation flow)", () => {
  // Observed in ~/.pi/agent/sessions/--var-mnt-data0-temp-radiance--: requests left the
  // boundary at 124,758-127,938 of a 131,072 window, came back stopReason "length" with
  // output 1, and only then did compaction run.
  const WINDOW = 131_072;
  const RESERVE = 16_384; // Pi's default compaction.reserveTokens
  const SYSTEM = "You are a coding assistant.";
  const LIMIT = WINDOW - RESERVE;

  function bigToolTurn(turn: number, lines: number) {
    const body = Array.from(
      { length: lines },
      (_, i) => `turn_${turn} line ${i}: ${"y".repeat(60)}`,
    ).join("\n");
    const content = [{ type: "text", text: body }];
    return {
      assistant: { role: "assistant", content: [{ type: "text", text: `Reading turn ${turn}` }] },
      toolResult: {
        role: "toolResult",
        toolCallId: `tc_${turn}`,
        toolName: "read",
        content,
        isError: false,
      },
    };
  }

  function outgoingTokens(
    harness: ReturnType<typeof createMockHarness>,
    messages: Array<Record<string, unknown>>,
  ) {
    return (
      estimateTextTokens(SYSTEM, 4) +
      estimateToolTokens(harness.pi as never, 4) +
      estimateMessagesTokens(messages as never, 4)
    );
  }

  it("keeps every prompt-boundary request under window - reserve on a local provider", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "vmem-boundary-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "boundary-budget",
        hasUI: false,
        provider: "llama-swap",
        contextWindow: WINDOW,
      });
      let messages: Array<Record<string, unknown>> = [
        { role: "system", content: SYSTEM },
        { role: "user", content: [{ type: "text", text: "Inspect the codebase" }] },
      ];
      const over: Array<{ turn: number; tokens: number }> = [];

      for (let turn = 1; turn <= 60; turn++) {
        const { assistant, toolResult } = bigToolTurn(turn, 100);
        messages = [...messages, assistant, toolResult];
        harness.setProjectionMessages(messages);
        const result = harness.emit("context_with_system", {
          type: "context_with_system",
          messages,
        }) as { messages?: Array<Record<string, unknown>> } | undefined;
        const tokens = outgoingTokens(harness, result?.messages ?? messages);
        if (tokens > LIMIT) over.push({ turn, tokens });
      }

      assert.deepEqual(over, [], `prompt-boundary requests over ${LIMIT}: ${JSON.stringify(over)}`);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("steers compaction when the hot window alone exhausts the budget", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "vmem-hotwall-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "hot-wall",
        hasUI: false,
        provider: "llama-swap",
        contextWindow: WINDOW,
      });
      // Two enormous recent tool results: minHotWindowTurns=2 keeps them unfoldable, so no
      // amount of folding gets the projection back under Pi's threshold.
      const cold = buildFlushMessages(3, 100).messages; // ~5.7k, below minBatchTokens
      const hotA = bigToolTurn(901, 3000);
      const hotB = bigToolTurn(902, 3000);
      const messages: Array<Record<string, unknown>> = [
        { role: "system", content: SYSTEM },
        ...cold,
        hotA.assistant,
        hotA.toolResult,
        hotB.assistant,
        hotB.toolResult,
      ];
      harness.setProjectionMessages(messages);
      const tokensBefore = outgoingTokens(harness, messages);

      // Scenario must be realistic: over Pi's threshold line but still inside the window.
      assert.ok(tokensBefore > LIMIT, `scenario must exceed ${LIMIT}, got ${tokensBefore}`);
      assert.ok(tokensBefore < WINDOW, `scenario must stay inside the window, got ${tokensBefore}`);

      // Folding cannot clear Pi's line here, so vmem must pass the event through: with
      // pi-vcc's overrideDefaultCompaction the deterministic compactor then runs at zero LLM cost.
      const decision = harness.emit("session_before_compact", {
        reason: "threshold",
        willRetry: false,
        preparation: { tokensBefore },
      }) as { cancel?: boolean } | undefined;

      assert.equal(
        decision,
        undefined,
        `vmem must not cancel a compaction it cannot clear, got ${JSON.stringify(decision)}`,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("warns once when compaction runs without shrinking the context", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "vmem-stall-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "compaction-stall",
        hasUI: true,
        provider: "llama-swap",
        contextWindow: WINDOW,
      });
      const cold = buildFlushMessages(3, 100).messages;
      const hotA = bigToolTurn(901, 3000);
      const hotB = bigToolTurn(902, 3000);
      const messages: Array<Record<string, unknown>> = [
        { role: "system", content: SYSTEM },
        ...cold,
        hotA.assistant,
        hotA.toolResult,
        hotB.assistant,
        hotB.toolResult,
      ];
      harness.setProjectionMessages(messages);
      const tokensBefore = outgoingTokens(harness, messages);

      // Same measured count twice: compaction ran and reclaimed nothing.
      const first = harness.emit("session_before_compact", {
        reason: "threshold",
        willRetry: false,
        preparation: { tokensBefore },
      });
      const second = harness.emit("session_before_compact", {
        reason: "threshold",
        willRetry: false,
        preparation: { tokensBefore },
      });
      assert.equal(first, undefined);
      assert.equal(second, undefined);

      const warnings = harness.notifications.filter((n) =>
        /without shrinking the context/i.test(n.message),
      );
      assert.equal(
        warnings.length,
        1,
        `expected exactly one stall warning, got ${JSON.stringify(harness.notifications)}`,
      );

      // Real progress re-arms the guard: a later stall episode warns again.
      harness.emit("session_before_compact", {
        reason: "threshold",
        willRetry: false,
        preparation: { tokensBefore: tokensBefore - 1 },
      });
      for (const _ of [1, 2]) {
        harness.emit("session_before_compact", {
          reason: "threshold",
          willRetry: false,
          preparation: { tokensBefore },
        });
      }
      assert.equal(
        harness.notifications.filter((n) => /without shrinking the context/i.test(n.message))
          .length,
        2,
        "a new stall episode after progress must warn again",
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("economics survive a restart", () => {
  const baseCheckpoint = {
    version: 1,
    nextRefSeq: 1,
    foldedMap: {},
    pinnedArtifacts: [],
    refs: {},
    toolCallToRef: {},
    manifest: [],
    flushCount: 0,
    faultCount: 0,
    tokensSavedTotal: 0,
  };

  const stallNotice = (h: ReturnType<typeof createMockHarness>): string | undefined =>
    h.notifications.find((n) => n.message.includes("without shrinking the context"))?.message;

  const preparation = (tokensBefore: number) => ({
    firstKeptEntryId: "entry-keep",
    messagesToSummarize: [{ role: "user", content: "summarize me" }],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore,
    fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
    settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
  });

  const runStall = (economics?: Record<string, unknown>): string | undefined => {
    const h = createMockHarness({
      cwd: mkdtempSync(path.join(tmpdir(), "vmem-econ-")),
      sessionId: "s-econ",
      hasUI: true,
      branchEntries: [
        {
          type: "custom",
          customType: "vmem-checkpoint",
          data: { ...baseCheckpoint, sessionId: "s-econ", ...(economics ? { economics } : {}) },
        },
      ],
    });
    h.emit("session_start", {});
    h.emit("session_before_compact", {
      reason: "threshold",
      willRetry: false,
      preparation: preparation(100_000),
    });
    return stallNotice(h);
  };

  it("carries the stall-guard counters across a restart", () => {
    // Restored counters say one no-progress pass-through already happened, so the
    // next one is the second and warns at "ran 3 times" — not "ran 2 times".
    const restored = runStall({
      observedCharsPerToken: 2.5,
      lastPassedTokensBefore: 100_000,
      compactionNoProgress: 1,
      stallWarned: false,
    });
    assert.match(restored ?? "", /ran 3 times/);
  });

  it("behaves as before when the checkpoint has no economics", () => {
    // No restored baseline, so the first pass-through only sets one and the second warns.
    const h = createMockHarness({
      cwd: mkdtempSync(path.join(tmpdir(), "vmem-econ-")),
      sessionId: "s-fresh",
      hasUI: true,
      branchEntries: [
        {
          type: "custom",
          customType: "vmem-checkpoint",
          data: { ...baseCheckpoint, sessionId: "s-fresh" },
        },
      ],
    });
    h.emit("session_start", {});
    h.emit("session_before_compact", {
      reason: "threshold",
      willRetry: false,
      preparation: preparation(100_000),
    });
    assert.equal(stallNotice(h), undefined, "first pass-through only records the baseline");
    h.emit("session_before_compact", {
      reason: "threshold",
      willRetry: false,
      preparation: preparation(100_000),
    });
    assert.match(stallNotice(h) ?? "", /ran 2 times/);
  });

  it("writes economics into every checkpoint it appends", () => {
    const h = createMockHarness({
      cwd: mkdtempSync(path.join(tmpdir(), "vmem-econ-")),
      sessionId: "s-write",
      hasUI: true,
      contextWindow: 40_000,
    });
    const { messages, toolEvents } = buildFlushMessages(14, 120);
    for (const te of toolEvents) h.emit("tool_result", te);
    h.setProjectionMessages(messages);
    h.emit("session_before_compact", { reason: "threshold", willRetry: false });
    const entry = h.appendedEntries.find((e) => e.customType === "vmem-checkpoint");
    assert.ok(entry, "a checkpoint was appended");
    assert.equal((entry!.data as { version: number }).version, 1, "engine fields preserved");
    assert.ok((entry!.data as { economics: unknown }).economics, "economics attached");
  });
});

describe("decision journal", () => {
  const prep = (tokensBefore: number) => ({
    firstKeptEntryId: "entry-keep",
    messagesToSummarize: [{ role: "user", content: "summarize me" }],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore,
    fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
    settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
  });

  it("records one compact entry per compaction decision", () => {
    const h = createMockHarness({
      cwd: mkdtempSync(path.join(tmpdir(), "vmem-journal-")),
      sessionId: "s-journal",
      hasUI: true,
    });
    h.emit("session_start", {});
    h.emit("session_before_compact", {
      reason: "threshold",
      willRetry: false,
      preparation: prep(120_000),
    });

    const entries = h.appendedEntries.filter((e) => e.customType === "vmem-journal");
    assert.equal(entries.length, 1, "exactly one journal entry");
    const data = entries[0]!.data as Record<string, unknown>;
    assert.equal(data.kind, "compact");
    assert.equal(data.compactor, "pi-vmem");
    assert.equal(data.reason, "threshold");
    assert.equal(data.tokensBefore, 120_000);
    assert.ok((data.summaryChars as number) > 0, "summary was written");
  });

  it("records the fold with per-artifact hashes", () => {
    const h = createMockHarness({
      cwd: mkdtempSync(path.join(tmpdir(), "vmem-journal-")),
      sessionId: "s-journal-fold",
      hasUI: true,
      contextWindow: 40_000,
    });
    const { messages, toolEvents } = buildFlushMessages(14, 120);
    for (const te of toolEvents) h.emit("tool_result", te);
    h.setProjectionMessages(messages);
    h.emit("context_with_system", { messages });

    const folds = h.appendedEntries
      .filter((e) => e.customType === "vmem-journal")
      .map((e) => e.data as { kind: string; artifacts: Array<{ sha256?: string; bytes: number }> });
    const fold = folds.find((f) => f.kind === "fold");
    assert.ok(fold, "a fold was journalled");
    assert.ok(fold!.artifacts.length > 0);
    for (const artifact of fold!.artifacts) {
      assert.match(artifact.sha256 ?? "", /^[0-9a-f]{64}$/, "content hash present");
      assert.ok(artifact.bytes > 0);
    }
  });
  it("fails open when the journal cannot be written", () => {
    const h = createMockHarness({
      cwd: mkdtempSync(path.join(tmpdir(), "vmem-journal-")),
      sessionId: "s-journal-fail",
      hasUI: false,
      contextWindow: 40_000,
      failAppends: ["vmem-journal"],
    });
    const { messages, toolEvents } = buildFlushMessages(14, 120);
    for (const te of toolEvents) h.emit("tool_result", te);
    h.setProjectionMessages(messages);

    const projected = h.emit("context_with_system", { messages }) as
      | { messages: unknown[] }
      | undefined;
    assert.ok(projected, "projection survives a journal failure");
    assert.ok((projected!.messages as unknown[]).length > 0);
    assert.equal(
      h.appendedEntries.filter((e) => e.customType === "vmem-checkpoint").length,
      1,
      "the checkpoint still lands",
    );
  });
});

describe("compaction stall sequence: one warning per episode, never a wedge", () => {
  const WINDOW = 40_000;
  // Over the line: 45_000 > 40_000 * 0.92 (src/core/engine.ts:494), and with nothing cold to fold
  // no reclaim can clear it, so every attempt must pass through to our deterministic summary.
  const STALLED = 45_000;
  // Under the ceiling once a cold batch is foldable: 38_500 - 0.8 * reclaim < 36_800.
  const CLEARS = 38_500;

  const stalledPrep = (tokensBefore: number) => ({
    firstKeptEntryId: "entry-keep",
    messagesToSummarize: [{ role: "user", content: "stalled compaction target" }],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore,
    fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
    settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
  });

  const stallWarnings = (h: { notifications: Array<{ message: string }> }) =>
    h.notifications.filter((n) => /without shrinking/.test(n.message));

  it("repeated stalled attempts never cancel, warn once, and reset after a real fold", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-stall-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "stall-sequence",
        hasUI: true,
        contextWindow: WINDOW,
      });
      // No tool results at all: nothing cold, so canFold is false (src/core/engine.ts:500).
      const hotOnly = [
        { role: "system", content: "Leading system prompt" },
        { role: "user", content: "keep this small" },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
      ];
      harness.setProjectionMessages(hotOnly);

      const emitStalled = () =>
        harness.emit("session_before_compact", {
          reason: "threshold",
          willRetry: false,
          preparation: stalledPrep(STALLED),
        }) as {
          cancel?: boolean;
          compaction?: { summary?: string; details?: { compactor?: string } };
        };

      // B1a/B1b: five attempts at the same count, none may cancel, all get our summary.
      const results = Array.from({ length: 5 }, emitStalled);
      for (const result of results) {
        assert.equal(result?.cancel, undefined, "a stalled pass-through must never cancel");
        assert.ok((result?.compaction?.summary ?? "").length > 0, "deterministic summary expected");
        assert.equal(result?.compaction?.details?.compactor, "pi-vmem");
      }

      // B1c: one episode, one warning — firing on the second attempt, not on every attempt.
      assert.equal(stallWarnings(harness).length, 1, "warn once per stall episode");
      assert.match(stallWarnings(harness)[0]!.message, /ran 2 times/);

      // B2: a foldable cold batch cancels exactly once and re-arms the guard.
      const freshBody = Array.from(
        { length: 120 },
        (_, line) => `fresh.ts line ${line + 1}: ${"x".repeat(60)}`,
      ).join("\n");
      const tail = Array.from({ length: 10 }, (_, i) => ({
        role: "assistant",
        content: [{ type: "text", text: `turn ${i}: continuing` }],
      }));
      harness.setProjectionMessages([
        { role: "system", content: "Leading system prompt" },
        { role: "user", content: [{ type: "text", text: "Keep going" }] },
        { role: "assistant", content: [{ type: "text", text: "Reading" }] },
        {
          role: "toolResult",
          toolCallId: "tc_stall_1",
          toolName: "read",
          content: [{ type: "text", text: freshBody }],
          isError: false,
        },
        ...tail,
      ]);
      const cancel = harness.emit("session_before_compact", {
        reason: "threshold",
        willRetry: false,
        preparation: stalledPrep(CLEARS),
      });
      assert.deepEqual(cancel, { cancel: true }, "a fold that clears the ceiling cancels once");

      // Back to nothing foldable: the counter reset, so the next episode warns from scratch.
      harness.setProjectionMessages(hotOnly);
      emitStalled();
      emitStalled();
      assert.equal(stallWarnings(harness).length, 2, "the fold re-armed the stall guard");
      assert.match(stallWarnings(harness)[1]!.message, /ran 2 times/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("produces a byte-identical summary for identical inputs", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-stall-det-"));
    try {
      const run = (sessionId: string) => {
        const harness = createMockHarness({
          cwd: tempDir,
          sessionId,
          hasUI: false,
          contextWindow: WINDOW,
        });
        harness.setProjectionMessages([
          { role: "system", content: "Leading system prompt" },
          { role: "user", content: "determinism probe" },
        ]);
        return harness.emit("session_before_compact", {
          reason: "threshold",
          willRetry: false,
          preparation: stalledPrep(STALLED),
        });
      };
      assert.equal(
        JSON.stringify(run("stall-det-a")),
        JSON.stringify(run("stall-det-b")),
        "the same input must summarise to the same bytes",
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
describe("review regression: compaction boundaries", () => {
  it("uses the raw active-session user count after Pi compacts the projection", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "vmem-ext-compacted-boundary-"));
    try {
      await withEnv(
        {
          VMEM_MIN_REQUESTS_BETWEEN: "0",
          VMEM_MIN_BATCH_TOKENS: "1000",
          VMEM_CACHE_PRICE_RATIO: "0.999",
        },
        async () => {
          const rawUser = (id: string) => ({
            type: "message",
            id,
            parentId: null,
            message: { role: "user", content: id },
          });
          const rawBranch = [rawUser("old-user")];
          const h = createMockHarness({
            cwd: tempDir,
            sessionId: "compacted-boundary-ext",
            hasUI: false,
            contextWindow: 200_000,
            branchEntries: rawBranch,
          });

          const first = buildFlushMessages(18, 120);
          for (const event of first.toolEvents) h.emit("tool_result", event);
          assert.ok(h.emit("context_with_system", { messages: first.messages }), "initial fold");

          // Let the default cooldown elapse without adding another user boundary.
          h.emit("context_with_system", { messages: first.messages });
          h.emit("context_with_system", { messages: first.messages });
          const second = buildFlushMessages(18, 120);
          const messages = second.messages.map((message) =>
            message.role === "toolResult"
              ? { ...message, toolCallId: `second_${String(message.toolCallId)}` }
              : message,
          );
          const toolEvents = second.toolEvents.map((event) => ({
            ...event,
            toolCallId: `second_${String(event.toolCallId)}`,
            input: { path: `src/second_${String(event.toolCallId)}.ts` },
          }));
          for (const event of toolEvents) h.emit("tool_result", event);
          h.setBranchEntries([...rawBranch, rawUser("new-user")]);
          h.setProjectionMessages(messages);

          // The projection still has one user after compaction; the raw branch has two.
          assert.ok(
            h.emit("context_with_system", { messages }),
            "the new raw user must reopen the generation for an economic fold",
          );
        },
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("vmem_recall tool", () => {
  let dir: string;
  let fileSeq = 0;

  function writeSession(lines: string[]): string {
    const file = path.join(dir, `recall-session-${fileSeq++}.jsonl`);
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: "session",
          id: "s1",
          timestamp: "2025-01-01T00:00:00.000Z",
          cwd: dir,
        }),
        ...lines,
      ].join("\n") + "\n",
    );
    return file;
  }

  const userEntry = (id: string, parentId: string | null, text: string) =>
    JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: "2025-01-01T00:00:00.000Z",
      message: { role: "user", content: text },
    });

  const assistantEntry = (id: string, parentId: string | null, text: string) =>
    JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: "2025-01-01T00:00:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text }] },
    });

  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), "vmem-recall-tool-"));
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function harnessWithSession(sessionFile?: string, leafId?: string | null) {
    return createMockHarness({ cwd: dir, sessionId: "s1", hasUI: false, sessionFile, leafId });
  }

  it("searches the session file and returns ranked #N hits", async () => {
    const file = writeSession([
      userEntry("e1", null, "alpha NEEDLE_ONE"),
      assistantEntry("e2", "e1", "beta NEEDLE_TWO"),
      userEntry("e3", "e2", "gamma NEEDLE_THREE"),
    ]);
    const h = harnessWithSession(file);
    const result = await h.callTool("vmem_recall", { query: "NEEDLE_TWO" });
    assert.notEqual(result.isError, true);
    const text = result.content[0]!.text as string;
    assert.ok(text.includes("#2"), text);
    assert.ok(text.includes("beta NEEDLE_TWO"), text);
    assert.equal((result.details as { totalHits: number }).totalHits, 1);
  });

  it("uses the current leaf after branch navigation without appending", async () => {
    const file = writeSession([
      userEntry("e1", null, "ROOT_SHARED"),
      userEntry("e2", "e1", "BETA_BRANCH"),
      userEntry("e3", "e2", "GAMMA_BRANCH"),
      userEntry("e4", "e1", "DELTA_BRANCH"),
    ]);
    const beta = await harnessWithSession(file, "e2").callTool("vmem_recall", {
      query: "BETA_BRANCH",
    });
    assert.equal((beta.details as { totalHits: number }).totalHits, 1);
    const otherBranch = harnessWithSession(file, "e4");
    const missing = await otherBranch.callTool("vmem_recall", { query: "BETA_BRANCH" });
    assert.equal((missing.details as { totalHits: number }).totalHits, 0);
    const expanded = await otherBranch.callTool("vmem_recall", { expand: [2] });
    assert.ok((expanded.content[0]!.text as string).includes("DELTA_BRANCH"));
  });

  it("expands rows to full text, including multiple rows in one call", async () => {
    const file = writeSession([
      userEntry("e1", null, "alpha NEEDLE_ONE"),
      assistantEntry("e2", "e1", "beta NEEDLE_TWO"),
      userEntry("e3", "e2", "gamma NEEDLE_THREE"),
    ]);
    const h = harnessWithSession(file);
    const result = await h.callTool("vmem_recall", { expand: [1, 3] });
    assert.notEqual(result.isError, true);
    const text = result.content[0]!.text as string;
    assert.ok(text.includes("#1") && text.includes("alpha NEEDLE_ONE"), text);
    assert.ok(text.includes("#3") && text.includes("gamma NEEDLE_THREE"), text);
  });

  it("rejects query+expand together and rejects an empty call", async () => {
    const file = writeSession([userEntry("e1", null, "alpha")]);
    const h = harnessWithSession(file);
    const both = await h.callTool("vmem_recall", { query: "alpha", expand: [1] });
    assert.equal(both.isError, true);
    assert.ok((both.content[0]!.text as string).includes("either"), both.content[0]!.text);
    const neither = await h.callTool("vmem_recall", {});
    assert.equal(neither.isError, true);
  });

  it("reports honestly when there is no session file", async () => {
    const h = harnessWithSession(undefined);
    const result = await h.callTool("vmem_recall", { query: "alpha" });
    assert.equal(result.isError, true);
    assert.ok((result.content[0]!.text as string).toLowerCase().includes("session file"));
  });

  it("reports unknown row numbers honestly", async () => {
    const file = writeSession([userEntry("e1", null, "only row")]);
    const h = harnessWithSession(file);
    const result = await h.callTool("vmem_recall", { expand: [99] });
    const text = result.content[0]!.text as string;
    assert.ok(text.includes("not found"), text);
    assert.equal((result.details as { totalRows: number }).totalRows, 1);
  });
  it("keeps folding, compaction, and recall links actionable end to end", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "vmem-recall-links-"));
    try {
      const { messages, toolEvents } = buildFlushMessages(18, 120);
      const needle = "RECALL_LINK_NEEDLE";
      const firstToolEvent = toolEvents[0] as { content: Array<{ type: "text"; text: string }> };
      const original = firstToolEvent.content[0]!.text;
      const content = [{ type: "text" as const, text: `${needle}\n${original}` }];
      firstToolEvent.content = content;
      const firstToolMessage = messages.find((message) => message.role === "toolResult");
      assert.ok(firstToolMessage);
      firstToolMessage.content = content;

      const rawEntries = messages.map((message, index) => ({
        type: "message",
        id: `raw-${index + 1}`,
        parentId: index === 0 ? null : `raw-${index}`,
        timestamp: "2025-01-01T00:00:00.000Z",
        message,
      }));
      const file = writeSession(rawEntries.map((entry) => JSON.stringify(entry)));
      const leafId = rawEntries[rawEntries.length - 1]!.id;
      const h = createMockHarness({
        cwd: tempDir,
        sessionId: "recall-links",
        hasUI: false,
        contextWindow: 40_000,
        sessionFile: file,
        leafId,
        branchEntries: rawEntries,
      });
      for (const toolEvent of toolEvents) h.emit("tool_result", toolEvent);
      const projected = h.emit("context_with_system", { messages }) as
        | { messages: Array<Record<string, unknown>> }
        | undefined;
      assert.ok(projected, "expected the tool results to fold");
      const folded = projected.messages.find(
        (message) =>
          message.role === "toolResult" && JSON.stringify(message.content).includes("[Paged out #"),
      );
      const refId = JSON.stringify(folded?.content).match(/Paged out #(obs_\d+)/)?.[1];
      assert.ok(refId, "expected a folded read_ref handle");

      const preparation = {
        firstKeptEntryId: leafId,
        messagesToSummarize: projected.messages.slice(0, -1),
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 120_000,
        fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
        settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      };
      const compacted = h.emit("session_before_compact", {
        reason: "manual",
        willRetry: false,
        preparation,
        branchEntries: rawEntries,
      }) as { compaction?: { summary: string } } | undefined;
      assert.ok(compacted?.compaction, "expected deterministic compaction");
      const summary = compacted.compaction.summary;
      assert.ok(
        summary.includes(`read_ref("${refId}")`),
        "summary must contain an executable read_ref link",
      );

      const search = await h.callTool("vmem_recall", { query: needle });
      const hit = (search.details as { hits: Array<{ n: number }> }).hits[0];
      assert.ok(hit, "expected the raw tool result to be recallable");
      assert.ok(
        summary.includes(`vmem_recall({ expand: [${hit.n}] })`),
        "summary must embed the recall row link",
      );

      const restored = await h.callTool("read_ref", { id: refId });
      assert.match(restored.content[0]!.text, new RegExp(needle));
      const expanded = await h.callTool("vmem_recall", { expand: [hit.n] });
      assert.match(expanded.content[0]!.text, new RegExp(needle));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
