import { type ChildProcess, spawn } from "node:child_process";
import { z } from "zod";
import { buildIsolatedEnv } from "../sandbox/runner.js";
import type { ObserverTargetConfig } from "./config.js";
import type { EnqueueOutcome, RepairJobQueue } from "./queue.js";

const MAX_DOCKER_EVENT_LINE_BYTES = 32_768;

const DockerEventSchema = z
  .object({
    Type: z.string().optional(),
    Action: z.string().optional(),
    status: z.string().optional(),
    id: z.string().optional(),
    Actor: z
      .object({
        ID: z.string().optional(),
        Attributes: z.record(z.string(), z.string()).optional(),
      })
      .optional(),
  })
  .passthrough();

export interface DockerEventObserverOptions {
  readonly targets: Readonly<Record<string, ObserverTargetConfig>>;
  readonly queue: RepairJobQueue;
  readonly onError?: (err: Error) => void;
}

export class DockerEventObserver {
  private readonly targets: Readonly<Record<string, ObserverTargetConfig>>;
  private readonly queue: RepairJobQueue;
  private readonly onError?: (err: Error) => void;
  private child: ChildProcess | null = null;
  private stopped = false;

  constructor(options: DockerEventObserverOptions) {
    this.targets = options.targets;
    this.queue = options.queue;
    this.onError = options.onError;
  }

  public start(): void {
    if (this.child) {
      return;
    }
    this.stopped = false;

    const child = spawn(
      "docker",
      [
        "events",
        "--filter",
        "type=container",
        "--filter",
        "event=die",
        "--filter",
        "event=oom",
        "--format",
        "{{json .}}",
      ],
      {
        env: buildIsolatedEnv(),
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    this.child = child;

    const lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let discardingOversized = false;

    const flushLine = (): void => {
      if (discardingOversized) {
        lineChunks.length = 0;
        lineBytes = 0;
        discardingOversized = false;
        this.reportError(
          new Error(`Docker event line exceeded ${MAX_DOCKER_EVENT_LINE_BYTES} byte limit.`),
        );
        return;
      }
      if (lineBytes === 0) {
        lineChunks.length = 0;
        return;
      }

      const line = Buffer.concat(lineChunks, lineBytes).toString("utf8").replace(/\r$/, "");
      lineChunks.length = 0;
      lineBytes = 0;
      this.handleEventLine(line);
    };

    const appendSlice = (slice: Buffer): void => {
      if (slice.length === 0 || discardingOversized) {
        return;
      }
      if (lineBytes + slice.length > MAX_DOCKER_EVENT_LINE_BYTES) {
        lineChunks.length = 0;
        lineBytes = 0;
        discardingOversized = true;
        return;
      }
      lineChunks.push(slice);
      lineBytes += slice.length;
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      let start = 0;
      while (start < buf.length) {
        const nlIndex = buf.indexOf(0x0a, start);
        if (nlIndex === -1) {
          appendSlice(buf.subarray(start));
          break;
        }
        appendSlice(buf.subarray(start, nlIndex));
        flushLine();
        start = nlIndex + 1;
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = (typeof chunk === "string" ? chunk : chunk.toString("utf8")).trim();
      if (text.length > 0 && !this.stopped) {
        this.reportError(new Error(`Docker events stderr: ${text.slice(0, 500)}`));
      }
    });

    child.once("error", (err) => {
      if (!this.stopped) {
        this.reportError(err);
      }
    });

    child.once("close", () => {
      flushLine();
      if (this.child === child) {
        this.child = null;
      }
    });
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    const child = this.child;
    if (!child) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      }, 2000);

      child.once("close", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });

      try {
        child.kill("SIGTERM");
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      }
    });

    this.child = null;
  }

  public handleEventLine(line: string): EnqueueOutcome | null {
    if (Buffer.byteLength(line, "utf8") > MAX_DOCKER_EVENT_LINE_BYTES) {
      this.reportError(
        new Error(`Docker event line exceeded ${MAX_DOCKER_EVENT_LINE_BYTES} byte limit.`),
      );
      return null;
    }

    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return null;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch (error) {
      this.reportError(
        error instanceof Error ? error : new Error("Malformed JSON in Docker event stream."),
      );
      return null;
    }

    const parsedEvent = DockerEventSchema.safeParse(parsedJson);
    if (!parsedEvent.success) {
      return null;
    }

    const event = parsedEvent.data;
    if (event.Type !== undefined && event.Type !== "container") {
      return null;
    }

    const action = event.Action ?? event.status;
    if (action !== "die" && action !== "oom") {
      return null;
    }

    const attributes = event.Actor?.Attributes ?? {};
    if (action === "die" && attributes.exitCode === "0") {
      return null;
    }

    const targetId = attributes["heimdall.target"];
    if (typeof targetId !== "string" || targetId.trim().length === 0) {
      return null;
    }

    if (!Object.hasOwn(this.targets, targetId)) {
      return null;
    }

    const containerName = attributes.name ?? event.Actor?.ID ?? event.id ?? "unknown";
    const exitInfo = attributes.exitCode !== undefined ? ` exitCode=${attributes.exitCode}` : "";

    return this.queue.enqueue({
      targetId,
      source: `docker:${action}`,
      summary: `Container ${containerName} emitted ${action}${exitInfo}`.slice(0, 500),
    });
  }

  private reportError(err: Error): void {
    this.onError?.(err);
  }
}
