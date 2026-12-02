# MCP Stdio Server (`heimdall mcp`)

Heimdall v1.1 exposes its security-bounded workspace tools as a Model Context Protocol (MCP) server over newline-delimited JSON-RPC 2.0 on `stdio` (`protocolVersion: "2024-11-05"`). External coding assistants—such as Claude Desktop, Cursor, or custom IDE agents—can inspect files, apply transactional edits, run the operator-locked test suite, review unified diffs, and roll back session changes without gaining raw shell access or bypassing `PathGuard`.

---

## Starting the Server

```bash
node dist/bin/heimdall.js mcp \
  --target /path/to/repo \
  --cmd "npm test" \
  --sandbox local
```

Or with Docker test isolation:

```bash
node dist/bin/heimdall.js mcp \
  --target /path/to/repo \
  --cmd "npm test" \
  --sandbox docker \
  --docker-image node:22-alpine
```

### `heimdall mcp` CLI Flags

| Flag | Default | Description |
| :--- | :--- | :--- |
| `-t, --target <dir>` | `.` | Workspace root anchored via `fs.realpath`. |
| `-c, --cmd <command>` | `npm test` | Operator-configured test command for `heimdall_run_tests`. |
| `-s, --sandbox <mode>` | `local` | Sandbox backend: `local` or `docker`. |
| `--docker-image <image>` | `node:22-alpine` | Container image when `--sandbox docker` is selected. |
| `--timeout <ms>` | `60000` | Subprocess timeout in milliseconds (`1000..300000`). |
| `--pass-env <var>` | `[]` | Allowlist a non-secret env var for test runs (repeatable). |

---

## Exposed MCP Tools (8 Tools)

All eight tools enforce `additionalProperties: false` in their JSON Schema and are validated at runtime by `ToolExecutor` and `HeimdallMcpServer`.

| MCP Tool Name | Required Args | Optional Args | Behavior & Limits |
| :--- | :--- | :--- | :--- |
| `heimdall_list_files` | — | `path`, `maxDepth` | Lists workspace-relative files/dirs within `maxScanDepth` (`12`), `maxScanEntries` (`2000`), and `maxListEntries` (`300`), excluding denied paths. |
| `heimdall_search_files` | `query` | `path` | Exact literal substring search across bounded UTF-8 files (`maxSearchFiles: 500`, `maxSearchMatches: 100`, `maxFileReadBytes: 262144`). |
| `heimdall_read_file` | `path` | `startLine`, `endLine` | Line-numbered UTF-8 read capped at `400` lines per call and `256 KiB` per file; rejects binary files and denied/escaped paths. |
| `heimdall_edit_file` | `path`, `search`, `replace` | — | Exact unique substring replacement; snapshots original bytes before first write and enforces `maxWriteOperations` (`20`) and `256 KiB` write cap. |
| `heimdall_write_file` | `path`, `content` | — | Creates or overwrites a regular file inside `targetDir` with pre-mutation snapshotting and symlink/hardlink rejection. |
| `heimdall_run_tests` | `{}` *(none)* | — | **Operator-locked:** rejects any arguments (`EmptyToolArgsSchema`) and runs only the operator's `--cmd` in the isolated sandbox. |
| `heimdall_diff` | `{}` *(none)* | — | Returns unified diffs (`FilePatch[]`) for all modifications made in the current MCP session. |
| `heimdall_rollback` | `{}` *(none)* | — | Calls `WorkspaceTransaction.rollback()` to restore every modified file and remove newly created files from this session. |

---

## IDE & Client Configuration

Build Heimdall first (`npm run build`) so `dist/bin/heimdall.js` exists, then configure your MCP client to launch `node` with absolute paths.

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "heimdall": {
      "command": "node",
      "args": [
        "/abs/path/to/Heimdall/dist/bin/heimdall.js",
        "mcp",
        "--target",
        "/abs/path/to/target-repo",
        "--cmd",
        "npm test",
        "--sandbox",
        "local"
      ]
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "heimdall": {
      "command": "node",
      "args": [
        "/abs/path/to/Heimdall/dist/bin/heimdall.js",
        "mcp",
        "--target",
        "${workspaceFolder}",
        "--cmd",
        "npm test",
        "--sandbox",
        "docker",
        "--docker-image",
        "node:22-alpine"
      ]
    }
  }
}
```

> [!TIP]
> Because `heimdall mcp` wraps `WorkspaceTransaction`, any external agent connected over MCP can iterate freely and call `heimdall_diff` to inspect unified patches or `heimdall_rollback` to cleanly revert the entire session.

---

## Supported JSON-RPC 2.0 Methods

- `initialize` — returns `protocolVersion: "2024-11-05"`, `capabilities: { tools: {} }`, and `serverInfo: { name: "heimdall", version: "1.1.0" }`.
- `notifications/initialized` — accepted cleanly (JSON-RPC notifications without an `id` produce zero stdout output).
- `ping` — returns `{}` health response.
- `tools/list` — returns all 8 `MCP_TOOLS` definitions.
- `tools/call` — dispatches to `ToolExecutor`, `handleDiff`, or `handleRollback`, returning `{ content: [{ type: "text", text }], isError }`.

---

## Security Guarantees

1. **Strict `stdout` Framing & 1 MiB Line Cap:** `HeimdallMcpServer.start()` (`src/mcp/server.ts`) buffers incoming chunks only up to `MAX_MCP_LINE_BYTES` (`1,048,576` bytes). If a line exceeds 1 MiB, buffered chunks are immediately discarded to prevent heap exhaustion and JSON-RPC `-32600` (`INVALID_REQUEST`) is returned. Diagnostic logs are written exclusively to `stderr` so `stdout` never corrupts JSON-RPC framing.
2. **Operator-Locked `heimdall_run_tests`:** The MCP client cannot supply `command`, `args`, `cwd`, or `env`. Any non-empty argument object fails `EmptyToolArgsSchema` (`z.object({}).strict()`).
3. **Canonical `PathGuard` & Policy Enforcement:** Denied segments (`.git`, `node_modules`, `.hg`, `.svn`), secret files (`.env`, private keys, `.npmrc`), `..` traversal, symlinks on write, outside-root symlinks on read, and hardlinks (`nlink > 1`) are blocked identically to autonomous CLI mode.
4. **Output Secret Redaction:** Every `tools/call` text response, diff, rollback summary, and internal error message passes through `SecretRedactor` before leaving the server.

---

## Programmatic Usage

```ts
import { HeimdallMcpServer } from "./src/mcp/server.js";

const server = await HeimdallMcpServer.create({
  targetDir: "./my-service",
  testCommand: "npm test",
  sandbox: "local",
  commandTimeoutMs: 30_000,
});

await server.start(process.stdin, process.stdout);
```
