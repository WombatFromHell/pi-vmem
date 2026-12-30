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
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  BLOB_CHUNK_ENTRY_BYTES,
  BLOB_CODEC,
  BLOB_HEADER_BYTES,
  decodeChunkText,
  encodeChunkedBlob,
  parseBlobChunkTable,
  parseBlobHeader,
  verifyChunkedBlob,
} from "./blob.ts";
import { UNKNOWN_SENTINEL } from "./hsa.ts";
import type { ManifestEntry } from "./types.ts";

const VALID_REF_ID = /^obs_\d+$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const ANCHOR_VERSION = 1;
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

interface RefAnchorRecord {
  version: 1;
  codec: typeof BLOB_CODEC;
  refId: string;
  sha256: string;
  bytes: number;
  lines: number;
  chunkCount: number;
}

function isRefAnchorRecord(value: unknown): value is RefAnchorRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === ANCHOR_VERSION &&
    record.codec === BLOB_CODEC &&
    typeof record.refId === "string" &&
    VALID_REF_ID.test(record.refId) &&
    typeof record.sha256 === "string" &&
    SHA256_HEX_PATTERN.test(record.sha256) &&
    typeof record.bytes === "number" &&
    Number.isSafeInteger(record.bytes) &&
    record.bytes >= 0 &&
    typeof record.lines === "number" &&
    Number.isSafeInteger(record.lines) &&
    record.lines >= 0 &&
    typeof record.chunkCount === "number" &&
    Number.isSafeInteger(record.chunkCount) &&
    record.chunkCount >= 0
  );
}

function readFdRange(fd: number, offset: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = readSync(fd, buffer, read, length - read, offset + read);
    if (count <= 0) {
      throw new Error("Unexpected end of chunked blob while reading.");
    }
    read += count;
  }
  return buffer;
}

function sliceLineArray(
  lines: readonly string[],
  totalLines: number,
  clampedStart: number,
  clampedEnd: number,
  cap?: number,
): StoredRefReadResult {
  if (cap === undefined) {
    return {
      found: true,
      text: lines.join("\n"),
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

  for (let offset = 0; offset < lines.length; offset += 1) {
    const line = lines[offset]!;
    const sepBytes = outLines.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");

    if (outLines.length === 0 && lineBytes > cap) {
      outLines.push(truncateUtf8ToMaxBytes(line, cap));
      actualEnd = clampedStart + offset;
      truncated = true;
      break;
    }

    if (usedBytes + sepBytes + lineBytes > cap) {
      truncated = true;
      break;
    }

    outLines.push(line);
    usedBytes += sepBytes + lineBytes;
    actualEnd = clampedStart + offset;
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

export class VirtualContextStore {
  readonly storageRoot: string;
  readonly sessionId: string;
  readonly sanitizedSessionId: string;
  readonly sessionDir: string;
  readonly refsDir: string;
  readonly blobsDir: string;
  readonly manifestPath: string;
  readonly metricsPath: string;

  constructor(storageRoot: string, sessionId: string) {
    this.storageRoot = storageRoot;
    this.sessionId = sessionId;
    this.sanitizedSessionId = sanitizeSessionId(sessionId);
    this.sessionDir = path.join(storageRoot, this.sanitizedSessionId);
    this.refsDir = path.join(this.sessionDir, "refs");
    this.blobsDir = path.join(this.sessionDir, "blobs");
    this.manifestPath = path.join(this.refsDir, "manifest.jsonl");
    this.metricsPath = path.join(this.sessionDir, "metrics.jsonl");
  }

  getBlobPath(sha256: string): string {
    if (!SHA256_HEX_PATTERN.test(sha256)) {
      throw new Error(`Invalid content hash "${sha256}".`);
    }
    return path.join(this.blobsDir, `${sha256}.zst`);
  }

  private loadAnchors(): Map<string, RefAnchorRecord> {
    const anchors = new Map<string, RefAnchorRecord>();
    if (!verifyExistingDirectoryChain(this.storageRoot, [this.sanitizedSessionId, "refs"])) {
      return anchors;
    }
    let manifest: string;
    try {
      const stat = lstatSync(this.manifestPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(
          `Refusing to read symlink or non-regular ref manifest "${this.manifestPath}".`,
        );
      }
      manifest = readFileSync(this.manifestPath, "utf8");
    } catch (err) {
      if (isNodeError(err, "ENOENT")) return anchors;
      throw err;
    }
    for (const line of manifest.split("\n")) {
      if (line.trim().length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRefAnchorRecord(parsed)) anchors.set(parsed.refId, parsed);
      } catch {
        // Ignore malformed manifest rows like recall ignores malformed session lines.
      }
    }
    return anchors;
  }

  getMaxRefSeq(): number {
    if (!verifyExistingDirectoryChain(this.storageRoot, [this.sanitizedSessionId, "refs"])) {
      return 0;
    }
    let maxSeq = 0;
    for (const refId of this.loadAnchors().keys()) {
      const match = /^obs_(\d+)$/.exec(refId);
      if (!match) continue;
      const seq = Number.parseInt(match[1]!, 10);
      if (Number.isSafeInteger(seq) && seq > maxSeq) {
        maxSeq = seq;
      }
    }
    return maxSeq;
  }

  private verifyOrWriteBlob(data: Buffer, sha256: string, blobPath: string): void {
    try {
      const existing = lstatSync(blobPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`Refusing to reuse symlink or non-regular blob "${blobPath}".`);
      }
      try {
        verifyChunkedBlob(readFileSync(blobPath), sha256);
      } catch (err) {
        throw new Error(
          `Content-addressed blob integrity failure for "${blobPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    } catch (err) {
      if (!isNodeError(err, "ENOENT")) throw err;
    }

    const tempPath = `${blobPath}.tmp.${process.pid}.${randomBytes(8).toString("hex")}`;
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG;
    let fd: number | undefined;
    try {
      fd = openSync(tempPath, flags, FILE_MODE);
      writeFileSync(fd, data);
      closeSync(fd);
      fd = undefined;
      tryChmod(tempPath, FILE_MODE);
      renameSync(tempPath, blobPath);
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
  }

  private appendAnchor(
    refId: string,
    sha256: string,
    bytes: number,
    lines: number,
    chunkCount: number,
  ): void {
    const record: RefAnchorRecord = {
      version: ANCHOR_VERSION,
      codec: BLOB_CODEC,
      refId,
      sha256,
      bytes,
      lines,
      chunkCount,
    };
    appendLineSafeNoFollow(this.manifestPath, `${JSON.stringify(record)}\n`, this.storageRoot);
  }

  writeRef(refId: string, content: string, options: WriteRefOptions = {}): StoredRefWriteResult {
    ensureSafeDirectoryChain(this.storageRoot, [this.sanitizedSessionId, "refs"]);
    ensureSafeDirectoryChain(this.storageRoot, [this.sanitizedSessionId, "blobs"]);

    const anchors = this.loadAnchors();
    if (anchors.has(refId) && !options.allowOverwrite) {
      throw new Error(`Reference "${refId}" already exists on disk at "${this.manifestPath}".`);
    }

    const encoded = encodeChunkedBlob(content);
    const blobPath = this.getBlobPath(encoded.sha256);
    this.verifyOrWriteBlob(encoded.data, encoded.sha256, blobPath);
    this.appendAnchor(
      refId,
      encoded.sha256,
      encoded.totalRawBytes,
      encoded.totalLines,
      encoded.chunkCount,
    );

    return {
      filePath: blobPath,
      lines: encoded.totalLines,
      bytes: encoded.totalRawBytes,
      sha256: encoded.sha256,
    };
  }

  private readAnchoredRef(
    refId: string,
    anchor: RefAnchorRecord,
    startLine?: number,
    endLine?: number,
    options: ReadRefOptions = {},
  ): StoredRefReadResult {
    const anchorMeta = {
      found: false,
      text: "",
      totalLines: 0,
      startLine: 1,
      endLine: 0,
    };
    let blobsExist: boolean;
    try {
      blobsExist = verifyExistingDirectoryChain(this.storageRoot, [
        this.sanitizedSessionId,
        "blobs",
      ]);
    } catch (err) {
      return {
        ...anchorMeta,
        error: err instanceof Error ? err.message : `Unsafe blobs directory for "${refId}".`,
      };
    }
    if (!blobsExist) {
      return { ...anchorMeta, error: `Reference "${refId}" blob is missing on disk.` };
    }

    const blobPath = this.getBlobPath(anchor.sha256);
    let fd: number | undefined;
    try {
      const targetStat = lstatSync(blobPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        return {
          ...anchorMeta,
          error: `Refusing to read symlink or non-regular reference blob "${refId}".`,
        };
      }
      fd = openSync(blobPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) {
        return { ...anchorMeta, error: `Refusing to read non-regular reference blob "${refId}".` };
      }
      const headerBuffer = readFdRange(fd, 0, BLOB_HEADER_BYTES);
      const header = parseBlobHeader(headerBuffer);
      if (
        header.contentSha256 !== anchor.sha256 ||
        header.totalLines !== anchor.lines ||
        header.totalRawBytes !== anchor.bytes ||
        header.chunkCount !== anchor.chunkCount
      ) {
        return {
          ...anchorMeta,
          error: `Reference "${refId}" manifest anchor does not match its blob header.`,
        };
      }
      const indexBytes = header.chunkCount * BLOB_CHUNK_ENTRY_BYTES;
      if (indexBytes > fdStat.size - BLOB_HEADER_BYTES) {
        return { ...anchorMeta, error: `Reference "${refId}" blob index is truncated.` };
      }
      const indexBuffer = Buffer.alloc(BLOB_HEADER_BYTES + indexBytes);
      headerBuffer.copy(indexBuffer, 0);
      if (indexBytes > 0) {
        readFdRange(fd, BLOB_HEADER_BYTES, indexBytes).copy(indexBuffer, BLOB_HEADER_BYTES);
      }
      const chunks = parseBlobChunkTable(indexBuffer, header, fdStat.size);

      if (header.totalLines === 0) {
        return {
          found: true,
          text: "",
          totalLines: 0,
          startLine: 1,
          endLine: 0,
          truncated: false,
        };
      }
      const clampedStart =
        startLine !== undefined
          ? Math.max(1, Math.min(Math.floor(startLine), header.totalLines))
          : 1;
      const clampedEnd =
        endLine !== undefined
          ? Math.max(clampedStart, Math.min(Math.floor(endLine), header.totalLines))
          : header.totalLines;
      const cap =
        options.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes > 0
          ? Math.floor(options.maxBytes)
          : undefined;

      const selectedLines: string[] = [];
      let lineCursor = 1;
      for (const chunk of chunks) {
        const chunkStart = lineCursor;
        const chunkEnd = lineCursor + chunk.lineCount - 1;
        lineCursor = chunkEnd + 1;
        if (chunkEnd < clampedStart) continue;
        if (chunkStart > clampedEnd) break;
        const stored = readFdRange(fd, chunk.offset, chunk.storedLength);
        const chunkLines = decodeChunkText(chunk, stored).split("\n");
        if (chunkLines.length !== chunk.lineCount) {
          throw new Error("Chunked blob line count mismatch.");
        }
        const from = Math.max(clampedStart, chunkStart) - chunkStart;
        const to = Math.min(clampedEnd, chunkEnd) - chunkStart;
        for (let index = from; index <= to; index += 1) {
          selectedLines.push(chunkLines[index]!);
        }
      }
      if (selectedLines.length !== clampedEnd - clampedStart + 1) {
        throw new Error("Chunked blob line range could not be reconstructed.");
      }
      return sliceLineArray(selectedLines, header.totalLines, clampedStart, clampedEnd, cap);
    } catch (err) {
      if (isNodeError(err, "ENOENT")) {
        return { ...anchorMeta, error: `Reference "${refId}" blob is missing on disk.` };
      }
      if (isNodeError(err, "ELOOP")) {
        return { ...anchorMeta, error: `Refusing to read symlinked reference "${refId}".` };
      }
      return {
        ...anchorMeta,
        error: `Reference "${refId}" is corrupt: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }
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

    let anchor: RefAnchorRecord | undefined;
    try {
      anchor = this.loadAnchors().get(refId);
    } catch (err) {
      return {
        found: false,
        text: "",
        totalLines: 0,
        startLine: 1,
        endLine: 0,
        error: err instanceof Error ? err.message : `Unsafe ref manifest for "${refId}".`,
      };
    }
    if (anchor) {
      return this.readAnchoredRef(refId, anchor, startLine, endLine, options);
    }

    return {
      found: false,
      text: "",
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      error: `Reference "${refId}" not found on disk.`,
    };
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

  return sliceLineArray(
    allLines.slice(clampedStart - 1, clampedEnd),
    totalLines,
    clampedStart,
    clampedEnd,
    cap,
  );
}
