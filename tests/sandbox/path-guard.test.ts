import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathBoundaryError, SecurityViolationError } from "../../src/errors.js";
import { PathGuard } from "../../src/sandbox/path-guard.js";
import {
  assertPathAllowed,
  createSecurityPolicy,
  DEFAULT_SECURITY_POLICY,
} from "../../src/security/policy.js";

async function tryCreateSymlink(
  target: string,
  linkPath: string,
  type: "file" | "dir" | "junction",
): Promise<boolean> {
  try {
    await symlink(target, linkPath, type);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "EPERM" || code === "EACCES") {
      return false;
    }
    throw err;
  }
}

describe("SecurityPolicy & PathGuard", () => {
  let rootDir: string;
  let outsideDir: string;
  let guard: PathGuard;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "heimdall-pg-"));
    outsideDir = await mkdtemp(path.join(tmpdir(), "heimdall-outside-"));
    await mkdir(path.join(rootDir, "src"), { recursive: true });
    await writeFile(path.join(rootDir, "src", "index.ts"), "export const ok = true;\n");
    await writeFile(path.join(outsideDir, "secret.txt"), "outside-secret\n");
    guard = await PathGuard.create(rootDir, DEFAULT_SECURITY_POLICY);
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("blocks denied path segments and sensitive file patterns case-insensitively", () => {
    const denied = [
      ".git/config",
      ".GIT/HEAD",
      "node_modules/pkg/index.js",
      ".hg/store",
      ".svn/entries",
      ".env",
      ".ENV",
      ".env.local",
      ".env.production",
      "certs/server.pem",
      "certs/private.KEY",
      "keystore.p12",
      "cert.pfx",
      "trust.jks",
      "id_rsa",
      "ssh/id_rsa.pub",
      "id_ed25519",
      ".npmrc",
      ".netrc",
      ".pypirc",
      "credentials.json",
      "CREDENTIALS",
    ];

    for (const p of denied) {
      expect(() => assertPathAllowed(p, DEFAULT_SECURITY_POLICY)).toThrow(SecurityViolationError);
    }

    const allowed = [".env.example", ".env.sample", ".env.template", "src/index.ts", "README.md"];
    for (const p of allowed) {
      expect(() => assertPathAllowed(p, DEFAULT_SECURITY_POLICY)).not.toThrow();
    }

    const custom = createSecurityPolicy({ maxWriteOperations: 5 });
    expect(custom.maxWriteOperations).toBe(5);
    expect(custom.maxFileReadBytes).toBe(262_144);
  });

  it("rejects traversal, null bytes, ADS, trailing dots/spaces, absolute/UNC, and Windows reserved names", async () => {
    const badPaths = [
      "",
      "   ",
      "src\0/index.ts",
      "../outside.txt",
      "src/../../outside.txt",
      "/etc/passwd",
      "\\windows\\system32",
      "\\\\server\\share\\file.txt",
      "C:\\temp\\file.txt",
      "src/index.ts:stream",
      "file.txt.",
      "file.txt ",
      ".env.",
      "CON",
      "con.txt",
      "PRN",
      "AUX.log",
      "NUL",
      "nul.json",
      "COM1",
      "com9.ts",
      "LPT1",
      "lpt9.js",
    ];

    for (const p of badPaths) {
      await expect(guard.resolveForRead(p)).rejects.toThrow(PathBoundaryError);
      await expect(guard.resolveForWrite(p)).rejects.toThrow(PathBoundaryError);
    }

    await expect(guard.resolveForWrite(".")).rejects.toThrow(PathBoundaryError);
    const rootRead = await guard.resolveForRead(".");
    expect(rootRead.relativePath).toBe(".");
  });

  it("rejects hardlinks on write", async () => {
    const original = path.join(rootDir, "src", "index.ts");
    const hardlink = path.join(rootDir, "src", "hardlink.ts");
    await link(original, hardlink);

    await expect(guard.resolveForWrite("src/hardlink.ts")).rejects.toThrow(PathBoundaryError);
    await expect(guard.resolveForWrite("src/index.ts")).rejects.toThrow(PathBoundaryError);
    // Reading hardlinked regular files within root remains allowed.
    const resolved = await guard.resolveForRead("src/hardlink.ts");
    expect(resolved.relativePath).toBe("src/hardlink.ts");
  });

  it("rejects symlinks on write and outside/sensitive symlinks on read", async () => {
    const outsideLink = path.join(rootDir, "escape.txt");
    const createdOutside = await tryCreateSymlink(
      path.join(outsideDir, "secret.txt"),
      outsideLink,
      "file",
    );
    if (createdOutside) {
      await expect(guard.resolveForRead("escape.txt")).rejects.toThrow(PathBoundaryError);
      await expect(guard.resolveForWrite("escape.txt")).rejects.toThrow(PathBoundaryError);
    }

    const inRootLink = path.join(rootDir, "alias.ts");
    const createdInRoot = await tryCreateSymlink(
      path.join(rootDir, "src", "index.ts"),
      inRootLink,
      "file",
    );
    if (createdInRoot) {
      const resolvedRead = await guard.resolveForRead("alias.ts");
      expect(resolvedRead.relativePath).toBe("alias.ts");
      await expect(guard.resolveForWrite("alias.ts")).rejects.toThrow(PathBoundaryError);
    }

    await writeFile(path.join(rootDir, ".env"), "SECRET=1234\n");
    const envAlias = path.join(rootDir, "innocent.txt");
    const createdEnvAlias = await tryCreateSymlink(path.join(rootDir, ".env"), envAlias, "file");
    if (createdEnvAlias) {
      await expect(guard.resolveForRead("innocent.txt")).rejects.toThrow(SecurityViolationError);
    }

    // Directory junction fallback works without elevated privileges on Windows.
    const dirJunction = path.join(rootDir, "outside-dir");
    const createdJunction = await tryCreateSymlink(
      outsideDir,
      dirJunction,
      process.platform === "win32" ? "junction" : "dir",
    );
    if (createdJunction) {
      await expect(guard.resolveForRead("outside-dir/secret.txt")).rejects.toThrow(
        PathBoundaryError,
      );
      await expect(guard.resolveForWrite("outside-dir/new.txt")).rejects.toThrow(PathBoundaryError);
    }
  });
});
