import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { PathBoundaryError } from "../errors.js";
import { assertPathAllowed } from "../security/policy.js";
import type { SecurityPolicy } from "../types.js";

export interface ResolvedPath {
  readonly absolutePath: string;
  readonly relativePath: string;
}

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = path.relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function toPosixRelative(realRoot: string, target: string): string {
  const rel = path.relative(realRoot, target);
  if (rel === "") {
    return ".";
  }
  return rel.split(path.sep).join("/");
}

function validateAndSplitPath(inputPath: string): string[] {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    throw new PathBoundaryError(String(inputPath), "Path must be a non-empty string.");
  }

  if (inputPath.includes("\0")) {
    throw new PathBoundaryError(inputPath, "Path must not contain null bytes.");
  }

  if (inputPath.includes(":")) {
    throw new PathBoundaryError(
      inputPath,
      "Drive letters and NTFS alternate data streams (:) are not allowed.",
    );
  }

  if (
    /^[/\\]/.test(inputPath) ||
    path.isAbsolute(inputPath) ||
    path.win32.isAbsolute(inputPath) ||
    path.posix.isAbsolute(inputPath)
  ) {
    throw new PathBoundaryError(inputPath, "Absolute and UNC paths are not allowed.");
  }

  const rawSegments = inputPath.split(/[/\\]+/);
  const segments: string[] = [];

  for (const raw of rawSegments) {
    if (raw === "" || raw === ".") {
      continue;
    }

    if (raw === "..") {
      throw new PathBoundaryError(inputPath, "Parent directory traversal (..) is not allowed.");
    }

    // Windows strips trailing dots/spaces on NTFS, which can bypass extension/pattern checks.
    if (raw.endsWith(".") || raw.endsWith(" ")) {
      throw new PathBoundaryError(
        inputPath,
        `Path segment "${raw}" must not end with a dot or space.`,
      );
    }

    const baseName = raw.split(".")[0]?.trim() ?? "";
    if (WINDOWS_RESERVED_NAME_RE.test(baseName)) {
      throw new PathBoundaryError(
        inputPath,
        `Windows reserved device name "${raw}" is not allowed.`,
      );
    }

    segments.push(raw);
  }

  return segments;
}

export class PathGuard {
  private readonly realRoot: string;
  private readonly policy: SecurityPolicy;

  private constructor(realRoot: string, policy: SecurityPolicy) {
    this.realRoot = realRoot;
    this.policy = policy;
  }

  public static async create(targetDir: string, policy: SecurityPolicy): Promise<PathGuard> {
    if (typeof targetDir !== "string" || targetDir.trim().length === 0) {
      throw new PathBoundaryError(String(targetDir), "Target directory must be non-empty.");
    }

    let realRoot: string;
    try {
      realRoot = await realpath(path.resolve(targetDir));
      const rootStats = await lstat(realRoot);
      if (!rootStats.isDirectory()) {
        throw new PathBoundaryError(targetDir, "Target root path is not a directory.");
      }
    } catch (err) {
      if (err instanceof PathBoundaryError) {
        throw err;
      }
      throw new PathBoundaryError(
        targetDir,
        `Target directory cannot be resolved: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    return new PathGuard(realRoot, policy);
  }

  public getRoot(): string {
    return this.realRoot;
  }

  public async resolveForRead(inputPath: string): Promise<ResolvedPath> {
    const segments = validateAndSplitPath(inputPath);
    if (segments.length === 0) {
      return {
        absolutePath: this.realRoot,
        relativePath: ".",
      };
    }

    const relativePath = segments.join("/");
    assertPathAllowed(relativePath, this.policy);

    let current = this.realRoot;
    let resolvedLeafPath = path.join(this.realRoot, ...segments);

    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i];
      if (!segment) {
        continue;
      }
      current = path.join(current, segment);

      let stats: Awaited<ReturnType<typeof lstat>>;
      try {
        stats = await lstat(current);
      } catch (err) {
        if (isErrnoCode(err, "ENOENT")) {
          break;
        }
        throw new PathBoundaryError(
          inputPath,
          `Cannot inspect path "${inputPath}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }

      if (stats.isSymbolicLink()) {
        let linkTarget: string;
        try {
          linkTarget = await realpath(current);
        } catch (err) {
          throw new PathBoundaryError(
            inputPath,
            `Symlink "${relativePath}" cannot be resolved or is cyclic.`,
            { cause: err },
          );
        }

        if (!isInsideRoot(this.realRoot, linkTarget)) {
          throw new PathBoundaryError(
            inputPath,
            `Symlink "${relativePath}" resolves outside the workspace root.`,
          );
        }

        const resolvedRel = toPosixRelative(this.realRoot, linkTarget);
        assertPathAllowed(resolvedRel, this.policy);

        // Continue remaining segments relative to the verified canonical symlink target.
        current = linkTarget;
        if (i === segments.length - 1) {
          resolvedLeafPath = linkTarget;
        } else {
          resolvedLeafPath = path.join(linkTarget, ...segments.slice(i + 1));
        }
      } else if (i === segments.length - 1) {
        resolvedLeafPath = current;
      }
    }

    if (!isInsideRoot(this.realRoot, resolvedLeafPath)) {
      throw new PathBoundaryError(
        inputPath,
        `Resolved path "${relativePath}" escapes the workspace root.`,
      );
    }

    return {
      absolutePath: resolvedLeafPath,
      relativePath,
    };
  }

  public async resolveForWrite(inputPath: string): Promise<ResolvedPath> {
    const segments = validateAndSplitPath(inputPath);
    if (segments.length === 0) {
      throw new PathBoundaryError(inputPath, "Cannot write directly to the workspace root.");
    }

    const relativePath = segments.join("/");
    assertPathAllowed(relativePath, this.policy);

    let current = this.realRoot;
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i];
      if (!segment) {
        continue;
      }
      current = path.join(current, segment);

      let stats: Awaited<ReturnType<typeof lstat>>;
      try {
        stats = await lstat(current);
      } catch (err) {
        if (isErrnoCode(err, "ENOENT")) {
          break;
        }
        throw new PathBoundaryError(
          inputPath,
          `Cannot inspect path "${inputPath}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }

      if (stats.isSymbolicLink()) {
        throw new PathBoundaryError(
          inputPath,
          `Writes through symbolic links are forbidden (${relativePath}).`,
        );
      }

      const isLeaf = i === segments.length - 1;
      if (!isLeaf && !stats.isDirectory()) {
        throw new PathBoundaryError(inputPath, `Parent segment "${segment}" is not a directory.`);
      }

      if (isLeaf) {
        if (stats.isDirectory()) {
          throw new PathBoundaryError(
            inputPath,
            `Target "${relativePath}" is a directory, not a file.`,
          );
        }

        if (stats.nlink > 1) {
          throw new PathBoundaryError(
            inputPath,
            `Writes to hardlinked files (nlink=${stats.nlink}) are forbidden (${relativePath}).`,
          );
        }
      }
    }

    const absolutePath = path.join(this.realRoot, ...segments);
    if (!isInsideRoot(this.realRoot, absolutePath)) {
      throw new PathBoundaryError(
        inputPath,
        `Resolved write path "${relativePath}" escapes the workspace root.`,
      );
    }

    return {
      absolutePath,
      relativePath,
    };
  }
}
