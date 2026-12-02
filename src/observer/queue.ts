import { randomUUID } from "node:crypto";
import { ConfigError } from "../errors.js";

export interface RepairJobRequest {
  readonly targetId: string;
  readonly source: string;
  readonly summary?: string;
}

export interface QueuedRepairJob extends RepairJobRequest {
  readonly jobId: string;
  readonly enqueuedAt: number;
}

export interface EnqueueOutcome {
  readonly status: "enqueued" | "debounced" | "duplicate_active" | "queue_full";
  readonly jobId?: string;
}

export type RepairJobHandler = (job: QueuedRepairJob, signal: AbortSignal) => Promise<void>;

export interface RepairJobQueueOptions {
  readonly maxQueueSize: number;
  readonly maxConcurrency: number;
  readonly debounceMs: number;
  readonly handler: RepairJobHandler;
  readonly now?: () => number;
  readonly onError?: (err: Error, job: QueuedRepairJob) => void;
}

interface ActiveJobEntry {
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

export class RepairJobQueue {
  private readonly maxQueueSize: number;
  private readonly maxConcurrency: number;
  private readonly debounceMs: number;
  private readonly handler: RepairJobHandler;
  private readonly now: () => number;
  private readonly onError?: (err: Error, job: QueuedRepairJob) => void;

  private readonly pendingQueue: QueuedRepairJob[] = [];
  private readonly activeJobs = new Map<string, ActiveJobEntry>();
  private readonly activeTargets = new Set<string>();
  private readonly lastTriggeredAt = new Map<string, number>();
  private stopped = false;

  constructor(options: RepairJobQueueOptions) {
    if (!Number.isInteger(options.maxQueueSize) || options.maxQueueSize < 1) {
      throw new ConfigError("RepairJobQueue maxQueueSize must be an integer >= 1.");
    }
    if (!Number.isInteger(options.maxConcurrency) || options.maxConcurrency < 1) {
      throw new ConfigError("RepairJobQueue maxConcurrency must be an integer >= 1.");
    }
    if (!Number.isInteger(options.debounceMs) || options.debounceMs < 0) {
      throw new ConfigError("RepairJobQueue debounceMs must be an integer >= 0.");
    }

    this.maxQueueSize = options.maxQueueSize;
    this.maxConcurrency = options.maxConcurrency;
    this.debounceMs = options.debounceMs;
    this.handler = options.handler;
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;
  }

  public enqueue(request: RepairJobRequest): EnqueueOutcome {
    if (this.stopped) {
      return { status: "queue_full" };
    }

    if (
      this.activeTargets.has(request.targetId) ||
      this.pendingQueue.some((entry) => entry.targetId === request.targetId)
    ) {
      return { status: "duplicate_active" };
    }

    const currentMs = this.now();
    const lastMs = this.lastTriggeredAt.get(request.targetId);
    if (lastMs !== undefined && currentMs - lastMs < this.debounceMs) {
      return { status: "debounced" };
    }

    if (this.pendingQueue.length >= this.maxQueueSize) {
      return { status: "queue_full" };
    }

    const jobId = randomUUID();
    const job: QueuedRepairJob = {
      targetId: request.targetId,
      source: request.source,
      ...(request.summary !== undefined ? { summary: request.summary } : {}),
      jobId,
      enqueuedAt: currentMs,
    };

    this.lastTriggeredAt.set(request.targetId, currentMs);
    this.pendingQueue.push(job);
    this.pump();

    return {
      status: "enqueued",
      jobId,
    };
  }

  public getQueuedCount(): number {
    return this.pendingQueue.length;
  }

  public getActiveCount(): number {
    return this.activeJobs.size;
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.pendingQueue.length = 0;

    for (const entry of this.activeJobs.values()) {
      entry.controller.abort();
    }

    await this.drain();
  }

  public async drain(): Promise<void> {
    while (this.activeJobs.size > 0 || (this.pendingQueue.length > 0 && !this.stopped)) {
      const running = [...this.activeJobs.values()].map((entry) => entry.promise);
      if (running.length === 0) {
        break;
      }
      await Promise.allSettled(running);
    }
  }

  private pump(): void {
    while (
      !this.stopped &&
      this.activeJobs.size < this.maxConcurrency &&
      this.pendingQueue.length > 0
    ) {
      const job = this.pendingQueue.shift();
      if (!job) {
        break;
      }

      const controller = new AbortController();
      this.activeTargets.add(job.targetId);

      const execute = async (): Promise<void> => {
        if (controller.signal.aborted) {
          return;
        }
        await this.handler(job, controller.signal);
      };

      const promise = execute()
        .catch((error: unknown) => {
          const normalized = error instanceof Error ? error : new Error(String(error));
          this.onError?.(normalized, job);
        })
        .finally(() => {
          this.activeJobs.delete(job.jobId);
          this.activeTargets.delete(job.targetId);
          if (!this.stopped) {
            this.pump();
          }
        });

      this.activeJobs.set(job.jobId, { controller, promise });
    }
  }
}
