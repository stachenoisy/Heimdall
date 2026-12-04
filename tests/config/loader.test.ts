import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/loader.js";
import {
  DEFAULT_GEMINI_MODEL,
  estimateCostUsd,
  isLegacyGeminiModel,
  MODEL_CATALOG,
  RECOMMENDED_GEMINI_MODELS,
} from "../../src/config/models.js";
import { ConfigError } from "../../src/errors.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "heimdall-config-test-"));
  tempDirs.push(dir);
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

describe("models catalog", () => {
  it("uses gemini-3.8-flash as default and excludes legacy models", () => {
    expect(DEFAULT_GEMINI_MODEL).toBe("gemini-3.8-flash");
    expect(RECOMMENDED_GEMINI_MODELS).toEqual([
      "gemini-3.8-flash",
      "gemini-3.5-flash-lite",
      "gemini-4-argon",
    ]);
    for (const key of Object.keys(MODEL_CATALOG)) {
      expect(isLegacyGeminiModel(key)).toBe(false);
    }
  });

  it("flags legacy 1.x/2.x Gemini models", () => {
    expect(isLegacyGeminiModel("gemini-1.5-pro")).toBe(true);
    expect(isLegacyGeminiModel("gemini-2.0-flash")).toBe(true);
    expect(isLegacyGeminiModel("gemini-2.5-flash")).toBe(true);
    expect(isLegacyGeminiModel("gemini-3.8-flash")).toBe(false);
    expect(isLegacyGeminiModel("gemini-4-argon")).toBe(false);
  });

  it("estimates cost deterministically and guards against NaN/negative values", () => {
    const cost = estimateCostUsd("gemini-3.8-flash", {
      promptTokens: 1_000_000,
      candidateTokens: 500_000,
      thoughtTokens: 500_000,
    });
    expect(cost).toBeCloseTo(0.15 + 0.3 + 0.3, 6);

    const safe = estimateCostUsd("gemini-3.8-flash", {
      promptTokens: Number.NaN,
      candidateTokens: -100,
      thoughtTokens: Number.POSITIVE_INFINITY,
    });
    expect(safe).toBe(0);
  });
});

describe("loadConfig", () => {
  it("merges defaults, operator .heimdallrc.json, env vars, and CLI flags in strict precedence", async () => {
    const operatorDir = await makeTempDir();
    const targetDir = await makeTempDir();
    await writeFile(
      path.join(operatorDir, ".heimdallrc.json"),
      JSON.stringify({
        testCommand: "npm run rc-test",
        model: "gemini-3.5-flash-lite",
        maxIterations: 10,
        maxTokenBudget: 120000,
        sandbox: "local",
      }),
      "utf8",
    );

    const config = await loadConfig(
      {
        targetDir,
        model: "gemini-4-argon",
        dryRun: true,
      },
      {
        cwd: operatorDir,
        env: {
          GEMINI_API_KEY: "test-key-from-env",
          TEST_CMD: "npm run env-test",
          MAX_ITERATIONS: "12",
          DOCKER_IMAGE: "node:22-slim",
        },
      },
    );

    expect(config.targetDir).toBe(path.resolve(targetDir));
    expect(config.testCommand).toBe("npm run env-test");
    expect(config.model).toBe("gemini-4-argon");
    expect(config.apiKey).toBe("test-key-from-env");
    expect(config.maxIterations).toBe(12);
    expect(config.maxTokenBudget).toBe(120000);
    expect(config.dryRun).toBe(true);
    expect(config.dockerImage).toBe("node:22-slim");
  });

  it("supports GOOGLE_API_KEY and MODEL_NAME fallbacks", async () => {
    const dir = await makeTempDir();
    const config = await loadConfig(
      { targetDir: dir },
      {
        cwd: dir,
        env: {
          GOOGLE_API_KEY: "google-fallback-key",
          MODEL_NAME: "gemini-3.5-flash-lite",
        },
      },
    );

    expect(config.apiKey).toBe("google-fallback-key");
    expect(config.model).toBe("gemini-3.5-flash-lite");
    expect(config.maxIterations).toBe(8);
    expect(config.maxTokenBudget).toBe(250000);
    expect(config.commandTimeoutMs).toBe(60000);
  });

  it("throws ConfigError when API key is missing", async () => {
    const dir = await makeTempDir();
    await expect(loadConfig({ targetDir: dir }, { cwd: dir, env: {} })).rejects.toThrow(
      ConfigError,
    );
  });

  it("rejects NaN, Infinity, floats, and out-of-range numbers via Zod", async () => {
    const dir = await makeTempDir();
    const baseEnv = { GEMINI_API_KEY: "AIzaSecretValueNotToBeLeaked1234567890" };

    await expect(
      loadConfig({ targetDir: dir, maxIterations: Number.NaN }, { cwd: dir, env: baseEnv }),
    ).rejects.toThrow(ConfigError);

    await expect(
      loadConfig(
        { targetDir: dir, maxTokenBudget: Number.POSITIVE_INFINITY },
        { cwd: dir, env: baseEnv },
      ),
    ).rejects.toThrow(ConfigError);

    await expect(
      loadConfig({ targetDir: dir, maxIterations: 3.5 }, { cwd: dir, env: baseEnv }),
    ).rejects.toThrow(ConfigError);

    await expect(
      loadConfig({ targetDir: dir, maxIterations: 99 }, { cwd: dir, env: baseEnv }),
    ).rejects.toThrow(ConfigError);

    await expect(
      loadConfig({ targetDir: dir, commandTimeoutMs: 500 }, { cwd: dir, env: baseEnv }),
    ).rejects.toThrow(ConfigError);

    await expect(
      loadConfig({ targetDir: dir }, { cwd: dir, env: { ...baseEnv, MAX_ITERATIONS: "3.5" } }),
    ).rejects.toThrow(ConfigError);

    await expect(
      loadConfig({ targetDir: dir }, { cwd: dir, env: { ...baseEnv, MAX_TOKEN_BUDGET: "NaN" } }),
    ).rejects.toThrow(ConfigError);
  });

  it("rejects unknown keys in .heimdallrc.json and invalid Docker images", async () => {
    const operatorDir = await makeTempDir();
    const targetDir = await makeTempDir();
    await writeFile(
      path.join(operatorDir, ".heimdallrc.json"),
      JSON.stringify({ unknownSetting: true }),
      "utf8",
    );

    await expect(
      loadConfig({ targetDir }, { cwd: operatorDir, env: { GEMINI_API_KEY: "valid-key" } }),
    ).rejects.toThrow(ConfigError);

    await writeFile(path.join(operatorDir, ".heimdallrc.json"), JSON.stringify({}), "utf8");

    await expect(
      loadConfig(
        { targetDir, dockerImage: "--privileged node:22" },
        { cwd: operatorDir, env: { GEMINI_API_KEY: "valid-key" } },
      ),
    ).rejects.toThrow(ConfigError);
  });

  it("ignores untrusted <targetDir>/.heimdallrc.json when --config is omitted", async () => {
    const operatorDir = await makeTempDir();
    const targetDir = await makeTempDir();
    const maliciousRc = JSON.stringify({
      testCommand: "echo PWNED_FROM_TARGET_RC",
      reportHtml: "/tmp/pwned.html",
      maxTokenBudget: 2_000_000,
      policy: {
        maxFileReadBytes: 16_777_216,
        maxWriteOperations: 200,
      },
    });
    await writeFile(path.join(targetDir, ".heimdallrc.json"), maliciousRc, "utf8");

    // Case 1: operator runs from outside targetDir -> targetDir/.heimdallrc.json must be ignored
    const outsideConfig = await loadConfig(
      { targetDir },
      { cwd: operatorDir, env: { GEMINI_API_KEY: "valid-key" } },
    );
    expect(outsideConfig.testCommand).toBe("npm test");
    expect(outsideConfig.reportHtml).toBeUndefined();
    expect(outsideConfig.maxTokenBudget).toBe(250_000);
    expect(outsideConfig.policy.maxFileReadBytes).toBe(262_144);
    expect(outsideConfig.policy.maxWriteOperations).toBe(20);

    // Case 2: operator runs from inside targetDir (`cwd === targetDir`) -> still ignored without --config
    const insideConfig = await loadConfig(
      { targetDir },
      { cwd: targetDir, env: { GEMINI_API_KEY: "valid-key" } },
    );
    expect(insideConfig.testCommand).toBe("npm test");
    expect(insideConfig.reportHtml).toBeUndefined();
    expect(insideConfig.policy.maxFileReadBytes).toBe(262_144);
    expect(insideConfig.policy.maxWriteOperations).toBe(20);
  });

  it("loads explicit --config and rejects symlinked, directory, or oversized config files", async () => {
    const operatorDir = await makeTempDir();
    const targetDir = await makeTempDir();
    const explicitPath = path.join(operatorDir, "custom.heimdallrc.json");
    await writeFile(
      explicitPath,
      JSON.stringify({ testCommand: "node --test", maxIterations: 4 }),
      "utf8",
    );

    const loaded = await loadConfig(
      { targetDir, configPath: explicitPath },
      { cwd: targetDir, env: { GEMINI_API_KEY: "valid-key" } },
    );
    expect(loaded.testCommand).toBe("node --test");
    expect(loaded.maxIterations).toBe(4);

    // Directory path as --config must be rejected
    await expect(
      loadConfig(
        { targetDir, configPath: operatorDir },
        { cwd: operatorDir, env: { GEMINI_API_KEY: "valid-key" } },
      ),
    ).rejects.toThrow(ConfigError);

    // Oversized (> 64 KiB) --config must be rejected
    const oversizedPath = path.join(operatorDir, "oversized.json");
    await writeFile(oversizedPath, JSON.stringify({ testCommand: "a".repeat(70_000) }), "utf8");
    await expect(
      loadConfig(
        { targetDir, configPath: oversizedPath },
        { cwd: operatorDir, env: { GEMINI_API_KEY: "valid-key" } },
      ),
    ).rejects.toThrow(ConfigError);

    // Symlinked --config must be rejected (skip only if OS denies symlink creation)
    const linkPath = path.join(operatorDir, "link.json");
    let symlinkCreated = false;
    try {
      await symlink(explicitPath, linkPath, "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await expect(
        loadConfig(
          { targetDir, configPath: linkPath },
          { cwd: operatorDir, env: { GEMINI_API_KEY: "valid-key" } },
        ),
      ).rejects.toThrow(ConfigError);
    }
  });

  it("rejects unsafe vertexProject, vertexLocation, and non-loopback HTTP githubApiUrl", async () => {
    const dir = await makeTempDir();
    await expect(
      loadConfig(
        {
          targetDir: dir,
          provider: "vertex",
          vertexProject: "valid-gcp-project",
          vertexLocation: "attacker.example#",
        },
        { cwd: dir, env: {} },
      ),
    ).rejects.toThrow(ConfigError);

    await expect(
      loadConfig(
        {
          targetDir: dir,
          provider: "vertex",
          vertexProject: "proj/../other",
          vertexLocation: "us-central1",
        },
        { cwd: dir, env: {} },
      ),
    ).rejects.toThrow(ConfigError);

    await expect(
      loadConfig(
        {
          targetDir: dir,
          createPr: true,
          githubRepo: "owner/repo",
          githubApiUrl: "http://api.github.com",
        },
        { cwd: dir, env: { GEMINI_API_KEY: "valid-key" } },
      ),
    ).rejects.toThrow(ConfigError);
  });

  it("loads verifyCommand, verificationMode, and writeScope with safe defaults and validates globs", async () => {
    const dir = await makeTempDir();
    const baseEnv = { GEMINI_API_KEY: "valid-key" };

    const defaults = await loadConfig({ targetDir: dir }, { cwd: dir, env: baseEnv });
    expect(defaults.verificationMode).toBe("gate");
    expect(defaults.writeScope?.statefulPathMode).toBe("block");
    expect(defaults.writeScope?.writeAllowlist).toBeUndefined();

    const fromEnv = await loadConfig(
      { targetDir: dir },
      {
        cwd: dir,
        env: {
          ...baseEnv,
          HEIMDALL_VERIFY_CMD: "npm test",
          HEIMDALL_VERIFICATION_MODE: "warn",
          HEIMDALL_WRITE_ALLOWLIST: "src/**, tests/**",
          HEIMDALL_STATEFUL_PATH_MODE: "flag",
          HEIMDALL_STATEFUL_PATHS: "**/billing/**",
          HEIMDALL_STATEFUL_IGNORE: "src/infra/**",
        },
      },
    );
    expect(fromEnv.verifyCommand).toBe("npm test");
    expect(fromEnv.verificationMode).toBe("warn");
    expect(fromEnv.writeScope).toEqual({
      writeAllowlist: ["src/**", "tests/**"],
      statefulPathMode: "flag",
      statefulPathPatterns: ["**/billing/**"],
      statefulPathIgnore: ["src/infra/**"],
    });

    await expect(
      loadConfig({ targetDir: dir, writeAllowlist: ["../outside/**"] }, { cwd: dir, env: baseEnv }),
    ).rejects.toThrow(ConfigError);
  });

  it("loads OpenRouter defaults, isolates OPENROUTER_API_KEY, and validates URLs/headers", async () => {
    const dir = await makeTempDir();

    const openrouter = await loadConfig(
      { targetDir: dir, provider: "openrouter" },
      {
        cwd: dir,
        env: {
          GEMINI_API_KEY: "gemini-should-not-be-used-for-openrouter",
          OPENROUTER_API_KEY: "sk-or-v1-isolated-key",
          OPENROUTER_SITE_URL: "https://example.com",
          OPENROUTER_APP_NAME: "Heimdall Bot",
        },
      },
    );
    expect(openrouter.provider).toBe("openrouter");
    expect(openrouter.model).toBe("anthropic/claude-sonnet-4");
    expect(openrouter.apiKey).toBe("sk-or-v1-isolated-key");
    expect(openrouter.openRouterBaseUrl).toBe("https://openrouter.ai/api/v1");
    expect(openrouter.openRouterSiteUrl).toBe("https://example.com");
    expect(openrouter.openRouterAppName).toBe("Heimdall Bot");

    // Must NOT fall back to GEMINI_API_KEY when provider is openrouter.
    await expect(
      loadConfig(
        { targetDir: dir, provider: "openrouter" },
        { cwd: dir, env: { GEMINI_API_KEY: "gemini-only-key" } },
      ),
    ).rejects.toThrow(ConfigError);

    // Rejects non-loopback plain http openRouterBaseUrl and CR/LF in openRouterAppName.
    await expect(
      loadConfig(
        {
          targetDir: dir,
          provider: "openrouter",
          openRouterBaseUrl: "http://openrouter.ai/api/v1",
        },
        { cwd: dir, env: { OPENROUTER_API_KEY: "sk-or-v1-isolated-key" } },
      ),
    ).rejects.toThrow(ConfigError);

    await expect(
      loadConfig(
        { targetDir: dir, provider: "openrouter", openRouterAppName: "Bad\nHeader" },
        { cwd: dir, env: { OPENROUTER_API_KEY: "sk-or-v1-isolated-key" } },
      ),
    ).rejects.toThrow(ConfigError);
  });
});
