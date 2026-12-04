#!/usr/bin/env node
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import dotenv from "dotenv";
import { generateBenchmarkJson, generateBenchmarkMarkdown } from "../bench/reporter.js";
import { BenchmarkRunner } from "../bench/runner.js";
import { HELP_TEXT, type ParsedCliArgs, parseCliArgs } from "../cli/args.js";
import { CliRenderer } from "../cli/renderer.js";
import { loadConfig } from "../config/loader.js";
import { isLegacyGeminiModel } from "../config/models.js";
import { RepairEngine } from "../engine/repair-engine.js";
import { ConfigError, HeimdallError } from "../errors.js";
import { createProvider } from "../llm/factory.js";
import { HeimdallMcpServer } from "../mcp/server.js";
import { loadObserverConfig, type ObserverConfig } from "../observer/config.js";
import { DockerEventObserver } from "../observer/docker-observer.js";
import { RepairJobQueue } from "../observer/queue.js";
import { WebhookObserverServer } from "../observer/webhook-server.js";
import { generateHtmlReport } from "../reporting/html-report.js";
import { generateJsonReport } from "../reporting/json-report.js";
import { generateMarkdownReport } from "../reporting/markdown-report.js";
import { SecretRedactor } from "../security/redactor.js";
import { isNarrowVerificationCommand } from "../security/verification.js";
import type { ProviderName, RepairOutcome, RepairReport } from "../types.js";
import { openRepairPullRequest } from "../vcs/github-pr.js";

const VERSION = "1.3.0";

function outcomeToExitCode(outcome: RepairOutcome): number {
  switch (outcome) {
    case "already_passing":
    case "resolved":
    case "dry_run_resolved":
      return 0;
    case "aborted":
      return 130;
    case "escalated":
      return 3;
    case "max_iterations":
    case "token_budget_exceeded":
    case "error":
      return 1;
  }
}

function formatSafeError(error: unknown, redactor: SecretRedactor): string {
  if (error instanceof HeimdallError) {
    return redactor.redact(error.toPublicMessage());
  }
  if (error instanceof Error) {
    return redactor.redact(error.message);
  }
  return redactor.redact(String(error));
}

async function writeReportFile(filePath: string, content: string): Promise<void> {
  const resolved = path.resolve(filePath);
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, content, "utf8");
}

async function writeRequestedReports(
  report: RepairReport,
  paths: { html?: string; markdown?: string; json?: string },
): Promise<void> {
  const tasks: Promise<void>[] = [];
  if (paths.html) {
    tasks.push(writeReportFile(paths.html, generateHtmlReport(report)));
  }
  if (paths.markdown) {
    tasks.push(writeReportFile(paths.markdown, generateMarkdownReport(report)));
  }
  if (paths.json) {
    tasks.push(writeReportFile(paths.json, generateJsonReport(report)));
  }
  await Promise.all(tasks);
}

function parseProviderEnv(raw: string | undefined): ProviderName | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "gemini" ||
    normalized === "vertex" ||
    normalized === "ollama" ||
    normalized === "openrouter"
  ) {
    return normalized;
  }
  throw new ConfigError(
    `Environment variable HEIMDALL_PROVIDER must be "gemini", "vertex", "ollama", or "openrouter".`,
  );
}

async function runMcpCommand(parsedArgs: ParsedCliArgs): Promise<number> {
  const server = await HeimdallMcpServer.create({
    targetDir: parsedArgs.mcp.targetDir ?? ".",
    testCommand: parsedArgs.mcp.testCommand ?? "npm test",
    sandbox: parsedArgs.mcp.sandbox,
    dockerImage: parsedArgs.mcp.dockerImage,
    commandTimeoutMs: parsedArgs.mcp.commandTimeoutMs,
    passEnv: parsedArgs.mcp.passEnv,
    writeScope: {
      writeAllowlist: parsedArgs.mcp.writeAllowlist,
      statefulPathMode: parsedArgs.mcp.statefulPathMode,
      statefulPathPatterns: parsedArgs.mcp.statefulPathPatterns,
      statefulPathIgnore: parsedArgs.mcp.statefulPathIgnore,
    },
  });

  await server.start();
  return 0;
}

async function runObserveCommand(parsedArgs: ParsedCliArgs): Promise<number> {
  const configPath = parsedArgs.observe.observerConfigPath;
  if (!configPath) {
    throw new ConfigError("Flag --observer-config <path> is required for the observe subcommand.");
  }

  const loaded = await loadObserverConfig(configPath);
  const observerConfig: ObserverConfig = {
    ...loaded,
    host: parsedArgs.observe.host ?? loaded.host,
    port: parsedArgs.observe.port ?? loaded.port,
    dockerEvents: parsedArgs.observe.dockerEvents ?? loaded.dockerEvents,
  };

  const extraSecrets = [observerConfig.webhookSecret];
  if (process.env.GEMINI_API_KEY) {
    extraSecrets.push(process.env.GEMINI_API_KEY);
  }
  if (process.env.GOOGLE_API_KEY) {
    extraSecrets.push(process.env.GOOGLE_API_KEY);
  }
  if (process.env.OPENROUTER_API_KEY) {
    extraSecrets.push(process.env.OPENROUTER_API_KEY);
  }
  if (process.env.GITHUB_TOKEN) {
    extraSecrets.push(process.env.GITHUB_TOKEN);
  }
  const redactor = new SecretRedactor(extraSecrets);

  const queue = new RepairJobQueue({
    maxQueueSize: observerConfig.maxQueueSize,
    maxConcurrency: observerConfig.maxConcurrency,
    debounceMs: observerConfig.debounceMs,
    onError: (err, job) => {
      process.stderr.write(
        `[heimdall-observe] job=${job.jobId} target=${job.targetId} error=${formatSafeError(err, redactor)}\n`,
      );
    },
    handler: async (job, signal) => {
      const target = observerConfig.targets[job.targetId];
      if (!target) {
        return;
      }

      const repairConfig = await loadConfig(
        {
          targetDir: target.targetDir,
          testCommand: target.testCommand,
          verifyCommand: target.verifyCommand,
          verificationMode: target.verificationMode,
          statefulPathMode: target.statefulPathMode,
          writeAllowlist: target.writeAllowlist,
          provider: target.provider,
          model: target.model,
          sandbox: target.sandbox,
          dryRun: target.dryRun,
          maxIterations: target.maxIterations,
          maxTokenBudget: target.maxTokenBudget,
          dockerImage: target.dockerImage,
          quiet: true,
        },
        { cwd: target.targetDir },
      );

      const jobRedactor = new SecretRedactor([repairConfig.apiKey, observerConfig.webhookSecret]);
      const provider = createProvider(repairConfig, jobRedactor);
      const engine = new RepairEngine(repairConfig, { provider, signal });
      const report = await engine.run();

      process.stderr.write(
        `[heimdall-observe] job=${job.jobId} target=${job.targetId} source=${job.source} outcome=${report.outcome} durationMs=${report.durationMs}\n`,
      );
    },
  });

  const webhookServer = new WebhookObserverServer({
    config: observerConfig,
    queue,
    redactor,
  });

  const dockerObserver = observerConfig.dockerEvents
    ? new DockerEventObserver({
        targets: observerConfig.targets,
        queue,
        onError: (err) => {
          process.stderr.write(`[heimdall-docker] ${formatSafeError(err, redactor)}\n`);
        },
      })
    : undefined;

  await webhookServer.start();
  dockerObserver?.start();

  const addr = webhookServer.getAddress();
  if (addr) {
    process.stdout.write(`Heimdall observer listening on http://${addr.host}:${addr.port}\n`);
  }

  await new Promise<void>((resolve) => {
    let stopping = false;
    const onShutdown = (): void => {
      if (stopping) {
        return;
      }
      stopping = true;
      process.off("SIGINT", onShutdown);
      process.off("SIGTERM", onShutdown);
      resolve();
    };
    process.on("SIGINT", onShutdown);
    process.on("SIGTERM", onShutdown);
  });

  await dockerObserver?.stop();
  await webhookServer.stop();
  await queue.stop();
  return 0;
}

async function runBenchCommand(parsedArgs: ParsedCliArgs): Promise<number> {
  const provider =
    parsedArgs.bench.provider ?? parseProviderEnv(process.env.HEIMDALL_PROVIDER) ?? "gemini";
  const apiKey =
    provider === "openrouter"
      ? process.env.OPENROUTER_API_KEY
      : (process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY);
  const redactor = new SecretRedactor(apiKey ? [apiKey] : []);

  const abortController = new AbortController();
  let signalCount = 0;
  const onSignal = () => {
    signalCount += 1;
    if (signalCount === 1) {
      process.stderr.write("Interrupt received; stopping benchmark run...\n");
      abortController.abort();
      return;
    }
    process.exit(130);
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const runner = new BenchmarkRunner({
      models: parsedArgs.bench.models,
      filterCaseIds: parsedArgs.bench.cases,
      provider,
      apiKey,
      vertexProject: process.env.GOOGLE_CLOUD_PROJECT,
      vertexLocation: process.env.GOOGLE_CLOUD_LOCATION,
      ollamaBaseUrl: process.env.OLLAMA_BASE_URL,
      openRouterBaseUrl: process.env.OPENROUTER_BASE_URL,
      openRouterSiteUrl: process.env.OPENROUTER_SITE_URL,
      openRouterAppName: process.env.OPENROUTER_APP_NAME,
      maxIterations: parsedArgs.bench.maxIterations,
      maxTokenBudget: parsedArgs.bench.maxTokens,
      mock: parsedArgs.bench.mock,
      signal: abortController.signal,
      onProgress: (event) => {
        if (event.result) {
          const status = event.result.passed ? "PASS" : "FAIL";
          process.stdout.write(
            `[bench] ${event.model} | ${event.caseId} -> ${status} (${event.result.outcome}, ${event.result.cycles} cycles, ${event.result.durationMs} ms)\n`,
          );
        }
      },
    });

    const summary = await runner.run();
    const markdown = generateBenchmarkMarkdown(summary);
    process.stdout.write(`\n${markdown}`);

    const writes: Promise<void>[] = [];
    if (parsedArgs.bench.outMd) {
      writes.push(writeReportFile(parsedArgs.bench.outMd, markdown));
    }
    if (parsedArgs.bench.outJson) {
      writes.push(writeReportFile(parsedArgs.bench.outJson, generateBenchmarkJson(summary)));
    }
    await Promise.all(writes);

    if (abortController.signal.aborted) {
      return 130;
    }

    return summary.results.every((row) => row.passed) ? 0 : 1;
  } catch (error) {
    process.stderr.write(`Error: ${formatSafeError(error, redactor)}\n`);
    return error instanceof ConfigError ? 2 : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function runRepairCommand(parsedArgs: ParsedCliArgs): Promise<number> {
  const config = await loadConfig(parsedArgs.flags);

  const extraSecrets = [config.apiKey];
  if (config.pullRequest?.token) {
    extraSecrets.push(config.pullRequest.token);
  }
  const redactor = new SecretRedactor(extraSecrets);

  const renderer = new CliRenderer({
    outputFormat: config.outputFormat,
    quiet: config.quiet,
    verbose: config.verbose,
    redactor,
  });

  if (
    (config.provider === "gemini" ||
      config.provider === "vertex" ||
      config.provider === undefined) &&
    isLegacyGeminiModel(config.model)
  ) {
    renderer.writeWarning(
      `Model "${config.model}" is a legacy Gemini generation. Consider switching to "gemini-3.8-flash", "gemini-3.5-flash-lite", or "gemini-4-argon".`,
    );
  }

  if (config.sandbox === "local") {
    renderer.writeWarning(
      "Running in local sandbox mode: side effects of the test command itself (local databases, caches, or files written outside agent edits) are not rolled back. Use --sandbox docker for network-isolated verification.",
    );
  }

  const effectiveVerifyCmd = config.verifyCommand?.trim() || config.testCommand;
  if (isNarrowVerificationCommand(effectiveVerifyCmd)) {
    renderer.writeWarning(
      config.verifyCommand?.trim()
        ? "The configured --verify-cmd appears to target a single test or filtered subset. Neighbouring regressions may not be caught."
        : "The test command appears to target a single test or filtered subset. Pass --verify-cmd with the full test suite to catch neighbouring regressions.",
    );
  }

  if (config.writeScope?.statefulPathMode === "off") {
    renderer.writeWarning(
      "Stateful path classification is disabled (--stateful-mode off). Changes to migrations, infra, CI, or queue configs will not be blocked or flagged.",
    );
  }

  const abortController = new AbortController();
  let signalCount = 0;
  const onSignal = () => {
    signalCount += 1;
    if (signalCount === 1) {
      renderer.writeWarning("Interrupt received; stopping repair and rolling back...");
      abortController.abort();
      return;
    }
    process.exit(130);
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const provider = createProvider(config, redactor);
    const engine = new RepairEngine(config, {
      provider,
      onEvent: renderer.handleEvent,
      signal: abortController.signal,
    });
    let report = await engine.run();

    if (
      config.pullRequest?.enabled &&
      report.outcome === "resolved" &&
      !config.dryRun &&
      report.patches.length > 0
    ) {
      if (!config.pullRequest.repo) {
        throw new ConfigError(
          "GitHub repository slug (--github-repo / GITHUB_REPOSITORY) is required with --create-pr.",
        );
      }
      if (!config.pullRequest.token) {
        throw new ConfigError("GitHub token (GITHUB_TOKEN) is required with --create-pr.");
      }

      const prResult = await openRepairPullRequest({
        targetDir: config.targetDir,
        report,
        repo: config.pullRequest.repo,
        baseBranch: config.pullRequest.baseBranch,
        draft: config.pullRequest.draft,
        token: config.pullRequest.token,
        apiBaseUrl: config.pullRequest.apiBaseUrl,
        redactor,
      });

      report = {
        ...report,
        pullRequest: prResult,
      };

      if (config.outputFormat !== "json" && !config.quiet) {
        process.stdout.write(
          `Pull request opened: ${prResult.url} (${prResult.branch} -> ${prResult.baseBranch}${prResult.draft ? ", draft" : ""})\n`,
        );
      }
    } else if (
      config.pullRequest?.enabled &&
      config.dryRun &&
      report.outcome === "dry_run_resolved"
    ) {
      renderer.writeWarning("Skipping pull request creation because --dry-run is enabled.");
    }

    await writeRequestedReports(report, {
      html: config.reportHtml,
      markdown: config.reportMarkdown,
      json: config.reportJson,
    });

    return outcomeToExitCode(report.outcome);
  } catch (error) {
    renderer.writeError(formatSafeError(error, redactor));
    return error instanceof ConfigError ? 2 : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function safeRealpath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isSameOrSubpath(parent: string, child: string): boolean {
  const normParent = process.platform === "win32" ? parent.toLowerCase() : parent;
  const normChild = process.platform === "win32" ? child.toLowerCase() : child;
  const rel = path.relative(normParent, normChild);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function loadOperatorDotenv(parsedArgs: ParsedCliArgs): Promise<void> {
  const cwd = process.cwd();
  const envPath = path.join(cwd, ".env");
  try {
    const stats = await lstat(envPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return;
    }
  } catch {
    return;
  }

  // Never auto-load <cwd>/.env when cwd sits inside an untrusted target repository.
  if (parsedArgs.command === "repair" || parsedArgs.command === "mcp") {
    const targetCandidate = parsedArgs.flags.targetDir ?? process.env.TARGET_DIR ?? ".";
    const [cwdReal, targetReal] = await Promise.all([
      safeRealpath(cwd),
      safeRealpath(path.resolve(cwd, targetCandidate)),
    ]);
    if (isSameOrSubpath(targetReal, cwdReal)) {
      return;
    }
  }

  dotenv.config({ path: envPath, quiet: true });
}

async function main(): Promise<number> {
  let parsedArgs: ParsedCliArgs;
  try {
    parsedArgs = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    const msg = error instanceof HeimdallError ? error.toPublicMessage() : String(error);
    process.stderr.write(`Error: ${msg}\n`);
    return 2;
  }

  if (parsedArgs.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (parsedArgs.version) {
    process.stdout.write(`heimdall ${VERSION}\n`);
    return 0;
  }

  await loadOperatorDotenv(parsedArgs);

  const fallbackRedactor = new SecretRedactor(
    [
      process.env.GEMINI_API_KEY,
      process.env.GOOGLE_API_KEY,
      process.env.OPENROUTER_API_KEY,
      process.env.GITHUB_TOKEN,
      process.env.HEIMDALL_WEBHOOK_SECRET,
    ].filter((val): val is string => typeof val === "string" && val.length > 0),
  );

  try {
    switch (parsedArgs.command) {
      case "mcp":
        return await runMcpCommand(parsedArgs);
      case "observe":
        return await runObserveCommand(parsedArgs);
      case "bench":
        return await runBenchCommand(parsedArgs);
      case "repair":
        return await runRepairCommand(parsedArgs);
    }
  } catch (error) {
    process.stderr.write(`Error: ${formatSafeError(error, fallbackRedactor)}\n`);
    return error instanceof ConfigError ? 2 : 1;
  }
}

const exitCode = await main();
process.exitCode = exitCode;
