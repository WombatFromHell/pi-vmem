import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { UNKNOWN_SENTINEL } from "./hsa.ts";
import type { ManifestEntry } from "./types.ts";

const VALID_REF_ID = /^obs_\d+$/;
const FILE_ORIENTED_TOOLS = new Set(["read", "read_file", "view", "get_file", "edit", "write"]);
const SHELL_ORIENTED_TOOLS = new Set(["bash", "powershell", "exec", "shell"]);

export function sanitizeSessionId(sessionId: string): string {
  const cleaned = sessionId.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "default";
  }
  return cleaned.slice(0, 128);
}

export function formatRefId(seq: number): string {
  return `obs_${String(seq).padStart(3, "0")}`;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
    }
  }
  return lines;
}

export function normalizeArtifactPath(rawPath: string): string {
  const withSlashes = rawPath.trim().replace(/\\/g, "/");
  if (!withSlashes) {
    return UNKNOWN_SENTINEL;
  }
  const normalized = path.posix.normalize(withSlashes);
  if (normalized.startsWith("./")) {
    return normalized.slice(2);
  }
  return normalized;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const parts = entries.map(([key, val]) => `${JSON.stringify(key)}:${stableJson(val)}`);
  return `{${parts.join(",")}}`;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
}

function pickStringField(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function truncateLabel(label: string, maxLen = 60): string {
  const singleLine = label.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) {
    return singleLine;
  }
  return `${singleLine.slice(0, maxLen - 3)}...`;
}

export interface ArtifactInfo {
  artifactKey: string;
  summaryTarget: string;
}

export function extractArtifactInfo(toolName: string, input: Record<string, unknown>): ArtifactInfo {
  const normalizedTool = toolName.trim().toLowerCase();

  if (FILE_ORIENTED_TOOLS.has(normalizedTool)) {
    const rawPath = pickStringField(input, ["path", "file_path", "filePath", "file"]);
    if (rawPath) {
      const normalized = normalizeArtifactPath(rawPath);
      return {
        artifactKey: `file:${normalized}`,
        summaryTarget: truncateLabel(normalized, 80),
      };
    }
  }

  if (SHELL_ORIENTED_TOOLS.has(normalizedTool)) {
    const command = pickStringField(input, ["command", "cmd"]);
    const canonical = command ?? stableJson(input);
    return {
      artifactKey: `cmd:${shortHash(`${normalizedTool}:${canonical}`)}`,
      summaryTarget: truncateLabel(command ?? (toolName || UNKNOWN_SENTINEL), 60),
    };
  }

  const pattern = pickStringField(input, ["pattern", "query", "glob"]);
  const targetPath = pickStringField(input, ["path", "file_path", "filePath", "dir", "directory"]);
  let summaryTarget: string;
  if (pattern && targetPath) {
    summaryTarget = truncateLabel(`"${pattern}" ${normalizeArtifactPath(targetPath)}`, 60);
  } else if (pattern) {
    summaryTarget = truncateLabel(`"${pattern}"`, 60);
  } else if (targetPath) {
    summaryTarget = truncateLabel(normalizeArtifactPath(targetPath), 60);
  } else {
    summaryTarget = truncateLabel(toolName || UNKNOWN_SENTINEL, 60);
  }

  return {
    artifactKey: `cmd:${shortHash(`${normalizedTool}:${stableJson(input)}`)}`,
    summaryTarget,
  };
}

export function formatPagedOutHandle(
  refId: string,
  toolName: string,
  summaryTarget: string,
  lines: number,
  bytes: number,
): string {
  const lineUnit = lines === 1 ? "line" : "lines";
  const target = summaryTarget.trim() || UNKNOWN_SENTINEL;
  return `[Paged out #${refId} | ${toolName} ${target} | ${lines} ${lineUnit}, ${formatByteSize(bytes)} | Call read_ref("${refId}") if needed]`;
}

export interface StoredRefWriteResult {
  filePath: string;
  lines: number;
  bytes: number;
}

export interface StoredRefReadResult {
  found: boolean;
  text: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  error?: string;
}

export class VirtualContextStore {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly refsDir: string;
  readonly metricsPath: string;
  private tempSeq = 0;

  constructor(storageRoot: string, sessionId: string) {
    this.sessionId = sessionId;
    this.sessionDir = path.join(storageRoot, sanitizeSessionId(sessionId));
    this.refsDir = path.join(this.sessionDir, "refs");
    this.metricsPath = path.join(this.sessionDir, "metrics.jsonl");
  }

  getRefPath(refId: string): string {
    if (!VALID_REF_ID.test(refId)) {
      throw new Error(`Invalid refId "${refId}". Expected format "obs_001".`);
    }
    return path.join(this.refsDir, `${refId}.txt`);
  }

  writeRef(refId: string, content: string): StoredRefWriteResult {
    const targetPath = this.getRefPath(refId);
    mkdirSync(this.refsDir, { recursive: true });

    const tempPath = `${targetPath}.tmp.${process.pid}.${++this.tempSeq}`;
    writeFileSync(tempPath, content, "utf8");
    renameSync(tempPath, targetPath);

    return {
      filePath: targetPath,
      lines: countLines(content),
      bytes: Buffer.byteLength(content, "utf8"),
    };
  }

  readRef(refId: string, startLine?: number, endLine?: number): StoredRefReadResult {
    if (!VALID_REF_ID.test(refId)) {
      return {
        found: false,
        text: "",
        totalLines: 0,
        startLine: 1,
        endLine: 0,
        error: `Invalid refId "${refId}". Use "obs_XXX" or "manifest".`,
      };
    }

    const filePath = path.join(this.refsDir, `${refId}.txt`);
    if (!existsSync(filePath)) {
      return {
        found: false,
        text: "",
        totalLines: 0,
        startLine: 1,
        endLine: 0,
        error: `Reference "${refId}" not found on disk.`,
      };
    }

    const raw = readFileSync(filePath, "utf8");
    return sliceTextLines(raw, startLine, endLine);
  }

  formatManifest(entries: readonly ManifestEntry[], startLine?: number, endLine?: number): StoredRefReadResult {
    if (entries.length === 0) {
      return {
        found: true,
        text: "L2 Manifest is empty (0 tool observations recorded).",
        totalLines: 1,
        startLine: 1,
        endLine: 1,
      };
    }

    const raw = entries
      .map((entry) => {
        const lineUnit = entry.lines === 1 ? "line" : "lines";
        return `#${entry.refId} | ${entry.toolName} | ${entry.summaryTarget} | ${entry.lines} ${lineUnit}, ${formatByteSize(entry.bytes)} | status=${entry.status} | artifact=${entry.artifactKey}`;
      })
      .join("\n");

    return sliceTextLines(raw, startLine, endLine);
  }
}

export function sliceTextLines(
  rawText: string,
  startLine?: number,
  endLine?: number,
): StoredRefReadResult {
  if (rawText.length === 0) {
    return {
      found: true,
      text: "",
      totalLines: 0,
      startLine: 1,
      endLine: 0,
    };
  }

  const allLines = rawText.split("\n");
  const totalLines = allLines.length;
  const clampedStart = startLine !== undefined ? Math.max(1, Math.min(Math.floor(startLine), totalLines)) : 1;
  const clampedEnd =
    endLine !== undefined
      ? Math.max(clampedStart, Math.min(Math.floor(endLine), totalLines))
      : totalLines;

  const sliced = allLines.slice(clampedStart - 1, clampedEnd).join("\n");
  return {
    found: true,
    text: sliced,
    totalLines,
    startLine: clampedStart,
    endLine: clampedEnd,
  };
}
