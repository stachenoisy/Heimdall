import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalProcessRunner } from "../../src/sandbox/process-runner.js";

describe("LocalProcessRunner", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "heimdall-proc-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("isolates child environment and strips secret env vars even when listed in passEnv", async () => {
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    const prevSafe = process.env.HEIMDALL_SAFE_TEST_VAR;

    process.env.GEMINI_API_KEY = "AIzaTestSecretKeyShouldNotLeak1234567890";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-super-secret";
    process.env.HEIMDALL_SAFE_TEST_VAR = "safe-value";

    try {
      const runner = new LocalProcessRunner({
        rootDir,
        passEnv: ["GEMINI_API_KEY", "AWS_SECRET_ACCESS_KEY", "HEIMDALL_SAFE_TEST_VAR"],
      });

      const cmd = `node -e "console.log(JSON.stringify({ gemini: process.env.GEMINI_API_KEY ?? null, aws: process.env.AWS_SECRET_ACCESS_KEY ?? null, safe: process.env.HEIMDALL_SAFE_TEST_VAR ?? null }))"`;
      const result = await runner.run(cmd);

      expect(result.success).toBe(true);
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        gemini: string | null;
        aws: string | null;
        safe: string | null;
      };
      expect(parsed.gemini).toBeNull();
      expect(parsed.aws).toBeNull();
      expect(parsed.safe).toBe("safe-value");
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
      if (prevSafe === undefined) delete process.env.HEIMDALL_SAFE_TEST_VAR;
      else process.env.HEIMDALL_SAFE_TEST_VAR = prevSafe;
    }
  });

  it("truncates stdout and stderr strictly at maxCaptureBytes", async () => {
    const runner = new LocalProcessRunner({
      rootDir,
      maxCaptureBytes: 64,
    });

    const cmd = `node -e "process.stdout.write('A'.repeat(500)); process.stderr.write('B'.repeat(500));"`;
    const result = await runner.run(cmd);

    expect(result.success).toBe(true);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(result.stderr, "utf8")).toBeLessThanOrEqual(64);
  });

  it("enforces timeout with process-tree kill including spawned grandchildren", async () => {
    const markerFile = path.join(rootDir, "grandchild.txt");
    const runnerScript = path.join(rootDir, "spawn-tree.cjs");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      runnerScript,
      [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        `const grandchildCode = "setTimeout(() => fs.writeFileSync(" + ${JSON.stringify(JSON.stringify(markerFile))} + ", 'alive'), 1200)";`,
        "spawn(process.execPath, ['-e', grandchildCode], { stdio: 'inherit' });",
        "setTimeout(() => {}, 5000);",
      ].join("\n"),
    );

    const runner = new LocalProcessRunner({
      rootDir,
      defaultTimeoutMs: 250,
    });

    const result = await runner.run("node spawn-tree.cjs");
    expect(result.success).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);

    // Wait past grandchild's original sleep window to verify it was reaped.
    await new Promise((r) => setTimeout(r, 1400));
    await expect(readFile(markerFile, "utf8")).rejects.toThrow();
  }, 10_000);

  it("supports AbortSignal cancellation", async () => {
    const controller = new AbortController();
    const runner = new LocalProcessRunner({ rootDir });

    setTimeout(() => controller.abort(), 150);
    const result = await runner.run(`node -e "setTimeout(() => {}, 5000)"`, {
      signal: controller.signal,
    });

    expect(result.success).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(130);
  });
});
