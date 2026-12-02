import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "../../src/errors.js";
import { loadObserverConfig, type ObserverConfig } from "../../src/observer/config.js";
import { DockerEventObserver } from "../../src/observer/docker-observer.js";
import { type QueuedRepairJob, RepairJobQueue } from "../../src/observer/queue.js";
import { WebhookObserverServer } from "../../src/observer/webhook-server.js";

const TEST_SECRET = "heimdall-webhook-test-secret-0123456789";

function signBody(body: string, secret = TEST_SECRET): string {
  const hex = createHmac("sha256", secret).update(body, "utf8").digest("hex");
  return `sha256=${hex}`;
}

describe("observer config", () => {
  let tempDir: string;
  let originalEnvSecret: string | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "heimdall-observer-cfg-"));
    originalEnvSecret = process.env.HEIMDALL_WEBHOOK_SECRET;
    delete process.env.HEIMDALL_WEBHOOK_SECRET;
  });

  afterEach(async () => {
    if (originalEnvSecret !== undefined) {
      process.env.HEIMDALL_WEBHOOK_SECRET = originalEnvSecret;
    } else {
      delete process.env.HEIMDALL_WEBHOOK_SECRET;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it("loads valid config, applies defaults, and resolves relative targetDir", async () => {
    const cfgPath = path.join(tempDir, "observer.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        webhookSecret: TEST_SECRET,
        targets: {
          "web-api": {
            targetDir: "./services/web-api",
            testCommand: "npm test",
            provider: "gemini",
            dryRun: true,
          },
        },
      }),
      "utf8",
    );

    const cfg = await loadObserverConfig(cfgPath);
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.port).toBe(8787);
    expect(cfg.debounceMs).toBe(30_000);
    expect(cfg.maxQueueSize).toBe(32);
    expect(cfg.maxConcurrency).toBe(1);
    expect(cfg.dockerEvents).toBe(false);
    expect(cfg.targets["web-api"]?.targetDir).toBe(path.resolve(tempDir, "services/web-api"));
  });

  it("falls back to HEIMDALL_WEBHOOK_SECRET when webhookSecret is omitted", async () => {
    process.env.HEIMDALL_WEBHOOK_SECRET = TEST_SECRET;
    const cfgPath = path.join(tempDir, "observer.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        targets: {
          svc: { targetDir: tempDir, testCommand: "npm test" },
        },
      }),
      "utf8",
    );

    const cfg = await loadObserverConfig(cfgPath);
    expect(cfg.webhookSecret).toBe(TEST_SECRET);
  });

  it("rejects symlinks, oversized files, short secrets, and unknown fields", async () => {
    const realCfg = path.join(tempDir, "real.json");
    await writeFile(
      realCfg,
      JSON.stringify({
        webhookSecret: TEST_SECRET,
        targets: { svc: { targetDir: tempDir, testCommand: "npm test" } },
      }),
      "utf8",
    );

    const linkCfg = path.join(tempDir, "link.json");
    try {
      await symlink(realCfg, linkCfg);
      await expect(loadObserverConfig(linkCfg)).rejects.toThrow(ConfigError);
    } catch (err) {
      if ((err as { code?: string }).code !== "EPERM") {
        throw err;
      }
    }

    const dirPath = path.join(tempDir, "subdir");
    await mkdir(dirPath);
    await expect(loadObserverConfig(dirPath)).rejects.toThrow(ConfigError);

    const bigCfg = path.join(tempDir, "big.json");
    await writeFile(bigCfg, " ".repeat(65_537), "utf8");
    await expect(loadObserverConfig(bigCfg)).rejects.toThrow(ConfigError);

    const shortSecretCfg = path.join(tempDir, "short.json");
    await writeFile(
      shortSecretCfg,
      JSON.stringify({
        webhookSecret: "too-short",
        targets: { svc: { targetDir: tempDir, testCommand: "npm test" } },
      }),
      "utf8",
    );
    await expect(loadObserverConfig(shortSecretCfg)).rejects.toThrow(ConfigError);

    const unknownFieldCfg = path.join(tempDir, "unknown.json");
    await writeFile(
      unknownFieldCfg,
      JSON.stringify({
        webhookSecret: TEST_SECRET,
        unexpectedFlag: true,
        targets: { svc: { targetDir: tempDir, testCommand: "npm test" } },
      }),
      "utf8",
    );
    await expect(loadObserverConfig(unknownFieldCfg)).rejects.toThrow(ConfigError);
  });
});

describe("RepairJobQueue", () => {
  const activeQueues: RepairJobQueue[] = [];

  afterEach(async () => {
    while (activeQueues.length > 0) {
      const q = activeQueues.pop();
      if (q) {
        await q.stop();
      }
    }
  });

  it("enforces single-flight active lock, debounce cooldown, queue capacity, and clean stop", async () => {
    let clock = 10_000;
    let releaseFirstJob: (() => void) | null = null;
    const processed: QueuedRepairJob[] = [];

    const queue = new RepairJobQueue({
      maxQueueSize: 1,
      maxConcurrency: 1,
      debounceMs: 5_000,
      now: () => clock,
      handler: async (job, signal) => {
        processed.push(job);
        if (job.targetId === "target-a" && releaseFirstJob === null) {
          await new Promise<void>((resolve) => {
            releaseFirstJob = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    });
    activeQueues.push(queue);

    // Job 1 starts immediately (active=1, queued=0).
    const first = queue.enqueue({ targetId: "target-a", source: "webhook" });
    expect(first.status).toBe("enqueued");
    expect(first.jobId).toBeDefined();
    expect(queue.getActiveCount()).toBe(1);
    expect(queue.getQueuedCount()).toBe(0);

    // Same target while active -> duplicate_active.
    expect(queue.enqueue({ targetId: "target-a", source: "webhook" })).toEqual({
      status: "duplicate_active",
    });

    // Different target fills the 1-slot pending queue (active=1, queued=1).
    expect(queue.enqueue({ targetId: "target-b", source: "webhook" }).status).toBe("enqueued");
    expect(queue.getQueuedCount()).toBe(1);

    // Third target exceeds maxQueueSize=1 -> queue_full.
    expect(queue.enqueue({ targetId: "target-c", source: "webhook" })).toEqual({
      status: "queue_full",
    });

    // Release target-a and wait for both target-a and target-b to drain.
    expect(releaseFirstJob).not.toBeNull();
    releaseFirstJob?.();
    await queue.drain();
    expect(processed.map((j) => j.targetId)).toEqual(["target-a", "target-b"]);

    // Within debounceMs window -> debounced.
    clock += 2_000;
    expect(queue.enqueue({ targetId: "target-a", source: "webhook" })).toEqual({
      status: "debounced",
    });

    // Past debounceMs window -> enqueued.
    clock += 4_000;
    expect(queue.enqueue({ targetId: "target-a", source: "webhook" }).status).toBe("enqueued");
    await queue.drain();
    expect(processed).toHaveLength(3);
  });

  it("aborts in-flight jobs and clears pending jobs on stop()", async () => {
    let aborted = false;
    const queue = new RepairJobQueue({
      maxQueueSize: 4,
      maxConcurrency: 1,
      debounceMs: 1_000,
      handler: async (_job, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
      },
    });
    activeQueues.push(queue);

    expect(queue.enqueue({ targetId: "t1", source: "webhook" }).status).toBe("enqueued");
    expect(queue.enqueue({ targetId: "t2", source: "webhook" }).status).toBe("enqueued");

    await queue.stop();
    expect(aborted).toBe(true);
    expect(queue.getActiveCount()).toBe(0);
    expect(queue.getQueuedCount()).toBe(0);
  });
});

describe("WebhookObserverServer", () => {
  let server: WebhookObserverServer | null = null;
  let queue: RepairJobQueue | null = null;
  let config: ObserverConfig;

  beforeEach(() => {
    config = {
      host: "127.0.0.1",
      port: 0,
      webhookSecret: TEST_SECRET,
      debounceMs: 10_000,
      maxQueueSize: 1,
      maxConcurrency: 1,
      dockerEvents: false,
      targets: {
        "api-svc": {
          targetDir: "/tmp/api-svc",
          testCommand: "npm test",
        },
        "worker-svc": {
          targetDir: "/tmp/worker-svc",
          testCommand: "npm test",
        },
      },
    };
  });

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
    if (queue) {
      await queue.stop();
      queue = null;
    }
  });

  it("serves GET /health with security headers and validates POST /webhook end-to-end", async () => {
    let clock = 1_000;
    let releaseJob: (() => void) | null = null;
    const seenJobs: QueuedRepairJob[] = [];

    queue = new RepairJobQueue({
      maxQueueSize: config.maxQueueSize,
      maxConcurrency: config.maxConcurrency,
      debounceMs: config.debounceMs,
      now: () => clock,
      handler: async (job, signal) => {
        seenJobs.push(job);
        if (job.targetId === "api-svc" && releaseJob === null) {
          await new Promise<void>((resolve) => {
            releaseJob = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    });

    server = new WebhookObserverServer({ config, queue });
    await server.start();
    const addr = server.getAddress();
    expect(addr).not.toBeNull();
    const baseUrl = `http://${addr?.host}:${addr?.port}`;

    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(healthRes.headers.get("cache-control")).toBe("no-store");
    expect(await healthRes.json()).toEqual({ status: "ok", queued: 0, active: 0 });

    // 415 on wrong Content-Type
    const wrongType = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(wrongType.status).toBe(415);

    // 413 on oversized body (> 65_536 bytes)
    const oversizedBody = JSON.stringify({ targetId: "api-svc", summary: "x".repeat(66_000) });
    const tooLarge = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-heimdall-signature-256": signBody(oversizedBody),
      },
      body: oversizedBody,
    });
    expect(tooLarge.status).toBe(413);

    // 401 on missing / bad signature
    const validBody = JSON.stringify({
      targetId: "api-svc",
      source: "ci-runner",
      summary: "Test failed with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
    });
    const badSig = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-heimdall-signature-256": signBody(validBody, "wrong-secret-0123456789"),
      },
      body: validBody,
    });
    expect(badSig.status).toBe(401);

    // 400 on extra/unsafe fields like testCommand
    const injectedBody = JSON.stringify({
      targetId: "api-svc",
      testCommand: "rm -rf /",
    });
    const badPayload = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-heimdall-signature-256": signBody(injectedBody),
      },
      body: injectedBody,
    });
    expect(badPayload.status).toBe(400);

    // 404 on unknown targetId
    const unknownTargetBody = JSON.stringify({ targetId: "not-allowlisted" });
    const unknownTarget = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-heimdall-signature-256": signBody(unknownTargetBody),
      },
      body: unknownTargetBody,
    });
    expect(unknownTarget.status).toBe(404);

    // 202 on valid enqueued webhook (and secret redacted in summary)
    const accepted = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-heimdall-signature-256": signBody(validBody),
      },
      body: validBody,
    });
    expect(accepted.status).toBe(202);
    const acceptedJson = (await accepted.json()) as { status: string; jobId: string };
    expect(acceptedJson.status).toBe("enqueued");
    expect(acceptedJson.jobId).toBeTruthy();

    // 200 duplicate_active while api-svc is running
    const dupRes = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-heimdall-signature-256": signBody(validBody),
      },
      body: validBody,
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toMatchObject({ status: "duplicate_active" });

    // Fill queue with worker-svc -> 202, then another target would 429; let's test 202 + release + debounce
    const workerBody = JSON.stringify({ targetId: "worker-svc" });
    const workerRes = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-heimdall-signature-256": signBody(workerBody),
      },
      body: workerBody,
    });
    expect(workerRes.status).toBe(202);

    // Release api-svc and wait for queue drain
    releaseJob?.();
    await queue.drain();
    expect(seenJobs[0]?.summary).toContain("Bearer [REDACTED:TOKEN]");
    expect(seenJobs[0]?.summary).not.toContain("eyJhbGciOi");

    // Within debounceMs -> 200 debounced
    clock += 1_000;
    const debouncedRes = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-heimdall-signature-256": signBody(validBody),
      },
      body: validBody,
    });
    expect(debouncedRes.status).toBe(200);
    expect(await debouncedRes.json()).toMatchObject({ status: "debounced" });
  });

  it("returns 429 when queue is full", async () => {
    let releaseFirst: (() => void) | null = null;
    const threeTargets: ObserverConfig = {
      ...config,
      maxQueueSize: 1,
      maxConcurrency: 1,
      targets: {
        t1: { targetDir: "/tmp/t1", testCommand: "npm test" },
        t2: { targetDir: "/tmp/t2", testCommand: "npm test" },
        t3: { targetDir: "/tmp/t3", testCommand: "npm test" },
      },
    };

    queue = new RepairJobQueue({
      maxQueueSize: 1,
      maxConcurrency: 1,
      debounceMs: 1_000,
      handler: async (job, signal) => {
        if (job.targetId === "t1") {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    });
    server = new WebhookObserverServer({ config: threeTargets, queue });
    await server.start();
    const addr = server.getAddress();
    const url = `http://${addr?.host}:${addr?.port}/webhook`;

    const sendTarget = async (targetId: string) => {
      const body = JSON.stringify({ targetId });
      return fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-heimdall-signature-256": signBody(body),
        },
        body,
      });
    };

    expect((await sendTarget("t1")).status).toBe(202);
    expect((await sendTarget("t2")).status).toBe(202);
    const fullRes = await sendTarget("t3");
    expect(fullRes.status).toBe(429);
    expect(await fullRes.json()).toMatchObject({ status: "queue_full" });

    releaseFirst?.();
  });
});

describe("DockerEventObserver", () => {
  const queues: RepairJobQueue[] = [];

  afterEach(async () => {
    while (queues.length > 0) {
      const q = queues.pop();
      if (q) {
        await q.stop();
      }
    }
  });

  it("enqueues non-zero die and oom events for allowlisted targets and ignores exitCode 0", async () => {
    const enqueued: QueuedRepairJob[] = [];
    const errors: Error[] = [];

    const queue = new RepairJobQueue({
      maxQueueSize: 8,
      maxConcurrency: 1,
      debounceMs: 5_000,
      handler: async (job) => {
        enqueued.push(job);
      },
    });
    queues.push(queue);

    const observer = new DockerEventObserver({
      targets: {
        "api-svc": { targetDir: "/tmp/api-svc", testCommand: "npm test" },
      },
      queue,
      onError: (err) => errors.push(err),
    });

    // exitCode 0 -> ignored
    expect(
      observer.handleEventLine(
        JSON.stringify({
          Type: "container",
          Action: "die",
          Actor: {
            ID: "c1",
            Attributes: { exitCode: "0", "heimdall.target": "api-svc", name: "api-1" },
          },
        }),
      ),
    ).toBeNull();

    // Unlisted target -> ignored
    expect(
      observer.handleEventLine(
        JSON.stringify({
          Type: "container",
          Action: "die",
          Actor: {
            ID: "c2",
            Attributes: { exitCode: "1", "heimdall.target": "other-svc" },
          },
        }),
      ),
    ).toBeNull();

    // Missing label -> ignored
    expect(
      observer.handleEventLine(
        JSON.stringify({
          Type: "container",
          Action: "oom",
          Actor: { ID: "c3", Attributes: { name: "random" } },
        }),
      ),
    ).toBeNull();

    // Non-zero die for allowlisted target -> enqueued
    const outcome = observer.handleEventLine(
      JSON.stringify({
        Type: "container",
        Action: "die",
        Actor: {
          ID: "c4",
          Attributes: { exitCode: "137", "heimdall.target": "api-svc", name: "api-1" },
        },
      }),
    );
    expect(outcome?.status).toBe("enqueued");

    // Malformed & oversized lines -> reported via onError without throwing
    expect(observer.handleEventLine("{bad json")).toBeNull();
    expect(observer.handleEventLine("z".repeat(32_769))).toBeNull();
    expect(errors).toHaveLength(2);

    await queue.drain();
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      targetId: "api-svc",
      source: "docker:die",
    });
    expect(enqueued[0]?.summary).toContain("exitCode=137");
  });
});
