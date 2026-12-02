# Interactive Walkthroughs & Demos

All walkthroughs below run against the built CLI (`npm run build`) or via `tsx` (`npm run bench`). Ensure prerequisites are ready:

```bash
npm ci
npm run build
```

---

## 1. Dry-Run Repair + CSP-Hardened HTML Report

Runs Heimdall against [`examples/auth-middleware`](../examples/auth-middleware) in `--dry-run` mode. Patches are applied inside `WorkspaceTransaction`, verified against `node --test`, rendered to an offline zero-JavaScript HTML report, and rolled back cleanly.

### Command

```bash
export GEMINI_API_KEY=your_gemini_api_key

node dist/bin/heimdall.js ./examples/auth-middleware \
  --cmd "node --test" \
  --dry-run \
  --verbose \
  --report-html ./heimdall-report.html
```

### Expected Output

```text
Heimdall run=c3f1a9e2-... target=C:\...\examples\auth-middleware model=gemini-3.8-flash sandbox=local [dry-run]
Initial check: FAIL (exit 1) (61 ms)

[Cycle 1/8]
  <- list_files [OK] 3 ms
  <- read_file [OK] 2 ms

[Cycle 2/8]
  <- edit_file [OK] 5 ms
  Verify: PASS (exit 0) (58 ms)
Rollback: reverted 1 file(s) (dry_run_resolved)

Outcome: dry_run_resolved | Cycles: 2 | Tokens: 2,480 | Cost: ~$0.000405
```

Open `./heimdall-report.html` in any browser to inspect the initial stack trace, cycle timeline, unified diff, and security event log.

---

## 2. Offline 5-Case Benchmark Suite (`npm run bench -- --mock`)

Runs the entire 5-case evaluation harness (`01-auth-middleware` through `05-retry-backoff`) in isolated temporary copies using the built-in scripted `LlmProvider` (`--mock`) with zero API calls.

### Command

```bash
npm run bench -- --mock --out-md ./bench-scorecard.md --out-json ./bench-scorecard.json
```

### Observed Output

```text
[bench] gemini-3.8-flash | 01-auth-middleware -> PASS (resolved, 3 cycles, 290 ms)
[bench] gemini-3.8-flash | 02-rate-limiter -> PASS (resolved, 3 cycles, 284 ms)
[bench] gemini-3.8-flash | 03-lru-cache -> PASS (resolved, 3 cycles, 278 ms)
[bench] gemini-3.8-flash | 04-semver-compare -> PASS (resolved, 3 cycles, 286 ms)
[bench] gemini-3.8-flash | 05-retry-backoff -> PASS (resolved, 3 cycles, 1229 ms)

# Heimdall Benchmark Scorecard

- **Schema Version:** `1.0`
- **Provider:** `gemini` (mock mode)
- **Models:** `gemini-3.8-flash`
- **Cases:** 5
- **Total Duration:** 2420 ms

## Model Summary

| Model | Passed | Pass Rate | Avg Cycles | Avg Duration | Total Tokens | Total Cost (USD) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `gemini-3.8-flash` | 5/5 | 100.0% | 3.00 | 473 ms | 13,500 | $0.002835 |
```

Exit code is `0` when all selected `(model, case)` pairs resolve, or `1` if any case fails.

---

## 3. MCP Stdio JSON-RPC Session (`heimdall mcp`)

Starts the newline-delimited JSON-RPC 2.0 server (`protocolVersion: "2024-11-05"`) locked to `./examples/rate-limiter` and `node --test`.

### Command

Send `initialize`, `tools/list`, and `heimdall_run_tests` messages over `stdin`:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"heimdall_run_tests","arguments":{}}}' \
  | node dist/bin/heimdall.js mcp --target ./examples/rate-limiter --cmd "node --test"
```

### Expected `stdout` Frames

```json
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"heimdall","version":"1.1.0"}}}
{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"heimdall_list_files",...},{"name":"heimdall_search_files",...},{"name":"heimdall_read_file",...},{"name":"heimdall_edit_file",...},{"name":"heimdall_write_file",...},{"name":"heimdall_run_tests",...},{"name":"heimdall_diff",...},{"name":"heimdall_rollback",...}]}}
{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"Exit code: 1\nSuccess: false\nTimed out: false\nTruncated: false\n..."}],"isError":false}}
```

Notice that `notifications/initialized` (no `id`) produces zero output per JSON-RPC 2.0, and passing arbitrary arguments to `heimdall_run_tests` (e.g., `{"command":"id"}`) is rejected with `isError: true`.

---

## 4. HMAC-Signed Webhook Observer (`heimdall observe`)

### Step 1: Create `observer.json`

Create a configuration file outside the target repository pointing to a copied sandbox directory:

```bash
cp -r ./examples/auth-middleware /tmp/auth-observer-target
export HEIMDALL_WEBHOOK_SECRET="0123456789abcdef0123456789abcdef"
```

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "debounceMs": 30000,
  "maxQueueSize": 16,
  "maxConcurrency": 1,
  "dockerEvents": false,
  "targets": {
    "auth-service": {
      "targetDir": "/tmp/auth-observer-target",
      "testCommand": "node --test",
      "dryRun": true
    }
  }
}
```

### Step 2: Start the Observer

```bash
node dist/bin/heimdall.js observe --observer-config ./observer.json
```

Expected output:

```text
Heimdall observer listening on http://127.0.0.1:8787
```

### Step 3: Check Health & Send a Signed Webhook

```bash
curl -s http://127.0.0.1:8787/health
# {"status":"ok","queued":0,"active":0}

BODY='{"targetId":"auth-service","source":"ci-webhook","summary":"auth.test.js failed"}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$HEIMDALL_WEBHOOK_SECRET" -hex | awk '{print $NF}')"

curl -i -s -X POST http://127.0.0.1:8787/webhook \
  -H "Content-Type: application/json" \
  -H "X-Heimdall-Signature-256: $SIG" \
  -d "$BODY"
```

Expected HTTP response:

```http
HTTP/1.1 202 Accepted
Content-Type: application/json; charset=utf-8
X-Content-Type-Options: nosniff
Cache-Control: no-store

{"status":"enqueued","jobId":"...","targetId":"auth-service"}
```

Sending the same payload immediately again returns `200 OK` with `{"status":"duplicate_active","targetId":"auth-service"}` or `{"status":"debounced","targetId":"auth-service"}`.

---

## 5. Docker-Isolated Verification (`--sandbox docker`)

Executes `testCommand` inside an ephemeral container with `--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit=128`, `--memory=512m`, `--cpus=1`, `--rm`, and a scoped `/workspace` mount (`DockerProcessRunner` in `src/sandbox/docker-runner.ts`).

### Prerequisites

Docker daemon running locally and image pulled (`docker pull node:22-alpine`).

### Command

```bash
node dist/bin/heimdall.js ./examples/rate-limiter \
  --cmd "node --test" \
  --sandbox docker \
  --docker-image node:22-alpine \
  --dry-run
```

### Expected Behavior

1. `DockerProcessRunner.isAvailable()` verifies the daemon before execution.
2. Each `run_tests` invocation spawns `docker run --rm --name heimdall-... --network=none --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=128 --memory=512m --cpus=1 -v <realRoot>:/workspace -w /workspace node:22-alpine sh -lc "node --test"`.
3. On timeout or `SIGINT`, `docker rm -f <containerName>` forcefully removes the ephemeral container and `WorkspaceTransaction` rolls back all edits.
