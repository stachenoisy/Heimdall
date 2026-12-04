import type {
  ExecutionResult,
  FilePatch,
  RepairOutcome,
  RepairReport,
  SafetySummary,
} from "../types.js";
import { sanitizeReportForOutput } from "./json-report.js";

const CSP_META =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none';";

const REPORT_CSS = `
:root {
  color-scheme: light dark;
  --bg: #f6f8fa;
  --surface: #ffffff;
  --surface-muted: #f0f3f6;
  --border: #d0d7de;
  --text: #1f2328;
  --text-muted: #59636e;
  --accent: #0969da;
  --ok-bg: #dafbe1;
  --ok-fg: #116329;
  --err-bg: #ffebe9;
  --err-fg: #a40e26;
  --warn-bg: #fff8c5;
  --warn-fg: #7d4e00;
  --diff-add-bg: #e6ffec;
  --diff-add-fg: #116329;
  --diff-del-bg: #ffebe9;
  --diff-del-fg: #a40e26;
  --diff-hunk-bg: #ddf4ff;
  --diff-hunk-fg: #0550ae;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --surface: #161b22;
    --surface-muted: #21262d;
    --border: #30363d;
    --text: #e6edf3;
    --text-muted: #8b949e;
    --accent: #58a6ff;
    --ok-bg: #12261e;
    --ok-fg: #56d364;
    --err-bg: #321619;
    --err-fg: #ff7b72;
    --warn-bg: #2e2412;
    --warn-fg: #e3b341;
    --diff-add-bg: #12261e;
    --diff-add-fg: #7ee787;
    --diff-del-bg: #321619;
    --diff-del-fg: #ffa198;
    --diff-hunk-bg: #13233a;
    --diff-hunk-fg: #79c0ff;
  }
}

@supports (color: light-dark(white, black)) {
  :root {
    --bg: light-dark(#f6f8fa, #0d1117);
    --surface: light-dark(#ffffff, #161b22);
    --surface-muted: light-dark(#f0f3f6, #21262d);
    --border: light-dark(#d0d7de, #30363d);
    --text: light-dark(#1f2328, #e6edf3);
    --text-muted: light-dark(#59636e, #8b949e);
    --accent: light-dark(#0969da, #58a6ff);
  }
}

*, *::before, *::after {
  box-sizing: border-box;
}

body {
  margin: 0;
  padding: 2rem 1.25rem;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  line-height: 1.5;
  background: var(--bg);
  color: var(--text);
}

main {
  max-width: 1080px;
  margin: 0 auto;
  display: grid;
  gap: 1.5rem;
}

header, section {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 1.25rem 1.5rem;
}

h1, h2, h3 {
  margin: 0 0 0.75rem;
  line-height: 1.25;
}

h1 { font-size: 1.5rem; }
h2 { font-size: 1.15rem; }
h3 { font-size: 1rem; }

code, pre {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.85rem;
}

.header-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
}

.badge {
  display: inline-block;
  padding: 0.25rem 0.65rem;
  border-radius: 999px;
  font-size: 0.8rem;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.badge-ok { background: var(--ok-bg); color: var(--ok-fg); }
.badge-err { background: var(--err-bg); color: var(--err-fg); }
.badge-warn { background: var(--warn-bg); color: var(--warn-fg); }

.meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 0.75rem;
  margin-top: 1rem;
}

.meta-card {
  background: var(--surface-muted);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.75rem;
}

.meta-label {
  font-size: 0.75rem;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.meta-value {
  margin-top: 0.2rem;
  font-weight: 600;
  word-break: break-word;
}

.table-wrapper {
  container-type: inline-size;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
}

.table-wrapper:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

table {
  width: 100%;
  border-collapse: collapse;
  text-align: left;
  font-size: 0.9rem;
}

th, td {
  padding: 0.65rem 0.75rem;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}

th {
  background: var(--surface-muted);
  font-weight: 600;
  color: var(--text-muted);
}

tr:last-child td {
  border-bottom: none;
}

@container (width < 600px) {
  thead {
    display: none;
  }
  table, tbody, tr, td {
    display: block;
    width: 100%;
  }
  tr {
    border-bottom: 1px solid var(--border);
    padding: 0.5rem 0;
  }
  td {
    border-bottom: none;
    padding: 0.35rem 0.75rem;
    display: flex;
    justify-content: space-between;
    gap: 1rem;
  }
  td::before {
    content: attr(data-label);
    font-weight: 600;
    color: var(--text-muted);
    flex: 0 0 38%;
  }
}

details {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.65rem 0.85rem;
  background: var(--surface-muted);
  margin-top: 0.75rem;
}

summary {
  cursor: pointer;
  font-weight: 600;
}

pre.log-box {
  margin: 0.6rem 0 0;
  padding: 0.75rem;
  border-radius: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.diff-block {
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow-x: auto;
  margin-top: 0.5rem;
  background: var(--surface);
}

.diff-line {
  display: block;
  padding: 0.08rem 0.75rem;
  white-space: pre;
}

.diff-add { background: var(--diff-add-bg); color: var(--diff-add-fg); }
.diff-del { background: var(--diff-del-bg); color: var(--diff-del-fg); }
.diff-hunk { background: var(--diff-hunk-bg); color: var(--diff-hunk-fg); }
.diff-meta { color: var(--text-muted); }

.reason-banner {
  margin-top: 1rem;
  padding: 0.75rem 1rem;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--warn-bg);
  color: var(--warn-fg);
}

.muted {
  color: var(--text-muted);
}
`;

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("`", "&#96;");
}

function outcomeBadgeClass(outcome: RepairOutcome): string {
  if (outcome === "resolved" || outcome === "already_passing" || outcome === "dry_run_resolved") {
    return "badge badge-ok";
  }
  if (outcome === "max_iterations" || outcome === "aborted" || outcome === "escalated") {
    return "badge badge-warn";
  }
  return "badge badge-err";
}

function renderSafetyHtmlSection(report: RepairReport, safety: SafetySummary): string {
  const sandboxText = safety.networkIsolated
    ? "docker (network isolated)"
    : "local (not network isolated)";
  const gateText = safety.verifyGate
    ? safety.verifyGate.success
      ? `Passed (${safety.verifyGate.durationMs} ms)`
      : `Failed (exit ${safety.verifyGate.exitCode}, ${safety.verifyGate.durationMs} ms)`
    : "Not executed";
  const allowlistText =
    safety.writeAllowlist && safety.writeAllowlist.length > 0
      ? safety.writeAllowlist.join(", ")
      : "Unrestricted (canonical root + deny list)";
  const touchedText = safety.touchedFiles.length > 0 ? safety.touchedFiles.join(", ") : "None";
  const rollbackText = report.rolledBack
    ? `Rolled back (${report.rolledBackFiles.length} file(s))`
    : report.patches.length > 0
      ? `Not rolled back (${report.patches.length} file(s) kept)`
      : "No workspace mutations";

  const warningsHtml =
    safety.warnings.length > 0
      ? safety.warnings
          .map(
            (w) =>
              `<div class="reason-banner"><strong><code>${escapeHtml(w.code)}</code>:</strong> ${escapeHtml(w.message)}</div>`,
          )
          .join("")
      : "";

  const statefulHitsHtml =
    safety.statefulPathHits.length > 0
      ? `
        <h3 style="margin-top: 1rem;">Out-of-Repo State Risks</h3>
        <div tabindex="0" role="region" aria-label="Out-of-Repo State Risks" class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Cycle</th>
                <th>Path</th>
                <th>Pattern</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${safety.statefulPathHits
                .map(
                  (hit) => `
                <tr>
                  <td data-label="Cycle">${hit.cycle}</td>
                  <td data-label="Path"><code>${escapeHtml(hit.path)}</code></td>
                  <td data-label="Pattern"><code>${escapeHtml(hit.pattern)}</code></td>
                  <td data-label="Action"><code>${escapeHtml(hit.action)}</code></td>
                </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `
      : "";

  const touchedChecksHtml =
    safety.touchedFileChecks && safety.touchedFileChecks.length > 0
      ? `
        <h3 style="margin-top: 1rem;">Touched Files vs. Write Scope</h3>
        <div tabindex="0" role="region" aria-label="Touched Files vs. Write Scope" class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Path</th>
                <th>Allowlist Status</th>
                <th>Matched Allowlist Rule</th>
                <th>Stateful Status</th>
                <th>Matched Stateful Rule</th>
              </tr>
            </thead>
            <tbody>
              ${safety.touchedFileChecks
                .map(
                  (check) => `
                <tr>
                  <td data-label="Path"><code>${escapeHtml(check.path)}</code></td>
                  <td data-label="Allowlist Status"><code>${escapeHtml(check.allowlistStatus)}</code></td>
                  <td data-label="Matched Allowlist Rule">${check.matchedAllowlistPattern ? `<code>${escapeHtml(check.matchedAllowlistPattern)}</code>` : "-"}</td>
                  <td data-label="Stateful Status"><code>${escapeHtml(check.statefulStatus)}</code></td>
                  <td data-label="Matched Stateful Rule">${check.matchedStatefulPattern ? `<code>${escapeHtml(check.matchedStatefulPattern)}</code>` : "-"}</td>
                </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `
      : "";

  const policyMetaParts = [
    safety.statefulPathMode,
    safety.statefulPolicyVersion ? `v${safety.statefulPolicyVersion}` : "",
    safety.extraStatefulPatterns && safety.extraStatefulPatterns.length > 0
      ? `+${safety.extraStatefulPatterns.length} custom`
      : "",
  ].filter(Boolean);

  const hashMetaEntries: string[] = [];
  if (safety.initialFailureHash) {
    hashMetaEntries.push(`initial: <code>${escapeHtml(safety.initialFailureHash)}</code>`);
  }
  if (safety.testOutputHash) {
    hashMetaEntries.push(`test: <code>${escapeHtml(safety.testOutputHash)}</code>`);
  }
  if (safety.verifyOutputHash) {
    hashMetaEntries.push(`verify: <code>${escapeHtml(safety.verifyOutputHash)}</code>`);
  }

  return `
    <section>
      <h2>Safety &amp; Verification Evidence</h2>
      <div class="meta-grid">
        <div class="meta-card">
          <div class="meta-label">Sandbox &amp; Isolation</div>
          <div class="meta-value">${escapeHtml(sandboxText)}</div>
        </div>
        <div class="meta-card">
          <div class="meta-label">Verify Command (${escapeHtml(safety.verificationMode)}, ${escapeHtml(safety.verificationScope)})</div>
          <div class="meta-value"><code>${escapeHtml(safety.verifyCommand)}</code></div>
        </div>
        <div class="meta-card">
          <div class="meta-label">Verify Gate Result</div>
          <div class="meta-value">${escapeHtml(gateText)}</div>
        </div>
        <div class="meta-card">
          <div class="meta-label">Stateful Path Policy</div>
          <div class="meta-value"><code>${escapeHtml(policyMetaParts.join(" "))}</code>${safety.statefulRulesetHash ? `<br><span class="muted"><code>${escapeHtml(safety.statefulRulesetHash)}</code></span>` : ""}</div>
        </div>
        <div class="meta-card">
          <div class="meta-label">Write Allowlist</div>
          <div class="meta-value"><code>${escapeHtml(allowlistText)}</code></div>
        </div>
        <div class="meta-card">
          <div class="meta-label">Touched Files &amp; Rollback</div>
          <div class="meta-value"><code>${escapeHtml(touchedText)}</code> (${escapeHtml(rollbackText)})</div>
        </div>
        ${
          hashMetaEntries.length > 0
            ? `<div class="meta-card">
          <div class="meta-label">Output Hashes</div>
          <div class="meta-value">${hashMetaEntries.join("<br>")}</div>
        </div>`
            : ""
        }
      </div>
      ${warningsHtml}
      ${touchedChecksHtml}
      ${statefulHitsHtml}
    </section>
  `;
}

function renderExecutionDetails(
  title: string,
  result: ExecutionResult,
  openByDefault = false,
): string {
  const badge = result.success ? "badge-ok" : "badge-err";
  const statusLabel = result.success ? "PASSED" : `FAILED (exit ${result.exitCode})`;
  const stdoutBlock =
    result.stdout.trim().length > 0
      ? `<details${openByDefault ? " open" : ""}><summary>stdout</summary><pre class="log-box">${escapeHtml(result.stdout)}</pre></details>`
      : "";
  const stderrBlock =
    result.stderr.trim().length > 0
      ? `<details${openByDefault ? " open" : ""}><summary>stderr</summary><pre class="log-box">${escapeHtml(result.stderr)}</pre></details>`
      : "";

  return `
    <section>
      <div class="header-row">
        <h2>${escapeHtml(title)}</h2>
        <span class="badge ${badge}">${escapeHtml(statusLabel)}</span>
      </div>
      <p class="muted">Duration: ${result.durationMs} ms · Timed out: ${result.timedOut ? "Yes" : "No"} · Truncated: ${result.truncated ? "Yes" : "No"}</p>
      ${stdoutBlock}
      ${stderrBlock}
    </section>
  `;
}

function renderUnifiedDiff(patch: FilePatch): string {
  const lines = patch.unifiedDiff.split(/\r?\n/);
  const renderedLines = lines
    .map((line) => {
      let cls = "diff-line";
      if (line.startsWith("+++") || line.startsWith("---")) {
        cls += " diff-meta";
      } else if (line.startsWith("@@")) {
        cls += " diff-hunk";
      } else if (line.startsWith("+")) {
        cls += " diff-add";
      } else if (line.startsWith("-")) {
        cls += " diff-del";
      }
      return `<span class="${cls}">${escapeHtml(line)}</span>`;
    })
    .join("");

  return `
    <details open>
      <summary><code>${escapeHtml(patch.path)}</code> (${escapeHtml(patch.action)}, +${patch.additions}/-${patch.deletions})</summary>
      <div class="diff-block"><code>${renderedLines}</code></div>
    </details>
  `;
}

export function generateHtmlReport(inputReport: RepairReport): string {
  const report = sanitizeReportForOutput(inputReport);

  const cycleRows = report.cycles
    .map((cycle) => {
      const toolsText =
        cycle.toolCalls.length > 0 ? cycle.toolCalls.map((t) => t.name).join(", ") : "None";
      const baseVerifyText = cycle.verificationRun
        ? cycle.verificationRun.success
          ? "Passed"
          : `Failed (${cycle.verificationRun.exitCode})`
        : "Skipped";
      const verifyText = cycle.verifyGateRun
        ? `${baseVerifyText} (gate: ${cycle.verifyGateRun.success ? "Passed" : `Failed ${cycle.verifyGateRun.exitCode}`})`
        : baseVerifyText;
      return `
        <tr>
          <td data-label="Cycle">${cycle.cycle}</td>
          <td data-label="Duration">${cycle.durationMs} ms</td>
          <td data-label="Tools"><code>${escapeHtml(toolsText)}</code></td>
          <td data-label="Verification">${escapeHtml(verifyText)}</td>
          <td data-label="Tokens">${cycle.usage.totalTokens.toLocaleString("en-US")}</td>
        </tr>
      `;
    })
    .join("");

  const cycleDetails = report.cycles
    .map((cycle) => {
      const reasoningHtml = cycle.reasoning
        ? `<p>${escapeHtml(cycle.reasoning)}</p>`
        : `<p class="muted">No assistant commentary recorded.</p>`;
      const toolItems =
        cycle.toolCalls.length > 0
          ? `<ul>${cycle.toolCalls
              .map((tc) => {
                const status = tc.blockedBySecurity
                  ? `BLOCKED (${tc.securityRule ?? "policy"})`
                  : tc.isError
                    ? "ERROR"
                    : "OK";
                return `<li><code>${escapeHtml(tc.name)}</code> <strong>[${escapeHtml(status)}]</strong> (${tc.durationMs} ms) - <code>${escapeHtml(tc.argsPreview)}</code></li>`;
              })
              .join("")}</ul>`
          : "";
      return `
        <details>
          <summary>Cycle ${cycle.cycle} - ${cycle.durationMs} ms · ${cycle.usage.totalTokens} tokens</summary>
          ${reasoningHtml}
          ${toolItems}
        </details>
      `;
    })
    .join("");

  const patchesSection =
    report.patches.length > 0
      ? report.patches.map(renderUnifiedDiff).join("")
      : `<p class="muted">No workspace patches recorded.</p>`;

  const securitySection =
    report.securityEvents.length > 0
      ? `
      <section>
        <h2 id="security-heading">Security Events</h2>
        <div tabindex="0" role="region" aria-labelledby="security-heading" class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Cycle</th>
                <th>Tool</th>
                <th>Rule</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              ${report.securityEvents
                .map(
                  (evt) => `
                <tr>
                  <td data-label="Timestamp">${escapeHtml(evt.timestamp)}</td>
                  <td data-label="Cycle">${evt.cycle}</td>
                  <td data-label="Tool"><code>${escapeHtml(evt.tool)}</code></td>
                  <td data-label="Rule"><code>${escapeHtml(evt.rule)}</code></td>
                  <td data-label="Detail">${escapeHtml(evt.detail)}</td>
                </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      </section>
      `
      : "";

  const failureBanner = report.failureReason
    ? `<div class="reason-banner">${escapeHtml(report.failureReason)}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta http-equiv="Content-Security-Policy" content="${CSP_META}">
  <title>Heimdall Report - ${escapeHtml(report.runId)}</title>
  <style>${REPORT_CSS}</style>
</head>
<body>
  <main>
    <header>
      <div class="header-row">
        <h1>Heimdall Diagnostic Report</h1>
        <span class="${outcomeBadgeClass(report.outcome)}">${escapeHtml(report.outcome)}</span>
      </div>
      <p class="muted">Run <code>${escapeHtml(report.runId)}</code> · Started ${escapeHtml(report.startedAt)}</p>
      ${failureBanner}
      <div class="meta-grid">
        <div class="meta-card">
          <div class="meta-label">Target Directory</div>
          <div class="meta-value"><code>${escapeHtml(report.targetDir)}</code></div>
        </div>
        <div class="meta-card">
          <div class="meta-label">Test Command</div>
          <div class="meta-value"><code>${escapeHtml(report.testCommand)}</code></div>
        </div>
        <div class="meta-card">
          <div class="meta-label">Model &amp; Sandbox</div>
          <div class="meta-value">${escapeHtml(report.model)} (${escapeHtml(report.sandboxMode)}${report.dryRun ? ", dry-run" : ""})</div>
        </div>
        <div class="meta-card">
          <div class="meta-label">Duration</div>
          <div class="meta-value">${report.durationMs} ms</div>
        </div>
        <div class="meta-card">
          <div class="meta-label">Token Usage</div>
          <div class="meta-value">${report.totals.totalTokens.toLocaleString("en-US")} ($${report.totals.estimatedCostUsd.toFixed(6)})</div>
        </div>
        <div class="meta-card">
          <div class="meta-label">Rollback Status</div>
          <div class="meta-value">${report.rolledBack ? `Rolled back (${report.rolledBackFiles.length} file(s))` : "Committed / No changes"}</div>
        </div>
      </div>
    </header>

    ${report.safety ? renderSafetyHtmlSection(report, report.safety) : ""}
    ${renderExecutionDetails("Initial Test Failure", report.initialFailure, false)}
    ${report.finalVerification ? renderExecutionDetails("Final Verification", report.finalVerification, false) : ""}
    ${report.safety?.verifyGate && report.safety.verifyCommand !== report.safety.testCommand ? renderExecutionDetails("Verify Gate Output", report.safety.verifyGate, false) : ""}

    <section>
      <h2 id="cycles-heading">Repair Cycles</h2>
      ${
        report.cycles.length > 0
          ? `
        <div tabindex="0" role="region" aria-labelledby="cycles-heading" class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Cycle</th>
                <th>Duration</th>
                <th>Tools</th>
                <th>Verification</th>
                <th>Tokens</th>
              </tr>
            </thead>
            <tbody>${cycleRows}</tbody>
          </table>
        </div>
        ${cycleDetails}
        `
          : `<p class="muted">No LLM repair cycles executed.</p>`
      }
    </section>

    <section>
      <h2>File Patches</h2>
      ${patchesSection}
    </section>

    ${securitySection}
  </main>
</body>
</html>
`;
}
