import { createHash } from "node:crypto";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

export const BLOB_CHUNK_BYTES = 64 * 1024;
export const BLOB_HEADER_BYTES = 64;
export const BLOB_CHUNK_ENTRY_BYTES = 16;
export const BLOB_CODEC = "chunked-zstd-v1";

const MAGIC = Buffer.from("VMEMZST1", "ascii");
const VERSION = 1;
const ENCODING_RAW = 0;
const ENCODING_ZSTD = 1;
const SHA256_HEX = /^[a-f0-9]{64}$/;

export interface BlobHeader {
  readonly version: number;
  readonly chunkCount: number;
  readonly totalRawBytes: number;
  readonly totalLines: number;
  readonly contentSha256: string;
}

export interface BlobChunkMeta {
  readonly offset: number;
  readonly storedLength: number;
  readonly rawLength: number;
  readonly lineCount: number;
  readonly encoding: number;
}

export interface BlobIndex extends BlobHeader {
  readonly chunks: readonly BlobChunkMeta[];
}

export interface EncodedBlob {
  readonly data: Buffer;
  readonly sha256: string;
  readonly totalRawBytes: number;
  readonly totalLines: number;
  readonly chunkCount: number;
}

const toSafeNumber = (value: bigint, label: string): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Chunked blob ${label} exceeds the safe integer range.`);
  }
  return Number(value);
};

export const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

export function encodeChunkedBlob(text: string): EncodedBlob {
  const rawBuffer = Buffer.from(text, "utf8");
  const sha256 = sha256Hex(rawBuffer);
  const lines = text.length === 0 ? [] : text.split("\n");
  const totalLines = lines.length;

  const chunks: Array<{
    rawLength: number;
    lineCount: number;
    encoding: number;
    stored: Buffer;
  }> = [];

  let start = 0;
  while (start < lines.length) {
    let end = start;
    let bytes = 0;
    while (end < lines.length) {
      const line = lines[end]!;
      const lineBytes = Buffer.byteLength(line, "utf8") + (end > start ? 1 : 0);
      if (end > start && bytes + lineBytes > BLOB_CHUNK_BYTES) break;
      bytes += lineBytes;
      end += 1;
      if (bytes >= BLOB_CHUNK_BYTES) break;
    }

    const chunkText = lines.slice(start, end).join("\n");
    const raw = Buffer.from(chunkText, "utf8");
    const compressed = zstdCompressSync(raw);
    const useZstd = compressed.length < raw.length;
    const stored = useZstd ? compressed : raw;
    if (raw.length > 0xffffffff || stored.length > 0xffffffff) {
      throw new Error("Chunked blob chunk exceeds the 32-bit container limit.");
    }
    chunks.push({
      rawLength: raw.length,
      lineCount: end - start,
      encoding: useZstd ? ENCODING_ZSTD : ENCODING_RAW,
      stored,
    });
    start = end;
  }

  const dataStart = BLOB_HEADER_BYTES + chunks.length * BLOB_CHUNK_ENTRY_BYTES;
  const totalStored = chunks.reduce((sum, chunk) => sum + chunk.stored.length, 0);
  const data = Buffer.alloc(dataStart + totalStored);
  MAGIC.copy(data, 0);
  data.writeUInt32LE(VERSION, 8);
  data.writeUInt32LE(chunks.length, 12);
  data.writeBigUInt64LE(BigInt(rawBuffer.length), 16);
  data.writeBigUInt64LE(BigInt(totalLines), 24);
  Buffer.from(sha256, "hex").copy(data, 32);

  let cursor = dataStart;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]!;
    const entry = BLOB_HEADER_BYTES + index * BLOB_CHUNK_ENTRY_BYTES;
    data.writeUInt32LE(chunk.rawLength, entry);
    data.writeUInt32LE(chunk.stored.length, entry + 4);
    data.writeUInt32LE(chunk.lineCount, entry + 8);
    data.writeUInt32LE(chunk.encoding, entry + 12);
    chunk.stored.copy(data, cursor);
    cursor += chunk.stored.length;
  }

  return {
    data,
    sha256,
    totalRawBytes: rawBuffer.length,
    totalLines,
    chunkCount: chunks.length,
  };
}

export function parseBlobHeader(data: Buffer): BlobHeader {
  if (data.length < BLOB_HEADER_BYTES) {
    throw new Error("Chunked blob is truncated before the header.");
  }
  if (!data.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("Invalid chunked blob magic.");
  }
  const version = data.readUInt32LE(8);
  if (version !== VERSION) {
    throw new Error(`Unsupported chunked blob version ${version}.`);
  }
  const contentSha256 = data.subarray(32, 64).toString("hex");
  if (!SHA256_HEX.test(contentSha256)) {
    throw new Error("Invalid chunked blob content hash.");
  }
  return {
    version,
    chunkCount: data.readUInt32LE(12),
    totalRawBytes: toSafeNumber(data.readBigUInt64LE(16), "size"),
    totalLines: toSafeNumber(data.readBigUInt64LE(24), "line count"),
    contentSha256,
  };
}

export function parseBlobChunkTable(
  prefix: Buffer,
  header: BlobHeader,
  totalFileBytes: number,
): BlobChunkMeta[] {
  const indexEnd = BLOB_HEADER_BYTES + header.chunkCount * BLOB_CHUNK_ENTRY_BYTES;
  if (prefix.length < indexEnd || totalFileBytes < indexEnd) {
    throw new Error("Chunked blob index is truncated.");
  }

  const chunks: BlobChunkMeta[] = [];
  let offset = indexEnd;
  let totalRaw = 0;
  let totalLines = 0;
  for (let index = 0; index < header.chunkCount; index += 1) {
    const entry = BLOB_HEADER_BYTES + index * BLOB_CHUNK_ENTRY_BYTES;
    const rawLength = prefix.readUInt32LE(entry);
    const storedLength = prefix.readUInt32LE(entry + 4);
    const lineCount = prefix.readUInt32LE(entry + 8);
    const encoding = prefix.readUInt32LE(entry + 12);
    if (encoding !== ENCODING_RAW && encoding !== ENCODING_ZSTD) {
      throw new Error(`Unsupported chunk encoding ${encoding}.`);
    }
    if (lineCount < 1) {
      throw new Error("Chunked blob chunk has no lines.");
    }
    if (encoding === ENCODING_RAW && storedLength !== rawLength) {
      throw new Error("Raw chunk length mismatch.");
    }
    if (encoding === ENCODING_ZSTD && storedLength > rawLength) {
      throw new Error("Compressed chunk expands beyond its raw length.");
    }
    if (offset + storedLength > totalFileBytes) {
      throw new Error("Chunked blob chunk exceeds the file length.");
    }
    chunks.push({ offset, storedLength, rawLength, lineCount, encoding });
    offset += storedLength;
    totalRaw += rawLength;
    totalLines += lineCount;
  }

  if (offset !== totalFileBytes) {
    throw new Error("Chunked blob has trailing or missing chunk bytes.");
  }
  const separatorBytes = chunks.length > 0 ? chunks.length - 1 : 0;
  if (totalRaw + separatorBytes !== header.totalRawBytes) {
    throw new Error("Chunked blob raw byte total mismatch.");
  }
  if (totalLines !== header.totalLines) {
    throw new Error("Chunked blob line total mismatch.");
  }
  if (header.chunkCount === 0 && (header.totalRawBytes !== 0 || header.totalLines !== 0)) {
    throw new Error("Empty chunked blob has non-zero totals.");
  }
  return chunks;
}

export function parseChunkedBlobIndex(data: Buffer): BlobIndex {
  const header = parseBlobHeader(data);
  const chunks = parseBlobChunkTable(data, header, data.length);
  return { ...header, chunks };
}

export function decodeChunkBuffer(meta: BlobChunkMeta, stored: Buffer): Buffer {
  if (stored.length !== meta.storedLength) {
    throw new Error("Chunked blob stored length mismatch.");
  }
  const raw = meta.encoding === ENCODING_ZSTD ? zstdDecompressSync(stored) : Buffer.from(stored);
  if (raw.length !== meta.rawLength) {
    throw new Error("Chunked blob decompressed length mismatch.");
  }
  return raw;
}

export function decodeChunkText(meta: BlobChunkMeta, stored: Buffer): string {
  return decodeChunkBuffer(meta, stored).toString("utf8");
}

export function verifyChunkedBlob(data: Buffer, expectedSha256?: string): BlobIndex {
  const index = parseChunkedBlobIndex(data);
  if (expectedSha256 !== undefined && index.contentSha256 !== expectedSha256) {
    throw new Error("Chunked blob content hash does not match its filename anchor.");
  }
  const hash = createHash("sha256");
  for (let i = 0; i < index.chunks.length; i += 1) {
    const chunk = index.chunks[i]!;
    const raw = decodeChunkBuffer(
      chunk,
      data.subarray(chunk.offset, chunk.offset + chunk.storedLength),
    );
    if (i > 0) hash.update("\n");
    hash.update(raw);
  }
  if (hash.digest("hex") !== index.contentSha256) {
    throw new Error("Chunked blob content failed integrity verification.");
  }
  return index;
}

export function decodeChunkedBlob(data: Buffer, expectedSha256?: string): string {
  const index = verifyChunkedBlob(data, expectedSha256);
  if (index.chunks.length === 0) return "";
  const parts: string[] = [];
  for (const chunk of index.chunks) {
    parts.push(
      decodeChunkText(chunk, data.subarray(chunk.offset, chunk.offset + chunk.storedLength)),
    );
  }
  return parts.join("\n");
}
