import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createPalette, shouldUseColor } from "../../src/cli/ansi.js";
import { parseCliArgs } from "../../src/cli/args.js";
import { CliRenderer } from "../../src/cli/renderer.js";
import { ConfigError } from "../../src/errors.js";
import { SecretRedactor } from "../../src/security/redactor.js";
import type { RepairReport } from "../../src/types.js";

describe("parseCliArgs", () => {
  it("parses flags and repeatable --pass-env cleanly", () => {
    const parsed = parseCliArgs([
      "--target",
      "./my-app",
      "--cmd",
      "npm run test:unit",
      "--model",
      "gemini-4-argon",
      "-i",
      "5",
      "--max-tokens",
      "50000",
      "--timeout",
      "15000",
      "--sandbox",
      "docker",
      "--docker-image",
      "node:22-alpine",
      "--dry-run",
      "--pass-env",
      "CI",
      "--pass-env",
      "NODE_ENV",
      "--report-html",
      "out/report.html",
      "--report-md",
      "out/report.md",
      "--report-json",
      "out/report.json",
      "--format",
      "json",
      "--quiet",
      "--verbose",
    ]);

    expect(parsed.command).toBe("repair");
    expect(parsed.help).toBe(false);
    expect(parsed.version).toBe(false);
    expect(parsed.flags).toMatchObject({
      targetDir: "./my-app",
      testCommand: "npm run test:unit",
      model: "gemini-4-argon",
      maxIterations: 5,
      maxTokenBudget: 50000,
      commandTimeoutMs: 15000,
      sandbox: "docker",
      dockerImage: "node:22-alpine",
      dryRun: true,
      passEnv: ["CI", "NODE_ENV"],
      reportHtml: "out/report.html",
      reportMarkdown: "out/report.md",
      reportJson: "out/report.json",
      outputFormat: "json",
      quiet: true,
      verbose: true,
    });
  });

  it("accepts a single positional target directory and defaults command to repair", () => {
    const parsed = parseCliArgs(["./examples/auth-middleware", "--dry-run"]);
    expect(parsed.command).toBe("repair");
    expect(parsed.flags.targetDir).toBe("./examples/auth-middleware");
    expect(parsed.flags.dryRun).toBe(true);
  });

  it("parses explicit repair subcommand with provider and pull request flags", () => {
    const parsed = parseCliArgs([
      "repair",
      "./target-repo",
      "--provider",
      "vertex",
      "--vertex-project",
      "my-gcp-project",
      "--vertex-location",
      "europe-west1",
      "--create-pr",
      "--pr-base",
      "develop",
      "--pr-draft",
      "--github-repo",
      "acme/service",
    ]);

    expect(parsed.command).toBe("repair");
    expect(parsed.flags).toMatchObject({
      targetDir: "./target-repo",
      provider: "vertex",
      vertexProject: "my-gcp-project",
      vertexLocation: "europe-west1",
      createPr: true,
      prBase: "develop",
      prDraft: true,
      githubRepo: "acme/service",
    });

    const ollamaParsed = parseCliArgs([
      "--provider",
      "ollama",
      "--ollama-url",
      "http://127.0.0.1:11434",
    ]);
    expect(ollamaParsed.flags.provider).toBe("ollama");
    expect(ollamaParsed.flags.ollamaBaseUrl).toBe("http://127.0.0.1:11434");
  });

  it("parses mcp subcommand flags cleanly", () => {
    const parsed = parseCliArgs([
      "mcp",
      "./workspace",
      "--cmd",
      "node --test",
      "--sandbox",
      "docker",
      "--docker-image",
      "node:22-alpine",
      "--timeout",
      "20000",
      "--pass-env",
      "NODE_ENV",
    ]);

    expect(parsed.command).toBe("mcp");
    expect(parsed.mcp).toEqual({
      targetDir: "./workspace",
      testCommand: "node --test",
      sandbox: "docker",
      dockerImage: "node:22-alpine",
      commandTimeoutMs: 20000,
      passEnv: ["NODE_ENV"],
    });
    expect(() => parseCliArgs(["mcp", "./a", "--target", "./b"])).toThrow(ConfigError);
  });

  it("parses observe subcommand flags and validates port", () => {
    const parsed = parseCliArgs([
      "observe",
      "--observer-config",
      "observer.json",
      "--host",
      "127.0.0.1",
      "--port",
      "8787",
      "--docker-events",
    ]);

    expect(parsed.command).toBe("observe");
    expect(parsed.observe).toEqual({
      observerConfigPath: "observer.json",
      host: "127.0.0.1",
      port: 8787,
      dockerEvents: true,
    });

    expect(() => parseCliArgs(["observe", "--port", "70000"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["observe", "--port", "-1"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["observe", "--port", "abc"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["observe", "unexpected-positional"])).toThrow(ConfigError);
  });

  it("parses bench subcommand flags and validates comma lists and ranges", () => {
    const parsed = parseCliArgs([
      "bench",
      "--models",
      "gemini-3.8-flash,gemini-3.5-flash-lite",
      "--cases",
      "01-auth-middleware,03-lru-cache",
      "--provider",
      "gemini",
      "--mock",
      "--out-md",
      "bench.md",
      "--out-json",
      "bench.json",
      "-i",
      "6",
      "--max-tokens",
      "100000",
    ]);

    expect(parsed.command).toBe("bench");
    expect(parsed.bench).toEqual({
      models: ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
      cases: ["01-auth-middleware", "03-lru-cache"],
      provider: "gemini",
      mock: true,
      outMd: "bench.md",
      outJson: "bench.json",
      maxIterations: 6,
      maxTokens: 100000,
    });

    expect(() => parseCliArgs(["bench", "--models", " , "])).toThrow(ConfigError);
    expect(() => parseCliArgs(["bench", "--provider", "openai"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["bench", "--max-iterations", "0"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["bench", "--max-tokens", "500"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["bench", "extra-arg"])).toThrow(ConfigError);
  });

  it("rejects unknown flags, non-integer numbers, and conflicting positionals", () => {
    expect(() => parseCliArgs(["--unknown-flag"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["--provider", "invalid"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["--max-iterations", "3.5"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["--max-tokens", "NaN"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["--timeout", "10s"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["--sandbox", "vm"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["--format", "yaml"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["./a", "--target", "./b"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["./a", "./b"])).toThrow(ConfigError);
  });

  it("parses verify-cmd, verification-mode, write-allow, and stateful-path flags", () => {
    const parsed = parseCliArgs([
      "--cmd",
      "npx vitest run tests/auth.test.ts",
      "--verify-cmd",
      "npm test",
      "--verification-mode",
      "warn",
      "--write-allow",
      "src/**",
      "--write-allow",
      "tests/**",
      "--stateful-mode",
      "flag",
      "--stateful-path",
      "**/queues/**",
      "--stateful-ignore",
      "src/infra/**",
    ]);

    expect(parsed.flags).toMatchObject({
      testCommand: "npx vitest run tests/auth.test.ts",
      verifyCommand: "npm test",
      verificationMode: "warn",
      writeAllowlist: ["src/**", "tests/**"],
      statefulPathMode: "flag",
      statefulPathPatterns: ["**/queues/**"],
      statefulPathIgnore: ["src/infra/**"],
    });

    expect(() => parseCliArgs(["--verification-mode", "strict"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["--stateful-mode", "warn"])).toThrow(ConfigError);
  });
});

describe("ANSI and CliRenderer", () => {
  it("respects NO_COLOR and FORCE_COLOR", () => {
    expect(shouldUseColor({ isTTY: true }, { NO_COLOR: "1" })).toBe(false);
    expect(shouldUseColor({ isTTY: false }, { FORCE_COLOR: "1" })).toBe(true);
    expect(shouldUseColor({ isTTY: false }, {})).toBe(false);
    expect(createPalette(false).red("err")).toBe("err");
    expect(createPalette(true).red("err")).toContain("\x1b[31m");
  });

  it("redacts secrets in rendered events and emits valid JSON in json format", () => {
    const secret = "AIzaSySecretKey1234567890123456789012345";
    const redactor = new SecretRedactor([secret]);

    const outChunks: string[] = [];
    const errChunks: string[] = [];
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.on("data", (chunk) => outChunks.push(chunk.toString("utf8")));
    stderr.on("data", (chunk) => errChunks.push(chunk.toString("utf8")));

    const renderer = new CliRenderer({
      stdout,
      stderr,
      outputFormat: "pretty",
      quiet: false,
      verbose: true,
      color: false,
      redactor,
    });

    renderer.handleEvent({
      type: "model:thought",
      cycle: 1,
      text: `Using key ${secret}`,
    });
    renderer.writeError(`Failed with ${secret}`);

    const combined = outChunks.join("") + errChunks.join("");
    expect(combined).not.toContain(secret);
    expect(combined).toContain("[REDACTED");

    const jsonChunks: string[] = [];
    const jsonOut = new PassThrough();
    jsonOut.on("data", (chunk) => jsonChunks.push(chunk.toString("utf8")));

    const jsonRenderer = new CliRenderer({
      stdout: jsonOut,
      stderr: new PassThrough(),
      outputFormat: "json",
      quiet: false,
      verbose: false,
      redactor,
    });

    const report: RepairReport = {
      schemaVersion: "1.0",
      runId: "run-1",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
      durationMs: 1000,
      targetDir: "/repo",
      testCommand: "npm test",
      model: "gemini-3.8-flash",
      sandboxMode: "local",
      dryRun: false,
      outcome: "already_passing",
      rolledBack: false,
      rolledBackFiles: [],
      initialFailure: {
        success: true,
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        durationMs: 10,
        timedOut: false,
        truncated: false,
      },
      cycles: [],
      patches: [],
      totals: {
        promptTokens: 0,
        candidateTokens: 0,
        thoughtTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
      },
      securityEvents: [],
    };

    jsonRenderer.handleEvent({
      type: "run:start",
      runId: "run-1",
      targetDir: "/repo",
      model: "gemini-3.8-flash",
      sandboxMode: "local",
      dryRun: false,
    });
    jsonRenderer.handleEvent({ type: "run:complete", report });

    const parsed = JSON.parse(jsonChunks.join(""));
    expect(parsed.runId).toBe("run-1");
    expect(parsed.outcome).toBe("already_passing");
  });

  it("parses openrouter provider flags cleanly", () => {
    const parsed = parseCliArgs([
      "--provider",
      "openrouter",
      "--model",
      "anthropic/claude-sonnet-4",
      "--openrouter-url",
      "https://openrouter.ai/api/v1",
      "--openrouter-site-url",
      "https://heimdall.dev",
      "--openrouter-app-name",
      "Heimdall CI",
    ]);

    expect(parsed.flags).toMatchObject({
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4",
      openRouterBaseUrl: "https://openrouter.ai/api/v1",
      openRouterSiteUrl: "https://heimdall.dev",
      openRouterAppName: "Heimdall CI",
    });
  });
});
