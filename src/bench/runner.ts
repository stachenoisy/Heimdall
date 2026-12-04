import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  estimateCostUsd,
} from "../config/models.js";
import { RepairEngine } from "../engine/repair-engine.js";
import { ConfigError } from "../errors.js";
import { createProvider } from "../llm/factory.js";
import type { LlmProvider, LlmTurnInput, LlmTurnOutput } from "../llm/provider.js";
import { DEFAULT_SECURITY_POLICY } from "../security/policy.js";
import { SecretRedactor } from "../security/redactor.js";
import type {
  HeimdallConfig,
  ProviderName,
  RepairOutcome,
  SandboxMode,
  TokenUsage,
  ToolCall,
} from "../types.js";
import { type BenchmarkCase, type BenchmarkDifficulty, loadBenchmarkCases } from "./catalog.js";

export interface BenchmarkCaseResult {
  readonly caseId: string;
  readonly title: string;
  readonly category: string;
  readonly difficulty: BenchmarkDifficulty;
  readonly model: string;
  readonly provider: ProviderName;
  readonly passed: boolean;
  readonly outcome: RepairOutcome;
  readonly cycles: number;
  readonly durationMs: number;
  readonly promptTokens: number;
  readonly candidateTokens: number;
  readonly thoughtTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostUsd: number;
  readonly patchCount: number;
  readonly failureReason?: string;
}

export interface ModelBenchmarkStats {
  readonly model: string;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly passRate: number;
  readonly avgCycles: number;
  readonly avgDurationMs: number;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
}

export interface BenchmarkSummary {
  readonly schemaVersion: "1.0";
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly mock: boolean;
  readonly provider: ProviderName;
  readonly models: readonly string[];
  readonly cases: readonly Omit<BenchmarkCase, "caseDir">[];
  readonly modelStats: readonly ModelBenchmarkStats[];
  readonly results: readonly BenchmarkCaseResult[];
}

export interface BenchmarkProgressEvent {
  readonly model: string;
  readonly caseId: string;
  readonly result?: BenchmarkCaseResult;
}

export interface BenchmarkRunnerOptions {
  readonly casesRoot?: string;
  readonly filterCaseIds?: readonly string[];
  readonly models?: readonly string[];
  readonly provider?: ProviderName;
  readonly apiKey?: string;
  readonly vertexProject?: string;
  readonly vertexLocation?: string;
  readonly ollamaBaseUrl?: string;
  readonly openRouterBaseUrl?: string;
  readonly openRouterSiteUrl?: string;
  readonly openRouterAppName?: string;
  readonly maxIterations?: number;
  readonly maxTokenBudget?: number;
  readonly commandTimeoutMs?: number;
  readonly sandbox?: SandboxMode;
  readonly dockerImage?: string;
  readonly mock?: boolean;
  readonly providerFactory?: (
    model: string,
    config: HeimdallConfig,
    redactor: SecretRedactor,
  ) => LlmProvider;
  readonly onProgress?: (event: BenchmarkProgressEvent) => void;
  readonly signal?: AbortSignal;
}

interface MockFixSpec {
  readonly targetFile: string;
  readonly search: string;
  readonly replace: string;
}

const MOCK_PATCHES: Readonly<Record<string, MockFixSpec>> = {
  "src/auth.js": {
    targetFile: "src/auth.js",
    search: [
      '  if (!headerValue.startsWith("Bearer ")) {',
      "    return null;",
      "  }",
      "",
      '  const token = headerValue.slice("Bearer ".length);',
      "  return token.length > 0 ? token : null;",
    ].join("\n"),
    replace: [
      "  const match = headerValue.trim().match(/^bearer\\s+(.+)$/i);",
      "  if (!match) {",
      "    return null;",
      "  }",
      "",
      '  const token = match[1]?.trim() ?? "";',
      "  return token.length > 0 ? token : null;",
    ].join("\n"),
  },
  "src/limiter.js": {
    targetFile: "src/limiter.js",
    search: [
      "    const active = timestamps.filter((ts) => ts >= windowStart);",
      "",
      "    if (active.length > this.maxRequests) {",
    ].join("\n"),
    replace: [
      "    const active = timestamps.filter((ts) => ts > windowStart);",
      "",
      "    if (active.length >= this.maxRequests) {",
    ].join("\n"),
  },
  "src/cache.js": {
    targetFile: "src/cache.js",
    search: [
      "  get(key) {",
      "    if (!this.entries.has(key)) {",
      "      return undefined;",
      "    }",
      "    return this.entries.get(key);",
      "  }",
      "",
      "  put(key, value) {",
      "    if (this.entries.has(key)) {",
      "      this.entries.set(key, value);",
      "      return;",
      "    }",
      "",
      "    if (this.entries.size > this.capacity) {",
      "      const oldestKey = this.entries.keys().next().value;",
      "      this.entries.delete(oldestKey);",
      "    }",
      "",
      "    this.entries.set(key, value);",
      "  }",
    ].join("\n"),
    replace: [
      "  get(key) {",
      "    if (!this.entries.has(key)) {",
      "      return undefined;",
      "    }",
      "    const value = this.entries.get(key);",
      "    this.entries.delete(key);",
      "    this.entries.set(key, value);",
      "    return value;",
      "  }",
      "",
      "  put(key, value) {",
      "    if (this.entries.has(key)) {",
      "      this.entries.delete(key);",
      "      this.entries.set(key, value);",
      "      return;",
      "    }",
      "",
      "    if (this.entries.size >= this.capacity) {",
      "      const oldestKey = this.entries.keys().next().value;",
      "      this.entries.delete(oldestKey);",
      "    }",
      "",
      "    this.entries.set(key, value);",
      "  }",
    ].join("\n"),
  },
  "src/semver.js": {
    targetFile: "src/semver.js",
    search: [
      "  return {",
      "    major: Number(match[1]),",
      "    minor: match[2],",
      "    patch: match[3],",
      '    prerelease: match[4] ? match[4].split(".") : [],',
      "  };",
      "}",
      "",
      "function compareCoreField(left, right) {",
      "  if (left === right) {",
      "    return 0;",
      "  }",
      "  return left < right ? -1 : 1;",
      "}",
      "",
      "function comparePrerelease(aParts, bParts) {",
      "  if (aParts.length === 0 && bParts.length === 0) {",
      "    return 0;",
      "  }",
      "  if (aParts.length === 0) {",
      "    return -1;",
      "  }",
      "  if (bParts.length === 0) {",
      "    return 1;",
      "  }",
      "",
      "  const len = Math.max(aParts.length, bParts.length);",
      "  for (let i = 0; i < len; i += 1) {",
      "    const aPart = aParts[i];",
      "    const bPart = bParts[i];",
      "    if (aPart === undefined) {",
      "      return -1;",
      "    }",
      "    if (bPart === undefined) {",
      "      return 1;",
      "    }",
      "    if (aPart === bPart) {",
      "      continue;",
      "    }",
      "    return aPart < bPart ? -1 : 1;",
      "  }",
      "  return 0;",
      "}",
    ].join("\n"),
    replace: [
      "  return {",
      "    major: Number(match[1]),",
      "    minor: Number(match[2]),",
      "    patch: Number(match[3]),",
      '    prerelease: match[4] ? match[4].split(".") : [],',
      "  };",
      "}",
      "",
      "function compareCoreField(left, right) {",
      "  if (left === right) {",
      "    return 0;",
      "  }",
      "  return left < right ? -1 : 1;",
      "}",
      "",
      "function compareIdentifier(left, right) {",
      "  const leftIsNum = /^\\d+$/.test(left);",
      "  const rightIsNum = /^\\d+$/.test(right);",
      "  if (leftIsNum && rightIsNum) {",
      "    const diff = Number(left) - Number(right);",
      "    return diff === 0 ? 0 : diff < 0 ? -1 : 1;",
      "  }",
      "  if (leftIsNum !== rightIsNum) {",
      "    return leftIsNum ? -1 : 1;",
      "  }",
      "  return left < right ? -1 : 1;",
      "}",
      "",
      "function comparePrerelease(aParts, bParts) {",
      "  if (aParts.length === 0 && bParts.length === 0) {",
      "    return 0;",
      "  }",
      "  if (aParts.length === 0) {",
      "    return 1;",
      "  }",
      "  if (bParts.length === 0) {",
      "    return -1;",
      "  }",
      "",
      "  const len = Math.max(aParts.length, bParts.length);",
      "  for (let i = 0; i < len; i += 1) {",
      "    const aPart = aParts[i];",
      "    const bPart = bParts[i];",
      "    if (aPart === undefined) {",
      "      return -1;",
      "    }",
      "    if (bPart === undefined) {",
      "      return 1;",
      "    }",
      "    if (aPart === bPart) {",
      "      continue;",
      "    }",
      "    return compareIdentifier(aPart, bPart);",
      "  }",
      "  return 0;",
      "}",
    ].join("\n"),
  },
  "src/retry.js": {
    targetFile: "src/retry.js",
    search: [
      "function sleep(ms) {",
      "  return new Promise((resolve) => setTimeout(resolve, ms));",
      "}",
      "",
      "export async function retryWithBackoff(fn, options = {}) {",
      "  const maxAttempts = options.maxAttempts ?? 3;",
      "  const baseDelayMs = options.baseDelayMs ?? 10;",
      "  const maxDelayMs = options.maxDelayMs ?? 500;",
      "  const shouldRetry = options.shouldRetry ?? (() => true);",
      "  const signal = options.signal;",
      "",
      "  if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {",
      '    throw new RangeError("maxAttempts must be a positive integer");',
      "  }",
      "",
      "  let lastError;",
      "  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {",
      "    try {",
      "      return await fn(attempt);",
      "    } catch (error) {",
      "      lastError = error;",
      "      if (attempt >= maxAttempts) {",
      "        throw error;",
      "      }",
      "      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));",
      "      await sleep(delayMs);",
      "    }",
      "  }",
      "",
      "  throw lastError;",
      "}",
    ].join("\n"),
    replace: [
      "function createAbortError(signal) {",
      "  if (signal?.reason instanceof Error && signal.reason.name === 'AbortError') {",
      "    return signal.reason;",
      "  }",
      "  const err = new Error('Operation aborted');",
      "  err.name = 'AbortError';",
      "  return err;",
      "}",
      "",
      "function sleep(ms, signal) {",
      "  if (signal?.aborted) {",
      "    return Promise.reject(createAbortError(signal));",
      "  }",
      "  return new Promise((resolve, reject) => {",
      "    const timer = setTimeout(() => {",
      "      signal?.removeEventListener('abort', onAbort);",
      "      resolve();",
      "    }, ms);",
      "    const onAbort = () => {",
      "      clearTimeout(timer);",
      "      reject(createAbortError(signal));",
      "    };",
      "    signal?.addEventListener('abort', onAbort, { once: true });",
      "  });",
      "}",
      "",
      "export async function retryWithBackoff(fn, options = {}) {",
      "  const maxAttempts = options.maxAttempts ?? 3;",
      "  const baseDelayMs = options.baseDelayMs ?? 10;",
      "  const maxDelayMs = options.maxDelayMs ?? 500;",
      "  const shouldRetry = options.shouldRetry ?? (() => true);",
      "  const signal = options.signal;",
      "",
      "  if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {",
      '    throw new RangeError("maxAttempts must be a positive integer");',
      "  }",
      "",
      "  let lastError;",
      "  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {",
      "    if (signal?.aborted) {",
      "      throw createAbortError(signal);",
      "    }",
      "    try {",
      "      return await fn(attempt);",
      "    } catch (error) {",
      "      lastError = error;",
      "      if (attempt >= maxAttempts || !shouldRetry(error)) {",
      "        throw error;",
      "      }",
      "      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));",
      "      await sleep(delayMs, signal);",
      "    }",
      "  }",
      "",
      "  throw lastError;",
      "}",
    ].join("\n"),
  },
};

function detectPatchSpecFromHistory(contents: readonly unknown[]): MockFixSpec | undefined {
  const serialized = JSON.stringify(contents);
  for (const [filePath, spec] of Object.entries(MOCK_PATCHES)) {
    if (serialized.includes(filePath)) {
      return spec;
    }
  }
  return undefined;
}

export function createMockBenchmarkProvider(
  model: string,
  providerName: ProviderName = "gemini",
): LlmProvider {
  let turnIndex = 0;

  return {
    name: `mock-${providerName}`,
    async generateTurn(input: LlmTurnInput): Promise<LlmTurnOutput> {
      if (input.signal?.aborted) {
        const err = new Error("Benchmark turn aborted");
        err.name = "AbortError";
        throw err;
      }

      turnIndex += 1;
      let toolCalls: ToolCall[] = [];
      let reasoning = "";

      if (turnIndex === 1) {
        reasoning = "Inspect repository layout to locate failing module and test files.";
        toolCalls = [{ id: "mock-1", name: "list_files", args: {} }];
      } else if (turnIndex === 2) {
        const spec = detectPatchSpecFromHistory(input.contents);
        if (spec) {
          reasoning = `Read ${spec.targetFile} to inspect implementation defect.`;
          toolCalls = [{ id: "mock-2", name: "read_file", args: { path: spec.targetFile } }];
        }
      } else if (turnIndex === 3) {
        const spec = detectPatchSpecFromHistory(input.contents);
        if (spec) {
          reasoning = `Apply minimal targeted edit to ${spec.targetFile}.`;
          toolCalls = [
            {
              id: "mock-3",
              name: "edit_file",
              args: {
                path: spec.targetFile,
                search: spec.search,
                replace: spec.replace,
              },
            },
          ];
        }
      }

      const promptTokens = 420 + turnIndex * 180;
      const candidateTokens = 85;
      const thoughtTokens = 35;
      const usage: TokenUsage = {
        promptTokens,
        candidateTokens,
        thoughtTokens,
        totalTokens: promptTokens + candidateTokens + thoughtTokens,
        estimatedCostUsd:
          providerName === "ollama" || providerName === "openrouter"
            ? 0
            : estimateCostUsd(model, { promptTokens, candidateTokens, thoughtTokens }),
      };

      return {
        reasoning,
        toolCalls,
        rawAssistantMessage: {
          role: "model",
          parts: [{ text: reasoning }],
        },
        usage,
      };
    },
  };
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function computeModelStats(
  model: string,
  modelResults: readonly BenchmarkCaseResult[],
): ModelBenchmarkStats {
  const totalCases = modelResults.length;
  const passedCases = modelResults.filter((item) => item.passed).length;
  const totalCycles = modelResults.reduce((sum, item) => sum + item.cycles, 0);
  const totalDurationMs = modelResults.reduce((sum, item) => sum + item.durationMs, 0);
  const totalTokens = modelResults.reduce((sum, item) => sum + item.totalTokens, 0);
  const totalCostUsd = modelResults.reduce((sum, item) => sum + item.estimatedCostUsd, 0);

  return {
    model,
    totalCases,
    passedCases,
    passRate: totalCases > 0 ? roundTo(passedCases / totalCases, 4) : 0,
    avgCycles: totalCases > 0 ? roundTo(totalCycles / totalCases, 2) : 0,
    avgDurationMs: totalCases > 0 ? Math.round(totalDurationMs / totalCases) : 0,
    totalTokens,
    totalCostUsd: roundTo(totalCostUsd, 6),
  };
}

export class BenchmarkRunner {
  private readonly options: BenchmarkRunnerOptions;

  constructor(options: BenchmarkRunnerOptions = {}) {
    this.options = options;
  }

  public async run(): Promise<BenchmarkSummary> {
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();

    const casesRoot = path.resolve(this.options.casesRoot ?? path.join("benchmarks", "cases"));
    const cases = await loadBenchmarkCases(casesRoot, this.options.filterCaseIds);

    const providerName: ProviderName = this.options.provider ?? "gemini";
    const defaultModel =
      providerName === "ollama"
        ? DEFAULT_OLLAMA_MODEL
        : providerName === "openrouter"
          ? DEFAULT_OPENROUTER_MODEL
          : DEFAULT_GEMINI_MODEL;
    const rawModels =
      this.options.models && this.options.models.length > 0 ? this.options.models : [defaultModel];
    const models = [...new Set(rawModels.map((m) => m.trim()).filter((m) => m.length > 0))];

    if (models.length === 0) {
      throw new ConfigError("At least one benchmark model must be specified.");
    }

    const mock = this.options.mock ?? false;
    const results: BenchmarkCaseResult[] = [];

    for (const model of models) {
      for (const benchCase of cases) {
        this.options.onProgress?.({ model, caseId: benchCase.id });
        const caseResult = await this.runSingleCase(model, providerName, benchCase, mock);
        results.push(caseResult);
        this.options.onProgress?.({ model, caseId: benchCase.id, result: caseResult });
      }
    }

    const modelStats = models.map((model) =>
      computeModelStats(
        model,
        results.filter((entry) => entry.model === model),
      ),
    );

    const finishedAtMs = Date.now();
    return {
      schemaVersion: "1.0",
      startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: finishedAtMs - startedAtMs,
      mock,
      provider: providerName,
      models,
      cases: cases.map(({ caseDir: _omit, ...meta }) => meta),
      modelStats,
      results,
    };
  }

  private async runSingleCase(
    model: string,
    providerName: ProviderName,
    benchCase: BenchmarkCase,
    mock: boolean,
  ): Promise<BenchmarkCaseResult> {
    const workDir = await mkdtemp(path.join(tmpdir(), `heimdall-bench-${benchCase.id}-`));

    try {
      await cp(benchCase.caseDir, workDir, { recursive: true });

      const config: HeimdallConfig = {
        targetDir: workDir,
        testCommand: benchCase.testCommand,
        provider: providerName,
        model,
        apiKey: this.options.apiKey ?? (mock ? "mock-benchmark-key" : ""),
        vertexProject: this.options.vertexProject,
        vertexLocation: this.options.vertexLocation,
        ollamaBaseUrl: this.options.ollamaBaseUrl,
        openRouterBaseUrl: this.options.openRouterBaseUrl,
        openRouterSiteUrl: this.options.openRouterSiteUrl,
        openRouterAppName: this.options.openRouterAppName,
        maxIterations: this.options.maxIterations ?? benchCase.maxIterations,
        maxTokenBudget: this.options.maxTokenBudget ?? 250_000,
        commandTimeoutMs: this.options.commandTimeoutMs ?? 30_000,
        sandbox: this.options.sandbox ?? "local",
        dockerImage: this.options.dockerImage ?? "node:22-alpine",
        dryRun: false,
        passEnv: [],
        outputFormat: "pretty",
        quiet: true,
        verbose: false,
        policy: DEFAULT_SECURITY_POLICY,
      };

      const redactor = new SecretRedactor(config.apiKey ? [config.apiKey] : []);
      const provider = this.options.providerFactory
        ? this.options.providerFactory(model, config, redactor)
        : mock
          ? createMockBenchmarkProvider(model, providerName)
          : createProvider(config, redactor);

      const engine = new RepairEngine(config, {
        provider,
        signal: this.options.signal,
      });

      const report = await engine.run();

      return {
        caseId: benchCase.id,
        title: benchCase.title,
        category: benchCase.category,
        difficulty: benchCase.difficulty,
        model,
        provider: providerName,
        passed: report.outcome === "resolved",
        outcome: report.outcome,
        cycles: report.cycles.length,
        durationMs: report.durationMs,
        promptTokens: report.totals.promptTokens,
        candidateTokens: report.totals.candidateTokens,
        thoughtTokens: report.totals.thoughtTokens,
        totalTokens: report.totals.totalTokens,
        estimatedCostUsd: report.totals.estimatedCostUsd,
        patchCount: report.patches.length,
        failureReason: report.failureReason,
      };
    } finally {
      // Remove isolated benchmark workspace unconditionally so source fixtures stay untouched.
      await rm(workDir, { recursive: true, force: true });
    }
  }
}
