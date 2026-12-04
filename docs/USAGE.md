# Operator & CLI Reference (`USAGE`)

Complete reference for Heimdall v1.1 CLI subcommands, configuration precedence, `.heimdallrc.json` trust rules, `SecurityPolicy` tuning, exit codes, and TypeScript SDK embedding.

---

## CLI Subcommands

```text
heimdall [repair] [target] [options]
heimdall mcp [target] [options]
heimdall observe --observer-config <path> [options]
heimdall bench [options]
```

When the first argument is omitted, a path, or a flag (e.g., `heimdall ./repo --dry-run`), Heimdall defaults to the `repair` subcommand.

| Subcommand | Purpose | Guide |
| :--- | :--- | :--- |
| `repair` *(default)* | Run baseline check, bounded ReAct repair loop, verification, reports, and optional PR creation. | Below |
| `mcp` | Start MCP JSON-RPC 2.0 stdio server exposing 8 bounded workspace tools. | [`MCP_SERVER.md`](MCP_SERVER.md) |
| `observe` | Start HMAC-SHA256 webhook server and optional Docker `die`/`oom` event daemon. | [`OBSERVER.md`](OBSERVER.md) |
| `bench` | Run the 5-case benchmark suite across models/providers or offline `--mock` mode. | [`BENCHMARKS.md`](BENCHMARKS.md) |

---

## `repair` Flags & Environment Variables

| CLI Flag | Environment Variable | Default | Constraints / Notes |
| :--- | :--- | :--- | :--- |
| `-t, --target <dir>` | `TARGET_DIR` | `.` | Also accepted as a single positional argument (mutually exclusive with `--target`). |
| `-c, --cmd <command>` | `TEST_CMD` | `npm test` | Operator-only test command executed inside the sandbox. |
| `--verify-cmd <command>` | `HEIMDALL_VERIFY_CMD` | `--cmd` | Final verification gate command (e.g., full test suite) run after `--cmd` passes. |
| `--verification-mode <m>` | `HEIMDALL_VERIFICATION_MODE` | `gate` | `gate` (verify command must pass to resolve) or `warn` (emit warning only). |
| `--write-allow <glob>` | `HEIMDALL_WRITE_ALLOWLIST` | - | Repeatable glob (or comma-separated env var) restricting agent writes to matching paths. |
| `--stateful-mode <mode>` | `HEIMDALL_STATEFUL_PATH_MODE` | `block` | Out-of-repo stateful path policy: `block` (refuse & escalate, exit `3`), `flag`, or `off`. |
| `--stateful-path <glob>` | `HEIMDALL_STATEFUL_PATHS` | - | Extra stateful glob appended to built-in migration/infra/CI/queue defaults. |
| `--stateful-ignore <glob>` | `HEIMDALL_STATEFUL_IGNORE` | - | Glob exempted from stateful path classification (e.g., `src/infra/**`). |
| `--provider <name>` | `HEIMDALL_PROVIDER` | `gemini` | `gemini`, `vertex`, `ollama`, or `openrouter`. |
| `-m, --model <name>` | `HEIMDALL_MODEL` | `gemini-3.8-flash` (`qwen2.5-coder:14b` for Ollama, `anthropic/claude-sonnet-4` for OpenRouter) | `GEMINI_MODEL` and `MODEL_NAME` also accepted. |
| `--api-key <key>` | `GEMINI_API_KEY` / `OPENROUTER_API_KEY` | `""` | `GOOGLE_API_KEY` also accepted for Gemini; `OPENROUTER_API_KEY` required when `provider=openrouter`. |
| `--vertex-project <id>` | `GOOGLE_CLOUD_PROJECT` | - | Required when `provider=vertex`. |
| `--vertex-location <loc>` | `GOOGLE_CLOUD_LOCATION` | `us-central1` | Google Cloud Vertex AI region. |
| `--ollama-url <url>` | `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | `http:`/`https:` URL without embedded credentials. |
| `--openrouter-url <url>` | `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | `https:` URL (or loopback `http:`) without embedded credentials. |
| `--openrouter-site-url <url>` | `OPENROUTER_SITE_URL` | - | Optional `HTTP-Referer` URL sent to OpenRouter. |
| `--openrouter-app-name <name>` | `OPENROUTER_APP_NAME` | `Heimdall` | Optional `X-Title` header (no CR/LF). |
| `-i, --max-iterations <n>` | `MAX_ITERATIONS` | `8` | Integer `1..25`. |
| `--max-tokens <n>` | `MAX_TOKEN_BUDGET` | `250000` | Integer `1000..2000000`. |
| `--timeout <ms>` | `COMMAND_TIMEOUT_MS` | `60000` | Integer `1000..300000`. |
| `-s, --sandbox <mode>` | `SANDBOX_MODE` | `local` | `local` or `docker`. |
| `--docker-image <image>` | `DOCKER_IMAGE` | `node:22-alpine` | Validated against `^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$`. |
| `-d, --dry-run` | `HEIMDALL_DRY_RUN` | `false` | `true`/`1` or `false`/`0`; rolls back all writes after verification. |
| `--pass-env <var>` | `HEIMDALL_PASS_ENV` | `[]` | Repeatable CLI flag or comma-separated env var; secret-named vars are always stripped. |
| `--create-pr` | `HEIMDALL_CREATE_PR` | `false` | Creates branch, commits patches, pushes, and opens PR when `outcome=resolved`. |
| `--pr-base <branch>` | `HEIMDALL_PR_BASE` | `main` | Base branch for created pull requests. |
| `--pr-draft` | `HEIMDALL_PR_DRAFT` | `true` | Opens PR as draft (default `true`). |
| `--github-repo <slug>` | `GITHUB_REPOSITORY` | - | Target GitHub repository (`owner/repo`). |
| *(env / programmatic)* | `GITHUB_TOKEN`, `GITHUB_API_URL` | - | GitHub token (`GITHUB_TOKEN`) and optional Enterprise API base URL. |
| `--report-html <path>` | - | - | Write offline CSP-locked HTML diagnostic report. |
| `--report-md <path>` | - | - | Write Markdown diagnostic report. |
| `--report-json <path>` | - | - | Write JSON diagnostic report. |
| `-f, --format <fmt>` | - | `pretty` | Console output format: `pretty` or `json`. |
| `--config <path>` | - | `.heimdallrc.json` | Explicit path to JSON config file. |
| `-q, --quiet` | - | `false` | Suppress progress lines (summary/JSON still emitted). |
| `-v, --verbose` | - | `false` | Print model thoughts and tool-call argument previews. |
| `-h, --help` | - | - | Show help text and exit `0`. |
| `-V, --version` | - | - | Print `heimdall 1.3.0` and exit `0`. |

### `mcp`, `observe`, and `bench` Flags

- **`mcp`:** `-t/--target <dir>`, `-c/--cmd <command>`, `-s/--sandbox <mode>`, `--docker-image <image>`, `--timeout <ms>`, `--pass-env <var>`, `--write-allow <glob>`, `--stateful-mode <mode>`, `--stateful-path <glob>`, `--stateful-ignore <glob>`.
- **`observe`:** `--observer-config <path>` (required), `--host <addr>`, `--port <port>`, `--docker-events`.
- **`bench`:** `--models <list>`, `--cases <list>`, `--provider <name>`, `--mock`, `--out-md <path>`, `--out-json <path>`, `-i/--max-iterations <n>`, `--max-tokens <n>`.

---

## Configuration Precedence & `.heimdallrc.json` Trust Boundary

`loadConfig()` (`src/config/loader.ts`) merges settings in strict precedence order:

```text
CLI flags  >  Environment variables  >  .heimdallrc.json  >  Built-in defaults
```

### Trust & Validation Rules

1. **Untrusted Target Isolation:** `.heimdallrc.json` inside `targetDir` is **never** auto-loaded unless explicitly passed via `--config <path>`. `cwd/.heimdallrc.json` is auto-discovered only when `realpath(cwd)` lies strictly outside `realpath(targetDir)`. This prevents a malicious target repository from injecting `testCommand`, loosening `SecurityPolicy`, or redirecting report paths.
2. **Symlink & Size Caps:** Config file reads call `lstat()` before `open()`, reject symlinks and non-regular files, and enforce a `64 KiB` (`65,536` bytes) cap.
3. **Strict Zod v4 Schema (`RcFileSchema`):** Rejects unknown keys, `NaN`, `Infinity`, non-integers, and null bytes. Sensitive credentials (`apiKey`, `pullRequest.token`) cannot be placed in `.heimdallrc.json`.

### Example `.heimdallrc.json`

```json
{
  "provider": "gemini",
  "model": "gemini-3.8-flash",
  "maxIterations": 8,
  "maxTokenBudget": 250000,
  "commandTimeoutMs": 60000,
  "sandbox": "docker",
  "dockerImage": "node:22-alpine",
  "verifyCommand": "npm test",
  "verificationMode": "gate",
  "writeAllowlist": ["src/**", "tests/**"],
  "statefulPathMode": "block",
  "statefulPathIgnore": ["src/infra/**"],
  "dryRun": true,
  "outputFormat": "pretty",
  "policy": {
    "maxFileReadBytes": 262144,
    "maxFileWriteBytes": 262144,
    "maxWriteOperations": 20,
    "maxScanDepth": 12
  }
}
```

---

## `SecurityPolicy` Tuning

`DEFAULT_SECURITY_POLICY` (`src/security/policy.ts`) can be tuned within safe upper bounds via `RcFileSchema.policy` or `loadConfig({ policy })` (`PolicyOverrideSchema` in `src/config/loader.ts`):

| Policy Field | Default | Allowed Override Range | Purpose |
| :--- | ---: | :--- | :--- |
| `maxFileReadBytes` | `262,144` (256 KiB) | `1,024 .. 16,777,216` (16 MiB) | Max bytes read per file (`read_file`, `search_files`, snapshot). |
| `maxFileWriteBytes` | `262,144` (256 KiB) | `1,024 .. 16,777,216` (16 MiB) | Max UTF-8 bytes per `write_file` / `edit_file` mutation. |
| `maxWriteOperations` | `20` | `1 .. 200` | Maximum cumulative writes per run. |
| `maxListEntries` | `300` | `1 .. 10,000` | Max entries returned by `list_files`. |
| `maxScanEntries` | `2,000` | `1 .. 50,000` | Max directory entries visited during `list_files`/`search_files`. |
| `maxScanDepth` | `12` | `1 .. 64` | Max directory recursion depth. |
| `maxSearchMatches` | `100` | `1 .. 5,000` | Max matching lines returned by `search_files`. |
| `maxSearchFiles` | `500` | `1 .. 10,000` | Max files inspected per `search_files` call. |

`deniedPathSegments` (`.git`, `node_modules`, `.hg`, `.svn`) and `deniedFilePatterns` (`.env`, private keys, `.npmrc`, `.netrc`, `.pypirc`, `credentials*`) are not overridable via `.heimdallrc.json`.

---

## Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Tests already passed (`already_passing`), repair succeeded (`resolved`), dry-run succeeded (`dry_run_resolved`), or `mcp`/`observe`/`bench` exited cleanly. |
| `1` | Unresolved after `maxIterations`, `token_budget_exceeded`, benchmark failure, or runtime error. |
| `2` | Invalid CLI arguments or configuration (`ConfigError`). |
| `3` | Escalated: repair required a stateful (out-of-repo) path in `block` mode; write refused and workspace rolled back. |
| `130` | Interrupted by `SIGINT` or `SIGTERM` (active workspace mutations rolled back). |

---

## TypeScript SDK Embedding

### Core Repair & Reporting (`@heimdall/core`)

```ts
import {
  generateHtmlReport,
  generateMarkdownReport,
  loadConfig,
  RepairEngine,
  SecretRedactor,
} from "@heimdall/core";
import { createProvider } from "./src/llm/factory.js";

const config = await loadConfig({
  targetDir: "./my-service",
  testCommand: "npm test",
  provider: "gemini",
  model: "gemini-3.8-flash",
  dryRun: true,
});

const redactor = new SecretRedactor([config.apiKey]);
const provider = createProvider(config, redactor);

const engine = new RepairEngine(config, {
  provider,
  onEvent(event) {
    if (event.type === "verify:result") {
      console.log(`Cycle ${event.cycle} exitCode=${event.result.exitCode}`);
    }
  },
});

const report = await engine.run();
const html = generateHtmlReport(report);
const markdown = generateMarkdownReport(report);
```

### Embedding MCP Server, Benchmark Runner, or Pull Request Bot

- **MCP Server:** `HeimdallMcpServer.create({ targetDir, testCommand, sandbox })` (`src/mcp/server.ts`).
- **Benchmark Harness:** `new BenchmarkRunner({ models, mock, filterCaseIds }).run()` (`src/bench/runner.ts`) + `generateBenchmarkMarkdown` (`src/bench/reporter.ts`).
- **Pull Request Automation:** `openRepairPullRequest({ targetDir, report, repo, baseBranch, draft, token })` (`src/vcs/github-pr.ts`).
