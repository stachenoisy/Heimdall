import { describe, expect, it } from "vitest";
import { generateHtmlReport } from "../../src/reporting/html-report.js";
import { generateJsonReport } from "../../src/reporting/json-report.js";
import { generateMarkdownReport } from "../../src/reporting/markdown-report.js";
import type { RepairReport } from "../../src/types.js";

function buildFixtureReport(overrides: Partial<RepairReport> = {}): RepairReport {
  return {
    schemaVersion: "1.0",
    runId: "run-123",
    startedAt: "2026-12-02T10:00:00.000Z",
    finishedAt: "2026-12-02T10:00:05.000Z",
    durationMs: 5000,
    targetDir: "/workspace/sample-app",
    testCommand: "npm test",
    model: "gemini-3.8-flash",
    sandboxMode: "local",
    dryRun: false,
    outcome: "resolved",
    rolledBack: false,
    rolledBackFiles: [],
    initialFailure: {
      success: false,
      exitCode: 1,
      stdout: "FAIL test/auth.test.js",
      stderr: "AssertionError: expected 200 to equal 401",
      durationMs: 250,
      timedOut: false,
      truncated: false,
    },
    finalVerification: {
      success: true,
      exitCode: 0,
      stdout: "PASS 4/4 tests",
      stderr: "",
      durationMs: 200,
      timedOut: false,
      truncated: false,
    },
    cycles: [
      {
        cycle: 1,
        startedAt: "2026-12-02T10:00:01.000Z",
        durationMs: 1200,
        reasoning: "Fixing bearer token trim bug.",
        toolCalls: [
          {
            id: "call_1",
            name: "edit_file",
            argsPreview: '{"path":"src/auth.js"}',
            isError: false,
            blockedBySecurity: false,
            durationMs: 15,
          },
        ],
        verificationRun: {
          success: true,
          exitCode: 0,
          stdout: "PASS 4/4 tests",
          stderr: "",
          durationMs: 200,
          timedOut: false,
          truncated: false,
        },
        usage: {
          promptTokens: 1000,
          candidateTokens: 200,
          thoughtTokens: 50,
          totalTokens: 1250,
          estimatedCostUsd: 0.0003,
        },
      },
    ],
    patches: [
      {
        path: "src/auth.js",
        action: "modified",
        unifiedDiff:
          "--- a/src/auth.js\n+++ b/src/auth.js\n@@ -1,3 +1,3 @@\n-return token;\n+return token.trim();",
        additions: 1,
        deletions: 1,
      },
    ],
    totals: {
      promptTokens: 1000,
      candidateTokens: 200,
      thoughtTokens: 50,
      totalTokens: 1250,
      estimatedCostUsd: 0.0003,
    },
    securityEvents: [],
    ...overrides,
  };
}

describe("diagnostic reports", () => {
  it("generates redacted JSON and Markdown reports", () => {
    const secretKey = "AIzaSyFakeSecretKeyForTests12345678901234";
    const report = buildFixtureReport({
      failureReason: `Exposed ${secretKey}`,
      initialFailure: {
        success: false,
        exitCode: 1,
        stdout: "```js\nconsole.log('nested fence')\n```",
        stderr: "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test.sig",
        durationMs: 100,
        timedOut: false,
        truncated: false,
      },
    });

    const json = generateJsonReport(report);
    expect(json).not.toContain(secretKey);
    expect(json).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    const parsed = JSON.parse(json);
    expect(parsed.schemaVersion).toBe("1.0");

    const md = generateMarkdownReport(report);
    expect(md).toContain("# Heimdall Diagnostic Report");
    expect(md).not.toContain(secretKey);
    expect(md).toContain("````text");
    expect(md).toContain("```diff");
  });

  it("enforces strict CSP, dark mode, responsive tables, and escapes XSS payloads in HTML report", () => {
    const xssStyleBreakout = '</style><script>alert("xss1")</script>';
    const xssImgOnError = '<img src=x onerror="alert(2)">';
    const xssJavascriptUrl = "`javascript:alert(3)`";
    const secret = "AIzaSyFakeSecretKeyForHtmlReport123456789";

    const report = buildFixtureReport({
      runId: xssStyleBreakout,
      targetDir: xssImgOnError,
      testCommand: xssJavascriptUrl,
      failureReason: `Token ${secret} and ${xssImgOnError}`,
      initialFailure: {
        success: false,
        exitCode: 1,
        stdout: `${xssStyleBreakout}\n${xssImgOnError}`,
        stderr: xssJavascriptUrl,
        durationMs: 50,
        timedOut: false,
        truncated: false,
      },
      securityEvents: [
        {
          timestamp: "2026-12-02T10:00:02.000Z",
          cycle: 1,
          tool: "read_file",
          rule: "denied_file_pattern",
          detail: xssImgOnError,
        },
      ],
    });

    const html = generateHtmlReport(report);

    // Strict CSP & modern dark-mode / responsive table markers
    expect(html).toContain(
      `content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none';"`,
    );
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain("@media (prefers-color-scheme: dark)");
    expect(html).toContain("@supports (color: light-dark(white, black))");
    expect(html).toContain("container-type: inline-size");
    expect(html).toContain("@container (width < 600px)");
    expect(html).toContain('role="region"');
    expect(html).toContain("diff-add");
    expect(html).toContain("diff-del");

    // Zero <script> tags, zero unescaped XSS payloads, zero leaked secrets
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html.toLowerCase()).not.toContain("<img");
    expect(html).not.toContain('onerror="alert');
    expect(html).not.toContain(secret);
    expect(html).toContain("&lt;/style&gt;&lt;script&gt;alert(&quot;xss1&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(2)&quot;&gt;");
    expect(html).toContain("&#96;javascript:alert(3)&#96;");
  });

  it("renders Safety & Verification Evidence across JSON, Markdown, and HTML reports", () => {
    const report = buildFixtureReport({
      safety: {
        sandboxMode: "docker",
        networkIsolated: true,
        testCommand: "npx vitest run tests/auth.test.ts",
        verifyCommand: "npm test",
        verificationMode: "gate",
        verificationScope: "broad",
        verifyGate: {
          success: true,
          exitCode: 0,
          stdout: "All 42 suites passed",
          stderr: "",
          durationMs: 320,
          timedOut: false,
          truncated: false,
        },
        statefulPathMode: "flag",
        statefulPolicyVersion: "1.0.0",
        statefulRulesetHash: `sha256:${"b".repeat(64)}`,
        extraStatefulPatterns: ["**/queues/**"],
        initialFailureHash: `sha256:${"c".repeat(64)}`,
        testOutputHash: `sha256:${"d".repeat(64)}`,
        verifyOutputHash: `sha256:${"e".repeat(64)}`,
        writeAllowlist: ["src/**", "tests/**"],
        statefulPathHits: [
          {
            path: "migrations/001_init.sql",
            pattern: "**/migrations/**",
            action: "flagged",
            cycle: 1,
          },
        ],
        touchedFiles: ["src/auth.js", "migrations/001_init.sql"],
        touchedFileChecks: [
          {
            path: "src/auth.js",
            allowlistStatus: "allowed",
            matchedAllowlistPattern: "src/**",
            statefulStatus: "clean",
          },
          {
            path: "migrations/001_init.sql",
            allowlistStatus: "denied",
            statefulStatus: "flagged",
            matchedStatefulPattern: "**/migrations/**",
          },
        ],
        warnings: [
          {
            code: "stateful_paths_flagged",
            message: "This repair modifies files that describe state outside the repository.",
          },
        ],
      },
    });

    const md = generateMarkdownReport(report);
    expect(md).toContain("## Safety & Verification Evidence");
    expect(md).toContain("network isolated");
    expect(md).toContain("`npm test` (mode: `gate`, scope: `broad`)");
    expect(md).toContain(`\`sha256:${"c".repeat(64)}\``);
    expect(md).toContain(`\`sha256:${"d".repeat(64)}\``);
    expect(md).toContain(`\`sha256:${"e".repeat(64)}\``);
    expect(md).toContain("v1.0.0");
    expect(md).toContain("custom patterns: 1");
    expect(md).toContain("### Touched Files vs. Write Scope");
    expect(md).toContain("| `src/auth.js` | `allowed` | `src/**` | `clean` | - |");
    expect(md).toContain("### Safety Warnings");
    expect(md).toContain("stateful_paths_flagged");
    expect(md).toContain("### Out-of-Repo State Risks");
    expect(md).toContain("migrations/001_init.sql");
    expect(md).toContain("## Verify Gate Output");
    expect(md).toContain("All 42 suites passed");

    const html = generateHtmlReport(report);
    expect(html).toContain("Safety &amp; Verification Evidence");
    expect(html).toContain("Touched Files vs. Write Scope");
    expect(html).toContain("Output Hashes");
    expect(html).toContain(`sha256:${"b".repeat(64)}`);
    expect(html).toContain("Out-of-Repo State Risks");
    expect(html).toContain("Verify Gate Output");
    expect(html).toContain("stateful_paths_flagged");

    const json = JSON.parse(generateJsonReport(report));
    expect(json.safety.verifyCommand).toBe("npm test");
    expect(json.safety.statefulPolicyVersion).toBe("1.0.0");
    expect(json.safety.touchedFileChecks).toHaveLength(2);
    expect(json.safety.statefulPathHits).toHaveLength(1);
  });
});
