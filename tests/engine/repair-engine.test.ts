import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepairEngine } from "../../src/engine/repair-engine.js";
import { ProviderError } from "../../src/errors.js";
import { GeminiProvider, type GenAiModelsClient } from "../../src/llm/gemini-provider.js";
import type { LlmProvider, LlmTurnInput, LlmTurnOutput } from "../../src/llm/provider.js";
import type { CommandRunner } from "../../src/sandbox/runner.js";
import { createSecurityPolicy } from "../../src/security/policy.js";
import type { ExecutionResult, HeimdallConfig, RepairEvent } from "../../src/types.js";

const tempDirs: string[] = [];

async function makeTempWorkspace(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "heimdall-engine-test-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(dir, relPath);
    await writeFile(full, content, "utf8");
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function makeConfig(targetDir: string, overrides: Partial<HeimdallConfig> = {}): HeimdallConfig {
  return {
    targetDir,
    testCommand: "node --test",
    model: "gemini-3.8-flash",
    apiKey: "AIzaFakeApiKeyForEngineTests1234567890123",
    maxIterations: 6,
    maxTokenBudget: 100_000,
    commandTimeoutMs: 15_000,
    sandbox: "local",
    dockerImage: "node:22-alpine",
    dryRun: false,
    passEnv: [],
    outputFormat: "pretty",
    quiet: true,
    verbose: false,
    policy: createSecurityPolicy(),
    ...overrides,
  };
}

describe("GeminiProvider", () => {
  it("preserves thought signatures, passes tools & temperature, and retries 429/5xx", async () => {
    const calls: unknown[] = [];
    let attempt = 0;

    const fakeClient: { models: GenAiModelsClient } = {
      models: {
        generateContent: vi.fn(async (params) => {
          calls.push(params);
          attempt += 1;
          if (attempt === 1) {
            const err = new Error("Rate limit exceeded") as Error & { status?: number };
            err.status = 429;
            throw err;
          }
          return {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    { thought: true, text: "thinking...", thoughtSignature: "sig-xyz-123" },
                    { text: "Inspecting math.js" },
                    { functionCall: { id: "fc-1", name: "read_file", args: { path: "math.js" } } },
                  ],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 120,
              candidatesTokenCount: 30,
              thoughtsTokenCount: 20,
              totalTokenCount: 170,
            },
          } as never;
        }),
      },
    };

    const provider = new GeminiProvider({
      apiKey: "AIzaFakeSecretShouldNeverLeak123456789012",
      baseDelayMs: 10,
      maxRetries: 2,
      client: fakeClient,
    });

    const result = await provider.generateTurn({
      model: "gemini-3.8-flash",
      systemInstruction: "Be concise.",
      contents: [{ role: "user", parts: [{ text: "Fix bug" }] }],
    });

    expect(attempt).toBe(2);
    expect(result.reasoning).toBe("Inspecting math.js");
    expect(result.toolCalls).toEqual([
      { id: "fc-1", name: "read_file", args: { path: "math.js" } },
    ]);
    expect(result.usage.totalTokens).toBe(170);
    expect(result.rawAssistantMessage).toEqual({
      role: "model",
      parts: [
        { thought: true, text: "thinking...", thoughtSignature: "sig-xyz-123" },
        { text: "Inspecting math.js" },
        { functionCall: { id: "fc-1", name: "read_file", args: { path: "math.js" } } },
      ],
    });
    expect((calls[0] as { config?: { temperature?: number } }).config?.temperature).toBe(0.2);
  });

  it("does not retry 401 errors and redacts apiKey from ProviderError", async () => {
    const apiKey = "AIzaSuperSecretKeyValue12345678901234567";
    const fakeClient: { models: GenAiModelsClient } = {
      models: {
        generateContent: vi.fn(async () => {
          const err = new Error(`Unauthorized request with key ${apiKey}`) as Error & {
            status?: number;
          };
          err.status = 401;
          throw err;
        }),
      },
    };

    const provider = new GeminiProvider({
      apiKey,
      baseDelayMs: 10,
      maxRetries: 3,
      client: fakeClient,
    });

    await expect(
      provider.generateTurn({
        model: "gemini-3.8-flash",
        systemInstruction: "sys",
        contents: [],
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ProviderError);
      const pe = error as ProviderError;
      expect(pe.retryable).toBe(false);
      expect(pe.statusCode).toBe(401);
      expect(pe.message).not.toContain(apiKey);
      return true;
    });
    expect(fakeClient.models.generateContent).toHaveBeenCalledTimes(1);
  });
});

describe("RepairEngine", () => {
  it("returns already_passing with 0 LLM calls when initial tests succeed", async () => {
    const dir = await makeTempWorkspace({
      "sum.js": "export const sum = (a, b) => a + b;\n",
      "sum.test.js":
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './sum.js';\ntest('adds', () => assert.equal(sum(1, 2), 3));\n",
    });

    const generateTurn = vi.fn();
    const provider: LlmProvider = { name: "mock", generateTurn };

    const engine = new RepairEngine(makeConfig(dir), { provider });
    const report = await engine.run();

    expect(report.outcome).toBe("already_passing");
    expect(report.cycles).toHaveLength(0);
    expect(report.totals.totalTokens).toBe(0);
    expect(generateTurn).not.toHaveBeenCalled();
  });

  it("repairs failing code, preserves thought signatures, and skips redundant verification on read-only cycles", async () => {
    const dir = await makeTempWorkspace({
      "sum.js": "export function sum(a, b) {\n  return a - b;\n}\n",
      "sum.test.js":
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './sum.js';\ntest('adds', () => assert.equal(sum(2, 3), 5));\n",
    });

    const observedInputs: LlmTurnInput[] = [];
    let turnIndex = 0;

    const provider: LlmProvider = {
      name: "scripted",
      async generateTurn(input): Promise<LlmTurnOutput> {
        observedInputs.push(input);
        turnIndex += 1;

        if (turnIndex === 1) {
          return {
            reasoning: "Reading sum.js first",
            toolCalls: [{ id: "c1", name: "read_file", args: { path: "sum.js" } }],
            rawAssistantMessage: {
              role: "model",
              parts: [
                { thought: true, thoughtSignature: "sig-turn-1" },
                { functionCall: { id: "c1", name: "read_file", args: { path: "sum.js" } } },
              ],
            },
            usage: {
              promptTokens: 100,
              candidateTokens: 20,
              thoughtTokens: 10,
              totalTokens: 130,
              estimatedCostUsd: 0.0001,
            },
          };
        }

        return {
          reasoning: "Fixing subtraction to addition",
          toolCalls: [
            {
              id: "c2",
              name: "edit_file",
              args: {
                path: "sum.js",
                search: "  return a - b;",
                replace: "  return a + b;",
              },
            },
          ],
          rawAssistantMessage: {
            role: "model",
            parts: [
              {
                functionCall: {
                  id: "c2",
                  name: "edit_file",
                  args: {
                    path: "sum.js",
                    search: "  return a - b;",
                    replace: "  return a + b;",
                  },
                },
              },
            ],
          },
          usage: {
            promptTokens: 150,
            candidateTokens: 25,
            thoughtTokens: 5,
            totalTokens: 180,
            estimatedCostUsd: 0.0002,
          },
        };
      },
    };

    const events: RepairEvent[] = [];
    const engine = new RepairEngine(makeConfig(dir), {
      provider,
      onEvent: (e) => events.push(e),
    });
    const report = await engine.run();

    expect(report.outcome).toBe("resolved");
    expect(report.rolledBack).toBe(false);
    expect(report.cycles).toHaveLength(2);
    // Cycle 1 was read-only so automatic verification was skipped.
    expect(report.cycles[0]?.verificationRun).toBeUndefined();
    // Cycle 2 mutated sum.js so automatic verification ran and passed.
    expect(report.cycles[1]?.verificationRun?.success).toBe(true);
    expect(report.patches).toHaveLength(1);
    expect(report.patches[0]?.path).toBe("sum.js");
    expect(report.patches[0]?.unifiedDiff).toContain("-  return a - b;");
    expect(report.patches[0]?.unifiedDiff).toContain("+  return a + b;");
    expect(report.totals.totalTokens).toBe(310);

    // Thought signature from turn 1 must be preserved in turn 2's history.
    expect(JSON.stringify(observedInputs[1]?.contents)).toContain("sig-turn-1");
    expect(await readFile(path.join(dir, "sum.js"), "utf8")).toContain("return a + b;");
    expect(events.some((e) => e.type === "verify:result")).toBe(true);
  });

  it("rolls back all changes in dryRun mode while preserving patches in report", async () => {
    const initialSource = "export function sum(a, b) {\n  return a - b;\n}\n";
    const dir = await makeTempWorkspace({
      "sum.js": initialSource,
      "sum.test.js":
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './sum.js';\ntest('adds', () => assert.equal(sum(2, 3), 5));\n",
    });

    const provider: LlmProvider = {
      name: "scripted",
      async generateTurn(): Promise<LlmTurnOutput> {
        return {
          toolCalls: [
            {
              id: "c1",
              name: "edit_file",
              args: {
                path: "sum.js",
                search: "  return a - b;",
                replace: "  return a + b;",
              },
            },
          ],
          rawAssistantMessage: { role: "model", parts: [] },
          usage: {
            promptTokens: 100,
            candidateTokens: 20,
            thoughtTokens: 0,
            totalTokens: 120,
            estimatedCostUsd: 0.0001,
          },
        };
      },
    };

    const engine = new RepairEngine(makeConfig(dir, { dryRun: true }), { provider });
    const report = await engine.run();

    expect(report.outcome).toBe("dry_run_resolved");
    expect(report.rolledBack).toBe(true);
    expect(report.rolledBackFiles).toEqual(["sum.js"]);
    expect(report.patches).toHaveLength(1);
    expect(await readFile(path.join(dir, "sum.js"), "utf8")).toBe(initialSource);
  });

  it("rolls back modified and newly created files on token_budget_exceeded and max_iterations", async () => {
    const initialSource = "export const broken = true;\n";
    const dir = await makeTempWorkspace({
      "app.js": initialSource,
      "app.test.js": "import assert from 'node:assert/strict'; assert.equal(1, 2);\n",
    });

    const alwaysFailingRunner: CommandRunner = {
      mode: "local",
      async run(): Promise<ExecutionResult> {
        return {
          success: false,
          exitCode: 1,
          stdout: "",
          stderr: "still failing",
          durationMs: 5,
          timedOut: false,
          truncated: false,
        };
      },
    };

    const budgetProvider: LlmProvider = {
      name: "budget-breaker",
      async generateTurn(): Promise<LlmTurnOutput> {
        return {
          toolCalls: [
            {
              id: "c1",
              name: "write_file",
              args: { path: "scratch-created.js", content: "export const x = 1;\n" },
            },
          ],
          rawAssistantMessage: { role: "model", parts: [] },
          usage: {
            promptTokens: 1200,
            candidateTokens: 300,
            thoughtTokens: 0,
            totalTokens: 1500,
            estimatedCostUsd: 0.001,
          },
        };
      },
    };

    // Budget exceeded on turn 1 before tool execution -> no files created, outcome token_budget_exceeded
    const tightEngine = new RepairEngine(makeConfig(dir, { maxTokenBudget: 1000 }), {
      provider: budgetProvider,
      runner: alwaysFailingRunner,
    });
    const tightReport = await tightEngine.run();
    expect(tightReport.outcome).toBe("token_budget_exceeded");

    // Turn 1 writes a file (800 tokens), turn 2 exceeds 1000 tokens -> newly created file is deleted on rollback
    let step = 0;
    const twoTurnProvider: LlmProvider = {
      name: "two-turn",
      async generateTurn(): Promise<LlmTurnOutput> {
        step += 1;
        if (step === 1) {
          return {
            toolCalls: [
              {
                id: "w1",
                name: "write_file",
                args: { path: "scratch-created.js", content: "export const x = 1;\n" },
              },
              {
                id: "e1",
                name: "edit_file",
                args: {
                  path: "app.js",
                  search: "export const broken = true;",
                  replace: "export const broken = false;",
                },
              },
            ],
            rawAssistantMessage: { role: "model", parts: [] },
            usage: {
              promptTokens: 600,
              candidateTokens: 200,
              thoughtTokens: 0,
              totalTokens: 800,
              estimatedCostUsd: 0.0005,
            },
          };
        }
        return {
          toolCalls: [],
          rawAssistantMessage: { role: "model", parts: [] },
          usage: {
            promptTokens: 400,
            candidateTokens: 100,
            thoughtTokens: 0,
            totalTokens: 500,
            estimatedCostUsd: 0.0005,
          },
        };
      },
    };

    const rollbackEngine = new RepairEngine(makeConfig(dir, { maxTokenBudget: 1000 }), {
      provider: twoTurnProvider,
      runner: alwaysFailingRunner,
    });
    const rollbackReport = await rollbackEngine.run();

    expect(rollbackReport.outcome).toBe("token_budget_exceeded");
    expect(rollbackReport.rolledBack).toBe(true);
    expect(rollbackReport.rolledBackFiles).toEqual(["app.js", "scratch-created.js"]);
    expect(await readFile(path.join(dir, "app.js"), "utf8")).toBe(initialSource);
    expect(existsSync(path.join(dir, "scratch-created.js"))).toBe(false);

    // max_iterations rollback
    const maxIterEngine = new RepairEngine(
      makeConfig(dir, { maxIterations: 1, maxTokenBudget: 10_000 }),
      {
        provider: {
          name: "mutator",
          async generateTurn(): Promise<LlmTurnOutput> {
            return {
              toolCalls: [
                {
                  id: "e1",
                  name: "edit_file",
                  args: {
                    path: "app.js",
                    search: "export const broken = true;",
                    replace: "export const broken = false;",
                  },
                },
              ],
              rawAssistantMessage: { role: "model", parts: [] },
              usage: {
                promptTokens: 100,
                candidateTokens: 20,
                thoughtTokens: 0,
                totalTokens: 120,
                estimatedCostUsd: 0.0001,
              },
            };
          },
        },
        runner: alwaysFailingRunner,
      },
    );
    const maxIterReport = await maxIterEngine.run();
    expect(maxIterReport.outcome).toBe("max_iterations");
    expect(maxIterReport.rolledBack).toBe(true);
    expect(await readFile(path.join(dir, "app.js"), "utf8")).toBe(initialSource);
  });

  it("handles AbortSignal cleanly and records security events with redacted secrets", async () => {
    const dir = await makeTempWorkspace({
      "app.js": "export const x = 1;\n",
    });

    const controller = new AbortController();
    const events: RepairEvent[] = [];

    const failingRunner: CommandRunner = {
      mode: "local",
      async run(): Promise<ExecutionResult> {
        return {
          success: false,
          exitCode: 1,
          stdout: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
          stderr: "failed with key AIzaSySecretKeyInsideStderr1234567890123",
          durationMs: 5,
          timedOut: false,
          truncated: false,
        };
      },
    };

    const provider: LlmProvider = {
      name: "security-probe",
      async generateTurn(): Promise<LlmTurnOutput> {
        controller.abort();
        return {
          toolCalls: [{ id: "s1", name: "read_file", args: { path: ".env" } }],
          rawAssistantMessage: { role: "model", parts: [] },
          usage: {
            promptTokens: 50,
            candidateTokens: 10,
            thoughtTokens: 0,
            totalTokens: 60,
            estimatedCostUsd: 0.0001,
          },
        };
      },
    };

    // First verify abort outcome
    const abortEngine = new RepairEngine(makeConfig(dir), {
      provider,
      runner: failingRunner,
      signal: controller.signal,
      onEvent: (e) => events.push(e),
    });
    const abortReport = await abortEngine.run();
    expect(abortReport.outcome).toBe("aborted");
    expect(abortReport.initialFailure.stderr).not.toContain("AIzaSySecretKeyInsideStderr");
    expect(abortReport.initialFailure.stdout).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");

    // Verify security event recording when model attempts to read .env
    let called = false;
    const secProvider: LlmProvider = {
      name: "sec-probe",
      async generateTurn(): Promise<LlmTurnOutput> {
        called = true;
        return {
          toolCalls: [{ id: "s1", name: "read_file", args: { path: ".env" } }],
          rawAssistantMessage: { role: "model", parts: [] },
          usage: {
            promptTokens: 50,
            candidateTokens: 10,
            thoughtTokens: 0,
            totalTokens: 60,
            estimatedCostUsd: 0.0001,
          },
        };
      },
    };
    const secEvents: RepairEvent[] = [];
    const secEngine = new RepairEngine(makeConfig(dir, { maxIterations: 1 }), {
      provider: secProvider,
      runner: failingRunner,
      onEvent: (e) => secEvents.push(e),
    });
    const secReport = await secEngine.run();
    expect(called).toBe(true);
    expect(secReport.securityEvents).toHaveLength(1);
    expect(secReport.securityEvents[0]?.rule).toBe("denied_file_pattern");
    expect(secEvents.some((e) => e.type === "tool:blocked")).toBe(true);
  });
});
