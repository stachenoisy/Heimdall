import { parseArgs } from "node:util";
import type { CliConfigFlags } from "../config/loader.js";
import { ConfigError } from "../errors.js";
import type {
  OutputFormat,
  ProviderName,
  SandboxMode,
  StatefulPathMode,
  VerificationMode,
} from "../types.js";

export type CliCommand = "repair" | "mcp" | "observe" | "bench";

export interface McpCliOptions {
  readonly targetDir?: string;
  readonly testCommand?: string;
  readonly sandbox?: SandboxMode;
  readonly dockerImage?: string;
  readonly commandTimeoutMs?: number;
  readonly passEnv?: readonly string[];
  readonly writeAllowlist?: readonly string[];
  readonly statefulPathMode?: StatefulPathMode;
  readonly statefulPathPatterns?: readonly string[];
  readonly statefulPathIgnore?: readonly string[];
}

export interface ObserveCliOptions {
  readonly observerConfigPath?: string;
  readonly host?: string;
  readonly port?: number;
  readonly dockerEvents?: boolean;
}

export interface BenchCliOptions {
  readonly models?: readonly string[];
  readonly cases?: readonly string[];
  readonly provider?: ProviderName;
  readonly mock: boolean;
  readonly outMd?: string;
  readonly outJson?: string;
  readonly maxIterations?: number;
  readonly maxTokens?: number;
}

export interface ParsedCliArgs {
  readonly command: CliCommand;
  readonly help: boolean;
  readonly version: boolean;
  readonly flags: CliConfigFlags;
  readonly mcp: McpCliOptions;
  readonly observe: ObserveCliOptions;
  readonly bench: BenchCliOptions;
}

export const HELP_TEXT = `Heimdall v1.3 - Autonomous Self-Healing Code Repair Engine

Usage:
  heimdall [repair] [target] [options]
  heimdall mcp [target] [options]
  heimdall observe --observer-config <path> [options]
  heimdall bench [options]

Subcommands:
  repair                        Run autonomous test diagnosis and repair (default)
  mcp                           Start MCP JSON-RPC 2.0 server over stdio
  observe                       Start HMAC webhook and Docker event repair daemon
  bench                         Run multi-case repair evaluation benchmark harness

Repair Options:
  -t, --target <dir>            Target repository directory (default: ".")
  -c, --cmd <command>           Test command to run (default: "npm test")
      --verify-cmd <command>    Final verification gate, e.g. the full suite (default: --cmd)
      --verification-mode <m>   "gate" (verify must pass) or "warn" (report only) (default: "gate")
      --write-allow <glob>      Restrict agent writes to matching paths (repeatable)
      --stateful-mode <mode>    Migrations/infra/CI/queue paths: "block", "flag", or "off" (default: "block")
      --stateful-path <glob>    Extra stateful glob added to the built-in list (repeatable)
      --stateful-ignore <glob>  Exempt a glob from stateful classification (repeatable)
      --provider <name>         LLM provider: "gemini", "vertex", "ollama", or "openrouter" (default: "gemini")
  -m, --model <name>            Model ID (default: "gemini-3.8-flash", "qwen2.5-coder:14b", or "anthropic/claude-sonnet-4")
      --api-key <key>           API key for Gemini or OpenRouter (prefer GEMINI_API_KEY / OPENROUTER_API_KEY)
      --vertex-project <id>     Google Cloud project ID for Vertex AI
      --vertex-location <loc>   Google Cloud region for Vertex AI (default: "us-central1")
      --ollama-url <url>        Ollama base URL (default: "http://127.0.0.1:11434")
      --openrouter-url <url>    OpenRouter API base URL (default: "https://openrouter.ai/api/v1")
      --openrouter-site-url <u> Optional HTTP-Referer URL sent to OpenRouter
      --openrouter-app-name <n> Optional X-Title header sent to OpenRouter (default: "Heimdall")
  -i, --max-iterations <n>      Max ReAct repair cycles, 1..25 (default: 8)
      --max-tokens <n>          Token budget ceiling, 1000..2000000 (default: 250000)
      --timeout <ms>            Command timeout in ms, 1000..300000 (default: 60000)
  -s, --sandbox <mode>          Execution sandbox: "local" or "docker" (default: "local")
      --docker-image <image>    Docker image for docker sandbox (default: "node:22-alpine")
  -d, --dry-run                 Simulate repair and roll back all changes
      --pass-env <var>          Allowlist an extra non-secret env var (repeatable)
      --create-pr               Commit, push, and open a GitHub PR on resolved repairs
      --pr-base <branch>        Base branch for created pull requests (default: "main")
      --pr-draft                Open created pull requests as drafts
      --github-repo <slug>      Target GitHub repository ("owner/repo")
      --report-html <path>      Write offline HTML diagnostic report
      --report-md <path>        Write Markdown diagnostic report
      --report-json <path>      Write JSON diagnostic report
  -f, --format <fmt>            Console output format: "pretty" or "json" (default: "pretty")
      --config <path>           Path to .heimdallrc.json configuration file
  -q, --quiet                   Suppress progress output
  -v, --verbose                 Show model reasoning and tool call previews

MCP Options:
  -t, --target <dir>            Target repository directory (default: ".")
  -c, --cmd <command>           Operator-locked test command (default: "npm test")
  -s, --sandbox <mode>          Execution sandbox: "local" or "docker" (default: "local")
      --docker-image <image>    Docker image for docker sandbox (default: "node:22-alpine")
      --timeout <ms>            Command timeout in ms, 1000..300000 (default: 60000)
      --pass-env <var>          Allowlist an extra non-secret env var (repeatable)
      --write-allow <glob>      Restrict writes to matching paths (repeatable)
      --stateful-mode <mode>    Stateful paths: "block", "flag", or "off" (default: "block")
      --stateful-path <glob>    Extra stateful glob (repeatable)
      --stateful-ignore <glob>  Exempt a glob from stateful classification (repeatable)

Observe Options:
      --observer-config <path>  Path to observer.json configuration file (required)
      --host <addr>             Override HTTP webhook bind host
      --port <port>             Override HTTP webhook listen port (0..65535)
      --docker-events           Enable Docker container die/oom event watcher

Bench Options:
      --models <list>           Comma-separated model IDs to evaluate
      --cases <list>            Comma-separated benchmark case IDs to run
      --provider <name>         LLM provider: "gemini", "vertex", "ollama", or "openrouter"
      --mock                    Run offline deterministic mock provider (0 API calls)
      --out-md <path>           Write Markdown benchmark scorecard
      --out-json <path>         Write JSON benchmark summary
  -i, --max-iterations <n>      Override per-case max iterations (1..25)
      --max-tokens <n>          Token budget ceiling per case (1000..2000000)

Global Options:
  -h, --help                    Show this help message
  -V, --version                 Print version and exit

Exit codes:
  0    Tests already passing, resolved, dry-run resolved, or clean shutdown
  1    Unresolved after max iterations, budget exceeded, or runtime error
  2    Invalid CLI arguments or configuration
  3    Escalated: repair required a stateful (out-of-repo) change and was refused
  130  Interrupted by SIGINT/SIGTERM
`;

const SUBCOMMANDS = new Set<CliCommand>(["repair", "mcp", "observe", "bench"]);

function parseStrictIntFlag(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new ConfigError(`Flag ${flagName} must be an integer, received "${raw}".`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new ConfigError(`Flag ${flagName} is outside safe integer range.`);
  }
  return value;
}

function parseIntRangeFlag(
  raw: string | undefined,
  flagName: string,
  min: number,
  max: number,
): number | undefined {
  const value = parseStrictIntFlag(raw, flagName);
  if (value === undefined) {
    return undefined;
  }
  if (value < min || value > max) {
    throw new ConfigError(`Flag ${flagName} must be between ${min} and ${max}, received ${value}.`);
  }
  return value;
}

function parseSandboxFlag(raw: string | undefined): SandboxMode | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "local" || raw === "docker") {
    return raw;
  }
  throw new ConfigError(`Flag --sandbox must be "local" or "docker", received "${raw}".`);
}

function parseVerificationModeFlag(raw: string | undefined): VerificationMode | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "gate" || raw === "warn") {
    return raw;
  }
  throw new ConfigError(`Flag --verification-mode must be "gate" or "warn", received "${raw}".`);
}

function parseStatefulModeFlag(raw: string | undefined): StatefulPathMode | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "block" || raw === "flag" || raw === "off") {
    return raw;
  }
  throw new ConfigError(
    `Flag --stateful-mode must be "block", "flag", or "off", received "${raw}".`,
  );
}

function parseFormatFlag(raw: string | undefined): OutputFormat | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "pretty" || raw === "json") {
    return raw;
  }
  throw new ConfigError(`Flag --format must be "pretty" or "json", received "${raw}".`);
}

function parseProviderFlag(raw: string | undefined): ProviderName | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "gemini" || raw === "vertex" || raw === "ollama" || raw === "openrouter") {
    return raw;
  }
  throw new ConfigError(
    `Flag --provider must be "gemini", "vertex", "ollama", or "openrouter", received "${raw}".`,
  );
}

function parseCommaListFlag(raw: string | undefined, flagName: string): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const items = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (items.length === 0) {
    throw new ConfigError(`Flag ${flagName} must contain at least one non-empty value.`);
  }
  return items;
}

function parseStringArray(raw: string | boolean | string[] | undefined): string[] | undefined {
  return Array.isArray(raw)
    ? raw.filter((entry): entry is string => typeof entry === "string")
    : undefined;
}

function parseSinglePositionalTarget(
  positionals: readonly string[],
  targetFlag: string | undefined,
): string | undefined {
  if (positionals.length > 1) {
    throw new ConfigError(
      `Expected at most one positional target directory, received ${positionals.length}.`,
    );
  }
  if (positionals.length === 1) {
    if (typeof targetFlag === "string") {
      throw new ConfigError("Cannot specify both positional target directory and --target.");
    }
    return positionals[0];
  }
  return undefined;
}

function runParseArgs(
  args: readonly string[],
  options: NonNullable<Parameters<typeof parseArgs>[0]>["options"],
): {
  values: Record<string, string | boolean | string[] | undefined>;
  positionals: string[];
} {
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options,
    });
    return {
      values: parsed.values as Record<string, string | boolean | string[] | undefined>,
      positionals: parsed.positionals,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Invalid CLI arguments: ${message}`, { cause: error });
  }
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const firstArg = argv[0];
  let command: CliCommand = "repair";
  let restArgv = argv;

  if (firstArg !== undefined && SUBCOMMANDS.has(firstArg as CliCommand)) {
    command = firstArg as CliCommand;
    restArgv = argv.slice(1);
  }

  if (command === "mcp") {
    const { values, positionals } = runParseArgs(restArgv, {
      target: { type: "string", short: "t" },
      cmd: { type: "string", short: "c" },
      sandbox: { type: "string", short: "s" },
      "docker-image": { type: "string" },
      timeout: { type: "string" },
      "pass-env": { type: "string", multiple: true },
      "write-allow": { type: "string", multiple: true },
      "stateful-mode": { type: "string" },
      "stateful-path": { type: "string", multiple: true },
      "stateful-ignore": { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "V" },
    });

    const positionalTarget = parseSinglePositionalTarget(
      positionals,
      values.target as string | undefined,
    );

    const mcp: McpCliOptions = {
      targetDir: (values.target as string | undefined) ?? positionalTarget,
      testCommand: values.cmd as string | undefined,
      sandbox: parseSandboxFlag(values.sandbox as string | undefined),
      dockerImage: values["docker-image"] as string | undefined,
      commandTimeoutMs: parseStrictIntFlag(values.timeout as string | undefined, "--timeout"),
      passEnv: parseStringArray(values["pass-env"]),
      writeAllowlist: parseStringArray(values["write-allow"]),
      statefulPathMode: parseStatefulModeFlag(values["stateful-mode"] as string | undefined),
      statefulPathPatterns: parseStringArray(values["stateful-path"]),
      statefulPathIgnore: parseStringArray(values["stateful-ignore"]),
    };

    return {
      command: "mcp",
      help: Boolean(values.help),
      version: Boolean(values.version),
      flags: {},
      mcp,
      observe: {},
      bench: { mock: false },
    };
  }

  if (command === "observe") {
    const { values, positionals } = runParseArgs(restArgv, {
      "observer-config": { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      "docker-events": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "V" },
    });

    if (positionals.length > 0) {
      throw new ConfigError(
        `Unexpected positional argument(s) for "observe": ${positionals.join(", ")}.`,
      );
    }

    const observe: ObserveCliOptions = {
      observerConfigPath: values["observer-config"] as string | undefined,
      host: values.host as string | undefined,
      port: parseIntRangeFlag(values.port as string | undefined, "--port", 0, 65_535),
      dockerEvents: values["docker-events"] as boolean | undefined,
    };

    return {
      command: "observe",
      help: Boolean(values.help),
      version: Boolean(values.version),
      flags: {},
      mcp: {},
      observe,
      bench: { mock: false },
    };
  }

  if (command === "bench") {
    const { values, positionals } = runParseArgs(restArgv, {
      models: { type: "string" },
      cases: { type: "string" },
      provider: { type: "string" },
      mock: { type: "boolean" },
      "out-md": { type: "string" },
      "out-json": { type: "string" },
      "max-iterations": { type: "string", short: "i" },
      "max-tokens": { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "V" },
    });

    if (positionals.length > 0) {
      throw new ConfigError(
        `Unexpected positional argument(s) for "bench": ${positionals.join(", ")}.`,
      );
    }

    const bench: BenchCliOptions = {
      models: parseCommaListFlag(values.models as string | undefined, "--models"),
      cases: parseCommaListFlag(values.cases as string | undefined, "--cases"),
      provider: parseProviderFlag(values.provider as string | undefined),
      mock: Boolean(values.mock),
      outMd: values["out-md"] as string | undefined,
      outJson: values["out-json"] as string | undefined,
      maxIterations: parseIntRangeFlag(
        values["max-iterations"] as string | undefined,
        "--max-iterations",
        1,
        25,
      ),
      maxTokens: parseIntRangeFlag(
        values["max-tokens"] as string | undefined,
        "--max-tokens",
        1000,
        2_000_000,
      ),
    };

    return {
      command: "bench",
      help: Boolean(values.help),
      version: Boolean(values.version),
      flags: {},
      mcp: {},
      observe: {},
      bench,
    };
  }

  const { values, positionals } = runParseArgs(restArgv, {
    target: { type: "string", short: "t" },
    cmd: { type: "string", short: "c" },
    "verify-cmd": { type: "string" },
    "verification-mode": { type: "string" },
    "write-allow": { type: "string", multiple: true },
    "stateful-mode": { type: "string" },
    "stateful-path": { type: "string", multiple: true },
    "stateful-ignore": { type: "string", multiple: true },
    provider: { type: "string" },
    model: { type: "string", short: "m" },
    "api-key": { type: "string" },
    "vertex-project": { type: "string" },
    "vertex-location": { type: "string" },
    "ollama-url": { type: "string" },
    "openrouter-url": { type: "string" },
    "openrouter-site-url": { type: "string" },
    "openrouter-app-name": { type: "string" },
    "max-iterations": { type: "string", short: "i" },
    "max-tokens": { type: "string" },
    timeout: { type: "string" },
    sandbox: { type: "string", short: "s" },
    "docker-image": { type: "string" },
    "dry-run": { type: "boolean", short: "d" },
    "pass-env": { type: "string", multiple: true },
    "create-pr": { type: "boolean" },
    "pr-base": { type: "string" },
    "pr-draft": { type: "boolean" },
    "github-repo": { type: "string" },
    "report-html": { type: "string" },
    "report-md": { type: "string" },
    "report-json": { type: "string" },
    format: { type: "string", short: "f" },
    config: { type: "string" },
    quiet: { type: "boolean", short: "q" },
    verbose: { type: "boolean", short: "v" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "V" },
  });

  const positionalTarget = parseSinglePositionalTarget(
    positionals,
    values.target as string | undefined,
  );

  const flags: CliConfigFlags = {
    targetDir: (values.target as string | undefined) ?? positionalTarget,
    testCommand: values.cmd as string | undefined,
    verifyCommand: values["verify-cmd"] as string | undefined,
    verificationMode: parseVerificationModeFlag(values["verification-mode"] as string | undefined),
    writeAllowlist: parseStringArray(values["write-allow"]),
    statefulPathMode: parseStatefulModeFlag(values["stateful-mode"] as string | undefined),
    statefulPathPatterns: parseStringArray(values["stateful-path"]),
    statefulPathIgnore: parseStringArray(values["stateful-ignore"]),
    provider: parseProviderFlag(values.provider as string | undefined),
    model: values.model as string | undefined,
    apiKey: values["api-key"] as string | undefined,
    vertexProject: values["vertex-project"] as string | undefined,
    vertexLocation: values["vertex-location"] as string | undefined,
    ollamaBaseUrl: values["ollama-url"] as string | undefined,
    openRouterBaseUrl: values["openrouter-url"] as string | undefined,
    openRouterSiteUrl: values["openrouter-site-url"] as string | undefined,
    openRouterAppName: values["openrouter-app-name"] as string | undefined,
    maxIterations: parseStrictIntFlag(
      values["max-iterations"] as string | undefined,
      "--max-iterations",
    ),
    maxTokenBudget: parseStrictIntFlag(values["max-tokens"] as string | undefined, "--max-tokens"),
    commandTimeoutMs: parseStrictIntFlag(values.timeout as string | undefined, "--timeout"),
    sandbox: parseSandboxFlag(values.sandbox as string | undefined),
    dockerImage: values["docker-image"] as string | undefined,
    dryRun: values["dry-run"] as boolean | undefined,
    passEnv: parseStringArray(values["pass-env"]),
    createPr: values["create-pr"] as boolean | undefined,
    prBase: values["pr-base"] as string | undefined,
    prDraft: values["pr-draft"] as boolean | undefined,
    githubRepo: values["github-repo"] as string | undefined,
    reportHtml: values["report-html"] as string | undefined,
    reportMarkdown: values["report-md"] as string | undefined,
    reportJson: values["report-json"] as string | undefined,
    outputFormat: parseFormatFlag(values.format as string | undefined),
    configPath: values.config as string | undefined,
    quiet: values.quiet as boolean | undefined,
    verbose: values.verbose as boolean | undefined,
  };

  return {
    command: "repair",
    help: Boolean(values.help),
    version: Boolean(values.version),
    flags,
    mcp: {},
    observe: {},
    bench: { mock: false },
  };
}
