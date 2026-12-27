/**
 * Ported from pi-vcc `src/core/token-estimate.ts` so vmem's token math stops
 * guessing. Calibration matters because every gate decision divides chars by
 * this ratio; a wrong ratio mis-times folding by the same factor.
 */

export const DEFAULT_CHARS_PER_TOKEN = 4;
export const MIN_CHARS_PER_TOKEN = 2;
export const MAX_CHARS_PER_TOKEN = 6;

export type TokenEstimateMode = "heuristic" | "calibrated";

export interface TokenEstimateCalibration {
  mode: TokenEstimateMode;
  charsPerToken: number;
  sourceChars?: number;
  sourceTokens?: number;
  rawCharsPerToken?: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export const calibrateCharsPerToken = (
  sourceChars: number,
  sourceTokens: number | undefined,
): TokenEstimateCalibration => {
  if (!sourceTokens || sourceTokens <= 0 || sourceChars <= 0) {
    return { mode: "heuristic", charsPerToken: DEFAULT_CHARS_PER_TOKEN };
  }
  const rawCharsPerToken = sourceChars / sourceTokens;
  if (!Number.isFinite(rawCharsPerToken) || rawCharsPerToken <= 0) {
    return { mode: "heuristic", charsPerToken: DEFAULT_CHARS_PER_TOKEN };
  }
  return {
    mode: "calibrated",
    charsPerToken: clamp(rawCharsPerToken, MIN_CHARS_PER_TOKEN, MAX_CHARS_PER_TOKEN),
    sourceChars,
    sourceTokens,
    rawCharsPerToken,
  };
};

export const estimateTokensFromChars = (
  chars: number,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN,
): number => Math.ceil(chars / (charsPerToken > 0 ? charsPerToken : DEFAULT_CHARS_PER_TOKEN));

/** Chars attributed to one image part (4800 chars ≈ 1200 tokens at 4 c/t). */
export const IMAGE_CONTENT_CHARS = 4800;

const safeJsonStringify = (value: unknown): string => {
  try {
    return JSON.stringify(value ?? "") ?? "";
  } catch {
    return "";
  }
};

/**
 * Char length of a message's content, counting every part the provider bills:
 * text, thinking, toolCall name+arguments, image, and nested toolResult.
 */
export const estimateMessageContentChars = (content: unknown): number => {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce((sum: number, part: unknown) => {
    if (!part || typeof part !== "object") return sum;
    const block = part as Record<string, unknown>;
    switch (block.type) {
      case "text":
        return sum + (typeof block.text === "string" ? block.text.length : 0);
      case "thinking":
        return sum + (typeof block.thinking === "string" ? block.thinking.length : 0);
      case "toolCall": {
        const args = block.arguments ?? block.input;
        const argLength = typeof args === "string" ? args.length : safeJsonStringify(args).length;
        return sum + (typeof block.name === "string" ? block.name.length : 0) + argLength;
      }
      case "toolResult": {
        const nested = block.content;
        return (
          sum + (typeof nested === "string" ? nested.length : safeJsonStringify(nested).length)
        );
      }
      case "image":
        return sum + IMAGE_CONTENT_CHARS;
      default:
        return sum + (typeof block.text === "string" ? block.text.length : 0);
    }
  }, 0);
};

export const estimateMessageContentTokens = (
  content: unknown,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN,
): number => estimateTokensFromChars(estimateMessageContentChars(content), charsPerToken);
