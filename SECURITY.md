# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `1.3.x` | Yes |
| `1.2.x` | Yes |
| `1.1.x` | Yes |
| `1.0.x` | Yes |
| `< 1.0.0` | No |

## Reporting a Vulnerability

Do not open public GitHub issues for suspected security vulnerabilities.

1. Use **GitHub Security Advisories** ("Report a vulnerability") on the repository, or contact the maintainers privately with reproduction details.
2. Include the affected module, Heimdall version, Node.js version, sandbox mode (`local` or `docker`), and a minimal proof of concept.
3. Maintainers acknowledge reports within 48 hours and coordinate a fix before public disclosure.

## Threat Model

Heimdall executes an autonomous LLM loop, MCP stdio server, webhook/Docker observer, and GitHub PR automation against local repositories that may contain untrusted code, symlinks, embedded secrets, or prompt-injection payloads inside source files and test logs. The security design assumes:

- **Target repositories are untrusted:** Files, filenames, symlinks, git metadata, and test outputs may attempt path traversal, secret exfiltration, command injection, or prompt injection.
- **Model outputs & external triggers are untrusted:** LLM tool arguments, MCP JSON-RPC requests, webhook bodies, and Docker event payloads are treated as untrusted input and validated deterministically in code.
- **Host credentials must stay isolated:** `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `GITHUB_TOKEN`, `HEIMDALL_WEBHOOK_SECRET`, and host cloud/CI tokens must never leak into target test subprocesses, `git` child processes, LLM prompts, terminal logs, PR bodies, or diagnostic reports.

## Deterministic Security Controls

Heimdall enforces twelve boundary controls independent of model prompts:

1. **Command Execution, Verify Gate & Environment Isolation (`LocalProcessRunner`, `DockerProcessRunner`, `verification.ts`):**
   - `run_tests` takes zero LLM arguments and executes only the operator-configured `testCommand`. An optional `verifyCommand` (`--verify-cmd`, defaulting to `testCommand`) runs as a regression gate once `testCommand` passes (`--verification-mode gate` blocks resolution on failure by default; `warn` records a structured warning). Narrow single-test/filtered commands emit explicit warnings in CLI output and reports.
   - Subprocesses spawn from an empty environment allowlist (`env: {}` plus minimal system runtime variables and operator-approved `passEnv`), explicitly stripping `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `OPENROUTER_API_KEY`, `GITHUB_TOKEN`, `HEIMDALL_WEBHOOK_SECRET`, and cloud/CI secret variables.
   - Timeouts and `AbortSignal` cancellations kill the entire process tree (`-pid` on POSIX, `taskkill /T /F` on Windows) or force-remove ephemeral Docker containers (`docker rm -f`).
   - Docker mode executes with `--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit=128`, `--memory=512m`, `--cpus=1`, `--rm`, and a scoped `/workspace` bind mount.
   - **Honest scope boundary:** In `local` sandbox mode, side effects caused by the operator's test command itself (such as writing to a local database, cache, or untracked temp files) are not rolled back by `WorkspaceTransaction`. Use `--sandbox docker` for network-isolated verification.
2. **Canonical Filesystem, Write Allowlist & Symlink Boundary (`PathGuard`, `SecurityPolicy`, `WriteScopeGuard`, `loadConfig`):**
   - `targetDir` is canonicalized once via `fs.realpath` ("canonical" refers to this realpath-anchored root and segment-by-segment verification, not a dynamically inferred test footprint).
   - Lexical validation rejects empty paths, null bytes, absolute/UNC/drive paths, `..` traversal, NTFS alternate data streams (`:`), trailing dots/spaces, and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`).
   - Segment-by-segment `lstat` walks reject outside-root symlinks on read and reject *any* symlink or multi-link hardlink (`nlink > 1`) on write.
   - `.git`, `node_modules`, `.hg`, `.svn`, `.env`, `.env.*` (except `.env.example`/`.env.sample`/`.env.template`), private key/certificate extensions, and credential files are denied case-insensitively.
   - Optional per-repo `writeAllowlist` (`--write-allow`) restricts all agent writes to matching workspace-relative globs.
   - Untrusted target repositories cannot inject configuration: `.heimdallrc.json` inside `targetDir` is never auto-loaded unless explicitly passed via `--config`; `cwd/.heimdallrc.json` is auto-discovered only when `realpath(cwd)` sits strictly outside `realpath(targetDir)`. Configuration reads reject symlinks, non-regular files, and files exceeding 64 KiB.
3. **Out-of-Repo State Guard & Human Escalation (`WriteScopeGuard`, `RepairEngine`):**
   - `WorkspaceTransaction` snapshots and rolls back workspace files, not external systems (applied database migrations, provisioned cloud resources, CI workflows, queue topologies, or production config stores).
   - `WriteScopeGuard` classifies writes against built-in and operator-configured stateful globs (`**/migrations/**`, `*.sql`, `*.prisma`, `**/infra/**`, `*.tf`, `Dockerfile*`, `docker-compose*`, `**/k8s/**`, `**/.github/workflows/**`, `**/queues/**`, production configs).
   - By default (`statefulPathMode: "block"`), any write matching a stateful path is refused (`StatefulPathBlockedError`), all prior edits in the run are rolled back, no PR is opened, and the run terminates with `outcome: "escalated"` (CLI exit code `3`).
   - Operators may switch to `statefulPathMode: "flag"` to allow such edits while surfacing them in the `Safety & Verification Evidence` section of the PR body and diagnostic reports, or exempt specific paths via `statefulPathIgnore`. Every report records `statefulPolicyVersion` (`1.0.0`), `statefulRulesetHash` (SHA-256 of active rules and mode), SHA-256 execution output hashes, and per-file `Touched Files vs. Write Scope` checks.
4. **Workspace Integrity & Transactional Rollback (`WorkspaceTransaction`):**
   - Every file mutation snapshots original bytes (or non-existence) before the first write using a bounded read (`<= policy.maxFileReadBytes`) and regular-file/no-symlink verification.
   - Snapshot keys are case-normalized on case-insensitive filesystems (`win32`, `darwin`) with canonical on-disk casing resolved via `realpath`, preventing case-variant path aliasing from overwriting the initial snapshot.
   - All mutations are automatically rolled back in `try/finally` on `--dry-run`, `escalated`, `max_iterations`, `token_budget_exceeded`, `aborted`, or unhandled errors.
5. **Resource Exhaustion & Availability Guards (`SecurityPolicy`, `BudgetTracker`, Zod v4):**
   - Enforces hard caps on file reads/writes (`256 KiB`), write operations (`20`), directory scan depth (`12`), scanned entries (`2000`), search files (`500`), search matches (`100`), and child stdout/stderr capture (`1 MiB`).
   - Validates configuration and tool payloads with strict Zod v4 schemas (rejecting `NaN`, `Infinity`, floats where integers are required, and extra keys).
   - Checks `maxTokenBudget` before and after every LLM call (`BudgetExceededError`).
6. **Secret Redaction & Prompt-Injection Containment (`SecretRedactor`):**
   - Linear-time patterns scrub API keys (`AIza...`, `sk-...`, `gh*_*`, `github_pat_*`, `xox*-*`, `AKIA...`), `Bearer`/`Basic` tokens, `user:pass@` URLs, and PEM private key blocks before prompts, CLI output, error messages, PR bodies, MCP outputs, and reports are emitted.
7. **Diagnostic HTML Report & CI Supply-Chain Safety (`html-report.ts`, `.github/workflows/`):**
   - Offline HTML reports escape all dynamic fields, emit zero `<script>` tags or inline event handlers, avoid untrusted interpolation in `<style>`, and enforce a strict CSP (`default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none';`).
   - GitHub Actions CI runs with top-level `permissions: { contents: read }`, `persist-credentials: false`, and commit-SHA-pinned third-party actions.
8. **Git & GitHub PR Boundary (`src/vcs/git.ts`, `src/vcs/github-pr.ts`, `action.yml`):**
   - `GitRepository` invokes `git` via `execFile("git", args, { shell: false })` with `GIT_TERMINAL_PROMPT=0`, a sanitized environment allowlist stripping API/cloud tokens, strict branch/remote regex validation (rejecting leading `-`, `..`, `//`, `.lock`), and `--` path separators before staged paths (`git add -- ...`).
   - `GitHubPrClient` enforces `https:` (permitting plain `http:` only for loopback `127.0.0.1`/`localhost`/`::1`), validates `owner/repo` slugs, caps response reads at `1 MiB`, truncates PR Markdown bodies to `<= 60,000` chars, refuses escalated or rolled-back reports, and explicitly adds `GITHUB_TOKEN` to `SecretRedactor` so API errors cannot leak credentials.
   - `action.yml` binds all `${{ inputs.* }}` and GitHub context values strictly through step `env:` variables (never interpolating `${{ ... }}` inside `run:` shell scripts) and pins `actions/setup-node` by full commit SHA.
9. **MCP Server Framing & Tool Lockdown (`src/mcp/protocol.ts`, `src/mcp/server.ts`):**
   - `HeimdallMcpServer.start()` caps incoming JSON-RPC lines at `MAX_MCP_LINE_BYTES` (`1 MiB`), discarding oversized buffers before parsing to prevent heap exhaustion and logging diagnostics only to `stderr` so `stdout` framing stays clean.
   - `heimdall_run_tests` enforces `EmptyToolArgsSchema` (`z.object({}).strict()`), rejecting all client-supplied arguments and executing only the operator's configured `testCommand`.
   - All 8 MCP tools enforce `additionalProperties: false`, `PathGuard`, `WriteScopeGuard`, `WorkspaceTransaction`, and `SecretRedactor`.
10. **Ollama & OpenRouter Endpoint / Response Guards (`src/llm/ollama-provider.ts`, `src/llm/openrouter-provider.ts`, `src/config/loader.ts`):**
    - Validates `ollamaBaseUrl` as `http:` or `https:` with zero embedded `username:password@` credentials (`ConfigError` otherwise).
    - Validates `openRouterBaseUrl` as `https:` (permitting plain `http:` only for loopback `127.0.0.1`/`localhost`/`::1` in tests), rejects embedded credentials, validates `openRouterSiteUrl`, rejects `\r`/`\n` in `HTTP-Referer` and `X-Title` headers, and redacts `OPENROUTER_API_KEY` on all errors.
    - Caps `/api/chat` and `/chat/completions` response bodies at `4 MiB` (`4 KiB` for error bodies), propagates `AbortSignal`, and redacts error payloads before raising `ProviderError`.
11. **Webhook & Docker Observer Containment (`src/observer/`):**
    - `loadObserverConfig` enforces `lstat` no-symlink, regular-file, and `64 KiB` size caps, plus `webhookSecret.length >= 16`.
    - `WebhookObserverServer` requires `Content-Type: application/json` (`415`), caps request bodies at `64 KiB` (`413`), verifies `X-Heimdall-Signature-256: sha256=<hex>` using `crypto.timingSafeEqual` (`401`), validates payloads with strict Zod v4 schemas accepting **no** filesystem paths or shell commands, and dispatches only to `Object.hasOwn(config.targets, targetId)` (`404` otherwise), setting `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
    - `DockerEventObserver` spawns `docker events` with `shell: false` and `buildIsolatedEnv()`, caps NDJSON lines at `32 KiB`, ignores clean exits (`exitCode === "0"`), and enqueues only containers whose `Actor.Attributes["heimdall.target"]` matches an allowlisted target.
12. **Evidence Integrity & Provenance (`src/security/verification.ts`, `src/reporting/`):**
    - Computes deterministic SHA-256 digests (`initialFailureHash`, `testOutputHash`, `verifyOutputHash`) of redacted execution outputs alongside `statefulPolicyVersion`, `statefulRulesetHash`, and per-file `Touched Files vs. Write Scope` checks so reviewers can verify scope compliance and reproduce escalation decisions.

## Verification & Audit Status

The v1.0 security controls and v1.1-v1.3 platform expansions are verified continuously through dedicated unit and integration test suites covering path traversal, symlink/hardlink rejection, environment secret stripping, process-tree cleanup, Docker hardening arguments, ReDoS-safe secret redaction, strict Zod validation, transactional rollback, HTML/CSP XSS containment, `git` argument/ref hardening, PR token redaction, MCP framing/tool lockdown, Ollama/OpenRouter URL & header validation, and HMAC webhook timing-safe verification.
