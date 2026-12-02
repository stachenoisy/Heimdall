import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ConfigError, SandboxExecutionError } from "../errors.js";
import type { ExecutionResult } from "../types.js";
import {
  BoundedStreamCapture,
  buildIsolatedEnv,
  type CommandRunner,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_MAX_CAPTURE_BYTES,
  getSafePassEnvNames,
  type RunOptions,
  resolveTimeoutMs,
} from "./runner.js";

export interface DockerProcessRunnerOptions {
  readonly rootDir: string;
  readonly image: string;
  readonly defaultTimeoutMs?: number;
  readonly maxCaptureBytes?: number;
  readonly passEnv?: readonly string[];
}

const DOCKER_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;

function validateDockerImage(image: string): string {
  if (typeof image !== "string" || !DOCKER_IMAGE_RE.test(image)) {
    throw new ConfigError(
      `Invalid Docker image "${String(image)}". Image must match ${DOCKER_IMAGE_RE.source}.`,
    );
  }
  return image;
}

async function forceRemoveContainer(
  containerName: string,
  env: Record<string, string>,
): Promise<void> {
  await new Promise<void>((resolve) => {
    const remover = spawn("docker", ["rm", "-f", containerName], {
      env,
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    const timer = setTimeout(resolve, 3000);
    remover.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    remover.once("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export class DockerProcessRunner implements CommandRunner {
  public readonly mode = "docker" as const;
  private readonly rootDir: string;
  private readonly image: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxCaptureBytes: number;
  private readonly passEnv: readonly string[];

  constructor(options: DockerProcessRunnerOptions) {
    this.rootDir = options.rootDir;
    this.image = validateDockerImage(options.image);
    this.defaultTimeoutMs = resolveTimeoutMs(options.defaultTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS);
    this.maxCaptureBytes = options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
    this.passEnv = options.passEnv ?? [];
  }

  public static async isAvailable(): Promise<boolean> {
    const env = buildIsolatedEnv();
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const child = spawn("docker", ["info", "--format", "{{.ServerVersion}}"], {
        env,
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore cleanup failure.
          }
          resolve(false);
        }
      }, 3000);

      child.once("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(false);
        }
      });

      child.once("close", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(code === 0);
        }
      });
    });
  }

  public buildDockerArgs(containerName: string, command: string): string[] {
    const envArgs: string[] = [];
    for (const key of getSafePassEnvNames(this.passEnv)) {
      if (process.env[key] !== undefined) {
        envArgs.push("-e", key);
      }
    }

    return [
      "run",
      "--rm",
      "--name",
      containerName,
      "--network=none",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=128",
      "--memory=512m",
      "--cpus=1",
      "-v",
      `${this.rootDir}:/workspace`,
      "-w",
      "/workspace",
      ...envArgs,
      this.image,
      "sh",
      "-lc",
      command,
    ];
  }

  public async run(command: string, options?: RunOptions): Promise<ExecutionResult> {
    if (typeof command !== "string" || command.trim().length === 0) {
      throw new SandboxExecutionError("Command must be a non-empty string.");
    }

    const timeoutMs = resolveTimeoutMs(options?.timeoutMs, this.defaultTimeoutMs);
    const signal = options?.signal;

    if (signal?.aborted) {
      return {
        success: false,
        exitCode: 130,
        stdout: "",
        stderr: "Execution aborted before start.",
        durationMs: 0,
        timedOut: false,
        truncated: false,
      };
    }

    const containerName = `heimdall-${process.pid}-${randomUUID().slice(0, 8)}`;
    const dockerArgs = this.buildDockerArgs(containerName, command);
    const dockerEnv = buildIsolatedEnv(this.passEnv);
    const startTime = Date.now();
    const stdoutCapture = new BoundedStreamCapture(this.maxCaptureBytes);
    const stderrCapture = new BoundedStreamCapture(this.maxCaptureBytes);

    return new Promise<ExecutionResult>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let stopping = false;

      const child = spawn("docker", dockerArgs, {
        env: dockerEnv,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = (): void => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (forceCloseTimer) {
          clearTimeout(forceCloseTimer);
          forceCloseTimer = null;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const finish = (exitCode: number | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();

        const durationMs = Math.max(0, Date.now() - startTime);
        const resolvedExitCode = timedOut ? 124 : aborted ? 130 : (exitCode ?? 1);

        resolve({
          success: !timedOut && !aborted && resolvedExitCode === 0,
          exitCode: resolvedExitCode,
          stdout: stdoutCapture.toString(),
          stderr: stderrCapture.toString(),
          durationMs,
          timedOut,
          truncated: stdoutCapture.truncated || stderrCapture.truncated,
        });
      };

      const stopContainer = (): void => {
        if (stopping) {
          return;
        }
        stopping = true;
        void forceRemoveContainer(containerName, dockerEnv).finally(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
          forceCloseTimer = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(null);
          }, 500);
        });
      };

      const onAbort = (): void => {
        if (settled || timedOut || aborted) {
          return;
        }
        aborted = true;
        stopContainer();
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      timeoutTimer = setTimeout(() => {
        if (settled || timedOut || aborted) {
          return;
        }
        timedOut = true;
        stopContainer();
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdoutCapture.push(chunk);
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrCapture.push(chunk);
      });

      child.once("error", (err) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(
          new SandboxExecutionError(`Failed to execute docker command: ${err.message}`, {
            cause: err,
          }),
        );
      });

      child.once("close", (code) => {
        finish(code);
      });
    });
  }
}
