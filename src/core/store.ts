import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { UNKNOWN_SENTINEL } from "./hsa.ts";
import type { ManifestEntry } from "./types.ts";

const VALID_REF_ID = /^obs_\d+$/;
const REF_FILENAME_PATTERN = /^obs_(\d+)\.txt$/;
const FILE_ORIENTED_TOOLS = new Set(["read", "read_file", "view", "get_file", "edit", "write"]);
const SHELL_ORIENTED_TOOLS = new Set(["bash", "powershell", "exec", "shell"]);
const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
export const DEFAULT_MAX_READ_REF_BYTES = 32_768;

function isNodeError(err: unknown, code: string): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    (err as NodeJS.ErrnoException).code === code
  );
}

function tryChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore on filesystems/platforms that do not support POSIX chmod.
  }
}

function assertNotSymlinkDir(dirPath: string): void {
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Unsafe storage directory "${dirPath}": expected non-symlink directory.`);
  }
}

function isPathInsideRoot(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) {
    return true;
  }
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

function assertNotSymlinkParentIfPiDir(baseDir: string): void {
  const parent = path.dirname(baseDir);
  if (path.basename(parent) !== ".pi") {
    return;
  }
  try {
    assertNotSymlinkDir(parent);
  } catch (err) {
    if (!isNodeError(err, "ENOENT")) {
      throw err;
    }
  }
}

/**
 * Ensures `baseDir` and each relative child segment exist as non-symlink directories
 * with 0o700 permissions and resolve strictly inside `realpath(baseDir)`.
 */
export function ensureSafeDirectoryChain(
  baseDir: string,
  relativeSegments: readonly string[],
): string {
  assertNotSymlinkParentIfPiDir(baseDir);
  try {
    assertNotSymlinkDir(baseDir);
  } catch (err) {
    if (!isNodeError(err, "ENOENT")) {
      throw err;
    }
    mkdirSync(baseDir, { recursive: true, mode: DIR_MODE });
    assertNotSymlinkDir(baseDir);
    tryChmod(baseDir, DIR_MODE);
  }

  const rootReal = realpathSync(baseDir);
  let current = baseDir;

  for (const segment of relativeSegments) {
    current = path.join(current, segment);
    try {
      assertNotSymlinkDir(current);
    } catch (err) {
      if (!isNodeError(err, "ENOENT")) {
        throw err;
      }
      mkdirSync(current, { mode: DIR_MODE });
      assertNotSymlinkDir(current);
      tryChmod(current, DIR_MODE);
    }
  }

  const currentReal = realpathSync(current);
  if (!isPathInsideRoot(rootReal, currentReal)) {
    throw new Error(`Unsafe storage path "${current}" resolves outside "${baseDir}".`);
  }
  return current;
}

/**
 * Verifies an existing directory chain without creating missing directories.
 * Returns false if any segment does not exist; throws if any segment is a symlink or escapes `baseDir`.
 */
function verifyExistingDirectoryChain(
  baseDir: string,
  relativeSegments: readonly string[],
): boolean {
  assertNotSymlinkParentIfPiDir(baseDir);
  try {
    assertNotSymlinkDir(baseDir);
  } catch (err) {
    if (isNodeError(err, "ENOENT")) {
      return false;
    }
    throw err;
  }

  const rootReal = realpathSync(baseDir);
  let current = baseDir;

  for (const segment of relativeSegments) {
    current = path.join(current, segment);
    try {
      assertNotSymlinkDir(current);
    } catch (err) {
      if (isNodeError(err, "ENOENT")) {
        return false;
      }
      throw err;
    }
  }

  const currentReal = realpathSync(current);
  if (!isPathInsideRoot(rootReal, currentReal)) {
    throw new Error(`Unsafe storage path "${current}" resolves outside "${baseDir}".`);
  }
  return true;
}

/**
 * Appends a single UTF-8 line to `filePath` without following symlinks on the target file
 * or its parent directory, enforcing 0o700 directory and 0o600 file modes.
 */
export function appendLineSafeNoFollow(filePath: string, line: string, safeRoot?: string): void {
  const dirPath = path.dirname(filePath);
  if (safeRoot) {
    const rel = path.relative(safeRoot, dirPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Unsafe metrics path "${filePath}" escapes storage root "${safeRoot}".`);
    }
    const segments = rel.length > 0 ? rel.split(path.sep).filter(Boolean) : [];
    ensureSafeDirectoryChain(safeRoot, segments);
  } else {
    ensureSafeDirectoryChain(dirPath, []);
  }

  try {
    const existing = lstatSync(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to append to symlink or non-regular file "${filePath}".`);
    }
  } catch (err) {
    if (!isNodeError(err, "ENOENT")) {
      throw err;
    }
  }

  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | O_NOFOLLOW_FLAG;
  const fd = openSync(filePath, flags, FILE_MODE);
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error(`Refusing to append to non-regular file "${filePath}".`);
    }
    writeFileSync(fd, line, "utf8");
  } finally {
    closeSync(fd);
  }
}

function truncateUtf8ToMaxBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let end = text.length;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  end = low;
  // Avoid splitting a UTF-16 surrogate pair at the boundary.
  if (end > 0) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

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

function pickStringField(
  input: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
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

export function extractArtifactInfo(
  toolName: string,
  input: Record<string, unknown>,
): ArtifactInfo {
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
  provenance?: string,
): string {
  const lineUnit = lines === 1 ? "line" : "lines";
  const target = summaryTarget.trim() || UNKNOWN_SENTINEL;
  const via = provenance ? ` | ${provenance}` : "";
  return `[Paged out #${refId} | ${toolName} ${target} | ${lines} ${lineUnit}, ${formatByteSize(bytes)}${via} | Call read_ref("${refId}") if needed]`;
}

/**
 * What a codemode script actually ran, so a folded handle stays self-describing once the
 * script body is gone: the bare tool name would read as an opaque "codemode" result.
 */
export function formatCodemodeProvenance(nestedCalls: unknown): string | undefined {
  const calls = (nestedCalls as { calls?: Array<{ name?: string }> } | undefined)?.calls;
  if (!Array.isArray(calls)) return undefined;
  const counts = new Map<string, number>();
  for (const call of calls) {
    const name = call?.name;
    if (typeof name === "string" && name.length > 0) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  if (counts.size === 0) return undefined;
  const entries = [...counts.entries()];
  const parts = entries.slice(0, 4).map(([name, count]) => (count > 1 ? `${name}×${count}` : name));
  if (entries.length > 4) parts.push(`+${entries.length - 4} more`);
  return `via ${parts.join(", ")}`;
}

export interface StoredRefWriteResult {
  filePath: string;
  lines: number;
  bytes: number;
  sha256: string;
}

export interface StoredRefReadResult {
  found: boolean;
  text: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated?: boolean;
  nextStartLine?: number;
  error?: string;
}

export interface WriteRefOptions {
  allowOverwrite?: boolean;
}

export interface ReadRefOptions {
  maxBytes?: number;
}

export class VirtualContextStore {
  readonly storageRoot: string;
  readonly sessionId: string;
  readonly sanitizedSessionId: string;
  readonly sessionDir: string;
  readonly refsDir: string;
  readonly metricsPath: string;

  constructor(storageRoot: string, sessionId: string) {
    this.storageRoot = storageRoot;
    this.sessionId = sessionId;
    this.sanitizedSessionId = sanitizeSessionId(sessionId);
    this.sessionDir = path.join(storageRoot, this.sanitizedSessionId);
    this.refsDir = path.join(this.sessionDir, "refs");
    this.metricsPath = path.join(this.sessionDir, "metrics.jsonl");
  }

  getRefPath(refId: string): string {
    if (!VALID_REF_ID.test(refId)) {
      throw new Error(`Invalid refId "${refId}". Expected format "obs_001".`);
    }
    return path.join(this.refsDir, `${refId}.txt`);
  }

  getMaxRefSeq(): number {
    if (!verifyExistingDirectoryChain(this.storageRoot, [this.sanitizedSessionId, "refs"])) {
      return 0;
    }
    let maxSeq = 0;
    for (const name of readdirSync(this.refsDir)) {
      const match = REF_FILENAME_PATTERN.exec(name);
      if (!match) continue;
      const seq = Number.parseInt(match[1]!, 10);
      if (Number.isSafeInteger(seq) && seq > maxSeq) {
        maxSeq = seq;
      }
    }
    return maxSeq;
  }

  writeRef(refId: string, content: string, options: WriteRefOptions = {}): StoredRefWriteResult {
    const targetPath = this.getRefPath(refId);
    ensureSafeDirectoryChain(this.storageRoot, [this.sanitizedSessionId, "refs"]);

    try {
      const existing = lstatSync(targetPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`Refusing to overwrite symlink or non-regular file "${targetPath}".`);
      }
      if (!options.allowOverwrite) {
        throw new Error(`Reference "${refId}" already exists on disk at "${targetPath}".`);
      }
    } catch (err) {
      if (!isNodeError(err, "ENOENT")) {
        throw err;
      }
    }

    const tempPath = `${targetPath}.tmp.${process.pid}.${randomBytes(8).toString("hex")}`;
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG;
    let fd: number | undefined;
    try {
      fd = openSync(tempPath, flags, FILE_MODE);
      writeFileSync(fd, content, "utf8");
      closeSync(fd);
      fd = undefined;
      tryChmod(tempPath, FILE_MODE);
      renameSync(tempPath, targetPath);
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error on failure path
        }
      }
      try {
        unlinkSync(tempPath);
      } catch {
        // ignore cleanup error if temp file was never created or already moved
      }
      throw err;
    }

    return {
      filePath: targetPath,
      lines: countLines(content),
      bytes: Buffer.byteLength(content, "utf8"),
      // Hashed here because the content is already in memory; the journal uses it
      // to show a folded artifact still matches what was archived.
      sha256: createHash("sha256").update(content, "utf8").digest("hex"),
    };
  }

  readRef(
    refId: string,
    startLine?: number,
    endLine?: number,
    options: ReadRefOptions = {},
  ): StoredRefReadResult {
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

    let dirsExist: boolean;
    try {
      dirsExist = verifyExistingDirectoryChain(this.storageRoot, [this.sanitizedSessionId, "refs"]);
    } catch (err) {
      return {
        found: false,
        text: "",
        totalLines: 0,
        startLine: 1,
        endLine: 0,
        error: err instanceof Error ? err.message : `Unsafe refs directory for "${refId}".`,
      };
    }

    if (!dirsExist) {
      return {
        found: false,
        text: "",
        totalLines: 0,
        startLine: 1,
        endLine: 0,
        error: `Reference "${refId}" not found on disk.`,
      };
    }

    const filePath = path.join(this.refsDir, `${refId}.txt`);
    let fd: number | undefined;
    let raw: string;
    try {
      const targetStat = lstatSync(filePath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        return {
          found: false,
          text: "",
          totalLines: 0,
          startLine: 1,
          endLine: 0,
          error: `Refusing to read symlink or non-regular reference "${refId}".`,
        };
      }
      fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) {
        return {
          found: false,
          text: "",
          totalLines: 0,
          startLine: 1,
          endLine: 0,
          error: `Refusing to read non-regular reference "${refId}".`,
        };
      }
      raw = readFileSync(fd, "utf8");
    } catch (err) {
      if (isNodeError(err, "ENOENT")) {
        return {
          found: false,
          text: "",
          totalLines: 0,
          startLine: 1,
          endLine: 0,
          error: `Reference "${refId}" not found on disk.`,
        };
      }
      if (isNodeError(err, "ELOOP")) {
        return {
          found: false,
          text: "",
          totalLines: 0,
          startLine: 1,
          endLine: 0,
          error: `Refusing to read symlinked reference "${refId}".`,
        };
      }
      throw err;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }

    return sliceTextLines(raw, startLine, endLine, options.maxBytes);
  }

  formatManifest(
    entries: readonly ManifestEntry[],
    startLine?: number,
    endLine?: number,
    options: ReadRefOptions = {},
  ): StoredRefReadResult {
    if (entries.length === 0) {
      return {
        found: true,
        text: "L2 Manifest is empty (0 archived tool observations).",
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

    return sliceTextLines(raw, startLine, endLine, options.maxBytes);
  }

  /**
   * Removes expired session directories under `storageRoot` older than `maxAgeMs`.
   * Never follows symlinks and never touches `activeSessionId`.
   */
  static pruneExpiredSessions(
    storageRoot: string,
    maxAgeMs: number,
    activeSessionId?: string,
    nowMs = Date.now(),
  ): number {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
      return 0;
    }
    try {
      assertNotSymlinkDir(storageRoot);
    } catch {
      return 0;
    }

    const rootReal = realpathSync(storageRoot);
    const activeDirName = activeSessionId ? sanitizeSessionId(activeSessionId) : undefined;
    let removed = 0;

    for (const entryName of readdirSync(storageRoot)) {
      if (activeDirName && entryName === activeDirName) {
        continue;
      }
      const entryPath = path.join(storageRoot, entryName);
      try {
        const st = lstatSync(entryPath);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          continue;
        }
        const entryReal = realpathSync(entryPath);
        if (!isPathInsideRoot(rootReal, entryReal) || entryReal === rootReal) {
          continue;
        }
        // Check newest mtime among session dir, refs dir, and metrics file.
        let newestMtime = st.mtimeMs;
        for (const sub of ["refs", "metrics.jsonl"]) {
          try {
            const subStat = lstatSync(path.join(entryPath, sub));
            if (!subStat.isSymbolicLink() && subStat.mtimeMs > newestMtime) {
              newestMtime = subStat.mtimeMs;
            }
          } catch {
            // missing child is fine
          }
        }
        if (nowMs - newestMtime > maxAgeMs) {
          rmSync(entryPath, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // skip unreadable or concurrently modified entries
      }
    }

    return removed;
  }
}

export function sliceTextLines(
  rawText: string,
  startLine?: number,
  endLine?: number,
  maxBytes?: number,
): StoredRefReadResult {
  if (rawText.length === 0) {
    return {
      found: true,
      text: "",
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
    };
  }

  const allLines = rawText.split("\n");
  const totalLines = allLines.length;
  const clampedStart =
    startLine !== undefined ? Math.max(1, Math.min(Math.floor(startLine), totalLines)) : 1;
  const clampedEnd =
    endLine !== undefined
      ? Math.max(clampedStart, Math.min(Math.floor(endLine), totalLines))
      : totalLines;

  const cap =
    maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.floor(maxBytes)
      : undefined;

  if (cap === undefined) {
    const sliced = allLines.slice(clampedStart - 1, clampedEnd).join("\n");
    return {
      found: true,
      text: sliced,
      totalLines,
      startLine: clampedStart,
      endLine: clampedEnd,
      truncated: false,
    };
  }

  const outLines: string[] = [];
  let usedBytes = 0;
  let actualEnd = clampedStart - 1;
  let truncated = false;

  for (let lineNo = clampedStart; lineNo <= clampedEnd; lineNo++) {
    const line = allLines[lineNo - 1]!;
    const sepBytes = outLines.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");

    if (outLines.length === 0 && lineBytes > cap) {
      outLines.push(truncateUtf8ToMaxBytes(line, cap));
      actualEnd = lineNo;
      truncated = true;
      break;
    }

    if (usedBytes + sepBytes + lineBytes > cap) {
      truncated = true;
      break;
    }

    outLines.push(line);
    usedBytes += sepBytes + lineBytes;
    actualEnd = lineNo;
  }

  const nextStartLine = truncated && actualEnd < totalLines ? actualEnd + 1 : undefined;
  return {
    found: true,
    text: outLines.join("\n"),
    totalLines,
    startLine: clampedStart,
    endLine: Math.max(clampedStart, actualEnd),
    truncated,
    nextStartLine,
  };
}
