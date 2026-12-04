import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    await mkdir(path.dirname(full), { recursive: true });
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

  it("escalates and rolls back prior edits when a repair tries to modify a stateful path in default block mode", async () => {
    const initialSrc = "export const version = 1;\n";
    const initialMigration = "CREATE TABLE users (id INT);\n";
    const dir = await makeTempWorkspace({
      "src/app.js": initialSrc,
      "migrations/001_init.sql": initialMigration,
    });

    const failingRunner: CommandRunner = {
      mode: "docker",
      async run(): Promise<ExecutionResult> {
        return {
          success: false,
          exitCode: 1,
          stdout: "",
          stderr: "column email does not exist",
          durationMs: 5,
          timedOut: false,
          truncated: false,
        };
      },
    };

    const provider: LlmProvider = {
      name: "migration-editor",
      async generateTurn(): Promise<LlmTurnOutput> {
        return {
          reasoning: "Updating app and database migration",
          toolCalls: [
            {
              id: "c1",
              name: "edit_file",
              args: {
                path: "src/app.js",
                search: "version = 1",
                replace: "version = 2",
              },
            },
            {
              id: "c2",
              name: "edit_file",
              args: {
                path: "migrations/001_init.sql",
                search: "CREATE TABLE users (id INT);",
                replace: "CREATE TABLE users (id INT, email TEXT);",
              },
            },
          ],
          rawAssistantMessage: { role: "model", parts: [] },
          usage: {
            promptTokens: 80,
            candidateTokens: 20,
            thoughtTokens: 0,
            totalTokens: 100,
            estimatedCostUsd: 0.0001,
          },
        };
      },
    };

    const events: RepairEvent[] = [];
    const engine = new RepairEngine(makeConfig(dir, { sandbox: "docker" }), {
      provider,
      runner: failingRunner,
      onEvent: (e) => events.push(e),
    });
    const report = await engine.run();

    expect(report.outcome).toBe("escalated");
    expect(report.rolledBack).toBe(true);
    expect(report.rolledBackFiles).toEqual(["src/app.js"]);
    expect(await readFile(path.join(dir, "src/app.js"), "utf8")).toBe(initialSrc);
    expect(await readFile(path.join(dir, "migrations/001_init.sql"), "utf8")).toBe(
      initialMigration,
    );
    expect(report.safety?.statefulPathHits).toEqual([
      {
        path: "migrations/001_init.sql",
        pattern: "**/migrations/**",
        action: "blocked",
        cycle: 1,
      },
    ]);
    expect(events.some((e) => e.type === "run:escalated")).toBe(true);
  });

  it("allows and flags stateful path edits when statefulPathMode is flag", async () => {
    const dir = await makeTempWorkspace({
      "migrations/001_init.sql": "CREATE TABLE users (id INT);\n",
    });

    let calls = 0;
    const runner: CommandRunner = {
      mode: "docker",
      async run(): Promise<ExecutionResult> {
        calls += 1;
        return {
          success: calls > 1,
          exitCode: calls > 1 ? 0 : 1,
          stdout: calls > 1 ? "ok" : "",
          stderr: calls > 1 ? "" : "schema mismatch",
          durationMs: 5,
          timedOut: false,
          truncated: false,
        };
      },
    };

    const provider: LlmProvider = {
      name: "flag-editor",
      async generateTurn(): Promise<LlmTurnOutput> {
        return {
          toolCalls: [
            {
              id: "c1",
              name: "edit_file",
              args: {
                path: "migrations/001_init.sql",
                search: "id INT",
                replace: "id INT, email TEXT",
              },
            },
          ],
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

    const engine = new RepairEngine(
      makeConfig(dir, {
        sandbox: "docker",
        writeScope: { statefulPathMode: "flag" },
      }),
      { provider, runner },
    );
    const report = await engine.run();

    expect(report.outcome).toBe("resolved");
    expect(report.rolledBack).toBe(false);
    expect(report.safety?.statefulPathHits).toEqual([
      {
        path: "migrations/001_init.sql",
        pattern: "**/migrations/**",
        action: "flagged",
        cycle: 1,
      },
    ]);
    expect(report.safety?.warnings.map((w) => w.code)).toContain("stateful_paths_flagged");
  });

  it("enforces verifyCommand in gate mode and accepts with warning in warn mode", async () => {
    const dir = await makeTempWorkspace({
      "src/math.js": "export const add = (a, b) => a - b;\n",
    });

    // Gate mode: target test passes on cycle 1, broader verify command fails (neighbour regression),
    // then cycle 2 fixes the regression and both pass.
    let turn = 0;
    const gateCommands: string[] = [];
    const gateRunner: CommandRunner = {
      mode: "docker",
      async run(command): Promise<ExecutionResult> {
        gateCommands.push(command);
        if (gateCommands.length === 1) {
          return {
            success: false,
            exitCode: 1,
            stdout: "",
            stderr: "unit test failed",
            durationMs: 5,
            timedOut: false,
            truncated: false,
          };
        }
        if (command === "npm test") {
          // Broader suite fails on turn 1, passes on turn 2.
          const pass = turn >= 2;
          return {
            success: pass,
            exitCode: pass ? 0 : 1,
            stdout: pass ? "all suites pass" : "",
            stderr: pass ? "" : "neighbour test failed",
            durationMs: 10,
            timedOut: false,
            truncated: false,
          };
        }
        return {
          success: true,
          exitCode: 0,
          stdout: "targeted test passed",
          stderr: "",
          durationMs: 5,
          timedOut: false,
          truncated: false,
        };
      },
    };

    const gateProvider: LlmProvider = {
      name: "two-step-fixer",
      async generateTurn(): Promise<LlmTurnOutput> {
        turn += 1;
        return {
          toolCalls: [
            {
              id: `e${turn}`,
              name: "edit_file",
              args:
                turn === 1
                  ? { path: "src/math.js", search: "a - b", replace: "a + b + 0" }
                  : { path: "src/math.js", search: "a + b + 0", replace: "a + b" },
            },
          ],
          rawAssistantMessage: { role: "model", parts: [] },
          usage: {
            promptTokens: 50,
            candidateTokens: 15,
            thoughtTokens: 0,
            totalTokens: 65,
            estimatedCostUsd: 0.0001,
          },
        };
      },
    };

    const gateEvents: RepairEvent[] = [];
    const gateEngine = new RepairEngine(
      makeConfig(dir, {
        sandbox: "docker",
        testCommand: "npx vitest run tests/math.test.ts",
        verifyCommand: "npm test",
        verificationMode: "gate",
      }),
      { provider: gateProvider, runner: gateRunner, onEvent: (e) => gateEvents.push(e) },
    );
    const gateReport = await gateEngine.run();

    expect(gateReport.outcome).toBe("resolved");
    expect(gateReport.cycles).toHaveLength(2);
    expect(gateReport.cycles[0]?.verifyGateRun?.success).toBe(false);
    expect(gateReport.cycles[1]?.verifyGateRun?.success).toBe(true);
    expect(gateReport.safety?.verificationScope).toBe("broad");
    expect(gateReport.safety?.verifyGate?.success).toBe(true);
    expect(gateEvents.filter((e) => e.type === "verify:gate")).toHaveLength(2);

    // Warn mode: target test passes, verify command fails, repair resolves with warning.
    const warnDir = await makeTempWorkspace({
      "src/math.js": "export const add = (a, b) => a - b;\n",
    });
    let warnCalls = 0;
    const warnRunner: CommandRunner = {
      mode: "docker",
      async run(command): Promise<ExecutionResult> {
        warnCalls += 1;
        if (warnCalls === 1) {
          return {
            success: false,
            exitCode: 1,
            stdout: "",
            stderr: "initial failure",
            durationMs: 5,
            timedOut: false,
            truncated: false,
          };
        }
        if (command === "npm test") {
          return {
            success: false,
            exitCode: 1,
            stdout: "",
            stderr: "neighbour warning",
            durationMs: 10,
            timedOut: false,
            truncated: false,
          };
        }
        return {
          success: true,
          exitCode: 0,
          stdout: "target passed",
          stderr: "",
          durationMs: 5,
          timedOut: false,
          truncated: false,
        };
      },
    };

    const warnEngine = new RepairEngine(
      makeConfig(warnDir, {
        sandbox: "docker",
        testCommand: "npx vitest run tests/math.test.ts",
        verifyCommand: "npm test",
        verificationMode: "warn",
      }),
      {
        provider: {
          name: "one-shot",
          async generateTurn(): Promise<LlmTurnOutput> {
            return {
              toolCalls: [
                {
                  id: "e1",
                  name: "edit_file",
                  args: { path: "src/math.js", search: "a - b", replace: "a + b" },
                },
              ],
              rawAssistantMessage: { role: "model", parts: [] },
              usage: {
                promptTokens: 50,
                candidateTokens: 15,
                thoughtTokens: 0,
                totalTokens: 65,
                estimatedCostUsd: 0.0001,
              },
            };
          },
        },
        runner: warnRunner,
      },
    );
    const warnReport = await warnEngine.run();

    expect(warnReport.outcome).toBe("resolved");
    expect(warnReport.safety?.verifyGate?.success).toBe(false);
    expect(warnReport.safety?.warnings.map((w) => w.code)).toContain("verify_command_failed");
  });

  it("enforces writeAllowlist and records security violation when editing outside allowed globs", async () => {
    const dir = await makeTempWorkspace({
      "src/app.js": "export const ok = false;\n",
      "scripts/deploy.js": "export const env = 'dev';\n",
    });

    const failingRunner: CommandRunner = {
      mode: "docker",
      async run(): Promise<ExecutionResult> {
        return {
          success: false,
          exitCode: 1,
          stdout: "",
          stderr: "failed",
          durationMs: 5,
          timedOut: false,
          truncated: false,
        };
      },
    };

    const engine = new RepairEngine(
      makeConfig(dir, {
        sandbox: "docker",
        maxIterations: 1,
        writeScope: { writeAllowlist: ["src/**"] },
      }),
      {
        provider: {
          name: "out-of-scope",
          async generateTurn(): Promise<LlmTurnOutput> {
            return {
              toolCalls: [
                {
                  id: "c1",
                  name: "edit_file",
                  args: {
                    path: "scripts/deploy.js",
                    search: "dev",
                    replace: "prod",
                  },
                },
              ],
              rawAssistantMessage: { role: "model", parts: [] },
              usage: {
                promptTokens: 40,
                candidateTokens: 10,
                thoughtTokens: 0,
                totalTokens: 50,
                estimatedCostUsd: 0.0001,
              },
            };
          },
        },
        runner: failingRunner,
      },
    );

    const report = await engine.run();
    expect(report.outcome).toBe("max_iterations");
    expect(report.securityEvents[0]?.rule).toBe("write_allowlist_denied");
    expect(await readFile(path.join(dir, "scripts/deploy.js"), "utf8")).toContain("dev");
  });

  it("populates SHA-256 output hashes, stateful policy metadata, and touchedFileChecks on resolved and escalated runs", async () => {
    const dir = await makeTempWorkspace({
      "src/sum.js": "export const sum = (a, b) => a - b;\n",
      "src/sum.test.js":
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './sum.js';\ntest('adds', () => assert.equal(sum(2, 3), 5));\n",
    });

    const resolvedEngine = new RepairEngine(
      makeConfig(dir, {
        sandbox: "local",
        writeScope: {
          writeAllowlist: ["src/**"],
          statefulPathPatterns: ["**/custom-state/**"],
        },
      }),
      {
        provider: {
          name: "sum-fixer",
          async generateTurn(): Promise<LlmTurnOutput> {
            return {
              toolCalls: [
                {
                  id: "c1",
                  name: "edit_file",
                  args: { path: "src/sum.js", search: "a - b", replace: "a + b" },
                },
              ],
              rawAssistantMessage: { role: "model", parts: [] },
              usage: {
                promptTokens: 50,
                candidateTokens: 15,
                thoughtTokens: 0,
                totalTokens: 65,
                estimatedCostUsd: 0.0001,
              },
            };
          },
        },
      },
    );

    const resolvedReport = await resolvedEngine.run();
    expect(resolvedReport.outcome).toBe("resolved");
    expect(resolvedReport.safety?.initialFailureHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(resolvedReport.safety?.testOutputHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(resolvedReport.safety?.verifyOutputHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(resolvedReport.safety?.statefulPolicyVersion).toBe("1.0.0");
    expect(resolvedReport.safety?.statefulRulesetHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(resolvedReport.safety?.extraStatefulPatterns).toEqual(["**/custom-state/**"]);
    expect(resolvedReport.safety?.touchedFileChecks).toEqual([
      {
        path: "src/sum.js",
        allowlistStatus: "allowed",
        matchedAllowlistPattern: "src/**",
        statefulStatus: "clean",
      },
    ]);

    // Escalated run also records blocked file in touchedFileChecks
    const escDir = await makeTempWorkspace({
      "src/app.js": "export const v = 1;\n",
      "src/migrations/001.sql": "CREATE TABLE t (id INT);\n",
    });
    const failingRunner: CommandRunner = {
      mode: "docker",
      async run(): Promise<ExecutionResult> {
        return {
          success: false,
          exitCode: 1,
          stdout: "",
          stderr: "missing column",
          durationMs: 5,
          timedOut: false,
          truncated: false,
        };
      },
    };
    const escEngine = new RepairEngine(
      makeConfig(escDir, {
        sandbox: "docker",
        writeScope: { writeAllowlist: ["src/**"] },
      }),
      {
        provider: {
          name: "esc-probe",
          async generateTurn(): Promise<LlmTurnOutput> {
            return {
              toolCalls: [
                {
                  id: "e1",
                  name: "edit_file",
                  args: { path: "src/app.js", search: "v = 1", replace: "v = 2" },
                },
                {
                  id: "e2",
                  name: "edit_file",
                  args: { path: "src/migrations/001.sql", search: "INT", replace: "TEXT" },
                },
              ],
              rawAssistantMessage: { role: "model", parts: [] },
              usage: {
                promptTokens: 50,
                candidateTokens: 15,
                thoughtTokens: 0,
                totalTokens: 65,
                estimatedCostUsd: 0.0001,
              },
            };
          },
        },
        runner: failingRunner,
      },
    );

    const escReport = await escEngine.run();
    expect(escReport.outcome).toBe("escalated");
    expect(escReport.safety?.initialFailureHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(escReport.safety?.touchedFileChecks).toEqual([
      {
        path: "src/app.js",
        allowlistStatus: "allowed",
        matchedAllowlistPattern: "src/**",
        statefulStatus: "clean",
      },
      {
        path: "src/migrations/001.sql",
        allowlistStatus: "allowed",
        matchedAllowlistPattern: "src/**",
        statefulStatus: "blocked",
        matchedStatefulPattern: "**/migrations/**",
      },
    ]);
  });
});
