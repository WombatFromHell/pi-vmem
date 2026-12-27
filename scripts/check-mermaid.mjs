#!/usr/bin/env node
/** Validate every ```mermaid block in the repo's markdown. Syntax only, no rendering. */
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { Window } from "happy-dom";

// mermaid loads DOMPurify at import time, so it needs a DOM even to parse.
const { window } = new Window();
globalThis.window = window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.DOMParser = window.DOMParser;
const mermaid = (await import("mermaid")).default;

const files = execFileSync("git", ["ls-files", "*.md"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);

let failed = 0;
let checked = 0;
for (const file of files) {
  const blocks = readFileSync(file, "utf8").match(/^```mermaid\n[\s\S]*?^```$/gm) ?? [];
  for (const [i, block] of blocks.entries()) {
    checked++;
    try {
      await mermaid.parse(block.replace(/^```mermaid\n/, "").replace(/\n```$/, ""));
    } catch (error) {
      failed++;
      console.error(`${file} block ${i + 1}: ${error instanceof Error ? error.message : error}`);
    }
  }
}

console.log(
  `mermaid: ${checked - failed}/${checked} blocks valid across ${files.length} markdown files`,
);
process.exit(failed ? 1 : 0);
