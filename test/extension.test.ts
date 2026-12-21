import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import piVctxExtension, {
  formatAutoFlushNotification,
  formatFlushReason,
} from "../src/index.ts";

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

function createMockHarness(options: { cwd: string; sessionId: string; hasUI: boolean; contextWindow?: number }) {
  const handlers = new Map<string, EventHandler>();
  const notifications: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; text: string }> = [];
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];

  const pi = {
    on(event: string, handler: EventHandler) {
      handlers.set(event, handler);
    },
    appendEntry(customType: string, data: unknown) {
      appendedEntries.push({ customType, data });
    },
    getSettings() {
      return { compaction: { reserveTokens: 0 } };
    },
    registerTool() {},
    registerCommand() {},
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: options.cwd,
    hasUI: options.hasUI,
    model: {
      provider: "anthropic",
      id: "claude-test",
      contextWindow: options.contextWindow ?? 40_000,
      cost: { input: 3, cacheRead: 0.3, cacheWrite: 3.75 },
    },
    getSystemPrompt() {
      return "You are a coding assistant.";
    },
    sessionManager: {
      getSessionId() {
        return options.sessionId;
      },
      getBranch() {
        return [];
      },
      buildSessionProjection() {
        return { messages: [] };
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

  piVctxExtension(pi);

  return {
    emit(eventName: string, event: unknown) {
      const handler = handlers.get(eventName);
      assert.ok(handler, `expected handler for ${eventName}`);
      return handler(event, ctx);
    },
    notifications,
    statuses,
    appendedEntries,
  };
}

function buildFlushMessages(turns: number, linesPerTool: number) {
  const messages: Array<Record<string, unknown>> = [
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

describe("automatic flush notifications", () => {
  it("formats singular, plural, and gate reasons cleanly", () => {
    assert.equal(formatFlushReason("break_even"), "break-even");
    assert.equal(formatFlushReason("hard_ceiling"), "safety ceiling");
    assert.equal(formatFlushReason("local_high_water"), "local high-water");

    assert.equal(
      formatAutoFlushNotification(1, 5200, "break_even"),
      `⚡ pi-vctx folded 1 tool result (~${(5200).toLocaleString()} tokens reclaimed, break-even)`,
    );
    assert.equal(
      formatAutoFlushNotification(80, 104768, "hard_ceiling"),
      `⚡ pi-vctx folded 80 tool results (~${(104768).toLocaleString()} tokens reclaimed, safety ceiling)`,
    );
  });

  it("notifies once on automatic flush when UI is available and stays silent on subsequent non-flush turns", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vctx-notify-"));
    try {
      const harness = createMockHarness({
        cwd: tempDir,
        sessionId: "auto-flush-ui",
        hasUI: true,
        contextWindow: 40_000,
      });

      const { messages, toolEvents } = buildFlushMessages(18, 120);
      for (const toolEvent of toolEvents) {
        harness.emit("tool_result", toolEvent);
      }

      const firstProjection = harness.emit("context", { messages }) as
        | { messages: unknown[] }
        | undefined;
      assert.ok(firstProjection, "expected context projection to modify messages on flush");
      assert.equal(harness.notifications.length, 1);
      assert.equal(harness.notifications[0]!.level, "info");
      assert.match(
        harness.notifications[0]!.message,
        /^⚡ pi-vctx folded \d+ tool results? \(~[\d,]+ tokens reclaimed, (?:break-even|safety ceiling|local high-water)\)$/,
      );

      // Next turn with no new flush must not re-notify.
      const followUpMessages = [
        ...messages,
        { role: "assistant", content: [{ type: "text", text: "Continuing work." }] },
        { role: "user", content: [{ type: "text", text: "Next step?" }] },
      ];
      harness.emit("context", { messages: followUpMessages });
      assert.equal(harness.notifications.length, 1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not call ctx.ui.notify when hasUI is false", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vctx-headless-"));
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

      const projected = harness.emit("context", { messages }) as
        | { messages: unknown[] }
        | undefined;
      assert.ok(projected, "expected flush to still occur in headless mode");
      assert.equal(harness.notifications.length, 0);
      assert.equal(harness.appendedEntries.length, 1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
