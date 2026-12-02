# Heimdall Agent Operational Specification (v1.0)

Heimdall is an autonomous self-healing engine designed to capture test failures, inspect bounded workspace context, apply minimal deterministic patches, and verify resolutions inside an isolated execution boundary.

## 1. Operating Principles

1. **Canonical Filesystem & Symlink Boundary:** All workspace file reads, searches, listings, and writes are gated by `PathGuard` against the canonical `fs.realpath` root of `targetDir`. Lexical checks reject empty paths, null bytes, absolute/UNC/drive paths, `..` traversal, NTFS alternate data streams (`:`), trailing dots/spaces, and Windows reserved device names. Segment-by-segment `lstat` walks reject outside-root symlinks on read and reject *any* symlink or multi-link hardlink (`nlink > 1`) on write. Denied segments (`.git`, `node_modules`, `.hg`, `.svn`) and sensitive files (`.env`, `.env.*` except `.env.example`/`.env.sample`/`.env.template`, private keys, `.npmrc`, `.netrc`, `.pypirc`, `credentials*`) are blocked case-insensitively.
2. **Environment Isolation & Operator-Only Commands:** `run_tests` accepts zero model-supplied arguments and executes only the operator-configured `testCommand` inside `targetDir`. Child processes start from an empty environment allowlist (`env: {}` plus minimal safe system variables and validated `passEnv` names), stripping `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and cloud/CI credentials. Process-tree termination and bounded output capture apply on timeout or abort.
3. **Bounded ReAct Loop & Token Budget Ceiling:** Execution is strictly bounded by `maxIterations` (1..25, default `8`), `maxTokenBudget` (1,000..2,000,000, default `250,000`), `commandTimeoutMs` (1,000..300,000, default `60,000`), and `SecurityPolicy` I/O caps (`256 KiB` max read/write, `20` max writes, bounded directory scan/search). Budget checks execute before and after every model call.
4. **Atomic Patching & Transactional Rollback:** `WorkspaceTransaction` snapshots original file bytes (or non-existence) before the first write to each path. If the run finishes in `--dry-run` mode, exceeds `maxIterations` or `maxTokenBudget`, receives an abort signal, or fails with an unhandled error, all modified and newly created files are automatically rolled back.
5. **Secret Redaction & Untrusted Data Handling:** All repository contents, command output, tool outputs, error messages, and diagnostic reports pass through `SecretRedactor`. Model outputs and target files are treated as untrusted data; security invariants are enforced deterministically in TypeScript handlers, never via prompt instructions alone.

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
        ├──► [Gemini Provider Turn] ──► [Strict Zod Tool Validation & Execution]
        │
        └──► [Verification Run (after mutations or run_tests)]
                │
                ├──(Exit Code == 0 & dryRun=false)──► [resolved]
                ├──(Exit Code == 0 & dryRun=true)───► [Transactional Rollback] ──► [dry_run_resolved]
                └──(Exit Code != 0)─────────────────► Next Cycle / [max_iterations] ──► [Transactional Rollback]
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
- **`aborted` / `error`:** `SIGINT`/`AbortSignal` or fatal failure triggered immediate cleanup and full workspace rollback.
