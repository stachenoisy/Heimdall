import { generateJsonReport } from "../reporting/json-report.js";
import { SecretRedactor } from "../security/redactor.js";
import type { FilePatch, OutputFormat, RepairEvent, RepairReport } from "../types.js";
import { type AnsiPalette, createPalette, shouldUseColor } from "./ansi.js";

export interface CliRendererOptions {
  readonly stdout?: NodeJS.WritableStream & { isTTY?: boolean };
  readonly stderr?: NodeJS.WritableStream & { isTTY?: boolean };
  readonly outputFormat: OutputFormat;
  readonly quiet: boolean;
  readonly verbose: boolean;
  readonly color?: boolean;
  readonly redactor?: SecretRedactor;
}

export class CliRenderer {
  private readonly stdout: NodeJS.WritableStream & { isTTY?: boolean };
  private readonly stderr: NodeJS.WritableStream & { isTTY?: boolean };
  private readonly outputFormat: OutputFormat;
  private readonly quiet: boolean;
  private readonly verbose: boolean;
  private readonly palette: AnsiPalette;
  private readonly redactor: SecretRedactor;

  constructor(options: CliRendererOptions) {
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
    this.outputFormat = options.outputFormat;
    this.quiet = options.quiet;
    this.verbose = options.verbose;
    this.palette = createPalette(options.color ?? shouldUseColor(this.stdout));
    this.redactor = options.redactor ?? new SecretRedactor();
  }

  public handleEvent = (event: RepairEvent): void => {
    if (this.outputFormat === "json") {
      if (event.type === "run:complete") {
        this.stdout.write(`${generateJsonReport(event.report)}\n`);
      }
      return;
    }

    if (this.quiet && event.type !== "run:complete") {
      return;
    }

    const p = this.palette;

    switch (event.type) {
      case "run:start": {
        this.writeOut(
          `${p.bold(p.cyan("Heimdall"))} ${p.dim(`run=${event.runId}`)} target=${this.safe(event.targetDir)} model=${event.model} sandbox=${event.sandboxMode}${event.dryRun ? p.yellow(" [dry-run]") : ""}`,
        );
        break;
      }
      case "check:initial": {
        const label = event.result.success
          ? p.green("PASS")
          : p.red(`FAIL (exit ${event.result.exitCode})`);
        this.writeOut(`Initial check: ${label} ${p.dim(`(${event.result.durationMs} ms)`)}`);
        break;
      }
      case "cycle:start": {
        this.writeOut(p.bold(`\n[Cycle ${event.cycle}/${event.maxIterations}]`));
        break;
      }
      case "model:thought": {
        if (this.verbose) {
          this.writeOut(p.dim(`  thought: ${this.safe(event.text)}`));
        }
        break;
      }
      case "tool:call": {
        if (this.verbose) {
          const preview = this.safe(JSON.stringify(event.call.args));
          this.writeOut(`  ${p.cyan("->")} ${event.call.name} ${p.dim(preview)}`);
        }
        break;
      }
      case "tool:result": {
        const status = event.result.isError ? p.red("ERR") : p.green("OK");
        this.writeOut(
          `  ${p.dim("<-")} ${event.result.name} [${status}] ${p.dim(`${event.durationMs} ms`)}`,
        );
        break;
      }
      case "tool:blocked": {
        this.writeErr(
          `  ${p.yellow("BLOCKED")} ${event.event.tool} (${event.event.rule}): ${this.safe(event.event.detail)}`,
        );
        break;
      }
      case "verify:result": {
        const status = event.result.success
          ? p.green("PASS")
          : p.red(`FAIL (exit ${event.result.exitCode})`);
        this.writeOut(`  Verify: ${status} ${p.dim(`(${event.result.durationMs} ms)`)}`);
        break;
      }
      case "verify:gate": {
        const status = event.result.success
          ? p.green("PASS")
          : event.mode === "warn"
            ? p.yellow(`WARN (exit ${event.result.exitCode})`)
            : p.red(`FAIL (exit ${event.result.exitCode})`);
        this.writeOut(
          `  Verify gate [${event.mode}]: ${status} ${p.dim(`(${event.result.durationMs} ms)`)}`,
        );
        break;
      }
      case "run:escalated": {
        this.writeErr(
          `  ${p.yellow("ESCALATED")} "${this.safe(event.path)}" matched stateful pattern "${this.safe(event.pattern)}" (out-of-repo state risk)`,
        );
        break;
      }
      case "transaction:rollback": {
        this.writeErr(
          p.yellow(`Rollback: reverted ${event.files.length} file(s) (${this.safe(event.reason)})`),
        );
        break;
      }
      case "run:complete": {
        if (!this.quiet) {
          this.renderSummary(event.report);
        }
        break;
      }
    }
  };

  public writeWarning(message: string): void {
    if (this.outputFormat === "json" || this.quiet) {
      return;
    }
    this.writeErr(`${this.palette.yellow("Warning:")} ${this.safe(message)}`);
  }

  public writeError(message: string): void {
    if (this.outputFormat === "json") {
      this.stderr.write(`${JSON.stringify({ error: this.safe(message) })}\n`);
      return;
    }
    this.writeErr(`${this.palette.red("Error:")} ${this.safe(message)}`);
  }

  private renderSummary(report: RepairReport): void {
    const p = this.palette;
    const ok =
      report.outcome === "resolved" ||
      report.outcome === "already_passing" ||
      report.outcome === "dry_run_resolved";
    const outcomeText = ok
      ? p.green(report.outcome.toUpperCase())
      : report.outcome === "escalated"
        ? p.yellow(report.outcome.toUpperCase())
        : p.red(report.outcome.toUpperCase());

    this.writeOut(`\n${p.bold("Outcome:")} ${outcomeText} ${p.dim(`(${report.durationMs} ms)`)}`);
    if (report.failureReason) {
      this.writeOut(`${p.yellow("Reason:")} ${this.safe(report.failureReason)}`);
    }

    if (report.safety && report.safety.statefulPathHits.length > 0) {
      this.writeOut(p.bold(`\nStateful path hits (${report.safety.statefulPathHits.length}):`));
      for (const hit of report.safety.statefulPathHits) {
        this.writeOut(
          `  ${p.yellow(hit.action.toUpperCase())} ${this.safe(hit.path)} ${p.dim(`(pattern: ${hit.pattern}, cycle ${hit.cycle})`)}`,
        );
      }
    }

    if (report.safety && report.safety.warnings.length > 0) {
      this.writeOut(p.bold(`\nSafety warnings (${report.safety.warnings.length}):`));
      for (const warning of report.safety.warnings) {
        this.writeOut(`  ${p.yellow("!")} [${warning.code}] ${this.safe(warning.message)}`);
      }
    }

    if (report.patches.length > 0) {
      this.writeOut(p.bold(`\nPatches (${report.patches.length}):`));
      for (const patch of report.patches) {
        this.renderDiffPreview(patch);
      }
    }

    this.writeOut(
      `\n${p.bold("Tokens:")} total=${report.totals.totalTokens.toLocaleString("en-US")} (prompt=${report.totals.promptTokens.toLocaleString("en-US")}, output=${report.totals.candidateTokens.toLocaleString("en-US")}, thought=${report.totals.thoughtTokens.toLocaleString("en-US")}) · ${p.bold("Est. cost:")} $${report.totals.estimatedCostUsd.toFixed(6)}`,
    );
  }

  private renderDiffPreview(patch: FilePatch): void {
    const p = this.palette;
    this.writeOut(
      `  ${p.cyan(patch.path)} ${p.dim(`(${patch.action}, +${patch.additions}/-${patch.deletions})`)}`,
    );
    const lines = this.safe(patch.unifiedDiff).split(/\r?\n/);
    const maxPreviewLines = this.verbose ? lines.length : 40;
    for (let i = 0; i < Math.min(lines.length, maxPreviewLines); i++) {
      const line = lines[i] ?? "";
      if (line.startsWith("+++") || line.startsWith("---")) {
        this.writeOut(`    ${p.dim(line)}`);
      } else if (line.startsWith("@@")) {
        this.writeOut(`    ${p.cyan(line)}`);
      } else if (line.startsWith("+")) {
        this.writeOut(`    ${p.green(line)}`);
      } else if (line.startsWith("-")) {
        this.writeOut(`    ${p.red(line)}`);
      } else {
        this.writeOut(`    ${line}`);
      }
    }
    if (lines.length > maxPreviewLines) {
      this.writeOut(p.dim(`    ... (${lines.length - maxPreviewLines} more lines)`));
    }
  }

  private safe(text: string): string {
    return this.redactor.redact(text);
  }

  private writeOut(line: string): void {
    this.stdout.write(`${line}\n`);
  }

  private writeErr(line: string): void {
    this.stderr.write(`${line}\n`);
  }
}
