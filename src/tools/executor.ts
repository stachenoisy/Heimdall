import { open, readdir, stat } from "node:fs/promises";
import { z } from "zod";
import { PathBoundaryError, SecurityViolationError } from "../errors.js";
import type { PathGuard } from "../sandbox/path-guard.js";
import type { CommandRunner } from "../sandbox/runner.js";
import type { WorkspaceTransaction } from "../sandbox/transaction.js";
import { assertPathAllowed } from "../security/policy.js";
import type { SecretRedactor } from "../security/redactor.js";
import { StatefulPathBlockedError, WriteScopeGuard } from "../security/write-scope.js";
import type { SecurityPolicy, ToolCall, ToolExecutionResult } from "../types.js";

const MAX_READ_LINES_PER_CALL = 400;

const listFilesSchema = z
  .object({
    path: z.string().min(1).optional(),
    maxDepth: z.number().int().min(1).optional(),
  })
  .strict();

const searchFilesSchema = z
  .object({
    query: z.string().min(1),
    path: z.string().min(1).optional(),
  })
  .strict();

const readFileSchema = z
  .object({
    path: z.string().min(1),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
  })
  .strict();

const editFileSchema = z
  .object({
    path: z.string().min(1),
    search: z.string().min(1),
    replace: z.string(),
  })
  .strict();

const writeFileSchema = z
  .object({
    path: z.string().min(1),
    content: z.string(),
  })
  .strict();

const runTestsSchema = z.object({}).strict();

export interface ToolExecutorOptions {
  readonly pathGuard: PathGuard;
  readonly runner: CommandRunner;
  readonly transaction: WorkspaceTransaction;
  readonly policy: SecurityPolicy;
  readonly redactor: SecretRedactor;
  readonly testCommand: string;
  readonly commandTimeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Write allowlist and stateful-path gate. Defaults to built-in patterns in `block` mode. */
  readonly writeScope?: WriteScopeGuard;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

async function readBoundedFile(absolutePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(absolutePath, "r");
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      throw new PathBoundaryError(absolutePath, "Target path is not a regular file.");
    }
    if (fileStat.size > maxBytes) {
      throw new SecurityViolationError(
        "max_file_read_bytes",
        `File size (${fileStat.size} bytes) exceeds maxFileReadBytes (${maxBytes}).`,
      );
    }

    // Read up to maxBytes + 1 to detect concurrent file growth during read.
    const capacity = Math.min(fileStat.size + 1, maxBytes + 1);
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
        `File size exceeds maxFileReadBytes (${maxBytes}).`,
      );
    }

    return buffer.subarray(0, totalRead);
  } finally {
    await handle.close();
  }
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues.map((issue) => `${issue.path.join(".") || "args"}: ${issue.message}`).join("; ");
}

export class ToolExecutor {
  private readonly options: ToolExecutorOptions;
  private readonly writeScope: WriteScopeGuard;

  constructor(options: ToolExecutorOptions) {
    this.options = options;
    this.writeScope = options.writeScope ?? new WriteScopeGuard();
  }

  public getWriteScope(): WriteScopeGuard {
    return this.writeScope;
  }

  public async execute(call: ToolCall): Promise<ToolExecutionResult> {
    try {
      switch (call.name) {
        case "list_files":
          return await this.executeListFiles(call);
        case "search_files":
          return await this.executeSearchFiles(call);
        case "read_file":
          return await this.executeReadFile(call);
        case "edit_file":
          return await this.executeEditFile(call);
        case "write_file":
          return await this.executeWriteFile(call);
        case "run_tests":
          return await this.executeRunTests(call);
        default:
          return this.fail(call, `Unknown tool "${call.name}".`);
      }
    } catch (err) {
      if (err instanceof StatefulPathBlockedError) {
        return {
          callId: call.id,
          name: call.name,
          output: this.options.redactor.redact(err.toPublicMessage()),
          isError: true,
          securityRule: err.rule,
          statefulPath: { path: err.path, pattern: err.pattern },
        };
      }
      if (err instanceof SecurityViolationError) {
        return {
          callId: call.id,
          name: call.name,
          output: this.options.redactor.redact(err.toPublicMessage()),
          isError: true,
          securityRule: err.rule,
        };
      }
      if (err instanceof PathBoundaryError) {
        return {
          callId: call.id,
          name: call.name,
          output: this.options.redactor.redact(err.toPublicMessage()),
          isError: true,
          securityRule: "path_boundary_denied",
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return this.fail(call, message);
    }
  }

  private ok(
    call: ToolCall,
    output: string,
    mutatedPath?: string,
    statefulPattern?: string,
  ): ToolExecutionResult {
    return {
      callId: call.id,
      name: call.name,
      output: this.options.redactor.redact(output),
      isError: false,
      ...(mutatedPath !== undefined ? { mutatedPath } : {}),
      ...(mutatedPath !== undefined && statefulPattern !== undefined
        ? { statefulPath: { path: mutatedPath, pattern: statefulPattern } }
        : {}),
    };
  }

  private statefulNotice(classification: { kind: string; pattern?: string }): string {
    return classification.kind === "flagged"
      ? ` WARNING: this path matches stateful pattern "${classification.pattern}" and is flagged as an out-of-repo state risk for human review.`
      : "";
  }

  private fail(call: ToolCall, message: string): ToolExecutionResult {
    return {
      callId: call.id,
      name: call.name,
      output: this.options.redactor.redact(message),
      isError: true,
    };
  }

  private async executeListFiles(call: ToolCall): Promise<ToolExecutionResult> {
    const parsed = listFilesSchema.safeParse(call.args);
    if (!parsed.success) {
      return this.fail(call, `Invalid arguments: ${formatZodIssues(parsed.error.issues)}`);
    }

    const { policy, pathGuard } = this.options;
    const requestedPath = parsed.data.path ?? ".";
    const resolvedRoot = await pathGuard.resolveForRead(requestedPath);
    const rootStats = await stat(resolvedRoot.absolutePath);
    if (!rootStats.isDirectory()) {
      return this.fail(call, `Path "${resolvedRoot.relativePath}" is not a directory.`);
    }

    const maxDepth = Math.min(parsed.data.maxDepth ?? policy.maxScanDepth, policy.maxScanDepth);

    const entries: string[] = [];
    let scannedCount = 0;
    let truncated = false;

    const queue: Array<{ absDir: string; relDir: string; depth: number }> = [
      {
        absDir: resolvedRoot.absolutePath,
        relDir: resolvedRoot.relativePath,
        depth: 1,
      },
    ];

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) {
        break;
      }

      const dirents = await readdir(current.absDir, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        if (scannedCount >= policy.maxScanEntries) {
          truncated = true;
          break;
        }
        scannedCount += 1;

        const relPath = current.relDir === "." ? dirent.name : `${current.relDir}/${dirent.name}`;

        const verified = await this.tryResolveSafeRead(relPath);
        if (!verified) {
          continue;
        }

        let itemStats: Awaited<ReturnType<typeof stat>>;
        try {
          itemStats = await stat(verified.absolutePath);
        } catch {
          continue;
        }

        if (itemStats.isDirectory()) {
          if (entries.length < policy.maxListEntries) {
            entries.push(`${relPath}/`);
          } else {
            truncated = true;
          }
          if (current.depth < maxDepth) {
            queue.push({
              absDir: verified.absolutePath,
              relDir: relPath,
              depth: current.depth + 1,
            });
          }
        } else if (itemStats.isFile()) {
          if (entries.length < policy.maxListEntries) {
            entries.push(relPath);
          } else {
            truncated = true;
          }
        }
      }

      if (truncated && entries.length >= policy.maxListEntries) {
        break;
      }
      if (scannedCount >= policy.maxScanEntries) {
        truncated = true;
        break;
      }
    }

    if (entries.length === 0) {
      return this.ok(call, "(empty directory)");
    }

    const lines = [...entries];
    if (truncated) {
      lines.push(
        `[Truncated: returned ${entries.length} entries (scanned ${scannedCount} entries, maxListEntries=${policy.maxListEntries}, maxScanEntries=${policy.maxScanEntries}, maxScanDepth=${maxDepth}).]`,
      );
    }
    return this.ok(call, lines.join("\n"));
  }

  private async executeSearchFiles(call: ToolCall): Promise<ToolExecutionResult> {
    const parsed = searchFilesSchema.safeParse(call.args);
    if (!parsed.success) {
      return this.fail(call, `Invalid arguments: ${formatZodIssues(parsed.error.issues)}`);
    }

    const { policy, pathGuard } = this.options;
    const query = parsed.data.query;
    const requestedPath = parsed.data.path ?? ".";
    const resolvedRoot = await pathGuard.resolveForRead(requestedPath);
    const rootStats = await stat(resolvedRoot.absolutePath);

    const matches: string[] = [];
    let scannedEntries = 0;
    let searchedFiles = 0;
    let truncated = false;

    const searchSingleFile = async (absPath: string, relPath: string): Promise<void> => {
      if (searchedFiles >= policy.maxSearchFiles || matches.length >= policy.maxSearchMatches) {
        truncated = true;
        return;
      }
      searchedFiles += 1;

      let fileStats: Awaited<ReturnType<typeof stat>>;
      try {
        fileStats = await stat(absPath);
      } catch {
        return;
      }
      if (!fileStats.isFile() || fileStats.size > policy.maxFileReadBytes) {
        return;
      }

      let buffer: Buffer;
      try {
        buffer = await readBoundedFile(absPath, policy.maxFileReadBytes);
      } catch {
        return;
      }

      if (isBinaryBuffer(buffer)) {
        return;
      }

      const lines = buffer.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (line === undefined || !line.includes(query)) {
          continue;
        }
        matches.push(`${relPath}:${i + 1}: ${line}`);
        if (matches.length >= policy.maxSearchMatches) {
          truncated = true;
          return;
        }
      }
    };

    if (rootStats.isFile()) {
      await searchSingleFile(resolvedRoot.absolutePath, resolvedRoot.relativePath);
    } else if (rootStats.isDirectory()) {
      const queue: Array<{ absDir: string; relDir: string; depth: number }> = [
        {
          absDir: resolvedRoot.absolutePath,
          relDir: resolvedRoot.relativePath,
          depth: 1,
        },
      ];

      while (queue.length > 0 && !truncated) {
        const current = queue.shift();
        if (!current) {
          break;
        }

        const dirents = await readdir(current.absDir, { withFileTypes: true });
        dirents.sort((a, b) => a.name.localeCompare(b.name));

        for (const dirent of dirents) {
          if (
            scannedEntries >= policy.maxScanEntries ||
            searchedFiles >= policy.maxSearchFiles ||
            matches.length >= policy.maxSearchMatches
          ) {
            truncated = true;
            break;
          }
          scannedEntries += 1;

          const relPath = current.relDir === "." ? dirent.name : `${current.relDir}/${dirent.name}`;
          const verified = await this.tryResolveSafeRead(relPath);
          if (!verified) {
            continue;
          }

          let itemStats: Awaited<ReturnType<typeof stat>>;
          try {
            itemStats = await stat(verified.absolutePath);
          } catch {
            continue;
          }

          if (itemStats.isDirectory()) {
            if (current.depth < policy.maxScanDepth) {
              queue.push({
                absDir: verified.absolutePath,
                relDir: relPath,
                depth: current.depth + 1,
              });
            }
          } else if (itemStats.isFile()) {
            await searchSingleFile(verified.absolutePath, relPath);
          }
        }
      }
    } else {
      return this.fail(
        call,
        `Path "${resolvedRoot.relativePath}" is neither a file nor a directory.`,
      );
    }

    if (matches.length === 0) {
      return this.ok(call, `No matches found for "${query}".`);
    }

    if (truncated) {
      matches.push(
        `[Truncated: matched ${matches.length} lines across ${searchedFiles} files (limits: maxSearchMatches=${policy.maxSearchMatches}, maxSearchFiles=${policy.maxSearchFiles}, maxScanEntries=${policy.maxScanEntries}).]`,
      );
    }

    return this.ok(call, matches.join("\n"));
  }

  private async executeReadFile(call: ToolCall): Promise<ToolExecutionResult> {
    const parsed = readFileSchema.safeParse(call.args);
    if (!parsed.success) {
      return this.fail(call, `Invalid arguments: ${formatZodIssues(parsed.error.issues)}`);
    }

    const { startLine, endLine } = parsed.data;
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      return this.fail(
        call,
        `Invalid line range: endLine (${endLine}) must be >= startLine (${startLine}).`,
      );
    }

    const resolved = await this.options.pathGuard.resolveForRead(parsed.data.path);
    const buffer = await readBoundedFile(
      resolved.absolutePath,
      this.options.policy.maxFileReadBytes,
    );

    if (isBinaryBuffer(buffer)) {
      return this.fail(
        call,
        `Binary file "${resolved.relativePath}" cannot be displayed as UTF-8 text.`,
      );
    }

    const allLines = buffer.toString("utf8").split(/\r?\n/);
    const totalLines = allLines.length;
    const effectiveStart = startLine ?? 1;
    if (effectiveStart > totalLines) {
      return this.fail(
        call,
        `startLine (${effectiveStart}) exceeds file length (${totalLines} lines).`,
      );
    }
    const requestedEnd = Math.min(endLine ?? totalLines, totalLines);
    const effectiveEnd = Math.min(requestedEnd, effectiveStart + MAX_READ_LINES_PER_CALL - 1);

    const outputLines: string[] = [];
    for (let lineNo = effectiveStart; lineNo <= effectiveEnd; lineNo += 1) {
      const text = allLines[lineNo - 1] ?? "";
      outputLines.push(`${lineNo} | ${text}`);
    }

    if (effectiveEnd < requestedEnd) {
      outputLines.push(
        `[Truncated: showing lines ${effectiveStart}-${effectiveEnd} of ${totalLines} (cap ${MAX_READ_LINES_PER_CALL} lines per read_file call).]`,
      );
    }

    return this.ok(call, outputLines.join("\n"));
  }

  private async executeEditFile(call: ToolCall): Promise<ToolExecutionResult> {
    const parsed = editFileSchema.safeParse(call.args);
    if (!parsed.success) {
      return this.fail(call, `Invalid arguments: ${formatZodIssues(parsed.error.issues)}`);
    }

    const resolved = await this.options.pathGuard.resolveForWrite(parsed.data.path);
    const classification = this.writeScope.assertWritable(resolved.relativePath);
    const buffer = await readBoundedFile(
      resolved.absolutePath,
      this.options.policy.maxFileReadBytes,
    );

    if (isBinaryBuffer(buffer)) {
      return this.fail(call, `Binary file "${resolved.relativePath}" cannot be edited as text.`);
    }

    const content = buffer.toString("utf8");
    const search = parsed.data.search;
    const firstIndex = content.indexOf(search);

    if (firstIndex === -1) {
      return this.fail(
        call,
        `Search text not found in "${resolved.relativePath}". Read the file again and provide an exact match.`,
      );
    }

    const secondIndex = content.indexOf(search, firstIndex + 1);
    if (secondIndex !== -1) {
      return this.fail(
        call,
        `Search text matched multiple locations in "${resolved.relativePath}". Include more surrounding context so the match is unique.`,
      );
    }

    // Slice concatenation avoids String.prototype.replace special patterns ($&, $1).
    const updated =
      content.slice(0, firstIndex) +
      parsed.data.replace +
      content.slice(firstIndex + search.length);

    await this.options.transaction.writeFile(resolved, updated);
    return this.ok(
      call,
      `Edited "${resolved.relativePath}" successfully.${this.statefulNotice(classification)}`,
      resolved.relativePath,
      classification.kind === "flagged" ? classification.pattern : undefined,
    );
  }

  private async executeWriteFile(call: ToolCall): Promise<ToolExecutionResult> {
    const parsed = writeFileSchema.safeParse(call.args);
    if (!parsed.success) {
      return this.fail(call, `Invalid arguments: ${formatZodIssues(parsed.error.issues)}`);
    }

    const resolved = await this.options.pathGuard.resolveForWrite(parsed.data.path);
    const classification = this.writeScope.assertWritable(resolved.relativePath);
    await this.options.transaction.writeFile(resolved, parsed.data.content);

    return this.ok(
      call,
      `Wrote "${resolved.relativePath}" (${Buffer.byteLength(parsed.data.content, "utf8")} bytes).${this.statefulNotice(classification)}`,
      resolved.relativePath,
      classification.kind === "flagged" ? classification.pattern : undefined,
    );
  }

  private async executeRunTests(call: ToolCall): Promise<ToolExecutionResult> {
    const parsed = runTestsSchema.safeParse(call.args);
    if (!parsed.success) {
      return this.fail(
        call,
        `run_tests does not accept arguments: ${formatZodIssues(parsed.error.issues)}`,
      );
    }

    const result = await this.options.runner.run(this.options.testCommand, {
      timeoutMs: this.options.commandTimeoutMs,
      signal: this.options.signal,
    });

    const sections = [
      `Exit code: ${result.exitCode}`,
      `Success: ${String(result.success)}`,
      `Timed out: ${String(result.timedOut)}`,
      `Truncated: ${String(result.truncated)}`,
      `Duration: ${result.durationMs}ms`,
    ];

    if (result.stdout.length > 0) {
      sections.push(`STDOUT:\n${result.stdout}`);
    }
    if (result.stderr.length > 0) {
      sections.push(`STDERR:\n${result.stderr}`);
    }

    return this.ok(call, sections.join("\n"));
  }

  private async tryResolveSafeRead(
    relativePath: string,
  ): Promise<{ absolutePath: string; relativePath: string } | null> {
    try {
      assertPathAllowed(relativePath, this.options.policy);
      return await this.options.pathGuard.resolveForRead(relativePath);
    } catch (err) {
      if (err instanceof SecurityViolationError || err instanceof PathBoundaryError) {
        return null;
      }
      throw err;
    }
  }
}
