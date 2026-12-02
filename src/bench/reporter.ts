import type { BenchmarkSummary } from "./runner.js";

export function generateBenchmarkJson(summary: BenchmarkSummary): string {
  return `${JSON.stringify(summary, null, 2)}\n`;
}

export function generateBenchmarkMarkdown(summary: BenchmarkSummary): string {
  const lines: string[] = [];

  lines.push("# Heimdall Benchmark Scorecard");
  lines.push("");
  lines.push(`- **Schema Version:** \`${summary.schemaVersion}\``);
  lines.push(`- **Provider:** \`${summary.provider}\`${summary.mock ? " (mock mode)" : ""}`);
  lines.push(`- **Models:** ${summary.models.map((m) => `\`${m}\``).join(", ")}`);
  lines.push(`- **Cases:** ${summary.cases.length}`);
  lines.push(`- **Total Duration:** ${summary.durationMs} ms`);
  lines.push(`- **Completed:** ${summary.finishedAt}`);
  lines.push("");

  lines.push("## Model Summary");
  lines.push("");
  lines.push(
    "| Model | Passed | Pass Rate | Avg Cycles | Avg Duration | Total Tokens | Total Cost (USD) |",
  );
  lines.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const stat of summary.modelStats) {
    const pct = `${(stat.passRate * 100).toFixed(1)}%`;
    lines.push(
      `| \`${stat.model}\` | ${stat.passedCases}/${stat.totalCases} | ${pct} | ${stat.avgCycles.toFixed(2)} | ${stat.avgDurationMs} ms | ${stat.totalTokens.toLocaleString("en-US")} | $${stat.totalCostUsd.toFixed(6)} |`,
    );
  }
  lines.push("");

  lines.push("## Case Breakdown");
  lines.push("");
  lines.push(
    "| Case | Model | Category | Difficulty | Outcome | Cycles | Duration | Tokens | Cost (USD) |",
  );
  lines.push("| :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: |");
  for (const row of summary.results) {
    const status = row.passed ? `PASS (\`${row.outcome}\`)` : `FAIL (\`${row.outcome}\`)`;
    lines.push(
      `| \`${row.caseId}\` | \`${row.model}\` | ${row.category} | ${row.difficulty} | ${status} | ${row.cycles} | ${row.durationMs} ms | ${row.totalTokens.toLocaleString("en-US")} | $${row.estimatedCostUsd.toFixed(6)} |`,
    );
  }
  lines.push("");

  return lines.join("\n");
}
