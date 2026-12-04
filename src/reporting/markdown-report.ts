import type { ExecutionResult, RepairReport, SafetySummary } from "../types.js";
import { sanitizeReportForOutput } from "./json-report.js";

function formatCodeFence(content: string, language = ""): string {
  const matches = content.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  return `${fence}${language}\n${content}\n${fence}`;
}

function escapeTableCell(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

function renderExecutionSection(title: string, result: ExecutionResult): string {
  const lines: string[] = [
    `## ${title}`,
    "",
    `- **Status:** ${result.success ? "Passed" : "Failed"}`,
    `- **Exit Code:** \`${result.exitCode}\``,
    `- **Duration:** ${result.durationMs} ms`,
    `- **Timed Out:** ${result.timedOut ? "Yes" : "No"}`,
    `- **Truncated:** ${result.truncated ? "Yes" : "No"}`,
  ];

  if (result.stdout.trim().length > 0) {
    lines.push("", "### stdout", "", formatCodeFence(result.stdout, "text"));
  }
  if (result.stderr.trim().length > 0) {
    lines.push("", "### stderr", "", formatCodeFence(result.stderr, "text"));
  }

  return lines.join("\n");
}

function renderSafetySection(report: RepairReport, safety: SafetySummary): string {
  const sandboxDetail = safety.networkIsolated
    ? `\`docker\` (network isolated: \`--network=none\`, \`--cap-drop=ALL\`)`
    : `\`local\` (not network isolated; command side effects are not rolled back)`;

  const verifyGateDetail = safety.verifyGate
    ? safety.verifyGate.success
      ? `Passed (exit 0, ${safety.verifyGate.durationMs} ms)`
      : `Failed (exit ${safety.verifyGate.exitCode}, ${safety.verifyGate.durationMs} ms)`
    : "Not executed";

  const allowlistDetail =
    safety.writeAllowlist && safety.writeAllowlist.length > 0
      ? safety.writeAllowlist.map((pattern) => `\`${escapeTableCell(pattern)}\``).join(", ")
      : "Unrestricted (canonical root + deny list)";

  const touchedDetail =
    safety.touchedFiles.length > 0
      ? `${safety.touchedFiles.length} file(s): ${safety.touchedFiles.map((f) => `\`${escapeTableCell(f)}\``).join(", ")}`
      : "None";

  const rollbackDetail = report.rolledBack
    ? `Rolled back (${report.rolledBackFiles.length} file(s))`
    : report.patches.length > 0
      ? `Not rolled back (${report.patches.length} patched file(s) kept)`
      : "No workspace mutations";

  const statefulPolicyDetail = safety.statefulPolicyVersion
    ? [
        `\`${escapeTableCell(safety.statefulPathMode)}\` (v${escapeTableCell(safety.statefulPolicyVersion)}`,
        safety.extraStatefulPatterns && safety.extraStatefulPatterns.length > 0
          ? `, custom patterns: ${safety.extraStatefulPatterns.length}`
          : "",
        safety.statefulRulesetHash
          ? `, ruleset: \`${escapeTableCell(safety.statefulRulesetHash)}\``
          : "",
        ")",
      ].join("")
    : `\`${escapeTableCell(safety.statefulPathMode)}\``;

  const lines: string[] = [
    "## Safety & Verification Evidence",
    "",
    "| Check | Detail |",
    "| --- | --- |",
    `| Sandbox Mode | ${sandboxDetail} |`,
    `| Test Command | \`${escapeTableCell(safety.testCommand)}\` |`,
    `| Verify Command | \`${escapeTableCell(safety.verifyCommand)}\` (mode: \`${safety.verificationMode}\`, scope: \`${safety.verificationScope}\`) |`,
    `| Verify Gate Result | ${escapeTableCell(verifyGateDetail)} |`,
    ...(safety.initialFailureHash
      ? [`| Initial Failure Hash | \`${escapeTableCell(safety.initialFailureHash)}\` |`]
      : []),
    ...(safety.testOutputHash
      ? [`| Test Output Hash | \`${escapeTableCell(safety.testOutputHash)}\` |`]
      : []),
    ...(safety.verifyOutputHash
      ? [`| Verify Output Hash | \`${escapeTableCell(safety.verifyOutputHash)}\` |`]
      : []),
    `| Stateful Path Policy | ${statefulPolicyDetail} |`,
    `| Write Allowlist | ${allowlistDetail} |`,
    `| Touched Files | ${touchedDetail} |`,
    `| Rollback Status | ${escapeTableCell(rollbackDetail)} |`,
  ];

  if (safety.touchedFileChecks && safety.touchedFileChecks.length > 0) {
    lines.push(
      "",
      "### Touched Files vs. Write Scope",
      "",
      "| Path | Allowlist Status | Matched Allowlist Rule | Stateful Status | Matched Stateful Rule |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const check of safety.touchedFileChecks) {
      lines.push(
        `| \`${escapeTableCell(check.path)}\` | \`${check.allowlistStatus}\` | ${check.matchedAllowlistPattern ? `\`${escapeTableCell(check.matchedAllowlistPattern)}\`` : "-"} | \`${check.statefulStatus}\` | ${check.matchedStatefulPattern ? `\`${escapeTableCell(check.matchedStatefulPattern)}\`` : "-"} |`,
      );
    }
  }

  if (safety.warnings.length > 0) {
    lines.push("", "### Safety Warnings", "");
    for (const warning of safety.warnings) {
      lines.push(`- **\`${warning.code}\`**: ${warning.message}`);
    }
  }

  if (safety.statefulPathHits.length > 0) {
    lines.push(
      "",
      "### Out-of-Repo State Risks",
      "",
      "| Cycle | Path | Matched Pattern | Action |",
      "| --- | --- | --- | --- |",
    );
    for (const hit of safety.statefulPathHits) {
      lines.push(
        `| ${hit.cycle} | \`${escapeTableCell(hit.path)}\` | \`${escapeTableCell(hit.pattern)}\` | \`${hit.action}\` |`,
      );
    }
  }

  return lines.join("\n");
}

export function generateMarkdownReport(inputReport: RepairReport): string {
  const report = sanitizeReportForOutput(inputReport);
  const lines: string[] = [
    "# Heimdall Diagnostic Report",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Run ID | \`${escapeTableCell(report.runId)}\` |`,
    `| Outcome | \`${escapeTableCell(report.outcome)}\` |`,
    `| Target Directory | \`${escapeTableCell(report.targetDir)}\` |`,
    `| Test Command | \`${escapeTableCell(report.testCommand)}\` |`,
    `| Model | \`${escapeTableCell(report.model)}\` |`,
    `| Sandbox | \`${escapeTableCell(report.sandboxMode)}\` |`,
    `| Dry Run | ${report.dryRun ? "Yes" : "No"} |`,
    `| Duration | ${report.durationMs} ms |`,
    `| Tokens (Total) | ${report.totals.totalTokens.toLocaleString("en-US")} |`,
    `| Estimated Cost | $${report.totals.estimatedCostUsd.toFixed(6)} |`,
    `| Rolled Back | ${report.rolledBack ? `Yes (${report.rolledBackFiles.length} file(s))` : "No"} |`,
  ];

  if (report.failureReason) {
    lines.push("", `> **Reason:** ${report.failureReason}`);
  }

  if (report.safety) {
    lines.push("", renderSafetySection(report, report.safety));
  }

  lines.push("", renderExecutionSection("Initial Test Failure", report.initialFailure));

  if (report.finalVerification) {
    lines.push("", renderExecutionSection("Final Verification", report.finalVerification));
  }

  if (report.safety?.verifyGate && report.safety.verifyCommand !== report.safety.testCommand) {
    lines.push("", renderExecutionSection("Verify Gate Output", report.safety.verifyGate));
  }

  lines.push("", "## Repair Cycles", "");
  if (report.cycles.length === 0) {
    lines.push("No LLM repair cycles executed.");
  } else {
    lines.push(
      "| Cycle | Duration (ms) | Tools | Verification | Tokens |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const cycle of report.cycles) {
      const toolList =
        cycle.toolCalls.length > 0
          ? cycle.toolCalls
              .map(
                (t) => `${t.name}${t.blockedBySecurity ? " [BLOCKED]" : t.isError ? " [ERR]" : ""}`,
              )
              .join(", ")
          : "None";
      const baseVerification = cycle.verificationRun
        ? cycle.verificationRun.success
          ? "Passed"
          : `Failed (exit ${cycle.verificationRun.exitCode})`
        : "Skipped";
      const verification = cycle.verifyGateRun
        ? `${baseVerification} (gate: ${cycle.verifyGateRun.success ? "Passed" : `Failed exit ${cycle.verifyGateRun.exitCode}`})`
        : baseVerification;
      lines.push(
        `| ${cycle.cycle} | ${cycle.durationMs} | ${escapeTableCell(toolList)} | ${escapeTableCell(verification)} | ${cycle.usage.totalTokens} |`,
      );
    }

    for (const cycle of report.cycles) {
      lines.push("", `### Cycle ${cycle.cycle}`);
      if (cycle.reasoning) {
        lines.push("", cycle.reasoning);
      }
      if (cycle.toolCalls.length > 0) {
        lines.push("");
        for (const tc of cycle.toolCalls) {
          const status = tc.blockedBySecurity
            ? `BLOCKED (${tc.securityRule ?? "policy"})`
            : tc.isError
              ? "ERROR"
              : "OK";
          lines.push(`- \`${tc.name}\` [${status}, ${tc.durationMs} ms]: \`${tc.argsPreview}\``);
        }
      }
    }
  }

  lines.push("", "## File Patches", "");
  if (report.patches.length === 0) {
    lines.push("No workspace patches recorded.");
  } else {
    for (const patch of report.patches) {
      lines.push(
        `### \`${patch.path}\` (${patch.action}, +${patch.additions}/-${patch.deletions})`,
        "",
        formatCodeFence(patch.unifiedDiff, "diff"),
        "",
      );
    }
  }

  if (report.securityEvents.length > 0) {
    lines.push(
      "## Security Events",
      "",
      "| Timestamp | Cycle | Tool | Rule | Detail |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const evt of report.securityEvents) {
      lines.push(
        `| ${escapeTableCell(evt.timestamp)} | ${evt.cycle} | \`${escapeTableCell(evt.tool)}\` | \`${escapeTableCell(evt.rule)}\` | ${escapeTableCell(evt.detail)} |`,
      );
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
