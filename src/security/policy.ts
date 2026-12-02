import { SecurityViolationError } from "../errors.js";
import type { SecurityPolicy } from "../types.js";

const DEFAULT_DENIED_PATH_SEGMENTS: readonly string[] = [".git", "node_modules", ".hg", ".svn"];

const DEFAULT_DENIED_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env$/i,
  /^\.env\.(?!(?:example|sample|template)$).*$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /^id_rsa.*/i,
  /^id_ed25519.*/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /^credentials.*/i,
];

export const DEFAULT_SECURITY_POLICY: SecurityPolicy = {
  maxFileReadBytes: 262_144,
  maxFileWriteBytes: 262_144,
  maxWriteOperations: 20,
  maxListEntries: 300,
  maxScanEntries: 2000,
  maxScanDepth: 12,
  maxSearchMatches: 100,
  maxSearchFiles: 500,
  deniedPathSegments: DEFAULT_DENIED_PATH_SEGMENTS,
  deniedFilePatterns: DEFAULT_DENIED_FILE_PATTERNS,
};

export function createSecurityPolicy(overrides?: Partial<SecurityPolicy>): SecurityPolicy {
  if (!overrides) {
    return {
      ...DEFAULT_SECURITY_POLICY,
      deniedPathSegments: [...DEFAULT_SECURITY_POLICY.deniedPathSegments],
      deniedFilePatterns: [...DEFAULT_SECURITY_POLICY.deniedFilePatterns],
    };
  }

  return {
    ...DEFAULT_SECURITY_POLICY,
    ...overrides,
    deniedPathSegments: overrides.deniedPathSegments
      ? [...overrides.deniedPathSegments]
      : [...DEFAULT_SECURITY_POLICY.deniedPathSegments],
    deniedFilePatterns: overrides.deniedFilePatterns
      ? [...overrides.deniedFilePatterns]
      : [...DEFAULT_SECURITY_POLICY.deniedFilePatterns],
  };
}

function matchesPattern(pattern: RegExp, target: string): boolean {
  // Reset stateful global/sticky cursors in case a caller supplied /g or /y patterns.
  if (pattern.global || pattern.sticky) {
    pattern.lastIndex = 0;
  }
  return pattern.test(target);
}

export function assertPathAllowed(relativePosixPath: string, policy: SecurityPolicy): void {
  const normalized = relativePosixPath.replace(/\\/g, "/");
  if (normalized === "" || normalized === ".") {
    return;
  }

  const segments = normalized.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  const deniedSegments = new Set(policy.deniedPathSegments.map((segment) => segment.toLowerCase()));

  for (const segment of segments) {
    if (deniedSegments.has(segment.toLowerCase())) {
      throw new SecurityViolationError(
        "denied_path_segment",
        `Access to path segment "${segment}" is denied by security policy.`,
      );
    }

    for (const pattern of policy.deniedFilePatterns) {
      if (matchesPattern(pattern, segment)) {
        throw new SecurityViolationError(
          "denied_file_pattern",
          `Access to sensitive path "${relativePosixPath}" is denied by security policy.`,
        );
      }
    }
  }
}
