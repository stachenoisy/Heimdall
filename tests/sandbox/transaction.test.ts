import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SecurityViolationError } from "../../src/errors.js";
import { PathGuard } from "../../src/sandbox/path-guard.js";
import { WorkspaceTransaction } from "../../src/sandbox/transaction.js";
import { createSecurityPolicy } from "../../src/security/policy.js";

describe("WorkspaceTransaction", () => {
  let rootDir: string;
  let guard: PathGuard;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "heimdall-tx-"));
    await mkdir(path.join(rootDir, "src"), { recursive: true });
    await writeFile(path.join(rootDir, "src", "app.ts"), "const x = 1;\nconst y = 2;\n");
    const policy = createSecurityPolicy({
      maxFileWriteBytes: 128,
      maxWriteOperations: 3,
    });
    guard = await PathGuard.create(rootDir, policy);
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("snapshots original bytes once, generates unified diffs, and rolls back atomically", async () => {
    const policy = createSecurityPolicy({
      maxFileWriteBytes: 256,
      maxWriteOperations: 5,
    });
    const tx = new WorkspaceTransaction(guard, policy);

    const existing = await guard.resolveForWrite("src/app.ts");
    await tx.writeFile(existing, "const x = 10;\nconst y = 2;\n");
    await tx.writeFile(existing, "const x = 42;\nconst y = 2;\n");

    const created = await guard.resolveForWrite("src/nested/new-file.ts");
    await tx.writeFile(created, "export const added = true;\n");

    const noop = await guard.resolveForWrite("src/noop.ts");
    await writeFile(noop.absolutePath, "same\n");
    await tx.writeFile(noop, "same\n");

    expect(tx.getWriteCount()).toBe(4);
    expect(tx.getTouchedFiles()).toEqual(["src/app.ts", "src/nested/new-file.ts", "src/noop.ts"]);

    const patches = await tx.getPatches();
    expect(patches).toHaveLength(2);

    const appPatch = patches.find((p) => p.path === "src/app.ts");
    expect(appPatch?.action).toBe("modified");
    expect(appPatch?.additions).toBe(1);
    expect(appPatch?.deletions).toBe(1);
    expect(appPatch?.unifiedDiff).toContain("-const x = 1;");
    expect(appPatch?.unifiedDiff).toContain("+const x = 42;");

    const newPatch = patches.find((p) => p.path === "src/nested/new-file.ts");
    expect(newPatch?.action).toBe("created");
    expect(newPatch?.additions).toBe(1);
    expect(newPatch?.deletions).toBe(0);

    const reverted = await tx.rollback();
    expect(reverted).toEqual(["src/app.ts", "src/nested/new-file.ts", "src/noop.ts"]);

    expect(await readFile(existing.absolutePath, "utf8")).toBe("const x = 1;\nconst y = 2;\n");
    await expect(readFile(created.absolutePath, "utf8")).rejects.toThrow();
  });

  it("enforces UTF-8 byte cap and maxWriteOperations", async () => {
    const policy = createSecurityPolicy({
      maxFileWriteBytes: 10,
      maxWriteOperations: 2,
    });
    const tx = new WorkspaceTransaction(guard, policy);
    const target = await guard.resolveForWrite("src/app.ts");

    // 4 multi-byte emojis = 16 UTF-8 bytes > 10 byte limit.
    await expect(tx.writeFile(target, "🚀".repeat(4))).rejects.toThrow(SecurityViolationError);

    await tx.writeFile(target, "ok1");
    await tx.writeFile(target, "ok2");
    await expect(tx.writeFile(target, "ok3")).rejects.toThrow(SecurityViolationError);
  });

  it("rejects snapshotting pre-existing files exceeding maxFileReadBytes", async () => {
    const oversizedPath = path.join(rootDir, "src", "huge.ts");
    await writeFile(oversizedPath, "A".repeat(128));

    const policy = createSecurityPolicy({
      maxFileReadBytes: 32,
      maxFileWriteBytes: 256,
      maxWriteOperations: 5,
    });
    const restrictedGuard = await PathGuard.create(rootDir, policy);
    const tx = new WorkspaceTransaction(restrictedGuard, policy);
    const target = await restrictedGuard.resolveForWrite("src/huge.ts");

    await expect(tx.writeFile(target, "small")).rejects.toThrow(SecurityViolationError);
    expect(await readFile(oversizedPath, "utf8")).toBe("A".repeat(128));
  });

  it("deduplicates case-variant writes on case-insensitive filesystems and restores exact original bytes", async () => {
    if (process.platform !== "win32" && process.platform !== "darwin") {
      return;
    }

    const policy = createSecurityPolicy({
      maxFileWriteBytes: 256,
      maxWriteOperations: 5,
    });
    const tx = new WorkspaceTransaction(guard, policy);

    const lower = await guard.resolveForWrite("src/app.ts");
    const upper = await guard.resolveForWrite("src/App.ts");

    await tx.writeFile(lower, "MUTATED_1\n");
    await tx.writeFile(upper, "MUTATED_2\n");

    expect(tx.getTouchedFiles()).toEqual(["src/app.ts"]);
    const patches = await tx.getPatches();
    expect(patches).toHaveLength(1);
    expect(patches[0]?.path).toBe("src/app.ts");

    const reverted = await tx.rollback();
    expect(reverted).toEqual(["src/app.ts"]);
    expect(await readFile(path.join(rootDir, "src", "app.ts"), "utf8")).toBe(
      "const x = 1;\nconst y = 2;\n",
    );

    // Also guard when the first write already uses mismatched casing on disk.
    const tx2 = new WorkspaceTransaction(guard, policy);
    await tx2.writeFile(upper, "MUTATED_FIRST\n");
    await tx2.writeFile(lower, "MUTATED_SECOND\n");
    expect(tx2.getTouchedFiles()).toEqual(["src/app.ts"]);

    const reverted2 = await tx2.rollback();
    expect(reverted2).toEqual(["src/app.ts"]);
    expect(await readFile(path.join(rootDir, "src", "app.ts"), "utf8")).toBe(
      "const x = 1;\nconst y = 2;\n",
    );
  });
});
