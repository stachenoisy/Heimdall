import { createHash } from "node:crypto";
import { SecurityViolationError } from "../errors.js";
import type { StatefulPathMode, WriteScopeOptions } from "../types.js";

export const STATEFUL_POLICY_VERSION = "1.0.0";

/**
 * Built-in globs for files whose effect lives outside the repository once merged:
 * database migrations and schemas, infrastructure-as-code, container and deployment
 * manifests, CI pipelines, queue definitions, seeds, and production configuration.
 *
 * Heimdall's transaction can restore these files byte-for-byte, but it cannot undo
 * what they do after a merge (an applied migration, a provisioned resource, a
 * re-routed queue). By default such repairs are refused and escalated to a human.
 */
export const DEFAULT_STATEFUL_PATH_PATTERNS: readonly string[] = [
  // Database migrations, schemas, seeds
  "**/migrations/**",
  "**/migrate/**",
  "**/alembic/**",
  "**/flyway/**",
  "**/liquibase/**",
  "**/seeds/**",
  "**/seeders/**",
  "*.sql",
  "*.prisma",
  // Infrastructure as code
  "**/terraform/**",
  "**/infra/**",
  "**/infrastructure/**",
  "*.tf",
  "*.tfvars",
  "*.hcl",
  "**/pulumi/**",
  "Pulumi*.yaml",
  "**/cdk/**",
  // Containers and orchestration
  "Dockerfile",
  "Dockerfile.*",
  "*.dockerfile",
  "docker-compose*.yml",
  "docker-compose*.yaml",
  "compose.yml",
  "compose.yaml",
  "**/k8s/**",
  "**/kubernetes/**",
  "**/helm/**",
  "**/charts/**",
  "**/kustomize/**",
  "serverless.yml",
  "serverless.yaml",
  // CI/CD pipelines
  "**/.github/workflows/**",
  ".gitlab-ci.yml",
  "**/.circleci/**",
  "Jenkinsfile",
  "azure-pipelines.yml",
  // Queues and messaging configuration
  "**/queues/**",
  "*queue*.json",
  "*queue*.yml",
  "*queue*.yaml",
  "*queue*.toml",
  // Production configuration
  "**/config/production.*",
  "**/config/prod.*",
  "appsettings.Production.json",
  "application-prod*.yml",
  "application-prod*.yaml",
  "application-prod*.properties",
];

export const MAX_SCOPE_PATTERNS = 256;
export const MAX_SCOPE_PATTERN_LENGTH = 256;

export interface ResolvedWriteScope {
  readonly policyVersion: string;
  readonly rulesetHash: string;
  readonly mode: StatefulPathMode;
  readonly allowlist: readonly string[] | null;
  readonly statefulPatterns: readonly string[];
  readonly extraStatefulPatterns: readonly string[];
  readonly ignorePatterns: readonly string[];
}

export type WriteClassification =
  | { readonly kind: "ok" }
  | { readonly kind: "flagged"; readonly pattern: string };

interface CompiledPattern {
  readonly source: string;
  readonly regex: RegExp;
}

function escapeRegexChar(char: string): string {
  return /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

/**
 * Compiles a small, predictable glob dialect into an anchored, case-insensitive RegExp.
 * Supported: `**` (any number of path segments), `*` (within one segment), `?` (one char).
 * Patterns without a `/` match the basename at any depth (`*.sql` == `**\/*.sql`).
 */
export function compileGlob(pattern: string): RegExp {
  if (typeof pattern !== "string") {
    throw new TypeError("Glob pattern must be a string.");
  }
  let normalized = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized.length === 0) {
    throw new TypeError("Glob pattern must not be empty.");
  }
  if (normalized.length > MAX_SCOPE_PATTERN_LENGTH) {
    throw new TypeError(`Glob pattern exceeds ${MAX_SCOPE_PATTERN_LENGTH} characters.`);
  }
  if (normalized.startsWith("/")) {
    normalized = normalized.slice(1);
  }
  if (normalized.endsWith("/")) {
    normalized = `${normalized}**`;
  }
  if (!normalized.includes("/")) {
    normalized = `**/${normalized}`;
  }

  let out = "";
  let i = 0;
  while (i < normalized.length) {
    const char = normalized[i] as string;
    if (char === "*") {
      if (normalized[i + 1] === "*") {
        const prevIsBoundary = i === 0 || normalized[i - 1] === "/";
        const next = normalized[i + 2];
        if (prevIsBoundary && next === "/") {
          // "**/" -> zero or more leading directories
          out += "(?:[^/]*/)*";
          i += 3;
          continue;
        }
        if (prevIsBoundary && next === undefined) {
          // trailing "**" -> anything below
          out += ".*";
          i += 2;
          continue;
        }
        out += "[^/]*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    out += escapeRegexChar(char);
    i += 1;
  }

  return new RegExp(`^${out}$`, "i");
}

function compileAll(patterns: readonly string[]): CompiledPattern[] {
  return patterns.map((source) => ({ source, regex: compileGlob(source) }));
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function computeStatefulRulesetHash(input: {
  readonly policyVersion: string;
  readonly mode: StatefulPathMode;
  readonly statefulPatterns: readonly string[];
  readonly ignorePatterns: readonly string[];
}): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(input), "utf8").digest("hex")}`;
}

export function resolveWriteScope(options?: WriteScopeOptions): ResolvedWriteScope {
  const extra = options?.statefulPathPatterns ?? [];
  const ignore = options?.statefulPathIgnore ?? [];
  const allowlist = options?.writeAllowlist;

  const total = extra.length + ignore.length + (allowlist?.length ?? 0);
  if (total > MAX_SCOPE_PATTERNS) {
    throw new TypeError(`Write scope accepts at most ${MAX_SCOPE_PATTERNS} patterns in total.`);
  }

  const mode = options?.statefulPathMode ?? "block";
  const statefulPatterns = [...DEFAULT_STATEFUL_PATH_PATTERNS, ...extra];
  const ignorePatterns = [...ignore];

  return {
    policyVersion: STATEFUL_POLICY_VERSION,
    rulesetHash: computeStatefulRulesetHash({
      policyVersion: STATEFUL_POLICY_VERSION,
      mode,
      statefulPatterns,
      ignorePatterns,
    }),
    mode,
    allowlist: allowlist && allowlist.length > 0 ? [...allowlist] : null,
    statefulPatterns,
    extraStatefulPatterns: [...extra],
    ignorePatterns,
  };
}

/**
 * Deterministic write-scope gate applied by the tool executor before every mutation.
 * Throws `SecurityViolationError` for allowlist denials and blocked stateful paths.
 */
export class WriteScopeGuard {
  private readonly scope: ResolvedWriteScope;
  private readonly allowlist: CompiledPattern[] | null;
  private readonly stateful: CompiledPattern[];
  private readonly ignore: CompiledPattern[];

  constructor(options?: WriteScopeOptions) {
    this.scope = resolveWriteScope(options);
    this.allowlist = this.scope.allowlist ? compileAll(this.scope.allowlist) : null;
    this.stateful = compileAll(this.scope.statefulPatterns);
    this.ignore = compileAll(this.scope.ignorePatterns);
  }

  public getScope(): ResolvedWriteScope {
    return this.scope;
  }

  /** Returns the first stateful pattern matching the path, honouring the ignore list. */
  public matchStateful(relativePath: string): string | undefined {
    if (this.scope.mode === "off") {
      return undefined;
    }
    const target = normalizeRelativePath(relativePath);
    if (this.ignore.some((entry) => entry.regex.test(target))) {
      return undefined;
    }
    return this.stateful.find((entry) => entry.regex.test(target))?.source;
  }

  public isAllowlisted(relativePath: string): boolean {
    if (!this.allowlist) {
      return true;
    }
    const target = normalizeRelativePath(relativePath);
    return this.allowlist.some((entry) => entry.regex.test(target));
  }

  public matchAllowlist(relativePath: string): string | undefined {
    if (!this.allowlist) {
      return undefined;
    }
    const target = normalizeRelativePath(relativePath);
    return this.allowlist.find((entry) => entry.regex.test(target))?.source;
  }

  public checkPath(relativePath: string): {
    readonly allowlistStatus: "allowed" | "unrestricted" | "denied";
    readonly matchedAllowlistPattern?: string;
    readonly statefulPattern?: string;
  } {
    const matchedAllowlistPattern = this.matchAllowlist(relativePath);
    const allowlistStatus: "allowed" | "unrestricted" | "denied" = !this.allowlist
      ? "unrestricted"
      : matchedAllowlistPattern !== undefined
        ? "allowed"
        : "denied";
    const statefulPattern = this.matchStateful(relativePath);
    return {
      allowlistStatus,
      ...(matchedAllowlistPattern !== undefined ? { matchedAllowlistPattern } : {}),
      ...(statefulPattern !== undefined ? { statefulPattern } : {}),
    };
  }

  public assertWritable(relativePath: string): WriteClassification {
    if (!this.isAllowlisted(relativePath)) {
      throw new SecurityViolationError(
        "write_allowlist_denied",
        `Write to "${relativePath}" is outside the operator write allowlist.`,
      );
    }

    const pattern = this.matchStateful(relativePath);
    if (pattern === undefined) {
      return { kind: "ok" };
    }

    if (this.scope.mode === "block") {
      throw new StatefulPathBlockedError(relativePath, pattern);
    }
    return { kind: "flagged", pattern };
  }
}

export class StatefulPathBlockedError extends SecurityViolationError {
  public readonly path: string;
  public readonly pattern: string;

  constructor(relativePath: string, pattern: string) {
    super(
      "stateful_path_blocked",
      `Write to "${relativePath}" was refused: it matches stateful pattern "${pattern}" (migrations, infrastructure, deployment, CI, or queue configuration). Heimdall cannot roll back the out-of-repo effects of such changes, so this repair must be escalated to a human.`,
    );
    this.path = relativePath;
    this.pattern = pattern;
  }
}
