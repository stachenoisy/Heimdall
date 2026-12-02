import { type ChildProcess, spawn } from "node:child_process";
import { SandboxExecutionError } from "../errors.js";
import type { ExecutionResult } from "../types.js";
import {
  BoundedStreamCapture,
  buildIsolatedEnv,
  type CommandRunner,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_MAX_CAPTURE_BYTES,
  type RunOptions,
  resolveTimeoutMs,
} from "./runner.js";

export interface LocalProcessRunnerOptions {
  readonly rootDir: string;
  readonly defaultTimeoutMs?: number;
  readonly maxCaptureBytes?: number;
  readonly passEnv?: readonly string[];
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) {
    return;
  }

  if (process.platform === "win32") {
    // taskkill /T /F terminates cmd.exe and any descendant test runner processes.
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      const fallbackTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
        resolve();
      }, 2000);
      killer.once("close", () => {
        clearTimeout(fallbackTimer);
        resolve();
      });
      killer.once("error", () => {
        clearTimeout(fallbackTimer);
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
        resolve();
      });
    });
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}

export class LocalProcessRunner implements CommandRunner {
  public readonly mode = "local" as const;
  private readonly rootDir: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxCaptureBytes: number;
  private readonly passEnv: readonly string[];

  constructor(options: LocalProcessRunnerOptions) {
    this.rootDir = options.rootDir;
    this.defaultTimeoutMs = resolveTimeoutMs(options.defaultTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS);
    this.maxCaptureBytes = options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
    this.passEnv = options.passEnv ?? [];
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

    const env = buildIsolatedEnv(this.passEnv);
    const startTime = Date.now();
    const stdoutCapture = new BoundedStreamCapture(this.maxCaptureBytes);
    const stderrCapture = new BoundedStreamCapture(this.maxCaptureBytes);

    return new Promise<ExecutionResult>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let killInFlight: Promise<void> | null = null;

      const child =
        process.platform === "win32"
          ? spawn(command, {
              cwd: this.rootDir,
              env,
              shell: true,
              windowsHide: true,
              stdio: ["ignore", "pipe", "pipe"],
            })
          : spawn("sh", ["-lc", command], {
              cwd: this.rootDir,
              env,
              detached: true,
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

      const terminateChild = (): void => {
        if (killInFlight) {
          return;
        }
        killInFlight = killProcessTree(child).finally(() => {
          // Guard against inherited grandchild stdio handles holding 'close' open.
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
        terminateChild();
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      timeoutTimer = setTimeout(() => {
        if (settled || timedOut || aborted) {
          return;
        }
        timedOut = true;
        terminateChild();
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
          new SandboxExecutionError(`Failed to execute local command: ${err.message}`, {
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
