# Event-Driven Webhook & Docker Observer (`heimdall observe`)

Heimdall v1.1 includes an always-on observer daemon (`heimdall observe`) that watches for CI/monitoring webhooks and container crash events, deduplicates and debounces incoming triggers against an allowlist of pre-configured repositories, and dispatches bounded `RepairEngine` runs.

---

## Starting the Observer Daemon

```bash
node dist/bin/heimdall.js observe \
  --observer-config ./observer.json
```

### CLI Overrides

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--observer-config <path>` | *(required)* | Path to `observer.json` (rejects symlinks, non-regular files, and files `> 64 KiB`). |
| `--host <addr>` | From config (`127.0.0.1`) | Override HTTP bind address. |
| `--port <port>` | From config (`8787`) | Override HTTP listen port (`0..65535`). |
| `--docker-events` | From config (`false`) | Enable `docker events` listener for container `die`/`oom` events. |

---

## `observer.json` Configuration Schema

Validated strictly with Zod v4 (`src/observer/config.ts`). Relative `targetDir` entries resolve relative to the directory containing `observer.json`.

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "debounceMs": 30000,
  "maxQueueSize": 32,
  "maxConcurrency": 1,
  "dockerEvents": true,
  "targets": {
    "auth-service": {
      "targetDir": "./services/auth",
      "testCommand": "npm test",
      "provider": "gemini",
      "model": "gemini-3.8-flash",
      "sandbox": "docker",
      "dockerImage": "node:22-alpine",
      "dryRun": false,
      "maxIterations": 8,
      "maxTokenBudget": 250000
    }
  }
}
```

### Top-Level & Target Fields

| Field | Constraints | Default | Description |
| :--- | :--- | :--- | :--- |
| `host` | Non-empty string | `"127.0.0.1"` | HTTP server listen address. |
| `port` | Integer `0..65535` | `8787` | HTTP server listen port (`0` selects an ephemeral port). |
| `webhookSecret` | String `>= 16` chars | `HEIMDALL_WEBHOOK_SECRET` | HMAC-SHA256 signing secret (prefer env var over plaintext in config). |
| `debounceMs` | Integer `1000..3600000` | `30000` | Per-`targetId` cooldown window between accepted triggers. |
| `maxQueueSize` | Integer `1..256` | `32` | Maximum pending repair jobs before returning `429` (`queue_full`). |
| `maxConcurrency` | Integer `1..4` | `1` | Maximum concurrent `RepairEngine` workers. |
| `dockerEvents` | Boolean | `false` | Whether to spawn `DockerEventObserver`. |
| `targets` | `Record<targetId, TargetConfig>` | *(required)* | Explicit allowlist mapping logical `targetId` keys (`1..128` chars) to local repo configs. |

Each `ObserverTargetConfig` accepts: `targetDir`, `testCommand`, `provider?`, `model?`, `sandbox?`, `dryRun?`, `maxIterations?`, `maxTokenBudget?`, and `dockerImage?`.

---

## HTTP Endpoints & HMAC-SHA256 Verification

`WebhookObserverServer` (`src/observer/webhook-server.ts`) exposes two endpoints with `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` on all responses:

### `GET /health`

Returns `200 OK` with current queue telemetry:

```json
{
  "status": "ok",
  "queued": 0,
  "active": 1
}
```

### `POST /webhook`

Requests must satisfy every check in order:

1. **Media Type:** `Content-Type` must contain `application/json` (`415` otherwise).
2. **Bounded Body:** Maximum `65,536` bytes (`413` if exceeded).
3. **HMAC-SHA256 Signature:** Header `X-Heimdall-Signature-256: sha256=<64-hex-chars>` verified against `config.webhookSecret` over the raw request bytes using `crypto.timingSafeEqual` (`401` on missing or mismatched signature).
4. **Strict Payload Schema:** `{ targetId, source?, summary?, errorLog? }` (`400` on invalid JSON or unknown fields). Raw filesystem paths and shell commands are **never** accepted from webhook callers.
5. **Allowlist Lookup:** `targetId` must exist as an own property of `config.targets` (`404` otherwise).

#### Webhook Status Codes

| Status | Queue Outcome | Meaning |
| :--- | :--- | :--- |
| `202 Accepted` | `enqueued` | Job accepted; returns `{ status: "enqueued", jobId, targetId }`. |
| `200 OK` | `debounced` | Trigger ignored because `targetId` ran within `debounceMs`. |
| `200 OK` | `duplicate_active` | Trigger ignored because `targetId` is already active or queued. |
| `429 Too Many Requests` | `queue_full` | Pending queue reached `maxQueueSize`. |

### Signing Example

```bash
BODY='{"targetId":"auth-service","source":"ci-alert","summary":"auth.test.js failed"}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$HEIMDALL_WEBHOOK_SECRET" -hex | awk '{print $NF}')"

curl -i -X POST http://127.0.0.1:8787/webhook \
  -H "Content-Type: application/json" \
  -H "X-Heimdall-Signature-256: $SIG" \
  -d "$BODY"
```

---

## Debounce Queue & Single-Flight Locking (`RepairJobQueue`)

`RepairJobQueue` (`src/observer/queue.ts`) protects repositories from concurrent edits and storm loops:

- **Per-Target Single-Flight Lock:** If `targetId` is currently executing or waiting in `pendingQueue`, duplicate triggers return `duplicate_active` immediately.
- **Per-Target Cooldown:** Triggers arriving within `debounceMs` of the previous enqueue for the same `targetId` return `debounced`.
- **Graceful Shutdown:** Calling `stop()` (or sending `SIGINT`/`SIGTERM`) drains pending items, signals `AbortSignal` to active `RepairEngine` runs so `WorkspaceTransaction` rolls back cleanly, and waits for completion.

---

## Docker Container Event Observer (`DockerEventObserver`)

When `--docker-events` (or `"dockerEvents": true`) is enabled, `DockerEventObserver` (`src/observer/docker-observer.ts`) spawns:

```text
docker events --filter type=container --filter event=die --filter event=oom --format {{json .}}
```

1. **Isolated Subprocess:** Spawned with `shell: false` and `buildIsolatedEnv()`, stripping host API keys and secrets.
2. **Bounded NDJSON Parsing:** Incoming event lines are capped at `32,768` bytes (`MAX_DOCKER_EVENT_LINE_BYTES`) to prevent memory exhaustion.
3. **Clean Exit Filtering:** `die` events with `Actor.Attributes.exitCode === "0"` are ignored cleanly.
4. **Label Allowlist Matching:** Non-zero `die` and `oom` events inspect `Actor.Attributes["heimdall.target"]`. Only containers whose label matches an allowlisted `targetId` in `config.targets` enqueue a `RepairJobRequest` (`source: "docker:die"` or `"docker:oom"`).

Label monitored containers accordingly:

```bash
docker run -d --label heimdall.target=auth-service my-org/auth-service:latest
```
