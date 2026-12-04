import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ConfigError } from "../errors.js";
import type { ProviderName, SandboxMode, StatefulPathMode, VerificationMode } from "../types.js";

const MAX_OBSERVER_CONFIG_BYTES = 65_536;
const DOCKER_IMAGE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;
const UNSAFE_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ObserverTargetConfig {
  readonly targetDir: string;
  readonly testCommand: string;
  readonly verifyCommand?: string;
  readonly verificationMode?: VerificationMode;
  readonly statefulPathMode?: StatefulPathMode;
  readonly writeAllowlist?: readonly string[];
  readonly provider?: ProviderName;
  readonly model?: string;
  readonly sandbox?: SandboxMode;
  readonly dryRun?: boolean;
  readonly maxIterations?: number;
  readonly maxTokenBudget?: number;
  readonly dockerImage?: string;
}

export interface ObserverConfig {
  readonly host: string;
  readonly port: number;
  readonly webhookSecret: string;
  readonly debounceMs: number;
  readonly maxQueueSize: number;
  readonly maxConcurrency: number;
  readonly dockerEvents: boolean;
  readonly targets: Readonly<Record<string, ObserverTargetConfig>>;
}

const noNullBytes = (label: string) =>
  z.string().refine((val) => !val.includes("\0"), {
    message: `${label} must not contain null bytes.`,
  });

const ObserverTargetSchema = z
  .object({
    targetDir: noNullBytes("targetDir").trim().min(1),
    testCommand: noNullBytes("testCommand").trim().min(1),
    verifyCommand: noNullBytes("verifyCommand").trim().min(1).optional(),
    verificationMode: z.enum(["gate", "warn"]).optional(),
    statefulPathMode: z.enum(["block", "flag", "off"]).optional(),
    writeAllowlist: z
      .array(noNullBytes("writeAllowlist").trim().min(1).max(256))
      .max(256)
      .optional(),
    provider: z.enum(["gemini", "vertex", "ollama", "openrouter"]).optional(),
    model: z.string().trim().min(1).optional(),
    sandbox: z.enum(["local", "docker"]).optional(),
    dryRun: z.boolean().optional(),
    maxIterations: z.number().int().min(1).max(25).optional(),
    maxTokenBudget: z.number().int().min(1000).max(2_000_000).optional(),
    dockerImage: z
      .string()
      .trim()
      .regex(DOCKER_IMAGE_REGEX, "Invalid Docker image reference.")
      .optional(),
  })
  .strict();

const TargetIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((key) => !UNSAFE_RECORD_KEYS.has(key), {
    message: "Invalid targetId key.",
  });

const ObserverConfigSchema = z
  .object({
    host: z.string().trim().min(1).default("127.0.0.1"),
    port: z.number().int().min(0).max(65_535).default(8787),
    webhookSecret: z.string().min(16).optional(),
    debounceMs: z.number().int().min(1000).max(3_600_000).default(30_000),
    maxQueueSize: z.number().int().min(1).max(256).default(32),
    maxConcurrency: z.number().int().min(1).max(4).default(1),
    dockerEvents: z.boolean().default(false),
    targets: z.record(TargetIdSchema, ObserverTargetSchema),
  })
  .strict();

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const pathStr = issue.path.length > 0 ? issue.path.join(".") : "observerConfig";
      return `${pathStr}: ${issue.message}`;
    })
    .join("; ");
}

async function readBoundedRegularFile(filePath: string): Promise<string> {
  let linkStats: Awaited<ReturnType<typeof lstat>>;
  try {
    linkStats = await lstat(filePath);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") {
      throw new ConfigError(`Observer configuration file not found: ${filePath}`);
    }
    throw new ConfigError(`Failed to inspect observer configuration file ${filePath}.`, {
      cause: error,
    });
  }

  if (linkStats.isSymbolicLink()) {
    throw new ConfigError(`Refusing symlinked observer configuration file: ${filePath}`);
  }
  if (!linkStats.isFile()) {
    throw new ConfigError(`Observer configuration path is not a regular file: ${filePath}`);
  }
  if (linkStats.size > MAX_OBSERVER_CONFIG_BYTES) {
    throw new ConfigError(
      `Observer configuration file ${filePath} exceeds ${MAX_OBSERVER_CONFIG_BYTES} byte limit.`,
    );
  }

  const handle = await open(filePath, "r");
  try {
    const fdStats = await handle.stat();
    if (!fdStats.isFile()) {
      throw new ConfigError(`Observer configuration path is not a regular file: ${filePath}`);
    }
    if (fdStats.size > MAX_OBSERVER_CONFIG_BYTES) {
      throw new ConfigError(
        `Observer configuration file ${filePath} exceeds ${MAX_OBSERVER_CONFIG_BYTES} byte limit.`,
      );
    }

    const buffer = Buffer.allocUnsafe(MAX_OBSERVER_CONFIG_BYTES + 1);
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        buffer.length - totalRead,
        totalRead,
      );
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }

    if (totalRead > MAX_OBSERVER_CONFIG_BYTES) {
      throw new ConfigError(
        `Observer configuration file ${filePath} exceeds ${MAX_OBSERVER_CONFIG_BYTES} byte limit.`,
      );
    }

    return buffer.subarray(0, totalRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

export async function loadObserverConfig(configPath: string): Promise<ObserverConfig> {
  if (typeof configPath !== "string" || configPath.trim().length === 0) {
    throw new ConfigError("Observer configuration path must be a non-empty string.");
  }

  const resolvedPath = path.resolve(configPath);
  const rawText = await readBoundedRegularFile(resolvedPath);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new ConfigError(`Invalid JSON in observer configuration file ${resolvedPath}.`, {
      cause: error,
    });
  }

  const parsed = ObserverConfigSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid observer configuration in ${resolvedPath}: ${formatZodIssues(parsed.error.issues)}`,
    );
  }

  const webhookSecret = parsed.data.webhookSecret ?? process.env.HEIMDALL_WEBHOOK_SECRET ?? "";
  if (webhookSecret.length < 16) {
    throw new ConfigError(
      "Observer webhookSecret must be at least 16 characters (via config or HEIMDALL_WEBHOOK_SECRET).",
    );
  }

  const configDir = path.dirname(resolvedPath);
  const resolvedTargets: Record<string, ObserverTargetConfig> = {};
  for (const [targetId, target] of Object.entries(parsed.data.targets)) {
    resolvedTargets[targetId] = {
      ...target,
      targetDir: path.resolve(configDir, target.targetDir),
    };
  }

  return {
    host: parsed.data.host,
    port: parsed.data.port,
    webhookSecret,
    debounceMs: parsed.data.debounceMs,
    maxQueueSize: parsed.data.maxQueueSize,
    maxConcurrency: parsed.data.maxConcurrency,
    dockerEvents: parsed.data.dockerEvents,
    targets: resolvedTargets,
  };
}
