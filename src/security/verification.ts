import { createHash } from "node:crypto";
import type {
  ExecutionResult,
  SafetySummary,
  SafetyWarning,
  SandboxMode,
  StatefulPathHit,
  StatefulPathMode,
  TouchedFileCheck,
  VerificationMode,
} from "../types.js";

export function hashExecutionOutput(result: ExecutionResult): string {
  const payload = JSON.stringify({
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    truncated: result.truncated,
    stdout: result.stdout,
    stderr: result.stderr,
  });
  return `sha256:${createHash("sha256").update(payload, "utf8").digest("hex")}`;
}

/**
 * Heuristics that suggest a command only exercises a single test file or a
 * filtered subset. A repair verified only against such a command can pass the
 * failing test while breaking a neighbour, so it is reported as "narrow".
 */
const NARROW_COMMAND_PATTERNS: readonly RegExp[] = [
  /[\w./\\-]+\.(?:test|spec)\.[cm]?[jt]sx?\b/i,
  /(?:^|[\s/\\])test_[\w-]+\.py\b/i,
  /[\w-]+_test\.(?:py|go|rb)\b/i,
  /[\w-]+_spec\.rb\b/i,
  /[\w-]+Test\.(?:java|kt|cs)\b/,
  /::/,
  /(?:^|\s)-k\s/,
  /(?:^|\s)-t\s/,
  /(?:^|\s)-g\s/,
  /(?:^|\s)-run\s/,
  /--testNamePattern\b/,
  /--grep\b/,
  /--filter\b/,
  /--tests?\s/,
  /\bit\.only\b|\bdescribe\.only\b/,
];

export function isNarrowVerificationCommand(command: string): boolean {
  return NARROW_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}

export interface SafetySummaryInput {
  readonly sandboxMode: SandboxMode;
  readonly testCommand: string;
  readonly verifyCommand: string;
  readonly verifyCommandExplicit: boolean;
  readonly verificationMode: VerificationMode;
  readonly verifyGate?: ExecutionResult;
  readonly initialFailure?: ExecutionResult;
  readonly finalTestRun?: ExecutionResult;
  readonly statefulPathMode: StatefulPathMode;
  readonly statefulPolicyVersion?: string;
  readonly statefulRulesetHash?: string;
  readonly extraStatefulPatterns?: readonly string[];
  readonly writeAllowlist: readonly string[] | null;
  readonly statefulPathHits: readonly StatefulPathHit[];
  readonly touchedFiles: readonly string[];
  readonly touchedFileChecks?: readonly TouchedFileCheck[];
  readonly resolvedWithFailingVerify: boolean;
}

export function buildSafetySummary(input: SafetySummaryInput): SafetySummary {
  const warnings: SafetyWarning[] = [];
  const narrow = isNarrowVerificationCommand(input.verifyCommand);

  if (input.sandboxMode === "local") {
    warnings.push({
      code: "local_sandbox_side_effects",
      message:
        "Local sandbox: side effects of the test command itself (local databases, caches, files written outside the agent's edits) are not rolled back. Use --sandbox docker for network-isolated verification.",
    });
  }

  if (narrow) {
    warnings.push({
      code: "narrow_verification",
      message: input.verifyCommandExplicit
        ? "The verify command appears to target a single test or a filtered subset. A repair can pass it while breaking neighbouring tests."
        : "Verification reused a test command that appears to target a single test or a filtered subset. Set --verify-cmd to the full suite so neighbouring regressions block resolution.",
    });
  }

  if (input.resolvedWithFailingVerify) {
    warnings.push({
      code: "verify_command_failed",
      message:
        "The verify command failed but verification mode is 'warn', so the repair was still accepted. Review the verify output before merging.",
    });
  }

  if (input.statefulPathHits.some((hit) => hit.action === "flagged")) {
    warnings.push({
      code: "stateful_paths_flagged",
      message:
        "This repair modifies files that describe state outside the repository (migrations, infrastructure, deployment, CI, or queues). Rollback restores the files, not their external effects once merged.",
    });
  }

  if (input.statefulPathMode === "off") {
    warnings.push({
      code: "stateful_classification_disabled",
      message: "Stateful path classification is disabled (statefulPathMode=off).",
    });
  }

  return {
    sandboxMode: input.sandboxMode,
    networkIsolated: input.sandboxMode === "docker",
    testCommand: input.testCommand,
    verifyCommand: input.verifyCommand,
    verificationMode: input.verificationMode,
    verificationScope: narrow ? "narrow" : "broad",
    ...(input.verifyGate ? { verifyGate: input.verifyGate } : {}),
    ...(input.initialFailure
      ? { initialFailureHash: hashExecutionOutput(input.initialFailure) }
      : {}),
    ...(input.finalTestRun ? { testOutputHash: hashExecutionOutput(input.finalTestRun) } : {}),
    ...(input.verifyGate ? { verifyOutputHash: hashExecutionOutput(input.verifyGate) } : {}),
    statefulPathMode: input.statefulPathMode,
    ...(input.statefulPolicyVersion !== undefined
      ? { statefulPolicyVersion: input.statefulPolicyVersion }
      : {}),
    ...(input.statefulRulesetHash !== undefined
      ? { statefulRulesetHash: input.statefulRulesetHash }
      : {}),
    ...(input.extraStatefulPatterns !== undefined
      ? { extraStatefulPatterns: input.extraStatefulPatterns }
      : {}),
    writeAllowlist: input.writeAllowlist,
    statefulPathHits: input.statefulPathHits,
    touchedFiles: input.touchedFiles,
    ...(input.touchedFileChecks !== undefined
      ? { touchedFileChecks: input.touchedFileChecks }
      : {}),
    warnings,
  };
}
