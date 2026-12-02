import {
  writeFile as fsWriteFile,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { createTwoFilesPatch, structuredPatch } from "diff";
import { PathBoundaryError, SecurityViolationError } from "../errors.js";
import type { FilePatch, SecurityPolicy } from "../types.js";
import type { PathGuard, ResolvedPath } from "./path-guard.js";

interface FileSnapshot {
  readonly relativePath: string;
  readonly existed: boolean;
  readonly originalBuffer: Buffer | null;
}

const IS_CASE_INSENSITIVE_OS = process.platform === "win32" || process.platform === "darwin";

function toSnapshotKey(relativePath: string): string {
  return IS_CASE_INSENSITIVE_OS ? relativePath.toLowerCase() : relativePath;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

async function readBoundedSnapshot(absolutePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(absolutePath, "r");
  try {
    const fileStats = await handle.stat();
    if (!fileStats.isFile()) {
      throw new PathBoundaryError(
        absolutePath,
        `Cannot snapshot non-regular file "${absolutePath}".`,
      );
    }
    if (fileStats.size > maxBytes) {
      throw new SecurityViolationError(
        "max_file_read_bytes",
        `Existing file size (${fileStats.size} bytes) exceeds maxFileReadBytes (${maxBytes}).`,
      );
    }

    const capacity = Math.min(fileStats.size + 1, maxBytes + 1);
    const buffer = Buffer.allocUnsafe(capacity);
    let totalRead = 0;
    while (totalRead < capacity) {
      const { bytesRead } = await handle.read(buffer, totalRead, capacity - totalRead, totalRead);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }

    if (totalRead > maxBytes) {
      throw new SecurityViolationError(
        "max_file_read_bytes",
        `Existing file size exceeds maxFileReadBytes (${maxBytes}).`,
      );
    }

    return buffer.subarray(0, totalRead);
  } finally {
    await handle.close();
  }
}

export class WorkspaceTransaction {
  private readonly pathGuard: PathGuard;
  private readonly policy: SecurityPolicy;
  private readonly snapshots = new Map<string, FileSnapshot>();
  private writeCount = 0;

  constructor(pathGuard: PathGuard, policy: SecurityPolicy) {
    this.pathGuard = pathGuard;
    this.policy = policy;
  }

  public async writeFile(resolved: ResolvedPath, content: string): Promise<void> {
    const byteLength = Buffer.byteLength(content, "utf8");
    if (byteLength > this.policy.maxFileWriteBytes) {
      throw new SecurityViolationError(
        "max_file_write_bytes",
        `Write payload (${byteLength} bytes) exceeds maxFileWriteBytes (${this.policy.maxFileWriteBytes}).`,
      );
    }

    if (this.writeCount >= this.policy.maxWriteOperations) {
      throw new SecurityViolationError(
        "max_write_operations",
        `Write operation limit (${this.policy.maxWriteOperations}) exceeded.`,
      );
    }

    // Re-validate immediately before mutation to close TOCTOU windows.
    const verified = await this.pathGuard.resolveForWrite(resolved.relativePath);
    const snapshotKey = toSnapshotKey(verified.relativePath);

    if (!this.snapshots.has(snapshotKey)) {
      await this.captureSnapshot(snapshotKey, verified);
    }

    await mkdir(path.dirname(verified.absolutePath), { recursive: true });
    await fsWriteFile(verified.absolutePath, content, "utf8");
    this.writeCount += 1;
  }

  public async getPatches(): Promise<FilePatch[]> {
    const patches: FilePatch[] = [];
    const sortedSnapshots = [...this.snapshots.values()].sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );

    for (const snapshot of sortedSnapshots) {
      const { relativePath } = snapshot;
      const verified = await this.pathGuard.resolveForRead(relativePath);
      let currentBuffer: Buffer;
      try {
        currentBuffer = await readFile(verified.absolutePath);
      } catch (err) {
        if (isErrnoCode(err, "ENOENT")) {
          continue;
        }
        throw err;
      }

      if (
        snapshot.existed &&
        snapshot.originalBuffer !== null &&
        Buffer.compare(snapshot.originalBuffer, currentBuffer) === 0
      ) {
        continue;
      }

      const originalText =
        snapshot.existed && snapshot.originalBuffer !== null
          ? snapshot.originalBuffer.toString("utf8")
          : "";
      const currentText = currentBuffer.toString("utf8");

      const oldLabel = snapshot.existed ? `a/${relativePath}` : "/dev/null";
      const newLabel = `b/${relativePath}`;
      const unifiedDiff = createTwoFilesPatch(
        oldLabel,
        newLabel,
        originalText,
        currentText,
        undefined,
        undefined,
        { context: 3 },
      );

      const structured = structuredPatch(
        oldLabel,
        newLabel,
        originalText,
        currentText,
        undefined,
        undefined,
        { context: 3 },
      );

      let additions = 0;
      let deletions = 0;
      for (const hunk of structured.hunks) {
        for (const line of hunk.lines) {
          if (line.startsWith("+")) {
            additions += 1;
          } else if (line.startsWith("-")) {
            deletions += 1;
          }
        }
      }

      patches.push({
        path: relativePath,
        action: snapshot.existed ? "modified" : "created",
        unifiedDiff,
        additions,
        deletions,
      });
    }

    return patches;
  }

  public async rollback(): Promise<string[]> {
    const sortedSnapshots = [...this.snapshots.values()].sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );
    const reverted: string[] = [];

    for (const snapshot of sortedSnapshots) {
      const { relativePath } = snapshot;
      const verified = await this.pathGuard.resolveForWrite(relativePath);
      if (snapshot.existed && snapshot.originalBuffer !== null) {
        await mkdir(path.dirname(verified.absolutePath), { recursive: true });
        await fsWriteFile(verified.absolutePath, snapshot.originalBuffer);
      } else {
        await rm(verified.absolutePath, { force: true });
      }
      reverted.push(relativePath);
    }

    this.snapshots.clear();
    return reverted;
  }

  public getWriteCount(): number {
    return this.writeCount;
  }

  public getTouchedFiles(): string[] {
    return [...this.snapshots.values()]
      .map((snapshot) => snapshot.relativePath)
      .sort((a, b) => a.localeCompare(b));
  }

  private async captureSnapshot(snapshotKey: string, verified: ResolvedPath): Promise<void> {
    try {
      const stats = await lstat(verified.absolutePath);
      if (stats.isSymbolicLink()) {
        throw new PathBoundaryError(
          verified.relativePath,
          `Cannot snapshot symbolic link "${verified.relativePath}".`,
        );
      }
      if (!stats.isFile()) {
        throw new PathBoundaryError(
          verified.relativePath,
          `Cannot snapshot non-regular file "${verified.relativePath}".`,
        );
      }
      if (stats.nlink > 1) {
        throw new PathBoundaryError(
          verified.relativePath,
          `Cannot snapshot hardlinked file "${verified.relativePath}".`,
        );
      }
      if (stats.size > this.policy.maxFileReadBytes) {
        throw new SecurityViolationError(
          "max_file_read_bytes",
          `Existing file size (${stats.size} bytes) exceeds maxFileReadBytes (${this.policy.maxFileReadBytes}).`,
        );
      }

      const realTarget = await realpath(verified.absolutePath);
      const canonicalRelative = path
        .relative(this.pathGuard.getRoot(), realTarget)
        .split(path.sep)
        .join("/");

      if (
        canonicalRelative === "" ||
        canonicalRelative.startsWith("..") ||
        path.isAbsolute(canonicalRelative)
      ) {
        throw new PathBoundaryError(
          verified.relativePath,
          `Snapshot target "${verified.relativePath}" resolves outside the workspace root.`,
        );
      }

      const originalBuffer = await readBoundedSnapshot(realTarget, this.policy.maxFileReadBytes);
      this.snapshots.set(snapshotKey, {
        relativePath: canonicalRelative,
        existed: true,
        originalBuffer,
      });
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) {
        this.snapshots.set(snapshotKey, {
          relativePath: verified.relativePath,
          existed: false,
          originalBuffer: null,
        });
        return;
      }
      throw err;
    }
  }
}
