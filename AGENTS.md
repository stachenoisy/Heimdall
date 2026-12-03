# Heimdall Agent Operational Specification (v1.0)

Heimdall is an autonomous self-healing engine designed to capture test failures, inspect bounded workspace context, apply minimal deterministic patches, and verify resolutions inside an isolated execution boundary.

## 1. Operating Principles

1. **Canonical Filesystem, Write Allowlist & Symlink Boundary:** "Canonical" refers to resolving `targetDir` once via `fs.realpath` and enforcing all reads, searches, listings, and writes against that canonical root via `PathGuard`. Lexical checks reject empty paths, null bytes, absolute/UNC/drive paths, `..` traversal, NTFS alternate data streams (`:`), trailing dots/spaces, and Windows reserved device names. Segment-by-segment `lstat` walks reject outside-root symlinks on read and reject *any* symlink or multi-link hardlink (`nlink > 1`) on write. Denied segments (`.git`, `node_modules`, `.hg`, `.svn`) and sensitive files (`.env`, `.env.*` except `.env.example`/`.env.sample`/`.env.template`, private keys, `.npmrc`, `.netrc`, `.pypirc`, `credentials*`) are blocked case-insensitively. Operators can optionally restrict writes further to specific workspace-relative globs via `writeScope.writeAllowlist` (`--write-allow`).
2. **Out-of-Repo State Boundary & Human Escalation (`WriteScopeGuard`):** `WorkspaceTransaction` can only roll back file mutations inside the repository; it cannot undo external state changes once merged (applied database migrations, provisioned infrastructure, CI pipeline changes, queue topology updates, or production config). Before every write, `WriteScopeGuard` checks the path against built-in and operator-configured stateful globs (`**/migrations/**`, `*.sql`, `*.prisma`, `**/infra/**`, `*.tf`, `Dockerfile*`, `docker-compose*`, `**/k8s/**`, `**/.github/workflows/**`, `**/queues/**`, production config). In the default `block` mode (`--stateful-mode block`), the write is refused immediately, all prior edits in the run are rolled back, no PR is opened, and the run finishes with outcome `escalated` (exit code `3`). In `flag` mode, the edit is allowed but recorded in `report.safety.statefulPathHits` and highlighted in the PR body and diagnostic reports.
3. **Environment Isolation & Operator-Only Commands:** `run_tests` accepts zero model-supplied arguments and executes only the operator-configured `testCommand` inside `targetDir`. An optional `verifyCommand` (`--verify-cmd`, defaulting to `testCommand`) runs as a final verification gate once `testCommand` passes, preventing repairs that fix one test while breaking a neighbour (`--verification-mode gate` blocks resolution on failure by default; `warn` records a warning). Child processes start from an empty environment allowlist (`env: {}` plus minimal safe system variables and validated `passEnv` names), stripping `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and cloud/CI credentials. Process-tree termination and bounded output capture apply on timeout or abort. In `local` sandbox mode, side effects of the test command itself (such as writing to a local DB) are not rolled back; use `--sandbox docker` (`--network=none`, `--cap-drop=ALL`) for network-isolated verification.
4. **Bounded ReAct Loop & Token Budget Ceiling:** Execution is strictly bounded by `maxIterations` (1..25, default `8`), `maxTokenBudget` (1,000..2,000,000, default `250,000`), `commandTimeoutMs` (1,000..300,000, default `60,000`), and `SecurityPolicy` I/O caps (`256 KiB` max read/write, `20` max writes, bounded directory scan/search). Budget checks execute before and after every model call.
5. **Atomic Patching & Transactional Rollback:** `WorkspaceTransaction` snapshots original file bytes (or non-existence) before the first write to each path. If the run finishes in `--dry-run` mode, escalates on a stateful path, exceeds `maxIterations` or `maxTokenBudget`, receives an abort signal, or fails with an unhandled error, all modified and newly created files are automatically rolled back.
6. **Secret Redaction & Untrusted Data Handling:** All repository contents, command output, tool outputs, error messages, and diagnostic reports pass through `SecretRedactor`. Model outputs and target files are treated as untrusted data; security invariants are enforced deterministically in TypeScript handlers, never via prompt instructions alone.

## 2. Execution State Machine

```text
[Idle / Initial Check]
        │
        ├──(Exit Code == 0)──► [already_passing] (0 model calls)
        │
        ▼ (Exit Code != 0)
[ReAct Cycle 1..maxIterations]
        │
        ├──► [Budget & Abort Check] ──(Exceeded/Aborted)──► [Transactional Rollback]
        │
        ├──► [LLM Provider Turn] ──► [Strict Zod Tool Validation & WriteScopeGuard]
        │                               │
        │                               └──(Stateful Path in block mode)──► [Transactional Rollback] ──► [escalated]
        │
        └──► [Verification Run + Optional Verify Gate (after mutations or run_tests)]
                │
                ├──(Test & Verify Gate Pass & dryRun=false)──► [resolved]
                ├──(Test & Verify Gate Pass & dryRun=true)───► [Transactional Rollback] ──► [dry_run_resolved]
                └──(Test or Gate Failed)─────────────────────► Next Cycle / [max_iterations] ──► [Transactional Rollback]
```

## 3. Tool Calling Contract (6-Tool Protocol)

Every tool call from the LLM is validated with strict Zod v4 schemas (`.strict()`, rejecting unknown keys, `NaN`, and `Infinity`) before execution:

| Tool Name | Arguments | Scope & Constraints |
| :--- | :--- | :--- |
| `list_files` | `directory?` | Lists workspace-relative paths under `targetDir` within `maxScanDepth` (`12`), `maxScanEntries` (`2000`), and `maxListEntries` (`300`), excluding denied paths. |
| `search_files` | `query`, `directory?`, `caseSensitive?` | Searches bounded UTF-8 text files (`maxSearchFiles: 500`, `maxSearchMatches: 100`, `maxFileReadBytes: 262144`) within the canonical root. |
| `read_file` | `path`, `startLine?`, `endLine?` | Reads line-numbered UTF-8 text up to `400` lines per call and `262,144` bytes per file; rejects binary files and out-of-boundary/denied paths. |
| `edit_file` | `path`, `search`, `replace` | Performs an exact, unique substring replacement inside an existing file; snapshots original bytes first and enforces `maxWriteOperations` (`20`) and `maxFileWriteBytes` (`262144`). |
| `write_file` | `path`, `content` | Creates or overwrites a workspace file inside `targetDir` with pre-mutation snapshotting, symlink/hardlink rejection, and UTF-8 byte cap enforcement. |
| `run_tests` | `{}` (empty object) | Rejects any model-supplied arguments; executes only the operator-configured `testCommand` inside the configured sandbox (`local` or `docker`). |

## 4. Stop Conditions & Exit Semantics

- **`already_passing`:** Initial `testCommand` returned exit code `0`; zero LLM calls made.
- **`resolved`:** Verification passed after minimal workspace patches (`dryRun: false`).
- **`dry_run_resolved`:** Verification passed in `--dry-run` mode and all changes were rolled back cleanly, leaving the workspace byte-identical while emitting unified diffs.
- **`max_iterations`:** Iteration ceiling reached without passing tests; all workspace mutations rolled back.
- **`token_budget_exceeded`:** `BudgetTracker` detected usage at or above `maxTokenBudget`; execution halted and all workspace mutations rolled back.
- **`escalated`:** A write targeted a stateful (out-of-repo impact) path in `block` mode; write was refused, all prior workspace mutations were rolled back, and no PR was opened (CLI exit code `3`).
- **`aborted` / `error`:** `SIGINT`/`AbortSignal` or fatal failure triggered immediate cleanup and full workspace rollback.
