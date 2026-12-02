import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathGuard } from "../../src/sandbox/path-guard.js";
import type { CommandRunner, RunOptions } from "../../src/sandbox/runner.js";
import { WorkspaceTransaction } from "../../src/sandbox/transaction.js";
import { createSecurityPolicy } from "../../src/security/policy.js";
import { SecretRedactor } from "../../src/security/redactor.js";
import { AGENT_TOOLS } from "../../src/tools/definitions.js";
import { ToolExecutor } from "../../src/tools/executor.js";
import type { ExecutionResult } from "../../src/types.js";

class MockRunner implements CommandRunner {
  public readonly mode = "local" as const;
  public calls: Array<{ command: string; options?: RunOptions }> = [];
  public nextResult: ExecutionResult = {
    success: false,
    exitCode: 1,
    stdout: "FAIL with AIzaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    stderr: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
    durationMs: 12,
    timedOut: false,
    truncated: false,
  };

  public async run(command: string, options?: RunOptions): Promise<ExecutionResult> {
    this.calls.push({ command, options });
    return this.nextResult;
  }
}

describe("ToolExecutor & AGENT_TOOLS", () => {
  let rootDir: string;
  let outsideDir: string;
  let executor: ToolExecutor;
  let runner: MockRunner;
  let transaction: WorkspaceTransaction;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "heimdall-tools-"));
    outsideDir = await mkdtemp(path.join(tmpdir(), "heimdall-tools-out-"));
    await mkdir(path.join(rootDir, "src"), { recursive: true });
    await mkdir(path.join(rootDir, ".git"), { recursive: true });
    await mkdir(path.join(rootDir, "node_modules", "pkg"), { recursive: true });

    await writeFile(path.join(rootDir, ".git", "config"), "[core]\n");
    await writeFile(path.join(rootDir, "node_modules", "pkg", "index.js"), "ignored\n");
    await writeFile(path.join(rootDir, ".env"), "GEMINI_API_KEY=AIza123\n");
    await writeFile(path.join(rootDir, ".env.example"), "GEMINI_API_KEY=\n");
    await writeFile(path.join(rootDir, "outside_secret.pem"), "PEM\n");
    await writeFile(
      path.join(rootDir, "src", "index.ts"),
      "export function greet() {\n  return 'hello';\n}\n",
    );
    await writeFile(path.join(rootDir, "src", "binary.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await writeFile(path.join(outsideDir, "secret.txt"), "outside");

    const policy = createSecurityPolicy({
      maxFileReadBytes: 4096,
      maxFileWriteBytes: 4096,
      maxListEntries: 20,
      maxScanEntries: 50,
      maxScanDepth: 4,
      maxSearchFiles: 20,
      maxSearchMatches: 10,
      maxWriteOperations: 5,
    });
    const pathGuard = await PathGuard.create(rootDir, policy);
    transaction = new WorkspaceTransaction(pathGuard, policy);
    runner = new MockRunner();
    const redactor = new SecretRedactor(["custom-extra-secret"]);

    executor = new ToolExecutor({
      pathGuard,
      runner,
      transaction,
      policy,
      redactor,
      testCommand: "npm test",
    });
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("declares all 6 expected AGENT_TOOLS with empty run_tests schema", () => {
    expect(AGENT_TOOLS.map((t) => t.name)).toEqual([
      "list_files",
      "search_files",
      "read_file",
      "edit_file",
      "write_file",
      "run_tests",
    ]);
    const runTestsTool = AGENT_TOOLS.find((t) => t.name === "run_tests");
    expect(runTestsTool?.parameters?.properties).toEqual({});
  });

  it("rejects extra/unknown keys, NaN, Infinity, floats, and run_tests args via Zod .strict()", async () => {
    const r1 = await executor.execute({
      id: "1",
      name: "read_file",
      args: { path: "src/index.ts", extra: true },
    });
    expect(r1.isError).toBe(true);

    const r2 = await executor.execute({
      id: "2",
      name: "read_file",
      args: { path: "src/index.ts", startLine: Number.NaN },
    });
    expect(r2.isError).toBe(true);

    const r3 = await executor.execute({
      id: "3",
      name: "read_file",
      args: { path: "src/index.ts", endLine: Number.POSITIVE_INFINITY },
    });
    expect(r3.isError).toBe(true);

    const r4 = await executor.execute({
      id: "4",
      name: "read_file",
      args: { path: "src/index.ts", startLine: 1.5 },
    });
    expect(r4.isError).toBe(true);

    const r5 = await executor.execute({
      id: "5",
      name: "run_tests",
      args: { command: "rm -rf /" },
    });
    expect(r5.isError).toBe(true);
    expect(runner.calls).toHaveLength(0);
  });

  it("lists and searches files while excluding denied paths, binary files, and outside symlinks", async () => {
    try {
      await symlink(
        path.join(outsideDir, "secret.txt"),
        path.join(rootDir, "outside-link.txt"),
        "file",
      );
    } catch {
      // Ignore unprivileged symlink restriction if running non-elevated on Windows.
    }

    const listRes = await executor.execute({
      id: "l1",
      name: "list_files",
      args: {},
    });
    expect(listRes.isError).toBe(false);
    expect(listRes.output).toContain("src/index.ts");
    expect(listRes.output).toContain(".env.example");
    expect(listRes.output).not.toContain(".git");
    expect(listRes.output).not.toContain("node_modules");
    expect(listRes.output).not.toContain(".env\n");
    expect(listRes.output).not.toContain("outside_secret.pem");
    expect(listRes.output).not.toContain("outside-link.txt");

    const searchRes = await executor.execute({
      id: "s1",
      name: "search_files",
      args: { query: "greet" },
    });
    expect(searchRes.isError).toBe(false);
    expect(searchRes.output).toContain("src/index.ts:1: export function greet()");
  });

  it("reads files with line numbers, pagination, 400-line cap, binary guard, size cap, and redaction", async () => {
    const longContent = Array.from({ length: 450 }, (_, i) => `line ${i + 1}`).join("\n");
    await writeFile(path.join(rootDir, "src", "long.ts"), longContent);
    await writeFile(path.join(rootDir, "src", "secrets.txt"), "key=custom-extra-secret\n");

    const fullRead = await executor.execute({
      id: "r1",
      name: "read_file",
      args: { path: "src/long.ts" },
    });
    expect(fullRead.isError).toBe(false);
    expect(fullRead.output).toContain("1 | line 1");
    expect(fullRead.output).toContain("400 | line 400");
    expect(fullRead.output).not.toContain("401 | line 401");
    expect(fullRead.output).toContain("Truncated");

    const pageRead = await executor.execute({
      id: "r2",
      name: "read_file",
      args: { path: "src/long.ts", startLine: 401, endLine: 450 },
    });
    expect(pageRead.output).toContain("401 | line 401");
    expect(pageRead.output).toContain("450 | line 450");

    const secretRead = await executor.execute({
      id: "r3",
      name: "read_file",
      args: { path: "src/secrets.txt" },
    });
    expect(secretRead.output).not.toContain("custom-extra-secret");

    const binRead = await executor.execute({
      id: "r4",
      name: "read_file",
      args: { path: "src/binary.dat" },
    });
    expect(binRead.isError).toBe(true);

    await writeFile(path.join(rootDir, "src", "huge.txt"), "x".repeat(5000));
    const hugeRead = await executor.execute({
      id: "r5",
      name: "read_file",
      args: { path: "src/huge.txt" },
    });
    expect(hugeRead.isError).toBe(true);
    expect(hugeRead.securityRule).toBe("max_file_read_bytes");

    const envRead = await executor.execute({
      id: "r6",
      name: "read_file",
      args: { path: ".env" },
    });
    expect(envRead.isError).toBe(true);
    expect(envRead.securityRule).toBe("denied_file_pattern");

    const travRead = await executor.execute({
      id: "r7",
      name: "read_file",
      args: { path: "../secret.txt" },
    });
    expect(travRead.isError).toBe(true);
    expect(travRead.securityRule).toBe("path_boundary_denied");
  });

  it("edits files with exact unique-match semantics and literal replacement", async () => {
    await writeFile(path.join(rootDir, "src", "dup.ts"), "dup\ndup\n");

    const dupRes = await executor.execute({
      id: "e1",
      name: "edit_file",
      args: { path: "src/dup.ts", search: "dup", replace: "one" },
    });
    expect(dupRes.isError).toBe(true);

    const missRes = await executor.execute({
      id: "e2",
      name: "edit_file",
      args: { path: "src/index.ts", search: "missing_text", replace: "x" },
    });
    expect(missRes.isError).toBe(true);

    const okRes = await executor.execute({
      id: "e3",
      name: "edit_file",
      args: {
        path: "src/index.ts",
        search: "return 'hello';",
        replace: "return '$& $1 world';",
      },
    });
    expect(okRes.isError).toBe(false);
    expect(okRes.mutatedPath).toBe("src/index.ts");

    const content = await readFile(path.join(rootDir, "src", "index.ts"), "utf8");
    expect(content).toContain("return '$& $1 world';");
  });

  it("writes files via transaction and runs tests via configured testCommand with redaction", async () => {
    const writeRes = await executor.execute({
      id: "w1",
      name: "write_file",
      args: { path: "src/new.ts", content: "export const v = 1;\n" },
    });
    expect(writeRes.isError).toBe(false);
    expect(writeRes.mutatedPath).toBe("src/new.ts");
    expect(transaction.getWriteCount()).toBe(1);

    const testRes = await executor.execute({
      id: "t1",
      name: "run_tests",
      args: {},
    });
    expect(testRes.isError).toBe(false);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.command).toBe("npm test");
    expect(testRes.output).toContain("Exit code: 1");
    expect(testRes.output).not.toContain("AIzaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect(testRes.output).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
  });
});
