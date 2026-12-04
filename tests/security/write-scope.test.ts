import { describe, expect, it } from "vitest";
import { SecurityViolationError } from "../../src/errors.js";
import {
  compileGlob,
  computeStatefulRulesetHash,
  DEFAULT_STATEFUL_PATH_PATTERNS,
  STATEFUL_POLICY_VERSION,
  StatefulPathBlockedError,
  WriteScopeGuard,
} from "../../src/security/write-scope.js";

describe("compileGlob", () => {
  it("matches recursive globs, single-segment wildcards, and basenames at any depth", () => {
    expect(compileGlob("src/**").test("src/a.ts")).toBe(true);
    expect(compileGlob("src/**").test("src/deep/nested/b.ts")).toBe(true);
    expect(compileGlob("src/**").test("tests/a.test.ts")).toBe(false);

    expect(compileGlob("*.sql").test("init.sql")).toBe(true);
    expect(compileGlob("*.sql").test("db/migrations/001_init.sql")).toBe(true);
    expect(compileGlob("*.sql").test("db/migrations/001_init.ts")).toBe(false);

    expect(compileGlob("**/migrations/**").test("migrations/001.js")).toBe(true);
    expect(compileGlob("**/migrations/**").test("packages/api/migrations/001.js")).toBe(true);
    expect(compileGlob("**/migrations/**").test("src/migration-helper.ts")).toBe(false);

    expect(compileGlob("src/?.ts").test("src/a.ts")).toBe(true);
    expect(compileGlob("src/?.ts").test("src/ab.ts")).toBe(false);
  });

  it("rejects empty or oversized globs", () => {
    expect(() => compileGlob("")).toThrow(TypeError);
    expect(() => compileGlob("   ")).toThrow(TypeError);
    expect(() => compileGlob("a".repeat(300))).toThrow(TypeError);
  });
});

describe("WriteScopeGuard", () => {
  it("blocks built-in stateful paths by default (migrations, infra, CI, queues, prod config)", () => {
    const guard = new WriteScopeGuard();
    expect(DEFAULT_STATEFUL_PATH_PATTERNS.length).toBeGreaterThan(20);

    const statefulSamples = [
      "db/migrations/2026_add_users.ts",
      "migrations/001_init.sql",
      "prisma/schema.prisma",
      "infra/main.tf",
      "terraform/prod.tfvars",
      "Dockerfile",
      "docker-compose.prod.yml",
      "k8s/deployment.yaml",
      ".github/workflows/deploy.yml",
      "queues/orders.json",
      "config/queue-topology.yaml",
      "config/production.json",
      "application-prod.yml",
    ];

    for (const sample of statefulSamples) {
      expect(() => guard.assertWritable(sample)).toThrow(StatefulPathBlockedError);
    }

    expect(guard.assertWritable("src/auth/token.ts")).toEqual({ kind: "ok" });
    expect(guard.assertWritable("tests/auth.test.ts")).toEqual({ kind: "ok" });
  });

  it("flags stateful paths in flag mode and skips classification in off mode", () => {
    const flagGuard = new WriteScopeGuard({ statefulPathMode: "flag" });
    const result = flagGuard.assertWritable("db/migrations/002_add_index.sql");
    expect(result.kind).toBe("flagged");
    if (result.kind === "flagged") {
      expect(result.pattern).toBe("**/migrations/**");
    }

    const offGuard = new WriteScopeGuard({ statefulPathMode: "off" });
    expect(offGuard.assertWritable("db/migrations/002_add_index.sql")).toEqual({ kind: "ok" });
  });

  it("supports extra stateful patterns and ignore exemptions", () => {
    const guard = new WriteScopeGuard({
      statefulPathPatterns: ["**/billing-rules/**"],
      statefulPathIgnore: ["src/infra/**"],
    });

    expect(() => guard.assertWritable("services/billing-rules/rates.json")).toThrow(
      StatefulPathBlockedError,
    );
    expect(guard.assertWritable("src/infra/logger.ts")).toEqual({ kind: "ok" });
  });

  it("enforces optional per-repo writeAllowlist before stateful checks", () => {
    const guard = new WriteScopeGuard({
      writeAllowlist: ["src/**", "tests/**"],
    });

    expect(guard.assertWritable("src/math.ts")).toEqual({ kind: "ok" });
    expect(guard.assertWritable("tests/math.test.ts")).toEqual({ kind: "ok" });

    try {
      guard.assertWritable("scripts/release.js");
      expect.unreachable("Expected write_allowlist_denied");
    } catch (err) {
      expect(err).toBeInstanceOf(SecurityViolationError);
      expect((err as SecurityViolationError).rule).toBe("write_allowlist_denied");
    }

    // Even inside src/, a stateful file is still blocked unless ignored.
    expect(() => guard.assertWritable("src/migrations/001.ts")).toThrow(StatefulPathBlockedError);
  });

  it("exposes STATEFUL_POLICY_VERSION, deterministic rulesetHash, matchAllowlist, and checkPath", () => {
    expect(STATEFUL_POLICY_VERSION).toBe("1.0.0");

    const guardA = new WriteScopeGuard({
      writeAllowlist: ["src/**", "tests/**"],
      statefulPathPatterns: ["**/queues/**"],
    });
    const guardB = new WriteScopeGuard({
      writeAllowlist: ["src/**", "tests/**"],
      statefulPathPatterns: ["**/queues/**"],
    });
    const guardDiffIgnore = new WriteScopeGuard({
      statefulPathPatterns: ["**/queues/**"],
      statefulPathIgnore: ["src/infra/**"],
    });

    expect(guardA.getScope().policyVersion).toBe(STATEFUL_POLICY_VERSION);
    expect(guardA.getScope().rulesetHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(guardA.getScope().rulesetHash).toBe(guardB.getScope().rulesetHash);
    expect(guardA.getScope().rulesetHash).not.toBe(guardDiffIgnore.getScope().rulesetHash);

    const directHash = computeStatefulRulesetHash({
      policyVersion: STATEFUL_POLICY_VERSION,
      mode: "block",
      statefulPatterns: guardA.getScope().statefulPatterns,
      ignorePatterns: [],
    });
    expect(directHash).toBe(guardA.getScope().rulesetHash);

    expect(guardA.matchAllowlist("src/auth/token.ts")).toBe("src/**");
    expect(guardA.matchAllowlist("scripts/deploy.sh")).toBeUndefined();

    expect(guardA.checkPath("src/auth/token.ts")).toEqual({
      allowlistStatus: "allowed",
      matchedAllowlistPattern: "src/**",
    });
    expect(guardA.checkPath("migrations/001.sql")).toEqual({
      allowlistStatus: "denied",
      statefulPattern: "**/migrations/**",
    });
    expect(guardDiffIgnore.checkPath("src/infra/logger.ts")).toEqual({
      allowlistStatus: "unrestricted",
    });
  });
});
