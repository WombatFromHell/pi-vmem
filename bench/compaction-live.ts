/**
 * Live compaction check with no model in the loop.
 *
 * Drives a real Pi session through RPC mode and asks it to compact a restored fixture session.
 * vmem's `session_before_compact` handler answers with the deterministic summary, so Pi never
 * reaches its LLM summarizer: the run proves the wiring end to end without loading a model.
 *
 *   node bench/compaction-live.ts [model] [turns]     default: strata/strata 200
 *
 * Exits non-zero unless the compaction entry in the session log says `compactor: "pi-vmem"`.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const MODEL = process.argv[2] ?? "strata/strata";
const TURNS = Number(process.argv[3] ?? 200);
const CHARS_PER_TURN = 1500;
const TIMEOUT_MS = 120_000;

function buildFixture(): string {
  const lines: string[] = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "compaction-live-fixture",
      timestamp: new Date().toISOString(),
      cwd: process.cwd(),
    }),
  ];
  let parentId: string | null = null;
  for (let i = 1; i <= TURNS; i++) {
    const id = `fx${i.toString(16).padStart(6, "0")}`;
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: new Date().toISOString(),
        message: {
          role: i % 2 === 1 ? "user" : "assistant",
          content:
            i % 2 === 1
              ? `question ${i}: explain the compaction path`
              : `answer ${i}: ${"x".repeat(CHARS_PER_TURN)}`,
        },
      }),
    );
    parentId = id;
  }
  return `${lines.join("\n")}\n`;
}

const countAssistantMessages = (text: string): number =>
  text
    .split("\n")
    .filter(Boolean)
    .filter((line) => {
      try {
        const entry = JSON.parse(line) as { type?: string; message?: { role?: string } };
        return entry.type === "message" && entry.message?.role === "assistant";
      } catch {
        return false;
      }
    }).length;

async function runCompact(file: string): Promise<{ ok: boolean; error?: string }> {
  const child = spawn("pi", ["--mode", "rpc", "--session", file, "--model", MODEL], {
    cwd: path.dirname(file),
    stdio: ["pipe", "pipe", "pipe"],
  });

  const done = new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const timer = setTimeout(
      () => resolve({ ok: false, error: "timed out waiting for the compact response" }),
      TIMEOUT_MS,
    );
    child.on("exit", () => {
      clearTimeout(timer);
      resolve({ ok: false, error: "pi exited before answering" });
    });
    child.stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n")) {
        if (!line.trim()) continue;
        let event: { type?: string; command?: string; success?: boolean; error?: unknown };
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type === "response" && event.command === "compact") {
          clearTimeout(timer);
          resolve({
            ok: event.success === true,
            error: event.error ? JSON.stringify(event.error) : undefined,
          });
        }
        // Readiness gate: only ask to compact once the RPC loop answers, so a slow start cannot
        // race ahead of the session restore and report an empty branch.
        if (event.type === "response" && event.command === "get_state") {
          child.stdin.write(`${JSON.stringify({ type: "compact", id: "c1" })}\n`);
        }
      }
    });
  });

  child.stdin.write(`${JSON.stringify({ type: "get_state", id: "s0" })}\n`);
  const result = await done;
  child.kill();
  return result;
}

// Which pi wins is not obvious: `pnpm run`/`pnpm exec` prepend node_modules/.bin, so they run the
// devDependency, while a bare `node` run uses the installed pi. Print it so a failure is readable.
function describePi(): string {
  const which = spawnSync("which", ["pi"], { encoding: "utf8" }).stdout?.trim() ?? "pi";
  const version = spawnSync(which, ["--version"], { encoding: "utf8" }).stdout?.trim() || "?";
  return `${which} ${version}`;
}

async function main(): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-vmem-compact-"));
  const file = path.join(dir, "fixture.jsonl");
  writeFileSync(file, buildFixture());
  const assistantsBefore = countAssistantMessages(readFileSync(file, "utf8"));

  try {
    const pi = describePi();
    const { ok, error } = await runCompact(file);
    if (!ok) {
      console.error(`FAIL: compact did not succeed: ${error ?? "unknown"} [pi: ${pi}]`);
      process.exitCode = 1;
      return;
    }

    const log = readFileSync(file, "utf8");
    const compactionEntry = log
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as { type?: string; details?: { compactor?: string } };
        } catch {
          return {};
        }
      })
      .find((entry) => entry.type === "compaction");

    if (compactionEntry?.details?.compactor !== "pi-vmem") {
      console.error(
        `FAIL: compaction ran but was not ours (compactor=${JSON.stringify(compactionEntry?.details?.compactor)})`,
      );
      process.exitCode = 1;
      return;
    }
    if (countAssistantMessages(log) !== assistantsBefore) {
      console.error("FAIL: a new assistant message appeared — the model was called");
      process.exitCode = 1;
      return;
    }
    console.log(
      `PASS: compacted live via RPC, compactor=pi-vmem, no model call (${MODEL}, ${TURNS} turns, ${pi})`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
