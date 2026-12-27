import { DEFAULT_ENGINE_SETTINGS } from "./gate.ts";
import type { GateMode } from "./types.ts";

export type CompactionMode = "vmem" | "delegate";

export interface VmemFileConfig {
  mode?: GateMode;
  hotWindowTurns?: number;
  minBatchTokens?: number;
  minimumRequestsSinceCompaction?: number;
  firstCompactionRequestScale?: number;
  cachePriceRatio?: number;
  localHighWaterRatio?: number;
  estimatedRemainingTurns?: number;
  hardCeilingRatio?: number;
  enableHsaEmptyWrap?: boolean;
  maxReadRefBytes?: number;
  retentionDays?: number;
  contextWindow?: number;
  /** customType values excluded from summarizer input (pi-vcc parity). */
  skipCustomTypes?: string[];
  compaction?: { enabled?: boolean; mode?: CompactionMode };
}

export interface ResolvedVmemConfig {
  mode: GateMode;
  hotWindowTurns: number;
  minBatchTokens: number;
  minimumRequestsSinceCompaction: number;
  firstCompactionRequestScale: number;
  cachePriceRatio: number;
  localHighWaterRatio: number;
  estimatedRemainingTurns: number;
  hardCeilingRatio: number;
  enableHsaEmptyWrap: boolean;
  maxReadRefBytes: number;
  retentionDays: number;
  contextWindow?: number;
  skipCustomTypes: string[];
  compaction: { enabled: boolean; mode: CompactionMode };
}

export const DEFAULT_RETENTION_DAYS = 7;

export type ConfigKey = keyof VmemFileConfig | "compaction.enabled" | "compaction.mode";

interface NumberSpec {
  env: string;
  def: number;
  min?: number;
  max?: number;
  int?: boolean;
}

const NUMBERS = {
  hotWindowTurns: {
    env: "VMEM_HOT_WINDOW",
    def: DEFAULT_ENGINE_SETTINGS.hotWindowTurns,
    min: 0,
    int: true,
  },
  minBatchTokens: {
    env: "VMEM_MIN_BATCH_TOKENS",
    def: DEFAULT_ENGINE_SETTINGS.minBatchTokens,
    min: 1,
    int: true,
  },
  minimumRequestsSinceCompaction: {
    env: "VMEM_MIN_REQUESTS_BETWEEN",
    def: DEFAULT_ENGINE_SETTINGS.minimumRequestsSinceCompaction,
    min: 0,
    int: true,
  },
  firstCompactionRequestScale: {
    env: "VMEM_FIRST_FOLD_SCALE",
    def: DEFAULT_ENGINE_SETTINGS.firstCompactionRequestScale,
    min: 1,
  },
  cachePriceRatio: {
    env: "VMEM_CACHE_PRICE_RATIO",
    def: DEFAULT_ENGINE_SETTINGS.cachePriceRatio,
    min: 0,
    max: 1,
  },
  localHighWaterRatio: {
    env: "VMEM_LOCAL_HIGH_WATER",
    def: DEFAULT_ENGINE_SETTINGS.localHighWaterRatio,
    min: 0.1,
    max: 0.99,
  },
  estimatedRemainingTurns: {
    env: "VMEM_ESTIMATED_REMAINING_TURNS",
    def: DEFAULT_ENGINE_SETTINGS.estimatedRemainingTurns,
    min: 1,
    int: true,
  },
  hardCeilingRatio: {
    env: "VMEM_HARD_CEILING",
    def: DEFAULT_ENGINE_SETTINGS.hardCeilingRatio,
    min: 0.1,
    max: 0.99,
  },
  maxReadRefBytes: {
    env: "VMEM_READ_REF_MAX_BYTES",
    def: DEFAULT_ENGINE_SETTINGS.maxReadRefBytes,
    min: 0,
    int: true,
  },
  retentionDays: { env: "VMEM_RETENTION_DAYS", def: DEFAULT_RETENTION_DAYS, min: 0, int: true },
  contextWindow: { env: "VMEM_CONTEXT_WINDOW", def: 0, min: 8_192, int: true },
} satisfies Record<string, NumberSpec>;

const ENV_KEYS: Record<ConfigKey, string> = {
  mode: "VMEM_MODE",
  hotWindowTurns: NUMBERS.hotWindowTurns.env,
  minBatchTokens: NUMBERS.minBatchTokens.env,
  minimumRequestsSinceCompaction: NUMBERS.minimumRequestsSinceCompaction.env,
  firstCompactionRequestScale: NUMBERS.firstCompactionRequestScale.env,
  cachePriceRatio: NUMBERS.cachePriceRatio.env,
  localHighWaterRatio: NUMBERS.localHighWaterRatio.env,
  estimatedRemainingTurns: NUMBERS.estimatedRemainingTurns.env,
  hardCeilingRatio: NUMBERS.hardCeilingRatio.env,
  enableHsaEmptyWrap: "VMEM_HSA_EMPTY_WRAP",
  maxReadRefBytes: NUMBERS.maxReadRefBytes.env,
  retentionDays: NUMBERS.retentionDays.env,
  contextWindow: NUMBERS.contextWindow.env,
  "compaction.enabled": "VMEM_INTERCEPT_COMPACT",
  "compaction.mode": "VMEM_COMPACTION",
  skipCustomTypes: "VMEM_SKIP_CUSTOM_TYPES",
  compaction: "VMEM_COMPACTION",
};

const MODES: readonly GateMode[] = ["api", "local", "auto"];
const COMPACTION_MODES: readonly CompactionMode[] = ["vmem", "delegate"];
// shortcut: "vctx" is the pre-rename mode name, accepted as an alias; drop once no config uses it
const COMPACTION_ALIASES: Readonly<Record<string, CompactionMode>> = { vctx: "vmem" };
const compactionMode = (value: unknown): string | undefined =>
  value === undefined || value === null
    ? undefined
    : (COMPACTION_ALIASES[String(value)] ?? String(value));
const FALSEY = new Set(["0", "false", "no", "off"]);
const TRUTHY = new Set(["1", "true", "yes", "on"]);

function inRange(value: number, spec: NumberSpec): boolean {
  if (spec.min !== undefined && value < spec.min) return false;
  if (spec.max !== undefined && value > spec.max) return false;
  return true;
}

function finish(value: number, spec: NumberSpec): number {
  return spec.int ? Math.floor(value) : value;
}

function fromEnv(raw: string | undefined, spec: NumberSpec): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || !inRange(parsed, spec)) return undefined;
  return finish(parsed, spec);
}

function fromFile(value: unknown, spec: NumberSpec): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || !inRange(value, spec))
    return undefined;
  return finish(value, spec);
}

function fromEnvBool(raw: string | undefined): boolean | undefined {
  const value = raw?.trim().toLowerCase();
  if (!value) return undefined;
  if (FALSEY.has(value)) return false;
  if (TRUTHY.has(value)) return true;
  return undefined;
}

/** Comma-separated env list wins over the file array; both empty -> []. */
function resolveStringList(envRaw: string | undefined, fileValue: string[] | undefined): string[] {
  const fromEnv = envRaw
    ?.split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return fileValue ?? [];
}

function pick<T>(
  envRaw: string | undefined,
  fileValue: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  const fromEnvValue = allowed.find((v) => v === envRaw?.trim());
  if (fromEnvValue !== undefined) return fromEnvValue;
  if (allowed.some((v) => v === fileValue)) return fileValue as T;
  return fallback;
}

/** Tolerant parse of `pi-vmem-config.json`. Unknown keys are ignored; bad values are dropped. */
export function parseVmemConfig(raw: string | undefined): VmemFileConfig {
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const source = parsed as Record<string, unknown>;
  const out: VmemFileConfig = {};

  for (const [key, spec] of Object.entries(NUMBERS)) {
    const value = fromFile(source[key], spec);
    if (value !== undefined) (out as Record<string, number>)[key] = value;
  }
  const mode = MODES.find((m) => m === source.mode);
  if (mode) out.mode = mode;
  if (typeof source.enableHsaEmptyWrap === "boolean")
    out.enableHsaEmptyWrap = source.enableHsaEmptyWrap;
  if (Array.isArray(source.skipCustomTypes)) {
    const types = source.skipCustomTypes.filter(
      (t): t is string => typeof t === "string" && t.trim().length > 0,
    );
    if (types.length > 0) out.skipCustomTypes = types;
  }

  const compaction = source.compaction;
  if (compaction && typeof compaction === "object" && !Array.isArray(compaction)) {
    const block = compaction as Record<string, unknown>;
    if (typeof block.enabled === "boolean") out.compaction = { enabled: block.enabled };
    const compactionMode = COMPACTION_MODES.find((m) => m === block.mode);
    if (compactionMode) out.compaction = { ...out.compaction, mode: compactionMode };
  }
  return out;
}

/** env > file > default. Out-of-range values fall through to the next source. */
export function resolveVmemConfig(
  file: VmemFileConfig,
  env: NodeJS.ProcessEnv,
): ResolvedVmemConfig {
  const num = (key: keyof typeof NUMBERS): number =>
    fromEnv(env[NUMBERS[key].env], NUMBERS[key]) ??
    fromFile(file[key], NUMBERS[key]) ??
    NUMBERS[key].def;

  const contextWindow =
    fromEnv(env[NUMBERS.contextWindow.env], NUMBERS.contextWindow) ??
    fromFile(file.contextWindow, NUMBERS.contextWindow);

  return {
    mode: pick(env.VMEM_MODE, file.mode, MODES, DEFAULT_ENGINE_SETTINGS.mode),
    hotWindowTurns: num("hotWindowTurns"),
    minBatchTokens: num("minBatchTokens"),
    minimumRequestsSinceCompaction: num("minimumRequestsSinceCompaction"),
    firstCompactionRequestScale: num("firstCompactionRequestScale"),
    cachePriceRatio: num("cachePriceRatio"),
    localHighWaterRatio: num("localHighWaterRatio"),
    estimatedRemainingTurns: num("estimatedRemainingTurns"),
    hardCeilingRatio: num("hardCeilingRatio"),
    enableHsaEmptyWrap:
      fromEnvBool(env.VMEM_HSA_EMPTY_WRAP) ??
      file.enableHsaEmptyWrap ??
      DEFAULT_ENGINE_SETTINGS.enableHsaEmptyWrap,
    maxReadRefBytes: num("maxReadRefBytes"),
    retentionDays: num("retentionDays"),
    contextWindow,
    skipCustomTypes: resolveStringList(env.VMEM_SKIP_CUSTOM_TYPES, file.skipCustomTypes),
    compaction: {
      enabled: fromEnvBool(env.VMEM_INTERCEPT_COMPACT) ?? file.compaction?.enabled ?? true,
      mode: pick(
        compactionMode(env.VMEM_COMPACTION),
        compactionMode(file.compaction?.mode),
        COMPACTION_MODES,
        "vmem",
      ),
    },
  };
}

export function hasExplicitOverride(
  key: ConfigKey,
  file: VmemFileConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  const raw = env[ENV_KEYS[key]];
  if (raw !== undefined && raw.trim()) return true;
  if (key === "compaction.enabled") return typeof file.compaction?.enabled === "boolean";
  if (key === "compaction.mode") return typeof file.compaction?.mode === "string";
  return file[key as keyof VmemFileConfig] !== undefined;
}
