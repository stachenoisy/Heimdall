import { describe, expect, it } from "vitest";
import {
  buildSafetySummary,
  isNarrowVerificationCommand,
} from "../../src/security/verification.js";

describe("isNarrowVerificationCommand", () => {
  it("flags single-file and filtered test commands as narrow", () => {
    const narrowCommands = [
      "npx vitest run tests/auth.test.ts",
      "node --test test/rate-limiter.spec.js",
      "pytest tests/test_billing.py",
      "pytest -k test_login",
      "pytest tests/test_auth.py::test_token",
      "go test -run TestHandleWebhook ./...",
      "jest --testNamePattern 'trims bearer'",
      "mocha --grep auth",
      "npm test -- --filter auth",
    ];

    for (const cmd of narrowCommands) {
      expect(isNarrowVerificationCommand(cmd), cmd).toBe(true);
    }
  });

  it("treats broad suite commands as broad", () => {
    const broadCommands = [
      "npm test",
      "npm run test",
      "npx vitest run",
      "node --test",
      "pytest",
      "go test ./...",
      "cargo test",
    ];

    for (const cmd of broadCommands) {
      expect(isNarrowVerificationCommand(cmd), cmd).toBe(false);
    }
  });
});

describe("buildSafetySummary", () => {
  it("emits structured warnings for local sandbox, narrow verification, failing warn-mode gate, and flagged stateful paths", () => {
    const summary = buildSafetySummary({
      sandboxMode: "local",
      testCommand: "npx vitest run tests/auth.test.ts",
      verifyCommand: "npx vitest run tests/auth.test.ts",
      verifyCommandExplicit: false,
      verificationMode: "warn",
      statefulPathMode: "flag",
      writeAllowlist: ["src/**"],
      statefulPathHits: [
        { path: "migrations/001.sql", pattern: "**/migrations/**", action: "flagged", cycle: 1 },
      ],
      touchedFiles: ["migrations/001.sql"],
      resolvedWithFailingVerify: true,
    });

    expect(summary.networkIsolated).toBe(false);
    expect(summary.verificationScope).toBe("narrow");
    const codes = summary.warnings.map((w) => w.code);
    expect(codes).toContain("local_sandbox_side_effects");
    expect(codes).toContain("narrow_verification");
    expect(codes).toContain("verify_command_failed");
    expect(codes).toContain("stateful_paths_flagged");
  });

  it("emits zero warnings for docker sandbox with broad verify command and clean block mode", () => {
    const summary = buildSafetySummary({
      sandboxMode: "docker",
      testCommand: "npx vitest run tests/auth.test.ts",
      verifyCommand: "npm test",
      verifyCommandExplicit: true,
      verificationMode: "gate",
      statefulPathMode: "block",
      writeAllowlist: null,
      statefulPathHits: [],
      touchedFiles: ["src/auth.ts"],
      resolvedWithFailingVerify: false,
    });

    expect(summary.networkIsolated).toBe(true);
    expect(summary.verificationScope).toBe("broad");
    expect(summary.warnings).toEqual([]);
  });
});
