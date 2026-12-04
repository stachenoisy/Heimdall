import { ConfigError } from "../errors.js";
import type { ExecutionResult } from "../types.js";

export interface RunOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface CommandRunner {
  readonly mode: "local" | "docker";
  run(command: string, options?: RunOptions): Promise<ExecutionResult>;
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_CAPTURE_BYTES = 1_048_576;

const SAFE_BASE_ENV_UPPER = new Set<string>([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TMP",
  "TEMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "NODE_ENV",
  "FORCE_COLOR",
  "NO_COLOR",
  "CI",
]);

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const BLOCKED_EXACT_ENV_UPPER = new Set<string>([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
]);

const BLOCKED_ENV_PATTERNS: readonly RegExp[] = [
  /^AWS_/i,
  /(?:SECRET|PASSWORD|PASSWD|TOKEN|KEY|CREDENTIAL|AUTH)/i,
];

export function isBlockedSecretEnvName(name: string): boolean {
  if (BLOCKED_EXACT_ENV_UPPER.has(name.toUpperCase())) {
    return true;
  }
  return BLOCKED_ENV_PATTERNS.some((pattern) => pattern.test(name));
}

export function getSafePassEnvNames(passEnv?: readonly string[]): string[] {
  if (!passEnv || passEnv.length === 0) {
    return [];
  }

  const allowed: string[] = [];
  const seen = new Set<string>();

  for (const name of passEnv) {
    if (!ENV_NAME_RE.test(name) || isBlockedSecretEnvName(name)) {
      continue;
    }
    if (!seen.has(name)) {
      seen.add(name);
      allowed.push(name);
    }
  }

  return allowed;
}

export function buildIsolatedEnv(
  passEnv?: readonly string[],
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) {
      continue;
    }
    if (SAFE_BASE_ENV_UPPER.has(key.toUpperCase()) && !isBlockedSecretEnvName(key)) {
      env[key] = value;
    }
  }

  for (const name of getSafePassEnvNames(passEnv)) {
    const value = sourceEnv[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }

  return env;
}

export class BoundedStreamCapture {
  private readonly maxBytes: number;
  private readonly chunks: Buffer[] = [];
  private capturedBytes = 0;
  public truncated = false;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(0, maxBytes);
  }

  public push(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (buf.length === 0) {
      return;
    }

    const remaining = this.maxBytes - this.capturedBytes;
    if (remaining <= 0) {
      this.truncated = true;
      return;
    }

    if (buf.length > remaining) {
      this.chunks.push(buf.subarray(0, remaining));
      this.capturedBytes += remaining;
      this.truncated = true;
      return;
    }

    this.chunks.push(buf);
    this.capturedBytes += buf.length;
  }

  public toString(): string {
    if (this.chunks.length === 0) {
      return "";
    }
    return Buffer.concat(this.chunks, this.capturedBytes).toString("utf8");
  }
}

export function resolveTimeoutMs(overrideMs: number | undefined, defaultMs: number): number {
  const value = overrideMs ?? defaultMs;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new ConfigError(`Command timeout must be a positive integer (got ${String(value)}).`);
  }
  return value;
}
