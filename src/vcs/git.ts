import { execFile as nodeExecFile } from "node:child_process";
import { ConfigError, SandboxExecutionError } from "../errors.js";
import { SecretRedactor } from "../security/redactor.js";

export const GIT_BRANCH_REGEX = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
export const GIT_REMOTE_REGEX = /^[A-Za-z0-9._-]+$/;

const SAFE_GIT_ENV_EXACT_UPPER = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "TMP",
  "TEMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "GNUPGHOME",
  "SSH_AUTH_SOCK",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_TERMINAL_PROMPT",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_SSL_CAINFO",
]);

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const MAX_GIT_OUTPUT_BYTES = 1_048_576;

export interface GitExecResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type GitExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    shell: false;
    timeout: number;
    maxBuffer: number;
    windowsHide: true;
  },
) => Promise<GitExecResult>;

export interface GitRepositoryOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly redactor?: SecretRedactor;
  readonly execFileImpl?: GitExecFileFn;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    shell: false;
    timeout: number;
    maxBuffer: number;
    windowsHide: true;
  },
): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, [...args], options, (error, stdout, stderr) => {
      if (error) {
        const enriched = error as Error & { stdout?: string; stderr?: string };
        enriched.stdout = stdout;
        enriched.stderr = stderr;
        reject(enriched);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Builds a minimal process environment for child `git` invocations, preserving
 * system path/temp/locale variables and safe `GIT_*` identity variables while
 * stripping API keys and credential tokens.
 */
export function buildSanitizedGitEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const sanitized: Record<string, string> = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) {
      continue;
    }
    // Exact allowlist permits GIT_AUTHOR_* while stripping API keys, tokens, and GIT_ASKPASS.
    if (SAFE_GIT_ENV_EXACT_UPPER.has(key.toUpperCase())) {
      sanitized[key] = value;
    }
  }

  // Prevent git from blocking on interactive credential prompts in headless runs.
  sanitized.GIT_TERMINAL_PROMPT = "0";
  return sanitized;
}

export function validateGitBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".lock") ||
    !GIT_BRANCH_REGEX.test(trimmed)
  ) {
    throw new ConfigError(`Invalid git branch name "${branch}".`);
  }
  return trimmed;
}

export function validateGitRemoteName(remote: string): string {
  const trimmed = remote.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    !GIT_REMOTE_REGEX.test(trimmed)
  ) {
    throw new ConfigError(`Invalid git remote name "${remote}".`);
  }
  return trimmed;
}

function validateStagePath(filePath: string): string {
  if (typeof filePath !== "string" || filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new ConfigError(`Invalid file path for git stage: "${String(filePath)}".`);
  }
  return filePath;
}

/**
 * Hardened wrapper around the `git` CLI using `execFile` with `shell: false`,
 * strict ref/remote validation, `--` path separators, and a sanitized env.
 */
export class GitRepository {
  private readonly cwd: string;
  private readonly env: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly redactor: SecretRedactor;
  private readonly execFileImpl: GitExecFileFn;

  constructor(cwd: string, options: GitRepositoryOptions = {}) {
    if (typeof cwd !== "string" || cwd.trim().length === 0 || cwd.includes("\0")) {
      throw new ConfigError("GitRepository requires a valid non-empty working directory.");
    }
    this.cwd = cwd;
    this.env = buildSanitizedGitEnv(options.env);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    this.redactor = options.redactor ?? new SecretRedactor();
    this.execFileImpl = options.execFileImpl ?? defaultExecFile;
  }

  public async isGitRepo(): Promise<boolean> {
    try {
      const { stdout } = await this.execGit(["rev-parse", "--is-inside-work-tree"]);
      return stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  public async getCurrentBranch(): Promise<string> {
    const { stdout } = await this.execGit(["rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = stdout.trim();
    if (branch.length === 0) {
      throw new SandboxExecutionError("Unable to determine current git branch.");
    }
    return branch;
  }

  public async createBranch(name: string): Promise<void> {
    const safeBranch = validateGitBranchName(name);
    await this.execGit(["checkout", "-b", safeBranch]);
  }

  public async stageFiles(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) {
      return;
    }
    const validatedPaths = paths.map(validateStagePath);
    await this.execGit(["add", "--", ...validatedPaths]);
  }

  public async commit(message: string): Promise<string> {
    if (typeof message !== "string" || message.trim().length === 0 || message.includes("\0")) {
      throw new ConfigError("Git commit message must be a non-empty string without null bytes.");
    }
    await this.execGit(["commit", "-m", message]);
    const { stdout } = await this.execGit(["rev-parse", "HEAD"]);
    return stdout.trim();
  }

  public async push(remote: string, branch: string): Promise<void> {
    const safeRemote = validateGitRemoteName(remote);
    const safeBranch = validateGitBranchName(branch);
    await this.execGit(["push", safeRemote, safeBranch]);
  }

  private async execGit(args: readonly string[]): Promise<GitExecResult> {
    try {
      return await this.execFileImpl("git", args, {
        cwd: this.cwd,
        env: this.env,
        shell: false,
        timeout: this.timeoutMs,
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
        windowsHide: true,
      });
    } catch (error) {
      const errRecord = error as { message?: string; stderr?: string };
      const detail = errRecord.stderr?.trim() || errRecord.message || String(error);
      const safeDetail = this.redactor.redact(detail);
      throw new SandboxExecutionError(`git ${args[0] ?? ""} failed: ${safeDetail}`.trim(), {
        cause: error,
      });
    }
  }
}
