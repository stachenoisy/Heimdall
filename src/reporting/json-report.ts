import { redactSecrets } from "../security/redactor.js";
import type {
  CycleRecord,
  ExecutionResult,
  FilePatch,
  RepairReport,
  SecurityEvent,
} from "../types.js";

function sanitizeExecutionResult(result: ExecutionResult): ExecutionResult {
  return {
    ...result,
    stdout: redactSecrets(result.stdout),
    stderr: redactSecrets(result.stderr),
  };
}

function sanitizeCycleRecord(cycle: CycleRecord): CycleRecord {
  return {
    ...cycle,
    reasoning: cycle.reasoning !== undefined ? redactSecrets(cycle.reasoning) : undefined,
    toolCalls: cycle.toolCalls.map((call) => ({
      ...call,
      argsPreview: redactSecrets(call.argsPreview),
    })),
    verificationRun: cycle.verificationRun
      ? sanitizeExecutionResult(cycle.verificationRun)
      : undefined,
  };
}

function sanitizeFilePatch(patch: FilePatch): FilePatch {
  return {
    ...patch,
    unifiedDiff: redactSecrets(patch.unifiedDiff),
  };
}

function sanitizeSecurityEvent(event: SecurityEvent): SecurityEvent {
  return {
    ...event,
    detail: redactSecrets(event.detail),
  };
}

/**
 * Applies a defensive secret-redaction pass across all text fields of a
 * RepairReport prior to serialization.
 */
export function sanitizeReportForOutput(report: RepairReport): RepairReport {
  return {
    ...report,
    targetDir: redactSecrets(report.targetDir),
    testCommand: redactSecrets(report.testCommand),
    failureReason:
      report.failureReason !== undefined ? redactSecrets(report.failureReason) : undefined,
    initialFailure: sanitizeExecutionResult(report.initialFailure),
    finalVerification: report.finalVerification
      ? sanitizeExecutionResult(report.finalVerification)
      : undefined,
    cycles: report.cycles.map(sanitizeCycleRecord),
    patches: report.patches.map(sanitizeFilePatch),
    securityEvents: report.securityEvents.map(sanitizeSecurityEvent),
  };
}

export function generateJsonReport(report: RepairReport): string {
  return JSON.stringify(sanitizeReportForOutput(report), null, 2);
}
