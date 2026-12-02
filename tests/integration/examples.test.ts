import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SECURITY_POLICY,
  generateHtmlReport,
  generateJsonReport,
  generateMarkdownReport,
  type HeimdallConfig,
  type LlmProvider,
  type LlmTurnInput,
  type LlmTurnOutput,
  LocalProcessRunner,
  RepairEngine,
  type ToolCall,
} from "../../src/index.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "../..");
const EXAMPLES_DIR = path.join(REPO_ROOT, "examples");

const tempDirs: string[] = [];

async function copyExampleToTemp(exampleName: string): Promise<string> {
  const sourceDir = path.join(EXAMPLES_DIR, exampleName);
  const targetDir = await mkdtemp(path.join(tmpdir(), `heimdall-${exampleName}-`));
  tempDirs.push(targetDir);
  await cp(sourceDir, targetDir, { recursive: true });
  return targetDir;
}

function buildTestConfig(
  targetDir: string,
  overrides: Partial<HeimdallConfig> = {},
): HeimdallConfig {
  return {
    targetDir,
    testCommand: "node --test",
    model: "gemini-3.8-flash",
    apiKey: "test-api-key-not-used",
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
    policy: DEFAULT_SECURITY_POLICY,
    ...overrides,
  };
}

function createScriptedProvider(steps: readonly (readonly ToolCall[])[]): LlmProvider {
  let turnIndex = 0;

  return {
    name: "scripted-integration-provider",
    async generateTurn(input: LlmTurnInput): Promise<LlmTurnOutput> {
      const toolCalls = steps[turnIndex] ?? [];
      turnIndex += 1;

      if (input.signal?.aborted) {
        throw new Error("Aborted");
      }

      return {
        reasoning: `Scripted turn ${turnIndex}`,
        toolCalls: [...toolCalls],
        rawAssistantMessage: {
          role: "model",
          parts: [{ text: `Scripted turn ${turnIndex}` }],
        },
        usage: {
          promptTokens: 300,
          candidateTokens: 60,
          thoughtTokens: 20,
          totalTokens: 380,
          estimatedCostUsd: 0.0001,
        },
      };
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("examples integration", () => {
  it("repairs examples/auth-middleware end-to-end and supports dry-run + reports", async () => {
    const workDir = await copyExampleToTemp("auth-middleware");
    const authFile = path.join(workDir, "src/auth.js");
    const testFile = path.join(workDir, "test/auth.test.js");

    const originalAuthBytes = await readFile(authFile);
    const originalTestBytes = await readFile(testFile);

    const baselineRunner = new LocalProcessRunner({
      rootDir: workDir,
      defaultTimeoutMs: 15_000,
    });
    const baselineResult = await baselineRunner.run("node --test");
    expect(baselineResult.success).toBe(false);
    expect(baselineResult.exitCode).toBe(1);

    const authSteps: readonly (readonly ToolCall[])[] = [
      [{ id: "call-1", name: "list_files", args: {} }],
      [{ id: "call-2", name: "read_file", args: { path: "src/auth.js" } }],
      [
        {
          id: "call-3",
          name: "edit_file",
          args: {
            path: "src/auth.js",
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
        },
      ],
    ];

    const dryEngine = new RepairEngine(buildTestConfig(workDir, { dryRun: true }), {
      provider: createScriptedProvider(authSteps),
    });
    const dryReport = await dryEngine.run();

    expect(dryReport.outcome).toBe("dry_run_resolved");
    expect(dryReport.rolledBack).toBe(true);
    expect(dryReport.rolledBackFiles).toEqual(["src/auth.js"]);
    expect(dryReport.patches).toHaveLength(1);
    expect(dryReport.patches[0]?.unifiedDiff).toContain("bearer");

    expect(Buffer.compare(await readFile(authFile), originalAuthBytes)).toBe(0);
    expect(Buffer.compare(await readFile(testFile), originalTestBytes)).toBe(0);

    const liveEngine = new RepairEngine(buildTestConfig(workDir, { dryRun: false }), {
      provider: createScriptedProvider(authSteps),
    });
    const liveReport = await liveEngine.run();

    expect(liveReport.outcome).toBe("resolved");
    expect(liveReport.rolledBack).toBe(false);
    expect(liveReport.finalVerification?.success).toBe(true);
    expect(liveReport.patches).toHaveLength(1);
    expect(liveReport.patches[0]?.path).toBe("src/auth.js");
    expect(liveReport.patches[0]?.unifiedDiff).toContain(
      '-  if (!headerValue.startsWith("Bearer ")) {',
    );
    expect(liveReport.patches[0]?.unifiedDiff).toContain(
      "+  const match = headerValue.trim().match(/^bearer\\s+(.+)$/i);",
    );

    const postVerify = await baselineRunner.run("node --test");
    expect(postVerify.success).toBe(true);
    expect(postVerify.exitCode).toBe(0);

    const jsonReport = JSON.parse(generateJsonReport(liveReport)) as {
      schemaVersion: string;
      outcome: string;
      patches: { path: string }[];
    };
    expect(jsonReport.schemaVersion).toBe("1.0");
    expect(jsonReport.outcome).toBe("resolved");
    expect(jsonReport.patches[0]?.path).toBe("src/auth.js");

    const mdReport = generateMarkdownReport(liveReport);
    expect(mdReport).toContain("# Heimdall Diagnostic Report");
    expect(mdReport).toContain("src/auth.js");

    const htmlReport = generateHtmlReport(liveReport);
    expect(htmlReport).toContain("Content-Security-Policy");
    expect(htmlReport).not.toMatch(/<script/i);
    expect(htmlReport).toContain("src/auth.js");
  });

  it("repairs examples/rate-limiter end-to-end and leaves dry-run workspace byte-identical", async () => {
    const workDir = await copyExampleToTemp("rate-limiter");
    const limiterFile = path.join(workDir, "src/limiter.js");
    const testFile = path.join(workDir, "test/limiter.test.js");

    const originalLimiterBytes = await readFile(limiterFile);
    const originalTestBytes = await readFile(testFile);

    const runner = new LocalProcessRunner({
      rootDir: workDir,
      defaultTimeoutMs: 15_000,
    });
    const baseline = await runner.run("node --test");
    expect(baseline.success).toBe(false);
    expect(baseline.exitCode).toBe(1);

    const limiterSteps: readonly (readonly ToolCall[])[] = [
      [{ id: "call-1", name: "list_files", args: {} }],
      [{ id: "call-2", name: "read_file", args: { path: "src/limiter.js" } }],
      [
        {
          id: "call-3",
          name: "edit_file",
          args: {
            path: "src/limiter.js",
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
        },
      ],
    ];

    const dryEngine = new RepairEngine(buildTestConfig(workDir, { dryRun: true }), {
      provider: createScriptedProvider(limiterSteps),
    });
    const dryReport = await dryEngine.run();

    expect(dryReport.outcome).toBe("dry_run_resolved");
    expect(dryReport.rolledBack).toBe(true);
    expect(dryReport.rolledBackFiles).toEqual(["src/limiter.js"]);
    expect(Buffer.compare(await readFile(limiterFile), originalLimiterBytes)).toBe(0);
    expect(Buffer.compare(await readFile(testFile), originalTestBytes)).toBe(0);

    const liveEngine = new RepairEngine(buildTestConfig(workDir, { dryRun: false }), {
      provider: createScriptedProvider(limiterSteps),
    });
    const liveReport = await liveEngine.run();

    expect(liveReport.outcome).toBe("resolved");
    expect(liveReport.rolledBack).toBe(false);
    expect(liveReport.finalVerification?.success).toBe(true);
    expect(liveReport.patches).toHaveLength(1);
    expect(liveReport.patches[0]?.unifiedDiff).toContain(
      "-    const active = timestamps.filter((ts) => ts >= windowStart);",
    );
    expect(liveReport.patches[0]?.unifiedDiff).toContain(
      "+    const active = timestamps.filter((ts) => ts > windowStart);",
    );
    expect(liveReport.patches[0]?.unifiedDiff).toContain(
      "+    if (active.length >= this.maxRequests) {",
    );

    const postVerify = await runner.run("node --test");
    expect(postVerify.success).toBe(true);
    expect(postVerify.exitCode).toBe(0);
  });
});
