import type { TokenUsage } from "../types.js";

export type GeminiModelTier = "economy" | "balanced" | "frontier";

export interface GeminiModelSpec {
  readonly id: string;
  readonly displayName: string;
  readonly tier: GeminiModelTier;
  readonly inputUsdPer1M: number;
  readonly outputUsdPer1M: number;
  readonly thoughtUsdPer1M: number;
  readonly contextWindowTokens: number;
  readonly summary: string;
}

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
export const DEFAULT_OLLAMA_MODEL = "qwen2.5-coder:14b";
export const DEFAULT_OPENROUTER_MODEL = "anthropic/claude-sonnet-4";

export const RECOMMENDED_GEMINI_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-4-argon",
] as const;

export const MODEL_CATALOG: Readonly<Record<string, GeminiModelSpec>> = {
  "gemini-3.8-flash": {
    id: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash",
    tier: "balanced",
    inputUsdPer1M: 0.15,
    outputUsdPer1M: 0.6,
    thoughtUsdPer1M: 0.6,
    contextWindowTokens: 1_000_000,
    summary: "Default high-throughput reasoning model for autonomous code repair.",
  },
  "gemini-3.5-flash-lite": {
    id: "gemini-3.5-flash-lite",
    displayName: "Gemini 3.5 Flash-Lite",
    tier: "economy",
    inputUsdPer1M: 0.075,
    outputUsdPer1M: 0.3,
    thoughtUsdPer1M: 0.3,
    contextWindowTokens: 1_000_000,
    summary: "Low-latency, lowest-cost model for straightforward single-file fixes.",
  },
  "gemini-4-argon": {
    id: "gemini-4-argon",
    displayName: "Gemini 4 Argon",
    tier: "frontier",
    inputUsdPer1M: 1.25,
    outputUsdPer1M: 5.0,
    thoughtUsdPer1M: 5.0,
    contextWindowTokens: 2_000_000,
    summary: "Frontier reasoning model for multi-file and complex concurrency defects.",
  },
};

const LEGACY_GEMINI_PATTERN = /^gemini-(?:1(?:\.\d+)?|2(?:\.\d+)?|pro|ultra)(?:$|[-_])/i;

function sanitizeTokenCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
}

export function getModelSpec(model: string): GeminiModelSpec | undefined {
  const normalized = model.trim().toLowerCase();
  return MODEL_CATALOG[normalized];
}

export function isLegacyGeminiModel(model: string): boolean {
  const normalized = model.trim();
  if (normalized.length === 0) {
    return false;
  }
  return LEGACY_GEMINI_PATTERN.test(normalized);
}

export function estimateCostUsd(
  model: string,
  usage: Pick<TokenUsage, "promptTokens" | "candidateTokens" | "thoughtTokens">,
): number {
  const normalized = model.trim().toLowerCase();
  const spec =
    getModelSpec(normalized) ??
    (normalized.startsWith("gemini") ? MODEL_CATALOG[DEFAULT_GEMINI_MODEL] : undefined);
  if (!spec) {
    return 0;
  }

  const prompt = sanitizeTokenCount(usage.promptTokens);
  const candidate = sanitizeTokenCount(usage.candidateTokens);
  const thought = sanitizeTokenCount(usage.thoughtTokens);

  const rawCost =
    (prompt * spec.inputUsdPer1M +
      candidate * spec.outputUsdPer1M +
      thought * spec.thoughtUsdPer1M) /
    1_000_000;

  return Math.round(rawCost * 1_000_000) / 1_000_000;
}
