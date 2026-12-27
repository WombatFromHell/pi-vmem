import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The model is locally hosted and serves one session at a time, so any call that
 * reaches a model outside the foreground turn serializes the whole setup. This
 * test is the plan's mechanical enforcement of that rule.
 */
const FORBIDDEN = [
  "streamFunction",
  "streamText",
  "createMessage(",
  "apiKey",
  ".complete(",
] as const;

const tsFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? tsFiles(full) : full.endsWith(".ts") ? [full] : [];
  });

describe("no model calls outside the foreground turn", () => {
  it("keeps every model-invoking token out of src/", () => {
    const root = join(import.meta.dirname, "..", "src");
    const hits: string[] = [];
    for (const file of tsFiles(root)) {
      const text = readFileSync(file, "utf8");
      for (const token of FORBIDDEN) {
        if (text.includes(token)) hits.push(`${file}: ${token}`);
      }
    }
    assert.deepEqual(hits, [], `vmem must not call a model:\n${hits.join("\n")}`);
  });
});
