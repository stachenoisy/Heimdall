import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadBenchmarkCases } from "../../src/bench/catalog.js";
import { generateBenchmarkJson, generateBenchmarkMarkdown } from "../../src/bench/reporter.js";
import { BenchmarkRunner } from "../../src/bench/runner.js";
import { ConfigError } from "../../src/errors.js";
import type { LlmProvider, LlmTurnInput, LlmTurnOutput } from "../../src/llm/provider.js";
import { LocalProcessRunner } from "../../src/sandbox/process-runner.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "../..");
const CASES_ROOT = path.join(REPO_ROOT, "benchmarks", "cases");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function hashFile(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("benchmark catalog", () => {
  it("loads and validates all 5 benchmark cases and supports ID filtering", async () => {
    const allCases = await loadBenchmarkCases(CASES_ROOT);
    expect(allCases).toHaveLength(5);
    expect(allCases.map((c) => c.id)).toEqual([
      "01-auth-middleware",
      "02-rate-limiter",
      "03-lru-cache",
      "04-semver-compare",
      "05-retry-backoff",
    ]);

    for (const benchCase of allCases) {
      expect(benchCase.testCommand).toBe("node --test");
      expect(benchCase.maxIterations).toBeGreaterThanOrEqual(1);
    }

    const filtered = await loadBenchmarkCases(CASES_ROOT, ["01-auth-middleware", "03-lru-cache"]);
    expect(filtered.map((c) => c.id)).toEqual(["01-auth-middleware", "03-lru-cache"]);

    await expect(loadBenchmarkCases(CASES_ROOT, ["99-nonexistent"])).rejects.toThrow(ConfigError);
  });

  it("rejects malformed, duplicate, or symlinked case.json files", async () => {
    const root = await makeTempDir("heimdall-bench-bad-");
    const caseA = path.join(root, "case-a");
    await mkdir(caseA, { recursive: true });
    await writeFile(path.join(caseA, "case.json"), '{"id": "dup"}', "utf8");

    await expect(loadBenchmarkCases(root)).rejects.toThrow(ConfigError);

    const validJson = JSON.stringify({
      id: "dup",
      title: "Case A",
      category: "test",
      difficulty: "easy",
      testCommand: "node --test",
      maxIterations: 4,
      description: "Test case A",
    });
    await writeFile(path.join(caseA, "case.json"), validJson, "utf8");

    const caseB = path.join(root, "case-b");
    await mkdir(caseB, { recursive: true });
    await writeFile(path.join(caseB, "case.json"), validJson, "utf8");

    await expect(loadBenchmarkCases(root)).rejects.toThrow(ConfigError);

    await rm(caseB, { recursive: true, force: true });
    const linkRoot = await makeTempDir("heimdall-bench-sym-");
    const linkCase = path.join(linkRoot, "case-sym");
    await mkdir(linkCase, { recursive: true });
    try {
      await symlink(path.join(caseA, "case.json"), path.join(linkCase, "case.json"));
      await expect(loadBenchmarkCases(linkRoot)).rejects.toThrow(ConfigError);
    } catch {
      // Symlink creation on unprivileged Windows environments may be restricted.
    }
  });
});

describe("BenchmarkRunner", () => {
  it("verifies all 5 cases fail initially and resolves all 5 offline in mock mode without mutating fixtures", async () => {
    const allCases = await loadBenchmarkCases(CASES_ROOT);

    const sourceFiles = [
      path.join(CASES_ROOT, "01-auth-middleware", "src", "auth.js"),
      path.join(CASES_ROOT, "02-rate-limiter", "src", "limiter.js"),
      path.join(CASES_ROOT, "03-lru-cache", "src", "cache.js"),
      path.join(CASES_ROOT, "04-semver-compare", "src", "semver.js"),
      path.join(CASES_ROOT, "05-retry-backoff", "src", "retry.js"),
    ];
    const beforeHashes = await Promise.all(sourceFiles.map((filePath) => hashFile(filePath)));

    for (const benchCase of allCases) {
      const runner = new LocalProcessRunner({
        rootDir: benchCase.caseDir,
        defaultTimeoutMs: 15_000,
      });
      const initial = await runner.run(benchCase.testCommand);
      expect(initial.success).toBe(false);
    }

    const runner = new BenchmarkRunner({
      casesRoot: CASES_ROOT,
      models: ["gemini-3.8-flash"],
      mock: true,
    });
    const summary = await runner.run();

    expect(summary.schemaVersion).toBe("1.0");
    expect(summary.mock).toBe(true);
    expect(summary.models).toEqual(["gemini-3.8-flash"]);
    expect(summary.results).toHaveLength(5);
    expect(summary.modelStats).toHaveLength(1);
    expect(summary.modelStats[0]).toMatchObject({
      model: "gemini-3.8-flash",
      totalCases: 5,
      passedCases: 5,
      passRate: 1,
    });
    expect(summary.modelStats[0]?.totalTokens).toBeGreaterThan(0);
    expect(summary.modelStats[0]?.totalCostUsd).toBeGreaterThan(0);

    for (const result of summary.results) {
      expect(result.passed).toBe(true);
      expect(result.outcome).toBe("resolved");
      expect(result.cycles).toBe(3);
      expect(result.patchCount).toBe(1);
    }

    const afterHashes = await Promise.all(sourceFiles.map((filePath) => hashFile(filePath)));
    expect(afterHashes).toEqual(beforeHashes);
  }, 60_000);

  it("aggregates multi-model stats and generates valid JSON and Markdown scorecards", async () => {
    const runner = new BenchmarkRunner({
      casesRoot: CASES_ROOT,
      filterCaseIds: ["01-auth-middleware", "02-rate-limiter"],
      models: ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
      mock: true,
    });

    const summary = await runner.run();
    expect(summary.results).toHaveLength(4);
    expect(summary.modelStats).toHaveLength(2);

    const flashCost = summary.modelStats[0]?.totalCostUsd ?? 0;
    const liteCost = summary.modelStats[1]?.totalCostUsd ?? 0;
    expect(flashCost).toBeGreaterThan(liteCost);

    const markdown = generateBenchmarkMarkdown(summary);
    expect(markdown).toContain("# Heimdall Benchmark Scorecard");
    expect(markdown).toContain("`gemini-3.8-flash`");
    expect(markdown).toContain("`gemini-3.5-flash-lite`");
    expect(markdown).toContain("`01-auth-middleware`");
    expect(markdown).toContain("100.0%");

    const parsedJson = JSON.parse(generateBenchmarkJson(summary)) as {
      models: string[];
      results: { caseId: string; passed: boolean }[];
    };
    expect(parsedJson.models).toEqual(["gemini-3.8-flash", "gemini-3.5-flash-lite"]);
    expect(parsedJson.results).toHaveLength(4);
  }, 30_000);

  it("records failed cases cleanly when a provider fails to resolve tests", async () => {
    const tempCasesRoot = await makeTempDir("heimdall-bench-fail-");
    await cp(
      path.join(CASES_ROOT, "01-auth-middleware"),
      path.join(tempCasesRoot, "01-auth-middleware"),
      {
        recursive: true,
      },
    );

    const noopProvider: LlmProvider = {
      name: "noop-provider",
      async generateTurn(_input: LlmTurnInput): Promise<LlmTurnOutput> {
        return {
          reasoning: "No patch applied.",
          toolCalls: [],
          rawAssistantMessage: { role: "model", parts: [{ text: "No patch applied." }] },
          usage: {
            promptTokens: 100,
            candidateTokens: 20,
            thoughtTokens: 0,
            totalTokens: 120,
            estimatedCostUsd: 0.00001,
          },
        };
      },
    };

    const runner = new BenchmarkRunner({
      casesRoot: tempCasesRoot,
      models: ["gemini-3.8-flash"],
      maxIterations: 2,
      providerFactory: () => noopProvider,
    });

    const summary = await runner.run();
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0]?.passed).toBe(false);
    expect(summary.results[0]?.outcome).toBe("max_iterations");
    expect(summary.modelStats[0]?.passRate).toBe(0);
  });
});
