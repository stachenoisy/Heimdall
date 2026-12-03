import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError, ProviderError, SandboxExecutionError } from "../../src/errors.js";
import { SecretRedactor } from "../../src/security/redactor.js";
import type { RepairReport } from "../../src/types.js";
import { buildSanitizedGitEnv, type GitExecFileFn, GitRepository } from "../../src/vcs/git.js";
import { GitHubPrClient, openRepairPullRequest } from "../../src/vcs/github-pr.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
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

function makeReport(targetDir: string, overrides: Partial<RepairReport> = {}): RepairReport {
  return {
    schemaVersion: "1.0",
    runId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    startedAt: "2026-12-02T10:00:00.000Z",
    finishedAt: "2026-12-02T10:00:05.000Z",
    durationMs: 5000,
    targetDir,
    testCommand: "npm test",
    model: "gemini-3.8-flash",
    sandboxMode: "local",
    dryRun: false,
    outcome: "resolved",
    rolledBack: false,
    rolledBackFiles: [],
    initialFailure: {
      success: false,
      exitCode: 1,
      stdout: "",
      stderr: "AssertionError: expected 3 to equal 4",
      durationMs: 250,
      timedOut: false,
      truncated: false,
    },
    finalVerification: {
      success: true,
      exitCode: 0,
      stdout: "1 passed",
      stderr: "",
      durationMs: 200,
      timedOut: false,
      truncated: false,
    },
    cycles: [
      {
        cycle: 1,
        startedAt: "2026-12-02T10:00:01.000Z",
        durationMs: 2000,
        reasoning: "Fix off-by-one addition in src/math.ts",
        toolCalls: [],
        usage: {
          promptTokens: 100,
          candidateTokens: 40,
          thoughtTokens: 0,
          totalTokens: 140,
          estimatedCostUsd: 0.000039,
        },
      },
    ],
    patches: [
      {
        path: "src/math.ts",
        action: "modified",
        unifiedDiff:
          "--- a/src/math.ts\n+++ b/src/math.ts\n@@ -1 +1 @@\n-return a;\n+return a + b;",
        additions: 1,
        deletions: 1,
      },
    ],
    totals: {
      promptTokens: 100,
      candidateTokens: 40,
      thoughtTokens: 0,
      totalTokens: 140,
      estimatedCostUsd: 0.000039,
    },
    securityEvents: [],
    ...overrides,
  };
}

describe("GitRepository", () => {
  it("strips API keys and tokens from sanitized git environment", () => {
    const env = buildSanitizedGitEnv({
      PATH: "/usr/bin",
      Path: "C:\\Windows\\System32",
      HOME: "/home/dev",
      USERPROFILE: "C:\\Users\\dev",
      SYSTEMROOT: "C:\\Windows",
      TMP: "/tmp",
      TEMP: "/tmp",
      GIT_AUTHOR_NAME: "Heimdall Bot",
      GEMINI_API_KEY: "AIzaSecretShouldBeStripped123456789012345",
      GOOGLE_API_KEY: "AIzaSecretShouldBeStripped123456789012346",
      GITHUB_TOKEN: "ghp_1234567890abcdefghij1234567890",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      GIT_ASKPASS: "/evil/askpass.sh",
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.Path).toBe("C:\\Windows\\System32");
    expect(env.HOME).toBe("/home/dev");
    expect(env.GIT_AUTHOR_NAME).toBe("Heimdall Bot");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GOOGLE_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.GIT_ASKPASS).toBeUndefined();
  });

  it("rejects unsafe branch names, remote names, and empty/null paths", async () => {
    const execMock = vi.fn<GitExecFileFn>();
    const git = new GitRepository("/tmp/repo", { execFileImpl: execMock });

    await expect(git.createBranch("-bad")).rejects.toThrow(ConfigError);
    await expect(git.createBranch("feat/../main")).rejects.toThrow(ConfigError);
    await expect(git.createBranch("branch with spaces")).rejects.toThrow(ConfigError);
    await expect(git.createBranch("refs/heads/main.lock")).rejects.toThrow(ConfigError);

    await expect(git.push("--upload-pack=evil", "main")).rejects.toThrow(ConfigError);
    await expect(git.push("origin/bad", "main")).rejects.toThrow(ConfigError);

    await expect(git.stageFiles(["file\0.ts"])).rejects.toThrow(ConfigError);
    await expect(git.commit("   ")).rejects.toThrow(ConfigError);
    expect(execMock).not.toHaveBeenCalled();
  });

  it("invokes git with shell: false, sanitized env, and '--' before staged paths", async () => {
    const calls: Array<{ args: readonly string[]; shell: boolean; env: Record<string, string> }> =
      [];
    const execMock = vi.fn<GitExecFileFn>(async (_file, args, options) => {
      calls.push({ args, shell: options.shell, env: options.env });
      if (args[0] === "rev-parse" && args[1] === "HEAD") {
        return { stdout: "deadbeef1234\n", stderr: "" };
      }
      return { stdout: "main\n", stderr: "" };
    });

    const git = new GitRepository("/tmp/repo", {
      env: { PATH: "/usr/bin", GEMINI_API_KEY: "AIzaSecret123456789012345678901234567890" },
      execFileImpl: execMock,
    });

    await git.createBranch("heimdall/fix-1234");
    await git.stageFiles(["-weird-name.ts", "src/math.ts"]);
    const sha = await git.commit("fix(heimdall): patch math");
    await git.push("origin", "heimdall/fix-1234");

    expect(sha).toBe("deadbeef1234");
    expect(calls[0]?.args).toEqual(["checkout", "-b", "heimdall/fix-1234"]);
    expect(calls[1]?.args).toEqual(["add", "--", "-weird-name.ts", "src/math.ts"]);
    expect(calls[2]?.args).toEqual(["commit", "-m", "fix(heimdall): patch math"]);
    expect(calls[4]?.args).toEqual(["push", "origin", "heimdall/fix-1234"]);
    for (const call of calls) {
      expect(call.shell).toBe(false);
      expect(call.env.GEMINI_API_KEY).toBeUndefined();
    }
  });

  it("redacts secrets from git command errors", async () => {
    const redactor = new SecretRedactor(["ghp_secretTokenValue12345678901234"]);
    const execMock = vi.fn<GitExecFileFn>(async () => {
      throw new Error("fatal: auth failed for ghp_secretTokenValue12345678901234");
    });

    const git = new GitRepository("/tmp/repo", { redactor, execFileImpl: execMock });
    await expect(git.getCurrentBranch()).rejects.toThrow(SandboxExecutionError);

    try {
      await git.getCurrentBranch();
    } catch (err) {
      expect((err as Error).message).not.toContain("ghp_secretTokenValue12345678901234");
    }
  });

  it("works end-to-end against a real temporary git repository and bare remote", async () => {
    const nonRepo = await makeTempDir("heimdall-non-git-");
    const nonGit = new GitRepository(nonRepo);
    expect(await nonGit.isGitRepo()).toBe(false);

    const remoteDir = await makeTempDir("heimdall-bare-remote-");
    const workDir = await makeTempDir("heimdall-work-repo-");

    await execFileAsync("git", ["init", "--bare", remoteDir]);
    await execFileAsync("git", ["init", "-b", "main"], { cwd: workDir });
    await execFileAsync("git", ["config", "user.name", "Heimdall Test"], { cwd: workDir });
    await execFileAsync("git", ["config", "user.email", "heimdall@example.com"], { cwd: workDir });
    await execFileAsync("git", ["remote", "add", "origin", remoteDir], { cwd: workDir });

    await writeFile(path.join(workDir, "math.js"), "export const add = (a, b) => a - b;\n", "utf8");
    await execFileAsync("git", ["add", "--", "math.js"], { cwd: workDir });
    await execFileAsync("git", ["commit", "-m", "initial"], { cwd: workDir });
    await execFileAsync("git", ["push", "origin", "main"], { cwd: workDir });

    const git = new GitRepository(workDir);
    expect(await git.isGitRepo()).toBe(true);
    expect(await git.getCurrentBranch()).toBe("main");

    await git.createBranch("heimdall/fix-abc123");
    expect(await git.getCurrentBranch()).toBe("heimdall/fix-abc123");

    await writeFile(path.join(workDir, "math.js"), "export const add = (a, b) => a + b;\n", "utf8");
    await git.stageFiles(["math.js"]);
    const commitSha = await git.commit("fix(heimdall): repair addition");
    expect(commitSha).toMatch(/^[0-9a-f]{40}$/);

    await git.push("origin", "heimdall/fix-abc123");
    const { stdout: remoteRefs } = await execFileAsync("git", ["branch"], { cwd: remoteDir });
    expect(remoteRefs).toContain("heimdall/fix-abc123");
  });
});

describe("GitHubPrClient & openRepairPullRequest", () => {
  it("validates token, apiBaseUrl scheme, and repository slug", async () => {
    expect(() => new GitHubPrClient({ token: "   " })).toThrow(ConfigError);
    expect(
      () =>
        new GitHubPrClient({
          token: "ghp_12345678901234567890",
          apiBaseUrl: "http://api.github.com",
        }),
    ).toThrow(ConfigError);
    expect(
      () =>
        new GitHubPrClient({
          token: "ghp_12345678901234567890",
          apiBaseUrl: "https://user:pass@api.github.com",
        }),
    ).toThrow(ConfigError);

    const loopbackClient = new GitHubPrClient({
      token: "ghp_12345678901234567890",
      apiBaseUrl: "http://127.0.0.1:8080/",
      fetchImpl: vi.fn<typeof fetch>(),
    });

    await expect(
      loopbackClient.createPullRequest({
        repo: "invalid-slug",
        title: "fix",
        head: "heimdall/fix-1",
        base: "main",
        body: "body",
        draft: true,
      }),
    ).rejects.toThrow(ConfigError);
  });

  it("sends required GitHub REST headers and redacts token on errors", async () => {
    const token = "ghp_superSecretGitHubToken123456789012";
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(`Validation failed for token ${token}`, { status: 422 });
    });

    const client = new GitHubPrClient({ token, fetchImpl: fetchMock });

    await expect(
      client.createPullRequest({
        repo: "acme/heimdall-demo",
        title: "fix(heimdall): repair test",
        head: "heimdall/fix-1",
        base: "main",
        body: "report",
        draft: false,
      }),
    ).rejects.toThrow(ProviderError);

    try {
      await client.createPullRequest({
        repo: "acme/heimdall-demo",
        title: "fix(heimdall): repair test",
        head: "heimdall/fix-1",
        base: "main",
        body: "report",
        draft: false,
      });
    } catch (err) {
      expect((err as Error).message).not.toContain(token);
      expect((err as Error).message).toContain("[REDACTED:TOKEN]");
    }

    const callInit = fetchMock.mock.calls[0]?.[1];
    const headers = callInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${token}`);
    expect(headers.Accept).toBe("application/vnd.github+json");
    expect(headers["X-GitHub-Api-Version"]).toBe("2022-11-28");
  });

  it("refuses to open PR when report was rolled back or has no patches", async () => {
    const dir = await makeTempDir("heimdall-pr-guard-");
    await expect(
      openRepairPullRequest({
        targetDir: dir,
        report: makeReport(dir, { rolledBack: true }),
        repo: "acme/demo",
        baseBranch: "main",
        draft: true,
        token: "ghp_1234567890123456789012",
      }),
    ).rejects.toThrow(ConfigError);

    await expect(
      openRepairPullRequest({
        targetDir: dir,
        report: makeReport(dir, { patches: [] }),
        repo: "acme/demo",
        baseBranch: "main",
        draft: true,
        token: "ghp_1234567890123456789012",
      }),
    ).rejects.toThrow(ConfigError);

    await expect(
      openRepairPullRequest({
        targetDir: dir,
        report: makeReport(dir, { outcome: "escalated", rolledBack: false }),
        repo: "acme/demo",
        baseBranch: "main",
        draft: true,
        token: "ghp_1234567890123456789012",
      }),
    ).rejects.toThrow(ConfigError);
  });

  it("creates branch, stages patched files, commits, pushes, and truncates PR body <= 60,000 chars", async () => {
    const dir = await makeTempDir("heimdall-pr-flow-");
    const gitCalls: Array<readonly string[]> = [];
    const execMock = vi.fn<GitExecFileFn>(async (_file, args) => {
      gitCalls.push(args);
      if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
        return { stdout: "true\n", stderr: "" };
      }
      if (args[0] === "rev-parse" && args[1] === "HEAD") {
        return { stdout: "abc123def456\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const hugeDiff = "a".repeat(70_000);
    const report = makeReport(dir, {
      patches: [
        {
          path: "src/math.ts",
          action: "modified",
          unifiedDiff: hugeDiff,
          additions: 1,
          deletions: 1,
        },
      ],
    });

    let capturedPrPayload: Record<string, unknown> = {};
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.github.com/repos/acme/demo/pulls");
      capturedPrPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          html_url: "https://github.com/acme/demo/pull/42",
          number: 42,
          draft: true,
          head: { ref: "heimdall/fix-a1b2c3d4" },
          base: { ref: "main" },
        }),
        { status: 201 },
      );
    });

    const result = await openRepairPullRequest({
      targetDir: dir,
      report,
      repo: "acme/demo",
      baseBranch: "main",
      draft: true,
      token: "ghp_1234567890123456789012",
      fetchImpl: fetchMock,
      git: new GitRepository(dir, { execFileImpl: execMock }),
    });

    expect(result).toEqual({
      url: "https://github.com/acme/demo/pull/42",
      number: 42,
      branch: "heimdall/fix-a1b2c3d4",
      baseBranch: "main",
      draft: true,
    });

    expect(gitCalls).toEqual([
      ["rev-parse", "--is-inside-work-tree"],
      ["checkout", "-b", "heimdall/fix-a1b2c3d4"],
      ["add", "--", "src/math.ts"],
      ["commit", "-m", "fix(heimdall): Fix off-by-one addition in src/math.ts"],
      ["rev-parse", "HEAD"],
      ["push", "origin", "heimdall/fix-a1b2c3d4"],
    ]);

    expect(capturedPrPayload.head).toBe("heimdall/fix-a1b2c3d4");
    expect(capturedPrPayload.base).toBe("main");
    expect(capturedPrPayload.draft).toBe(true);
    expect(typeof capturedPrPayload.body).toBe("string");
    expect((capturedPrPayload.body as string).length).toBeLessThanOrEqual(60_000);
    expect(capturedPrPayload.body as string).toContain("Report truncated");
  });
});
