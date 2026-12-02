import type { ExecutionResult, RepairReport } from "../types.js";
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

  lines.push("", renderExecutionSection("Initial Test Failure", report.initialFailure));

  if (report.finalVerification) {
    lines.push("", renderExecutionSection("Final Verification", report.finalVerification));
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
      const verification = cycle.verificationRun
        ? cycle.verificationRun.success
          ? "Passed"
          : `Failed (exit ${cycle.verificationRun.exitCode})`
        : "Skipped";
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
