import { existsSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ConfigError } from "../errors.js";
import { VERTEX_LOCATION_REGEX, VERTEX_PROJECT_REGEX } from "../llm/vertex-provider.js";
import { createSecurityPolicy } from "../security/policy.js";
import { compileGlob, MAX_SCOPE_PATTERNS } from "../security/write-scope.js";
import type {
  HeimdallConfig,
  OutputFormat,
  ProviderName,
  SandboxMode,
  SecurityPolicy,
  StatefulPathMode,
  VerificationMode,
  WriteScopeOptions,
} from "../types.js";
import { DEFAULT_GEMINI_MODEL, DEFAULT_OLLAMA_MODEL, DEFAULT_OPENROUTER_MODEL } from "./models.js";

export interface CliConfigFlags {
  readonly targetDir?: string;
  readonly testCommand?: string;
  readonly verifyCommand?: string;
  readonly verificationMode?: VerificationMode;
  readonly writeAllowlist?: readonly string[];
  readonly statefulPathMode?: StatefulPathMode;
  readonly statefulPathPatterns?: readonly string[];
  readonly statefulPathIgnore?: readonly string[];
  readonly provider?: ProviderName;
  readonly model?: string;
  readonly apiKey?: string;
  readonly vertexProject?: string;
  readonly vertexLocation?: string;
  readonly ollamaBaseUrl?: string;
  readonly openRouterBaseUrl?: string;
  readonly openRouterSiteUrl?: string;
  readonly openRouterAppName?: string;
  readonly maxIterations?: number;
  readonly maxTokenBudget?: number;
  readonly commandTimeoutMs?: number;
  readonly sandbox?: SandboxMode;
  readonly dockerImage?: string;
  readonly dryRun?: boolean;
  readonly passEnv?: readonly string[];
  readonly createPr?: boolean;
  readonly prBase?: string;
  readonly prDraft?: boolean;
  readonly githubRepo?: string;
  readonly githubToken?: string;
  readonly githubApiUrl?: string;
  readonly reportHtml?: string;
  readonly reportMarkdown?: string;
  readonly reportJson?: string;
  readonly outputFormat?: OutputFormat;
  readonly quiet?: boolean;
  readonly verbose?: boolean;
  readonly configPath?: string;
  readonly policy?: Partial<SecurityPolicy>;
}

export interface LoadConfigOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

const DOCKER_IMAGE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;
const ENV_VAR_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GITHUB_REPO_REGEX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GIT_BRANCH_REGEX = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const MAX_RC_FILE_BYTES = 65_536;
const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1";
const DEFAULT_VERTEX_LOCATION = "us-central1";

const noNullBytes = (label: string) =>
  z.string().refine((val) => !val.includes("\0"), {
    message: `${label} must not contain null bytes.`,
  });

function isSafeHttpUrl(raw: string, plainHttpPolicy: "always" | "loopback" | "never"): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  if (parsed.protocol === "https:") {
    return true;
  }
  if (parsed.protocol !== "http:") {
    return false;
  }
  if (plainHttpPolicy === "always") {
    return true;
  }
  if (plainHttpPolicy === "loopback") {
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  }
  return false;
}

const HttpUrlSchema = (label: string, plainHttpPolicy: "always" | "loopback" | "never") =>
  z
    .string()
    .trim()
    .refine((val) => isSafeHttpUrl(val, plainHttpPolicy), {
      message: `${label} must be a valid ${plainHttpPolicy === "always" ? "http(s)" : "https (or loopback http)"} URL without embedded credentials.`,
    });

function isValidGlob(value: string): boolean {
  try {
    compileGlob(value);
    return true;
  } catch {
    return false;
  }
}

const GlobListSchema = (label: string) =>
  z
    .array(
      noNullBytes(label)
        .trim()
        .min(1)
        .max(256)
        .refine((val) => !val.split(/[\\/]/).includes(".."), {
          message: `${label} entries must not contain ".." segments.`,
        })
        .refine(isValidGlob, { message: `${label} contains an invalid glob pattern.` }),
    )
    .max(MAX_SCOPE_PATTERNS);

const VerificationModeSchema = z.enum(["gate", "warn"]);
const StatefulPathModeSchema = z.enum(["block", "flag", "off"]);

const PolicyOverrideSchema = z
  .object({
    maxFileReadBytes: z
      .number()
      .int()
      .min(1024)
      .max(16 * 1024 * 1024)
      .optional(),
    maxFileWriteBytes: z
      .number()
      .int()
      .min(1024)
      .max(16 * 1024 * 1024)
      .optional(),
    maxWriteOperations: z.number().int().min(1).max(200).optional(),
    maxListEntries: z.number().int().min(1).max(10_000).optional(),
    maxScanEntries: z.number().int().min(1).max(50_000).optional(),
    maxScanDepth: z.number().int().min(1).max(64).optional(),
    maxSearchMatches: z.number().int().min(1).max(5_000).optional(),
    maxSearchFiles: z.number().int().min(1).max(10_000).optional(),
  })
  .strict();

const RcFileSchema = z
  .object({
    targetDir: noNullBytes("targetDir").trim().min(1).optional(),
    testCommand: noNullBytes("testCommand").trim().min(1).optional(),
    verifyCommand: noNullBytes("verifyCommand").trim().min(1).optional(),
    verificationMode: VerificationModeSchema.optional(),
    writeAllowlist: GlobListSchema("writeAllowlist").optional(),
    statefulPathMode: StatefulPathModeSchema.optional(),
    statefulPathPatterns: GlobListSchema("statefulPathPatterns").optional(),
    statefulPathIgnore: GlobListSchema("statefulPathIgnore").optional(),
    provider: z.enum(["gemini", "vertex", "ollama", "openrouter"]).optional(),
    model: z.string().trim().min(1).optional(),
    vertexProject: z
      .string()
      .trim()
      .regex(VERTEX_PROJECT_REGEX, "Invalid Vertex AI project ID.")
      .refine((val) => !val.includes(".."), "Vertex project ID must not contain '..'.")
      .optional(),
    vertexLocation: z
      .string()
      .trim()
      .regex(VERTEX_LOCATION_REGEX, "Invalid Vertex AI location.")
      .optional(),
    ollamaBaseUrl: HttpUrlSchema("ollamaBaseUrl", "always").optional(),
    openRouterBaseUrl: HttpUrlSchema("openRouterBaseUrl", "loopback").optional(),
    openRouterSiteUrl: HttpUrlSchema("openRouterSiteUrl", "always").optional(),
    openRouterAppName: noNullBytes("openRouterAppName")
      .trim()
      .min(1)
      .max(128)
      .refine((val) => !/[\r\n]/.test(val), {
        message: "openRouterAppName must not contain CR or LF characters.",
      })
      .optional(),
    maxIterations: z.number().int().min(1).max(25).optional(),
    maxTokenBudget: z.number().int().min(1000).max(2_000_000).optional(),
    commandTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
    sandbox: z.enum(["local", "docker"]).optional(),
    dockerImage: z.string().trim().regex(DOCKER_IMAGE_REGEX).optional(),
    dryRun: z.boolean().optional(),
    passEnv: z.array(z.string().trim().regex(ENV_VAR_NAME_REGEX)).max(64).optional(),
    reportHtml: noNullBytes("reportHtml").trim().min(1).optional(),
    reportMarkdown: noNullBytes("reportMarkdown").trim().min(1).optional(),
    reportJson: noNullBytes("reportJson").trim().min(1).optional(),
    outputFormat: z.enum(["pretty", "json"]).optional(),
    quiet: z.boolean().optional(),
    verbose: z.boolean().optional(),
    policy: PolicyOverrideSchema.optional(),
  })
  .strict();

const MergedConfigSchema = z
  .object({
    targetDir: noNullBytes("targetDir").trim().min(1),
    testCommand: noNullBytes("testCommand").trim().min(1),
    verifyCommand: noNullBytes("verifyCommand").trim().min(1).optional(),
    verificationMode: VerificationModeSchema,
    writeScope: z
      .object({
        writeAllowlist: GlobListSchema("writeAllowlist").optional(),
        statefulPathMode: StatefulPathModeSchema,
        statefulPathPatterns: GlobListSchema("statefulPathPatterns").optional(),
        statefulPathIgnore: GlobListSchema("statefulPathIgnore").optional(),
      })
      .strict(),
    provider: z.enum(["gemini", "vertex", "ollama", "openrouter"]),
    model: z.string().trim().min(1),
    apiKey: z.string().trim(),
    vertexProject: z
      .string()
      .trim()
      .regex(VERTEX_PROJECT_REGEX, "Invalid Vertex AI project ID.")
      .refine((val) => !val.includes(".."), "Vertex project ID must not contain '..'.")
      .optional(),
    vertexLocation: z
      .string()
      .trim()
      .regex(VERTEX_LOCATION_REGEX, "Invalid Vertex AI location.")
      .optional(),
    ollamaBaseUrl: HttpUrlSchema("ollamaBaseUrl", "always").optional(),
    openRouterBaseUrl: HttpUrlSchema("openRouterBaseUrl", "loopback").optional(),
    openRouterSiteUrl: HttpUrlSchema("openRouterSiteUrl", "always").optional(),
    openRouterAppName: noNullBytes("openRouterAppName")
      .trim()
      .min(1)
      .max(128)
      .refine((val) => !/[\r\n]/.test(val), {
        message: "openRouterAppName must not contain CR or LF characters.",
      })
      .optional(),
    maxIterations: z.number().int().min(1).max(25),
    maxTokenBudget: z.number().int().min(1000).max(2_000_000),
    commandTimeoutMs: z.number().int().min(1000).max(300_000),
    sandbox: z.enum(["local", "docker"]),
    dockerImage: z.string().trim().regex(DOCKER_IMAGE_REGEX, "Invalid Docker image reference."),
    dryRun: z.boolean(),
    passEnv: z.array(z.string().trim().regex(ENV_VAR_NAME_REGEX)).max(64),
    pullRequest: z
      .object({
        enabled: z.boolean(),
        repo: z.string().trim().regex(GITHUB_REPO_REGEX, "Invalid GitHub repo slug.").optional(),
        baseBranch: z
          .string()
          .trim()
          .regex(GIT_BRANCH_REGEX, "Invalid Git base branch name.")
          .refine((val) => !val.includes(".."), "Git branch must not contain '..'."),
        draft: z.boolean(),
        token: z.string().trim().min(1).optional(),
        apiBaseUrl: HttpUrlSchema("githubApiUrl", "loopback").optional(),
      })
      .strict()
      .optional(),
    reportHtml: noNullBytes("reportHtml").trim().min(1).optional(),
    reportMarkdown: noNullBytes("reportMarkdown").trim().min(1).optional(),
    reportJson: noNullBytes("reportJson").trim().min(1).optional(),
    outputFormat: z.enum(["pretty", "json"]),
    quiet: z.boolean(),
    verbose: z.boolean(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.provider === "gemini" && data.apiKey.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["apiKey"],
        message: "Gemini API key is required when provider is 'gemini'.",
      });
    }
    if (data.provider === "openrouter" && data.apiKey.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["apiKey"],
        message:
          "OpenRouter API key (OPENROUTER_API_KEY or --api-key) is required when provider is 'openrouter'.",
      });
    }
    if (data.provider === "vertex" && !data.vertexProject) {
      ctx.addIssue({
        code: "custom",
        path: ["vertexProject"],
        message: "GOOGLE_CLOUD_PROJECT (--vertex-project) is required when provider is 'vertex'.",
      });
    }
  });

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const pathStr = issue.path.length > 0 ? issue.path.join(".") : "config";
      return `${pathStr}: ${issue.message}`;
    })
    .join("; ");
}

function parseStrictIntEnv(raw: string | undefined, varName: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new ConfigError(`Environment variable ${varName} must be an integer.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new ConfigError(`Environment variable ${varName} is outside safe integer range.`);
  }
  return parsed;
}

function parseOptionalBoolEnv(raw: string | undefined, varName: string): boolean | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  throw new ConfigError(`Environment variable ${varName} must be "true" or "false".`);
}

function parsePassEnvList(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

async function safeRealpath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isSameOrSubpath(parent: string, child: string): boolean {
  const normParent = process.platform === "win32" ? parent.toLowerCase() : parent;
  const normChild = process.platform === "win32" ? child.toLowerCase() : child;
  const rel = path.relative(normParent, normChild);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function readRcFile(
  filePath: string,
  required: boolean,
): Promise<z.infer<typeof RcFileSchema>> {
  let linkStats: Awaited<ReturnType<typeof lstat>>;
  try {
    linkStats = await lstat(filePath);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" && !required) {
      return {};
    }
    if (code === "ENOENT") {
      throw new ConfigError(`Configuration file not found: ${filePath}`);
    }
    throw new ConfigError(`Failed to inspect configuration file ${filePath}.`, { cause: error });
  }

  if (linkStats.isSymbolicLink()) {
    throw new ConfigError(`Refusing symlinked configuration file: ${filePath}`);
  }
  if (!linkStats.isFile()) {
    throw new ConfigError(`Configuration path is not a regular file: ${filePath}`);
  }
  if (linkStats.size > MAX_RC_FILE_BYTES) {
    throw new ConfigError(
      `Configuration file ${filePath} exceeds ${MAX_RC_FILE_BYTES} byte limit.`,
    );
  }

  let rawText: string;
  try {
    const handle = await open(filePath, "r");
    try {
      const fdStats = await handle.stat();
      if (!fdStats.isFile()) {
        throw new ConfigError(`Configuration path is not a regular file: ${filePath}`);
      }
      if (fdStats.size > MAX_RC_FILE_BYTES) {
        throw new ConfigError(
          `Configuration file ${filePath} exceeds ${MAX_RC_FILE_BYTES} byte limit.`,
        );
      }

      const buffer = Buffer.allocUnsafe(MAX_RC_FILE_BYTES + 1);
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
      if (totalRead > MAX_RC_FILE_BYTES) {
        throw new ConfigError(
          `Configuration file ${filePath} exceeds ${MAX_RC_FILE_BYTES} byte limit.`,
        );
      }
      rawText = buffer.subarray(0, totalRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      throw error;
    }
    throw new ConfigError(`Failed to read configuration file ${filePath}.`, { cause: error });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new ConfigError(`Invalid JSON in configuration file ${filePath}.`, { cause: error });
  }

  const result = RcFileSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new ConfigError(
      `Invalid configuration in ${filePath}: ${formatZodIssues(result.error.issues)}`,
    );
  }
  return result.data;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function loadConfig(
  cliFlags: CliConfigFlags = {},
  options: LoadConfigOptions = {},
): Promise<HeimdallConfig> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;

  const provisionalTarget = nonEmpty(cliFlags.targetDir) ?? nonEmpty(env.TARGET_DIR);
  const resolvedProvisionalTarget = provisionalTarget ? path.resolve(cwd, provisionalTarget) : cwd;

  let rcConfig: z.infer<typeof RcFileSchema> = {};
  if (cliFlags.configPath) {
    rcConfig = await readRcFile(path.resolve(cwd, cliFlags.configPath), true);
  } else {
    // Only auto-load cwd/.heimdallrc.json when cwd sits strictly outside targetDir,
    // so an untrusted target repository cannot inject testCommand, report paths, or policy caps.
    const [cwdReal, targetReal] = await Promise.all([
      safeRealpath(cwd),
      safeRealpath(resolvedProvisionalTarget),
    ]);
    const cwdRcPath = path.join(cwd, ".heimdallrc.json");
    if (!isSameOrSubpath(targetReal, cwdReal) && existsSync(cwdRcPath)) {
      rcConfig = await readRcFile(cwdRcPath, false);
    }
  }

  const envApiKey = nonEmpty(env.GEMINI_API_KEY) ?? nonEmpty(env.GOOGLE_API_KEY);
  const envModel =
    nonEmpty(env.HEIMDALL_MODEL) ?? nonEmpty(env.GEMINI_MODEL) ?? nonEmpty(env.MODEL_NAME);
  const envSandbox = nonEmpty(env.SANDBOX_MODE);
  const envProvider = nonEmpty(env.HEIMDALL_PROVIDER);

  const providerCandidate = cliFlags.provider ?? envProvider ?? rcConfig.provider ?? "gemini";
  const defaultModelForProvider =
    providerCandidate === "ollama"
      ? DEFAULT_OLLAMA_MODEL
      : providerCandidate === "openrouter"
        ? DEFAULT_OPENROUTER_MODEL
        : DEFAULT_GEMINI_MODEL;

  const resolvedEnvApiKey =
    providerCandidate === "openrouter" ? nonEmpty(env.OPENROUTER_API_KEY) : envApiKey;

  const rawTargetDir =
    nonEmpty(cliFlags.targetDir) ?? nonEmpty(env.TARGET_DIR) ?? rcConfig.targetDir ?? ".";

  const prEnabled =
    cliFlags.createPr ??
    parseOptionalBoolEnv(env.HEIMDALL_CREATE_PR, "HEIMDALL_CREATE_PR") ??
    false;
  const prRepo = nonEmpty(cliFlags.githubRepo) ?? nonEmpty(env.GITHUB_REPOSITORY);
  const prToken = nonEmpty(cliFlags.githubToken) ?? nonEmpty(env.GITHUB_TOKEN);
  const prBase = nonEmpty(cliFlags.prBase) ?? nonEmpty(env.HEIMDALL_PR_BASE) ?? "main";
  const prDraft =
    cliFlags.prDraft ?? parseOptionalBoolEnv(env.HEIMDALL_PR_DRAFT, "HEIMDALL_PR_DRAFT") ?? true;
  const prApiUrl = nonEmpty(cliFlags.githubApiUrl) ?? nonEmpty(env.GITHUB_API_URL);

  const pullRequest = prEnabled
    ? {
        enabled: true,
        repo: prRepo,
        baseBranch: prBase,
        draft: prDraft,
        token: prToken,
        apiBaseUrl: prApiUrl,
      }
    : undefined;

  const writeScope: WriteScopeOptions = {
    writeAllowlist:
      cliFlags.writeAllowlist ??
      parsePassEnvList(env.HEIMDALL_WRITE_ALLOWLIST) ??
      rcConfig.writeAllowlist,
    statefulPathMode:
      cliFlags.statefulPathMode ??
      (nonEmpty(env.HEIMDALL_STATEFUL_PATH_MODE) as StatefulPathMode | undefined) ??
      rcConfig.statefulPathMode ??
      "block",
    statefulPathPatterns:
      cliFlags.statefulPathPatterns ??
      parsePassEnvList(env.HEIMDALL_STATEFUL_PATHS) ??
      rcConfig.statefulPathPatterns,
    statefulPathIgnore:
      cliFlags.statefulPathIgnore ??
      parsePassEnvList(env.HEIMDALL_STATEFUL_IGNORE) ??
      rcConfig.statefulPathIgnore,
  };

  const mergedCandidate = {
    targetDir: path.resolve(cwd, rawTargetDir),
    testCommand:
      nonEmpty(cliFlags.testCommand) ??
      nonEmpty(env.TEST_CMD) ??
      rcConfig.testCommand ??
      "npm test",
    verifyCommand:
      nonEmpty(cliFlags.verifyCommand) ??
      nonEmpty(env.HEIMDALL_VERIFY_CMD) ??
      rcConfig.verifyCommand,
    verificationMode:
      cliFlags.verificationMode ??
      (nonEmpty(env.HEIMDALL_VERIFICATION_MODE) as VerificationMode | undefined) ??
      rcConfig.verificationMode ??
      "gate",
    writeScope,
    provider: providerCandidate,
    model: nonEmpty(cliFlags.model) ?? envModel ?? rcConfig.model ?? defaultModelForProvider,
    apiKey: nonEmpty(cliFlags.apiKey) ?? resolvedEnvApiKey ?? "",
    vertexProject:
      nonEmpty(cliFlags.vertexProject) ??
      nonEmpty(env.GOOGLE_CLOUD_PROJECT) ??
      rcConfig.vertexProject,
    vertexLocation:
      nonEmpty(cliFlags.vertexLocation) ??
      nonEmpty(env.GOOGLE_CLOUD_LOCATION) ??
      rcConfig.vertexLocation ??
      (providerCandidate === "vertex" ? DEFAULT_VERTEX_LOCATION : undefined),
    ollamaBaseUrl:
      nonEmpty(cliFlags.ollamaBaseUrl) ??
      nonEmpty(env.OLLAMA_BASE_URL) ??
      rcConfig.ollamaBaseUrl ??
      (providerCandidate === "ollama" ? DEFAULT_OLLAMA_URL : undefined),
    openRouterBaseUrl:
      nonEmpty(cliFlags.openRouterBaseUrl) ??
      nonEmpty(env.OPENROUTER_BASE_URL) ??
      rcConfig.openRouterBaseUrl ??
      (providerCandidate === "openrouter" ? DEFAULT_OPENROUTER_URL : undefined),
    openRouterSiteUrl:
      nonEmpty(cliFlags.openRouterSiteUrl) ??
      nonEmpty(env.OPENROUTER_SITE_URL) ??
      rcConfig.openRouterSiteUrl,
    openRouterAppName:
      nonEmpty(cliFlags.openRouterAppName) ??
      nonEmpty(env.OPENROUTER_APP_NAME) ??
      rcConfig.openRouterAppName,
    maxIterations:
      cliFlags.maxIterations ??
      parseStrictIntEnv(env.MAX_ITERATIONS, "MAX_ITERATIONS") ??
      rcConfig.maxIterations ??
      8,
    maxTokenBudget:
      cliFlags.maxTokenBudget ??
      parseStrictIntEnv(env.MAX_TOKEN_BUDGET, "MAX_TOKEN_BUDGET") ??
      rcConfig.maxTokenBudget ??
      250_000,
    commandTimeoutMs:
      cliFlags.commandTimeoutMs ??
      parseStrictIntEnv(env.COMMAND_TIMEOUT_MS, "COMMAND_TIMEOUT_MS") ??
      rcConfig.commandTimeoutMs ??
      60_000,
    sandbox: cliFlags.sandbox ?? envSandbox ?? rcConfig.sandbox ?? "local",
    dockerImage:
      nonEmpty(cliFlags.dockerImage) ??
      nonEmpty(env.DOCKER_IMAGE) ??
      rcConfig.dockerImage ??
      "node:22-alpine",
    dryRun:
      cliFlags.dryRun ??
      parseOptionalBoolEnv(env.HEIMDALL_DRY_RUN, "HEIMDALL_DRY_RUN") ??
      rcConfig.dryRun ??
      false,
    passEnv: cliFlags.passEnv ?? parsePassEnvList(env.HEIMDALL_PASS_ENV) ?? rcConfig.passEnv ?? [],
    pullRequest,
    reportHtml: nonEmpty(cliFlags.reportHtml) ?? rcConfig.reportHtml,
    reportMarkdown: nonEmpty(cliFlags.reportMarkdown) ?? rcConfig.reportMarkdown,
    reportJson: nonEmpty(cliFlags.reportJson) ?? rcConfig.reportJson,
    outputFormat: cliFlags.outputFormat ?? rcConfig.outputFormat ?? "pretty",
    quiet: cliFlags.quiet ?? rcConfig.quiet ?? false,
    verbose: cliFlags.verbose ?? rcConfig.verbose ?? false,
  };

  const validated = MergedConfigSchema.safeParse(mergedCandidate);
  if (!validated.success) {
    throw new ConfigError(`Invalid configuration: ${formatZodIssues(validated.error.issues)}`);
  }

  let policyOverrides: Partial<SecurityPolicy> = rcConfig.policy ?? {};
  if (cliFlags.policy) {
    const cliPolicyCheck = PolicyOverrideSchema.safeParse(cliFlags.policy);
    if (!cliPolicyCheck.success) {
      throw new ConfigError(
        `Invalid security policy override: ${formatZodIssues(cliPolicyCheck.error.issues)}`,
      );
    }
    policyOverrides = { ...policyOverrides, ...cliPolicyCheck.data };
  }

  return {
    ...validated.data,
    policy: createSecurityPolicy(policyOverrides),
  };
}
