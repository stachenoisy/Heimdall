# Heimdall Architecture

Heimdall (`@heimdall/core`) is a modular TypeScript repair platform built around deterministic security boundaries, transactional file mutations, bounded token accounting, pluggable LLM/sandbox backends, an MCP stdio server, an event-driven observer daemon, and an isolated benchmark harness.

## System Components

1. **Configuration & Model Catalog (`src/config/`):**
   - `models.ts` defines supported Gemini models (`gemini-3.8-flash`, `gemini-3.5-flash-lite`, `gemini-4-argon`), pricing metadata, legacy model detection, default Ollama model (`qwen2.5-coder:14b`), and cost estimation.
   - `loader.ts` merges `.heimdallrc.json`, environment variables, and CLI flags using strict Zod v4 schemas (`ConfigError` on `NaN`, `Infinity`, out-of-range limits, or invalid fields). To prevent untrusted target repositories from overriding `testCommand`, `SecurityPolicy` limits, or report paths, `.heimdallrc.json` inside `targetDir` is never auto-loaded unless explicitly passed via `--config`; `cwd/.heimdallrc.json` is auto-discovered only when `realpath(cwd)` sits strictly outside `realpath(targetDir)`, and config reads reject symlinks, non-regular files, and files over 64 KiB.
2. **Security, Write Scope & Verification (`src/security/`):**
   - `policy.ts` defines `DEFAULT_SECURITY_POLICY`, `createSecurityPolicy`, and `assertPathAllowed` for denied directories and sensitive file patterns.
   - `write-scope.ts` (`WriteScopeGuard`, `DEFAULT_STATEFUL_PATH_PATTERNS`, `STATEFUL_POLICY_VERSION`, `computeStatefulRulesetHash`, `StatefulPathBlockedError`) enforces optional per-repo `writeAllowlist` globs and classifies out-of-repo stateful paths (migrations, SQL/Prisma schemas, IaC, containers/k8s, CI pipelines, queues, production configs). Default `block` mode refuses the write and triggers escalation + rollback; `flag` mode allows it with structured PR/report warnings, and every report records `statefulPolicyVersion` and `statefulRulesetHash`.
   - `verification.ts` (`isNarrowVerificationCommand`, `hashExecutionOutput`, `buildSafetySummary`) detects narrow single-test/filtered verification commands, computes SHA-256 digests of execution outputs, and constructs the `SafetySummary` evidence (including `Touched Files vs. Write Scope` checks) attached to every `RepairReport` and GitHub PR body.
   - `redactor.ts` provides linear-time (`ReDoS`-safe) secret scrubbing for API keys, bearer/basic credentials, authenticated URLs, and PEM private key blocks across prompts, logs, errors, PR bodies, MCP responses, and reports.
3. **Sandbox & Transaction Layer (`src/sandbox/`):**
   - `path-guard.ts` anchors `targetDir` with `fs.realpath` and walks path segments with `lstat` to block traversal, outside-root symlinks, write symlinks/hardlinks, NTFS ADS, and Windows reserved device names.
   - `process-runner.ts` (`LocalProcessRunner`) executes `testCommand` with an empty-base environment allowlist, bounded stream capture, and OS-specific process-tree termination on timeout or `AbortSignal`.
   - `docker-runner.ts` (`DockerProcessRunner`) executes `testCommand` inside an ephemeral container (`--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit=128`, `--memory=512m`, `--cpus=1`, scoped `/workspace` bind mount).
   - `transaction.ts` (`WorkspaceTransaction`) snapshots original bytes before the first write to each path (with case-folded snapshot keys on `win32`/`darwin`, canonical `realpath` casing, and `maxFileReadBytes`-bounded regular-file reads), computes unified diffs via `diff`, and performs deterministic rollback on dry runs, failures, aborts, or budget/iteration exhaustion.
4. **Tool Contract (`src/tools/`):**
   - `definitions.ts` declares the 6 function declarations (`list_files`, `search_files`, `read_file`, `edit_file`, `write_file`, `run_tests`).
   - `executor.ts` validates arguments with strict Zod v4 schemas, executes guarded filesystem/test operations, redacts all tool outputs, and surfaces structured `securityRule` metadata on policy denials.
5. **LLM Providers & Repair Engine (`src/llm/`, `src/engine/`):**
   - `provider.ts` defines `LlmProvider`, `LlmTurnInput`, and `LlmTurnOutput`.
   - `gemini-provider.ts` wraps `@google/genai` for the Gemini Developer API, preserving thought signatures across turns and applying bounded retry/backoff on transient `429`/`5xx` errors.
   - `vertex-provider.ts` (`VertexProvider`) wraps `@google/genai` in `vertexai: true` mode and delegates to `GeminiProvider`.
   - `ollama-provider.ts` (`OllamaProvider`) connects to `/api/chat` with `http:`/`https:` URL validation, `4 MiB` response caps, `AbortSignal` propagation, and tool-call translation.
   - `openrouter-provider.ts` (`OpenRouterProvider`) connects to OpenAI-compatible `/chat/completions` with `https:` enforcement, header CR/LF validation, `4 MiB` response caps, retry/backoff, and API key redaction.
   - `factory.ts` maintains the provider registry (`gemini`, `vertex`, `ollama`, `openrouter`) with `registerProvider`, `listProviders`, and `createProvider`.
   - `budget.ts` (`BudgetTracker`), `context.ts`, and `repair-engine.ts` (`RepairEngine`) orchestrate the baseline check, ReAct cycles, verification runs, and `try/finally` rollback.
6. **VCS & GitHub PR Automation (`src/vcs/`, `action.yml`):**
   - `git.ts` (`GitRepository`) executes `git` via `execFile` (`shell: false`), sanitized environment, strict branch/remote regex checks, and `--` path separators.
   - `github-pr.ts` (`GitHubPrClient`, `openRepairPullRequest`) enforces `https:`, validates `owner/repo` slugs, truncates PR bodies to `<= 60,000` chars, and redacts `GITHUB_TOKEN`.
7. **MCP Server (`src/mcp/`):**
   - `protocol.ts` and `server.ts` (`HeimdallMcpServer`) implement MCP JSON-RPC 2.0 over stdio (`protocolVersion: "2024-11-05"`), exposing 8 bounded tools (`heimdall_list_files`, `heimdall_search_files`, `heimdall_read_file`, `heimdall_edit_file`, `heimdall_write_file`, `heimdall_run_tests`, `heimdall_diff`, `heimdall_rollback`) with a `1 MiB` line limit and stderr-only logging.
8. **Event-Driven Observer (`src/observer/`):**
   - `config.ts` loads `observer.json` with symlink rejection and a `64 KiB` cap.
   - `queue.ts` (`RepairJobQueue`) enforces `maxQueueSize`, `maxConcurrency`, per-target single-flight locks, and `debounceMs` cooldowns.
   - `webhook-server.ts` (`WebhookObserverServer`) serves `GET /health` and `POST /webhook` with `crypto.timingSafeEqual` HMAC-SHA256 verification and allowlisted `targetId` dispatch.
   - `docker-observer.ts` (`DockerEventObserver`) listens to `docker events` (`die`/`oom`) with `32 KiB` NDJSON framing and `Actor.Attributes["heimdall.target"]` allowlisting.
9. **Benchmark Harness (`src/bench/`, `benchmarks/cases/`):**
   - `catalog.ts`, `runner.ts` (`BenchmarkRunner`), and `reporter.ts` evaluate models across 5 failing Node.js cases in isolated `mkdtemp` copies, supporting `--mock` offline replay and Markdown/JSON scorecards.
10. **Reporting & CLI (`src/reporting/`, `src/cli/`, `src/bin/`):**
    - `json-report.ts`, `markdown-report.ts`, and `html-report.ts` serialize redacted `RepairReport` artifacts with a zero-script CSP HTML report.
    - `args.ts`, `renderer.ts`, and `bin/heimdall.ts` dispatch `repair`, `mcp`, `observe`, and `bench` subcommands.

## Platform Overview

```mermaid
flowchart TB
    CLI["CLI (src/bin/heimdall.ts)"] --> RepairCmd["repair (default)"]
    CLI --> McpCmd["mcp"]
    CLI --> ObserveCmd["observe"]
    CLI --> BenchCmd["bench"]

    RepairCmd --> Factory["LLM Factory (gemini | vertex | ollama)"]
    RepairCmd --> Engine["RepairEngine + WorkspaceTransaction"]
    Engine -->|"outcome === resolved & --create-pr"| VCS["GitRepository + GitHubPrClient"]

    McpCmd --> McpSrv["HeimdallMcpServer (8 MCP tools, stdio)"]
    McpSrv --> ToolExec["ToolExecutor + PathGuard + WorkspaceTransaction"]

    ObserveCmd --> Webhook["WebhookObserverServer (HMAC-SHA256)"]
    ObserveCmd --> DockerEvt["DockerEventObserver (die/oom)"]
    Webhook --> Queue["RepairJobQueue (debounce + single-flight)"]
    DockerEvt --> Queue
    Queue --> Engine

    BenchCmd --> BenchRunner["BenchmarkRunner (mkdtemp copies)"]
    BenchRunner --> Engine
```

## ReAct Execution State Machine

```mermaid
stateDiagram-v2
    [*] --> InitialCheck: "Run testCommand in sandbox"
    InitialCheck --> AlreadyPassing: "exitCode === 0"
    AlreadyPassing --> [*]: "Return already_passing (0 LLM calls)"

    InitialCheck --> ReActCycle: "exitCode !== 0"
    ReActCycle --> BudgetGuard: "cycle <= maxIterations"
    ReActCycle --> Rollback: "cycle > maxIterations"

    BudgetGuard --> ModelTurn: "usedTokens < maxTokenBudget and not aborted"
    BudgetGuard --> Rollback: "Budget exceeded or aborted"

    ModelTurn --> ToolExecution: "Validate ToolCall args with Zod + WriteScopeGuard"
    ToolExecution --> Rollback: "Stateful path blocked (escalated)"
    ToolExecution --> VerifyCheck: "Mutations applied or run_tests called"
    ToolExecution --> ReActCycle: "Read-only inspection cycle"

    VerifyCheck --> VerifyGate: "testCommand exitCode === 0"
    VerifyCheck --> ReActCycle: "testCommand exitCode !== 0"

    VerifyGate --> ResolvedCheck: "verifyCommand passed (or verificationMode === warn)"
    VerifyGate --> ReActCycle: "verifyCommand failed in gate mode"

    ResolvedCheck --> Rollback: "dryRun === true"
    ResolvedCheck --> Complete: "dryRun === false (resolved)"

    Rollback --> Complete: "Restore snapshots and delete created files"
    Complete --> [*]
```

## Trust Boundaries

```mermaid
flowchart LR
    Operator["Operator Config (.heimdallrc.json / observer.json / env / CLI)"] --> ConfigLoader["Zod Config Loader"]
    ConfigLoader --> Engine["RepairEngine & BudgetTracker"]

    WebhookClient["Webhook Caller (Untrusted HTTP)"] -->|"HMAC timingSafeEqual + allowlisted targetId"| WebhookSrv["WebhookObserverServer"]
    WebhookSrv --> Engine

    McpClient["IDE / External Agent (Untrusted JSON-RPC)"] -->|"1 MiB line cap + EmptyToolArgsSchema"| McpSrv["HeimdallMcpServer"]
    McpSrv --> ToolExec["ToolExecutor"]

    Workspace["Target Workspace (Untrusted Files)"] --> PathGuard["PathGuard (realpath + lstat)"]
    PathGuard --> ToolExec
    ToolExec --> Redactor["SecretRedactor"]

    LLM["LLM Provider (Gemini / Vertex / Ollama)"] -->|"Zod .strict() validation"| ToolExec
    Redactor -->|"Redacted prompt & tool outputs"| LLM

    Engine -->|"Operator testCommand only"| Runner["CommandRunner (Local / Docker)"]
    Runner -->|"Empty-base env allowlist"| TargetProc["Test Subprocess"]
    TargetProc -->|"Bounded stdout/stderr"| Redactor

    Engine --> Reports["JSON / Markdown / CSP-Locked HTML Reports & PRs"]
    Redactor --> Reports
```

## Module Layout

```text
src/
├── bench/
│   ├── catalog.ts            # BenchmarkCaseSchema loader for benchmarks/cases/
│   ├── reporter.ts           # Markdown and JSON benchmark scorecard generators
│   └── runner.ts             # Isolated mkdtemp BenchmarkRunner + offline mock provider
├── bin/heimdall.ts           # CLI entrypoint, subcommand dispatch, exit codes
├── cli/
│   ├── ansi.ts               # NO_COLOR / TTY-aware ANSI helpers
│   ├── args.ts               # Subcommand-aware CLI argument parser (parseArgs)
│   └── renderer.ts           # Streaming terminal event & diff renderer
├── config/
│   ├── loader.ts             # Config merging, trust checks, and Zod v4 validation
│   └── models.ts             # Gemini 3.5 / 3.8 / 4 catalog, pricing, Ollama default
├── engine/
│   ├── budget.ts             # Token budget enforcement and usage aggregation
│   ├── context.ts            # Output truncation and history compaction
│   └── repair-engine.ts      # Transactional ReAct orchestrator
├── llm/
│   ├── factory.ts            # Provider registry (createProvider, registerProvider)
│   ├── gemini-provider.ts    # @google/genai wrapper with backoff & thought signatures
│   ├── ollama-provider.ts    # Ollama /api/chat provider with URL & body caps
│   ├── openrouter-provider.ts # OpenRouter /chat/completions provider with HTTPS & header guards
│   ├── provider.ts           # Pluggable LlmProvider interface
│   └── vertex-provider.ts    # Google Cloud Vertex AI provider (@google/genai)
├── mcp/
│   ├── protocol.ts           # MCP 2024-11-05 JSON-RPC schemas & 8 tool definitions
│   └── server.ts             # HeimdallMcpServer stdio transport with 1 MiB framing
├── observer/
│   ├── config.ts             # observer.json loader with symlink/size checks
│   ├── docker-observer.ts    # Hardened docker events (die/oom) listener
│   ├── queue.ts              # Debounced single-flight RepairJobQueue
│   └── webhook-server.ts     # HMAC-SHA256 HTTP webhook server (/health, /webhook)
├── reporting/
│   ├── html-report.ts        # Zero-JS, CSP-hardened offline HTML report
│   ├── json-report.ts        # Redacted JSON report serializer
│   └── markdown-report.ts    # Redacted Markdown summary with unified diffs
├── sandbox/
│   ├── docker-runner.ts      # Hardened Docker CommandRunner
│   ├── path-guard.ts         # Canonical realpath & symlink/hardlink guard
│   ├── process-runner.ts     # Local CommandRunner with env allowlist & tree-kill
│   ├── runner.ts             # CommandRunner interface
│   └── transaction.ts        # Pre-mutation snapshot, diff, and rollback manager
├── security/
│   ├── policy.ts             # SecurityPolicy defaults and path denial rules
│   ├── redactor.ts           # Linear-time secret scrubber
│   ├── verification.ts       # Narrow-command detection & SafetySummary builder
│   └── write-scope.ts        # Write allowlist & out-of-repo stateful path guard
├── tools/
│   ├── definitions.ts        # 6 agent function declarations
│   └── executor.ts           # Zod-validated tool dispatcher
├── vcs/
│   ├── git.ts                # Hardened execFile git wrapper with sanitized env
│   └── github-pr.ts          # HTTPS GitHub PR client & openRepairPullRequest flow
├── errors.ts                 # Typed HeimdallError hierarchy
├── index.ts                  # Public core library exports
└── types.ts                  # Core domain, report, PR, and event interfaces
```

## Extension Guide

### Custom `LlmProvider` via Plugin Registry

Implement `LlmProvider` (`src/llm/provider.ts`) and either pass `{ provider }` directly to `new RepairEngine(config, { provider })` or register it globally via `registerProvider` (`src/llm/factory.ts`):

```ts
import { RepairEngine, type LlmProvider } from "@heimdall/core";
import { registerProvider } from "./src/llm/factory.js";

const scriptedProvider: LlmProvider = {
  name: "scripted",
  async generateTurn({ signal }) {
    if (signal?.aborted) {
      throw new Error("Aborted");
    }
    return {
      reasoning: "Inspecting failing module.",
      toolCalls: [{ id: "call-1", name: "list_files", args: {} }],
      rawAssistantMessage: { role: "model", parts: [] },
      usage: {
        promptTokens: 120,
        candidateTokens: 24,
        thoughtTokens: 0,
        totalTokens: 144,
        estimatedCostUsd: 0,
      },
    };
  },
};

registerProvider("scripted", () => scriptedProvider);
const engine = new RepairEngine(config, { provider: scriptedProvider });
const report = await engine.run();
```

`rawAssistantMessage` is passed back in subsequent turns so providers that require opaque reasoning metadata (such as Gemini thought signatures) remain statelessly compatible with `RepairEngine`.

### Custom `CommandRunner`

`CommandRunner` (`src/sandbox/runner.ts`) decouples test execution from the repair loop:

```ts
export interface CommandRunner {
  readonly mode: "local" | "docker";
  run(command: string, options?: RunOptions): Promise<ExecutionResult>;
}
```

Custom runners (e.g., remote ephemeral VMs or Firecracker microVMs) must enforce `timeoutMs` and `AbortSignal` cancellation, cap retained `stdout`/`stderr` bytes with `truncated: true`, and avoid forwarding host API keys or cloud credentials into the target command environment.
