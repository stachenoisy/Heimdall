# Changelog

All notable changes to `@heimdall/core` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.0] - 2026-12-04

### Added

- **OpenRouter Provider (`src/llm/openrouter-provider.ts`):**
  - Added `OpenRouterProvider` (`--provider openrouter`, `OPENROUTER_API_KEY`, `--openrouter-url`, `--openrouter-site-url`, `--openrouter-app-name`) targeting OpenAI-compatible `/chat/completions` with `https:` enforcement (loopback HTTP allowed for tests), CR/LF header injection checks, `4 MiB` response caps, retry/backoff, and `SecretRedactor` + subprocess env stripping.
  - Added `action.yml`, `.env.example`, `heimdall bench`, `heimdall observe`, and `docs/PROVIDERS.md` support for `openrouter`.
- **Verifiable Evidence Hashes, Touched-File Scope Checks & Stateful Policy Versioning (`src/security/verification.ts`, `src/security/write-scope.ts`):**
  - Added SHA-256 execution output digests (`initialFailureHash`, `testOutputHash`, `verifyOutputHash`) via `hashExecutionOutput()` to `SafetySummary` and all JSON, Markdown/PR, and HTML reports.
  - Added per-file `touchedFileChecks` (`Touched Files vs. Write Scope` table) comparing every touched or blocked path against `--write-allow` and `WriteScopeGuard` rules directly inside draft PR bodies and reports.
  - Added `STATEFUL_POLICY_VERSION` (`1.0.0`) and `computeStatefulRulesetHash()` (`statefulPolicyVersion`, `statefulRulesetHash`, `extraStatefulPatterns`) so escalation decisions can be reproduced later.
- **Fully Local Ollama Quickstart (`docs/OLLAMA_QUICKSTART.md`):**
  - Added a standalone quickstart covering zero-egress `--provider ollama` + `--sandbox docker` setups, `7b`/`14b`/`32b` model sizing, local provenance, honest cloud vs. local expectations, and `heimdall bench --provider ollama` instructions.

## [1.2.0] - 2026-12-03

### Added

- **Out-of-Repo Stateful Path Guard & Human Escalation (`src/security/write-scope.ts`):**
  - Added `WriteScopeGuard` with built-in globs for database migrations, schemas, seeds, infrastructure-as-code, containers/Kubernetes manifests, CI workflows, queue definitions, and production configs (`--stateful-mode block|flag|off`, `--stateful-path`, `--stateful-ignore`).
  - Default `block` mode refuses stateful writes (`StatefulPathBlockedError`), rolls back all prior edits in the run, blocks PR creation, emits `run:escalated`, and exits with `outcome: "escalated"` (CLI exit code `3`).
  - Added optional per-repo `writeAllowlist` (`--write-allow` / `HEIMDALL_WRITE_ALLOWLIST`) across `repair`, `mcp`, `observe`, and `action.yml`.
- **Two-Stage Verification Gate & Narrow-Command Detection (`src/security/verification.ts`):**
  - Added operator-configured `verifyCommand` (`--verify-cmd` / `HEIMDALL_VERIFY_CMD`, defaulting to `testCommand`) and `verificationMode` (`--verification-mode gate|warn`, defaulting to `gate`) so narrow test runs can be gated by the full suite before resolving.
  - Added startup and report warnings for narrow test/verify commands and `local` sandbox mode side effects.
- **Safety & Verification Evidence in Reports and Draft PRs (`src/reporting/`):**
  - Added structured `report.safety` (`SafetySummary`) and rendered a `Safety & Verification Evidence` section in Markdown (used for GitHub PR bodies), HTML, and JSON reports covering sandbox isolation, commands executed, verify gate output, write allowlist, stateful path hits, warnings, and rollback status.

## [1.1.0] - 2026-12-02

### Added

- **Multi-Provider LLM Architecture & Plugin Registry (`src/llm/`):**
  - Added `VertexProvider` (`@google/genai` in `vertexai: true` mode) sharing retry/backoff, `thoughtSignature` preservation, and token tracking with `GeminiProvider`.
  - Added `OllamaProvider` (`/api/chat` integration with tool-calling support, `http:`/`https:` URL validation without embedded credentials, `4 MiB` response cap, and `AbortSignal` propagation).
  - Added `src/llm/factory.ts` (`createProvider`, `registerProvider`, `listProviders`) pre-populated with `gemini`, `vertex`, and `ollama`.
- **GitHub Action & Draft Pull Request Automation (`src/vcs/`, `action.yml`):**
  - Added `GitRepository` (`execFile` with `shell: false`, sanitized env allowlist, strict branch/remote regex checks, and `--` path separators) and `GitHubPrClient` / `openRepairPullRequest` (`--create-pr`, `--pr-base`, `--pr-draft`, `--github-repo`).
  - Added composite GitHub Action (`action.yml`) with `env:`-only input binding and `.github/workflows/self-heal.example.yml`.
- **MCP Stdio Server (`src/mcp/`, `heimdall mcp`):**
  - Implemented MCP JSON-RPC 2.0 server (`protocolVersion: "2024-11-05"`) exposing 8 bounded workspace tools (`heimdall_list_files`, `heimdall_search_files`, `heimdall_read_file`, `heimdall_edit_file`, `heimdall_write_file`, `heimdall_run_tests`, `heimdall_diff`, `heimdall_rollback`) with `1 MiB` line framing and `stderr`-only logs.
- **Event-Driven Webhook & Docker Observer (`src/observer/`, `heimdall observe`):**
  - Added `WebhookObserverServer` (`GET /health`, `POST /webhook` with `crypto.timingSafeEqual` HMAC-SHA256 verification and allowlisted `targetId` lookup), `RepairJobQueue` (debounce + per-target single-flight locking), and `DockerEventObserver` (`die`/`oom` event watcher via `heimdall.target` labels).
- **5-Case Eval & Benchmark Harness (`src/bench/`, `benchmarks/cases/`, `heimdall bench`):**
  - Added 5 zero-dependency failing Node.js benchmark targets (`01-auth-middleware`, `02-rate-limiter`, `03-lru-cache`, `04-semver-compare`, `05-retry-backoff`), `BenchmarkRunner` (isolated `mkdtemp` copies + `--mock` offline provider), and Markdown/JSON scorecard reporters.
- **Portfolio Documentation Suite (`docs/`):**
  - Added [`docs/CASE_STUDY.md`](docs/CASE_STUDY.md), [`docs/DEMO.md`](docs/DEMO.md), [`docs/USAGE.md`](docs/USAGE.md), [`docs/GITHUB_ACTION.md`](docs/GITHUB_ACTION.md), [`docs/MCP_SERVER.md`](docs/MCP_SERVER.md), [`docs/PROVIDERS.md`](docs/PROVIDERS.md), [`docs/OBSERVER.md`](docs/OBSERVER.md), and [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md).

## [1.0.0] - 2026-12-02

### Added

- **Transactional ReAct Repair Engine (`RepairEngine`):** Bounded autonomous test-repair loop with automatic pre-mutation file snapshots, unified diff generation, `--dry-run` simulation, and guaranteed rollback on budget exhaustion, iteration limit, abort, or error.
- **6-Tool Contract:** Added `search_files` and `edit_file` alongside `list_files`, `read_file` (with line ranges and 400-line/256 KB caps), `write_file`, and argument-free `run_tests`.
- **Canonical Filesystem & Symlink Guard (`PathGuard`):** `realpath`-anchored segment-by-segment `lstat` walk blocking path traversal, outside-root symlinks on read, any symlinks or multi-link hardlinks on write, NTFS alternate data streams, Windows reserved device names, and sensitive files (`.git`, `.env`, private keys, credentials).
- **Execution Sandboxes (`LocalProcessRunner`, `DockerProcessRunner`):** Empty-base environment allowlist stripping API keys and cloud/CI tokens, process-tree termination on timeout/abort, bounded stdout/stderr capture, and hardened Docker execution (`--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit`, `--memory`, `--cpus`).
- **Gemini Provider & Token Budget Enforcement:** Official `@google/genai` integration targeting `gemini-3.8-flash`, `gemini-3.5-flash-lite`, and `gemini-4-argon` with thought-signature preservation, bounded retries on transient 429/5xx errors, and strict `BudgetTracker` ceilings.
- **Secret Redaction & Diagnostic Reports:** Linear-time secret redactor across prompts, CLI logs, errors, and JSON, Markdown, and offline CSP-hardened HTML reports.
- **CLI & Example Workspaces:** `heimdall` CLI (`parseArgs`, ANSI renderer, `SIGINT` handling) and zero-dependency failing example repositories (`examples/auth-middleware`, `examples/rate-limiter`).
