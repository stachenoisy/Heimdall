import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { SecretRedactor } from "../security/redactor.js";
import type { ObserverConfig } from "./config.js";
import type { RepairJobQueue } from "./queue.js";

const MAX_WEBHOOK_BODY_BYTES = 65_536;
const SIGNATURE_HEX_RE = /^[0-9a-fA-F]{64}$/;

const WebhookPayloadSchema = z
  .object({
    targetId: z.string().trim().min(1).max(128),
    source: z.string().trim().min(1).max(128).optional(),
    summary: z.string().trim().max(1000).optional(),
    errorLog: z.string().max(16_384).optional(),
  })
  .strict();

export interface WebhookObserverServerOptions {
  readonly config: ObserverConfig;
  readonly queue: RepairJobQueue;
  readonly redactor?: SecretRedactor;
}

export interface ServerListenAddress {
  readonly host: string;
  readonly port: number;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds ${MAX_WEBHOOK_BODY_BYTES} byte limit.`);
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  closeConnection = false,
): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
  if (closeConnection) {
    headers.Connection = "close";
  }
  res.writeHead(statusCode, headers);
  res.end(payload);
}

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError();
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        // Drain remaining bytes without buffering so the HTTP response flushes cleanly.
        req.resume();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
  });
}

function verifyWebhookSignature(
  secret: string,
  rawBody: Buffer,
  headerValue: string | string[] | undefined,
): boolean {
  if (typeof headerValue !== "string" || !headerValue.startsWith("sha256=")) {
    return false;
  }

  const hex = headerValue.slice("sha256=".length);
  if (!SIGNATURE_HEX_RE.test(hex)) {
    return false;
  }

  const providedDigest = Buffer.from(hex, "hex");
  const expectedDigest = createHmac("sha256", secret).update(rawBody).digest();

  if (providedDigest.length !== expectedDigest.length) {
    return false;
  }

  return timingSafeEqual(providedDigest, expectedDigest);
}

export class WebhookObserverServer {
  private readonly config: ObserverConfig;
  private readonly queue: RepairJobQueue;
  private readonly redactor: SecretRedactor;
  private server: Server | null = null;

  constructor(options: WebhookObserverServerOptions) {
    this.config = options.config;
    this.queue = options.queue;
    this.redactor = options.redactor ?? new SecretRedactor([options.config.webhookSecret]);
  }

  public async start(): Promise<void> {
    if (this.server) {
      return;
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        this.server = server;
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.config.port, this.config.host);
    });
  }

  public async stop(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    this.server = null;

    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
      server.closeAllConnections?.();
    });
  }

  public getAddress(): ServerListenAddress | null {
    if (!this.server) {
      return null;
    }
    const addr = this.server.address();
    if (!addr || typeof addr === "string") {
      return null;
    }
    return {
      host: (addr as AddressInfo).address,
      port: (addr as AddressInfo).port,
    };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

      if (pathname === "/health") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "Method Not Allowed" });
          return;
        }
        sendJson(res, 200, {
          status: "ok",
          queued: this.queue.getQueuedCount(),
          active: this.queue.getActiveCount(),
        });
        return;
      }

      if (pathname === "/webhook") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "Method Not Allowed" });
          return;
        }
        await this.handleWebhookPost(req, res);
        return;
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        sendJson(res, 500, { error: this.redactor.redact(message) });
      } else {
        res.end();
      }
    }
  }

  private async handleWebhookPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const contentType = req.headers["content-type"];
    if (
      typeof contentType !== "string" ||
      !contentType.toLowerCase().includes("application/json")
    ) {
      sendJson(res, 415, { error: "Unsupported Media Type: expected application/json." });
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBoundedBody(req, MAX_WEBHOOK_BODY_BYTES);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: error.message }, true);
        return;
      }
      sendJson(res, 400, { error: "Failed to read request body." });
      return;
    }

    const sigHeader = req.headers["x-heimdall-signature-256"];
    if (!verifyWebhookSignature(this.config.webhookSecret, rawBody, sigHeader)) {
      sendJson(res, 401, { error: "Invalid or missing X-Heimdall-Signature-256 header." });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "Malformed JSON payload." });
      return;
    }

    const payloadResult = WebhookPayloadSchema.safeParse(parsedJson);
    if (!payloadResult.success) {
      sendJson(res, 400, { error: "Invalid webhook payload schema." });
      return;
    }

    const payload = payloadResult.data;
    if (!Object.hasOwn(this.config.targets, payload.targetId)) {
      sendJson(res, 404, {
        error: `Unknown targetId "${this.redactor.redact(payload.targetId)}".`,
      });
      return;
    }

    const rawSummary =
      payload.summary ??
      (payload.errorLog !== undefined ? payload.errorLog.slice(0, 500) : undefined);
    const safeSummary = rawSummary !== undefined ? this.redactor.redact(rawSummary) : undefined;
    const safeSource = this.redactor.redact(payload.source ?? "webhook");

    const outcome = this.queue.enqueue({
      targetId: payload.targetId,
      source: safeSource,
      ...(safeSummary !== undefined ? { summary: safeSummary } : {}),
    });

    switch (outcome.status) {
      case "enqueued":
        sendJson(res, 202, {
          status: outcome.status,
          jobId: outcome.jobId,
          targetId: payload.targetId,
        });
        return;
      case "debounced":
      case "duplicate_active":
        sendJson(res, 200, {
          status: outcome.status,
          targetId: payload.targetId,
        });
        return;
      case "queue_full":
        sendJson(res, 429, {
          status: outcome.status,
          targetId: payload.targetId,
        });
        return;
    }
  }
}
