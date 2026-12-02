# Changelog

All notable changes to `@heimdall/core` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
