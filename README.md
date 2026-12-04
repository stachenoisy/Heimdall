# Heimdall

Autonomous self-healing SRE and code-repair platform powered by Google Gemini, Vertex AI, Ollama, and OpenRouter. Heimdall captures failing test runs, inspects bounded repository context, applies minimal deterministic patches inside a transactional sandbox, verifies fixes locally or in hardened Docker containers, and optionally opens draft GitHub pull requests.

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-334155?style=flat-square&labelColor=1e293b" alt="License: MIT" height="18" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node-%3E%3D%2020-334155?style=flat-square&labelColor=1e293b" alt="Node >= 20" height="18" /></a>
  <a href="tsconfig.json"><img src="https://img.shields.io/badge/TypeScript-5.7-334155?style=flat-square&labelColor=1e293b" alt="TypeScript 5.7" height="18" /></a>
  <a href="docs/PROVIDERS.md"><img src="https://img.shields.io/badge/Gemini-3.8%20Flash-334155?style=flat-square&labelColor=1e293b" alt="Gemini 3.8 Flash" height="18" /></a>
  <a href="docs/MCP_SERVER.md"><img src="https://img.shields.io/badge/MCP-Ready-334155?style=flat-square&labelColor=1e293b" alt="MCP Ready" height="18" /></a>
</p>

![Heimdall Architecture Hero](docs/assets/hero-banner.png)

## Platform Capabilities (v1.3)

- **Autonomous Repair CLI (`heimdall [repair]`):** Bounded ReAct loop (`RepairEngine`) with `PathGuard` canonical `realpath`/`lstat` boundaries, `WriteScopeGuard` out-of-repo state blocking and per-repo write allowlists, `--verify-cmd` regression gating, pre-mutation `WorkspaceTransaction` snapshots, automatic rollback, and zero-JavaScript CSP-locked HTML/Markdown/JSON reports.
- **GitHub Action & Draft PR Bot (`action.yml`, `--create-pr`):** Composite GitHub Action with `env:`-only input binding and automated `heimdall/fix-*` branch, commit, push, and draft PR creation (`GitRepository`, `GitHubPrClient`) embedding a `Safety & Verification Evidence` section in every PR body.
- **MCP Stdio Server (`heimdall mcp`):** JSON-RPC 2.0 stdio server (`protocolVersion: "2024-11-05"`) exposing 8 security-bounded workspace tools (`heimdall_list_files` through `heimdall_rollback`) for IDE and agent integrations.
- **Multi-Provider LLM Registry (`gemini`, `vertex`, `ollama`, `openrouter`):** Switch seamlessly between Gemini Developer API, Google Cloud Vertex AI, self-hosted Ollama, and OpenRouter, or register custom backends via `registerProvider()`.
- **HMAC Webhook & Docker Observer (`heimdall observe`):** Always-on daemon with `crypto.timingSafeEqual` HMAC-SHA256 webhook validation, debounced single-flight `RepairJobQueue`, and `docker events` (`die`/`oom`) container monitoring.
- **5-Case Evaluation Benchmark Suite (`heimdall bench`):** Reproducible benchmark runner across 5 failing Node.js suites (`01-auth-middleware` through `05-retry-backoff`) with offline `--mock` smoke validation and Markdown/JSON scorecards.

![Heimdall CLI Demo](docs/assets/cli-demo.svg)

## Documentation & Guides

| Document | Focus |
| :--- | :--- |
| [**Engineering Case Studies**](docs/CASE_STUDY.md) | End-to-end traces for `01-auth-middleware`, `02-rate-limiter` (`2` cycles, `2,610` tokens, `~$0.000427`, `277 ms`), and indirect prompt-injection containment. |
| [**Interactive Walkthroughs & Demos**](docs/DEMO.md) | Runnable commands and expected output for dry-run HTML reports, `npm run bench -- --mock`, MCP stdio sessions, HMAC webhooks, and `--sandbox docker`. |
| [**Operator & CLI Reference**](docs/USAGE.md) | Complete reference for `repair`/`mcp`/`observe`/`bench` flags, environment variables, `.heimdallrc.json` trust rules, `SecurityPolicy` tuning, exit codes, and SDK embedding. |
| [**GitHub Action & PR Bot**](docs/GITHUB_ACTION.md) | Composite `action.yml` inputs/outputs, `--create-pr`, workflow permissions, SHA pinning, and token redaction. |
| [**MCP Stdio Server**](docs/MCP_SERVER.md) | `heimdall mcp` protocol framing, 8 exposed MCP tools, Claude Desktop / Cursor JSON configs, and operator-locked `heimdall_run_tests`. |
| [**LLM Providers & Plugins**](docs/PROVIDERS.md) | Configuring `gemini`, `vertex`, `ollama`, and `openrouter`, pricing comparison, and custom `registerProvider()` integration. |
| [**Fully Local Ollama Quickstart**](docs/OLLAMA_QUICKSTART.md) | Zero-egress setup with Ollama + Docker, `7b`/`14b`/`32b` model sizing, local provenance, and honest cloud vs. local trade-offs. |
| [**Webhook & Docker Observer**](docs/OBSERVER.md) | `observer.json` schema, HMAC-SHA256 signing, `RepairJobQueue` debouncing, and `heimdall.target` Docker container labels. |
| [**Benchmarks & Scorecards**](docs/BENCHMARKS.md) | 5 benchmark cases, `--mock` vs live model runs, and Markdown/JSON scorecard schemas. |
| [**Architecture & Security**](docs/ARCHITECTURE.md) | System diagrams, ReAct state machine, module layout, and [Security Policy & Threat Model](SECURITY.md). |

## Quickstart

### Prerequisites

- **Node.js** >= 20.0.0
- **Provider Credentials:** `GEMINI_API_KEY` from [Google AI Studio](https://aistudio.google.com/), Google Cloud ADC for `--provider vertex`, `OPENROUTER_API_KEY` for `--provider openrouter`, or a local [Ollama](https://ollama.com/) instance for `--provider ollama`
- **Docker** *(optional, required only for `--sandbox docker` or `heimdall observe --docker-events`)*

### Installation

```bash
git clone https://github.com/stachenoisy/Heimdall.git
cd Heimdall
npm ci
npm run build
```

Configure your environment in `.env` (see [`.env.example`](.env.example)):

```bash
cp .env.example .env
# Set GEMINI_API_KEY (or Vertex / Ollama variables) in .env
```

### 1. Dry-Run Simulation (Zero Workspace Mutations)

Preview a repair on [`examples/auth-middleware`](examples/auth-middleware) without altering files on disk. Heimdall applies patches inside `WorkspaceTransaction`, runs verification tests, renders a unified diff and offline HTML report, and rolls every file back cleanly:

```bash
node dist/bin/heimdall.js ./examples/auth-middleware \
  --cmd "node --test" \
  --dry-run \
  --report-html ./heimdall-report.html
```

### 2. Offline Benchmark Smoke Check

Verify the full `RepairEngine` + `PathGuard` + `WorkspaceTransaction` pipeline across all 5 benchmark cases with zero external API calls:

```bash
npm run bench -- --mock
```

### 3. Docker-Isolated Verification

Execute `testCommand` inside an ephemeral container with `--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit=128`, `--memory=512m`, `--cpus=1`, and a scoped `/workspace` mount:

```bash
cp -r ./examples/rate-limiter /tmp/rate-limiter-work
node dist/bin/heimdall.js /tmp/rate-limiter-work \
  --cmd "node --test" \
  --sandbox docker \
  --docker-image node:22-alpine
```

![Heimdall HTML Diagnostic Report Preview](docs/assets/report-preview.png)

## Sandbox Boundaries & Out-of-Repo State

Heimdall separates what the agent can touch from what a transactional rollback can actually undo:

- **What "canonical" means:** `PathGuard` resolves `targetDir` once with `fs.realpath` and walks every path segment with `lstat` (blocking traversal, outside-root symlinks, write symlinks/hardlinks, NTFS ADS, Windows device names, and sensitive files like `.git`, `node_modules`, `.env*`, keys, and credentials). Commands are never model-chosen: `run_tests` takes zero arguments and executes only the operator's `testCommand`. Operators can further restrict writes to specific globs with `--write-allow` (for example `--write-allow "src/**" --write-allow "tests/**"`).
- **Out-of-repo state escalation (`--stateful-mode`):** `WorkspaceTransaction` rolls back workspace files, not external systems. It cannot undo an applied migration, a Terraform change, a CI pipeline edit, or a queue config once merged. By default (`--stateful-mode block`), any write touching built-in or custom stateful globs (`**/migrations/**`, `*.sql`, `*.prisma`, `**/infra/**`, `*.tf`, `Dockerfile*`, `docker-compose*`, `**/k8s/**`, `**/.github/workflows/**`, `**/queues/**`, production configs) is refused, all prior edits are rolled back, no PR is opened, and Heimdall exits with `escalated` (exit code `3`). Use `--stateful-mode flag` to allow such edits with prominent warnings in the PR body, or `--stateful-ignore <glob>` to exempt specific paths.
- **Neighbour-breakage verification gate (`--verify-cmd`):** When `--cmd` targets a single failing test, pass `--verify-cmd` with the full suite (e.g., `npm test`). In the default `--verification-mode gate`, both commands must pass before a repair resolves; regressions in neighbouring tests are fed back into the loop or rolled back. Use `--verification-mode warn` to report verify failures as warnings instead of blocking. Narrow verification commands always trigger a warning in CLI output and reports.
- **Local vs. Docker sandbox:** In `local` mode, side effects of the operator's own test command (local DB writes, caches) are not rolled back by `WorkspaceTransaction` and emit a startup warning. Use `--sandbox docker` (`--network=none`, `--cap-drop=ALL`) for network-isolated runs. Every report and draft PR includes a **Safety & Verification Evidence** section showing the sandbox mode, exact commands executed, SHA-256 hashes of the initial failure / test / verify outputs, verification scope, a per-file `Touched Files vs. Write Scope` allowlist table, `statefulPolicyVersion` + `statefulRulesetHash`, stateful path hits, and rollback status.

## Gemini Model Selection & Cost Guide

Heimdall targets modern Gemini models via `@google/genai`, preserves reasoning thought signatures across tool-calling turns, and enforces strict token ceilings via `BudgetTracker`.

| Model | Tier | Context Window | Input / Output (per 1M tokens) | Recommended Use Case |
| :--- | :--- | ---: | :--- | :--- |
| `gemini-3.8-flash` *(Default)* | Balanced | 1,000,000 | $0.15 / $0.60 | Production default for multi-step debugging, tool calling, and targeted patches. |
| `gemini-3.5-flash-lite` | Economy | 1,000,000 | $0.075 / $0.30 | High-frequency CI checks and straightforward single-file defects. |
| `gemini-4-argon` | Frontier | 2,000,000 | $1.25 / $5.00 | Complex multi-file, state-machine, or concurrency failures requiring deeper reasoning. |

> [!NOTE]
> Legacy Gemini generations (`gemini-1.5-*`, `gemini-2.0-*`, `gemini-2.5-*`) are deprecated and emit a CLI warning if configured. Use `gemini-3.8-flash` as the baseline default. For local or air-gapped execution, use `--provider ollama --model qwen2.5-coder:14b` (`$0.00` API cost).

## CLI Reference

```text
heimdall [repair] [target] [options]
heimdall mcp [target] [options]
heimdall observe --observer-config <path> [options]
heimdall bench [options]
```

### Subcommands

| Subcommand | Description |
| :--- | :--- |
| `repair` *(default)* | Run baseline check, bounded ReAct repair loop, verification, reports, and optional `--create-pr`. |
| `mcp` | Start MCP JSON-RPC 2.0 stdio server (`--target`, `--cmd`, `--sandbox`, `--docker-image`, `--timeout`, `--pass-env`). |
| `observe` | Start HMAC webhook & Docker event repair daemon (`--observer-config`, `--host`, `--port`, `--docker-events`). |
| `bench` | Evaluate models across `benchmarks/cases/` (`--models`, `--cases`, `--provider`, `--mock`, `--out-md`, `--out-json`). |

### Core `repair` Options

| Flag | Environment Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `-t, --target <dir>` | `TARGET_DIR` | `.` | Target repository directory (also accepted as positional argument). |
| `-c, --cmd <command>` | `TEST_CMD` | `npm test` | Operator-configured test command executed in the sandbox. |
| `--verify-cmd <command>` | `HEIMDALL_VERIFY_CMD` | `--cmd` | Final verification gate command (for example the full test suite). |
| `--verification-mode <m>` | `HEIMDALL_VERIFICATION_MODE` | `gate` | `gate` (verify command must pass) or `warn` (report only). |
| `--write-allow <glob>` | `HEIMDALL_WRITE_ALLOWLIST` | - | Optional per-repo glob allowlist restricting agent writes (repeatable). |
| `--stateful-mode <mode>` | `HEIMDALL_STATEFUL_PATH_MODE` | `block` | Out-of-repo stateful paths: `block` (escalate), `flag`, or `off`. |
| `--stateful-path <glob>` | `HEIMDALL_STATEFUL_PATHS` | - | Extra stateful glob appended to built-in defaults (repeatable). |
| `--stateful-ignore <glob>` | `HEIMDALL_STATEFUL_IGNORE` | - | Glob exempted from stateful classification (repeatable). |
| `--provider <name>` | `HEIMDALL_PROVIDER` | `gemini` | LLM backend: `gemini`, `vertex`, `ollama`, or `openrouter`. |
| `-m, --model <name>` | `HEIMDALL_MODEL` | `gemini-3.8-flash` | Model ID (`qwen2.5-coder:14b` for Ollama, `anthropic/claude-sonnet-4` for OpenRouter). |
| `--api-key <key>` | `GEMINI_API_KEY` / `OPENROUTER_API_KEY` | - | API key (`GOOGLE_API_KEY` also supported for Gemini; prefer env vars). |
| `--vertex-project <id>` | `GOOGLE_CLOUD_PROJECT` | - | Google Cloud project ID (required for `--provider vertex`). |
| `--vertex-location <loc>` | `GOOGLE_CLOUD_LOCATION` | `us-central1` | Google Cloud Vertex AI region. |
| `--ollama-url <url>` | `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama HTTP(S) base URL without embedded credentials. |
| `--openrouter-url <url>` | `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | OpenRouter HTTPS API base URL (loopback HTTP allowed for tests). |
| `--openrouter-site-url <u>` | `OPENROUTER_SITE_URL` | - | Optional `HTTP-Referer` URL sent to OpenRouter. |
| `--openrouter-app-name <n>` | `OPENROUTER_APP_NAME` | `Heimdall` | Optional `X-Title` header sent to OpenRouter. |
| `-i, --max-iterations <n>` | `MAX_ITERATIONS` | `8` | Maximum ReAct repair cycles (`1..25`). |
| `--max-tokens <n>` | `MAX_TOKEN_BUDGET` | `250000` | Maximum cumulative token ceiling (`1000..2000000`). |
| `--timeout <ms>` | `COMMAND_TIMEOUT_MS` | `60000` | Subprocess timeout in milliseconds (`1000..300000`). |
| `-s, --sandbox <mode>` | `SANDBOX_MODE` | `local` | Execution sandbox: `local` or `docker`. |
| `--docker-image <image>` | `DOCKER_IMAGE` | `node:22-alpine` | Container image when `--sandbox docker` is enabled. |
| `-d, --dry-run` | `HEIMDALL_DRY_RUN` | `false` | Simulate repair, generate diffs/reports, and roll back all writes. |
| `--pass-env <var>` | `HEIMDALL_PASS_ENV` | `[]` | Allowlist an extra non-secret env var into child processes (repeatable). |
| `--create-pr` | `HEIMDALL_CREATE_PR` | `false` | Create branch, commit patches, push, and open a GitHub PR on `resolved`. |
| `--pr-base <branch>` | `HEIMDALL_PR_BASE` | `main` | Base branch for created pull requests. |
| `--pr-draft` | `HEIMDALL_PR_DRAFT` | `true` | Open created pull requests as drafts. |
| `--github-repo <slug>` | `GITHUB_REPOSITORY` | - | Target GitHub repository (`owner/repo`). |
| `--report-html <path>` | - | - | Write offline CSP-locked HTML diagnostic report. |
| `--report-md <path>` | - | - | Write Markdown diagnostic report with unified diffs. |
| `--report-json <path>` | - | - | Write machine-readable JSON diagnostic report. |
| `-f, --format <fmt>` | - | `pretty` | Console output mode: `pretty` or `json`. |
| `--config <path>` | - | `.heimdallrc.json` | Path to JSON configuration file. |
| `-q, --quiet` | - | `false` | Suppress progress output. |
| `-v, --verbose` | - | `false` | Print model reasoning and tool-call previews. |

See [`docs/USAGE.md`](docs/USAGE.md) for the complete option reference across all subcommands and `.heimdallrc.json` trust rules.

### Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Tests already passed, repair resolved, dry-run repair resolved with clean rollback, or clean shutdown |
| `1` | Unresolved after `maxIterations`, `token_budget_exceeded`, benchmark failure, or runtime error |
| `2` | Invalid CLI arguments or configuration (`ConfigError`) |
| `3` | Escalated: repair required a stateful (out-of-repo) path in `block` mode (refused and rolled back) |
| `130` | Interrupted via `SIGINT` or `SIGTERM` (workspace rolled back) |

## Programmatic API

```ts
import {
  generateHtmlReport,
  generateMarkdownReport,
  loadConfig,
  RepairEngine,
} from "@heimdall/core";

const config = await loadConfig({
  targetDir: "./my-service",
  testCommand: "npm test",
  model: "gemini-3.8-flash",
  dryRun: true,
});

const engine = new RepairEngine(config, {
  onEvent(event) {
    if (event.type === "verify:result") {
      console.log(`Cycle ${event.cycle} exitCode=${event.result.exitCode}`);
    }
  },
});

const report = await engine.run();
console.log(report.outcome, report.patches.length);

const html = generateHtmlReport(report);
const markdown = generateMarkdownReport(report);
```

## Example Target Workspaces & Benchmarks

Two zero-dependency target workspaces live under `examples/` and five evaluation cases live under `benchmarks/cases/`:

- [`examples/auth-middleware`](examples/auth-middleware): HTTP Bearer token extractor with case-sensitivity and whitespace parsing bugs (`node --test`).
- [`examples/rate-limiter`](examples/rate-limiter): Sliding-window rate limiter with an off-by-one capacity check and stale boundary eviction bug (`node --test`).
- [`benchmarks/cases/`](benchmarks/cases): `01-auth-middleware`, `02-rate-limiter`, `03-lru-cache`, `04-semver-compare`, and `05-retry-backoff`.

Run Heimdall's test suite and offline benchmark smoke check:

```bash
npm test
npm run bench -- --mock
```

## Additional References

- [Agent Operational Specification](AGENTS.md): 6-tool protocol contract and execution invariants.
- [Contributing Guide](CONTRIBUTING.md) and [Changelog](CHANGELOG.md).

## License

Licensed under the [MIT License](LICENSE).
