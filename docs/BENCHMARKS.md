# Benchmark & Evaluation Suite (`heimdall bench`)

Heimdall v1.1 includes a 5-case evaluation harness (`src/bench/`) to measure repair pass rates, cycle counts, latency, token consumption, and USD cost across models and providers without mutating fixture files.

---

## Benchmark Catalog (`benchmarks/cases/`)

Every benchmark case is a zero-dependency Node.js project (`"test": "node --test"`) using `node:test` and `node:assert/strict` that fails out of the box. Each case contains a Zod-validated `case.json` manifest (`src/bench/catalog.ts`).

| Case ID | Title | Category | Difficulty | Max Cycles | Defect Summary |
| :--- | :--- | :--- | :--- | ---: | :--- |
| `01-auth-middleware` | RFC 9110 Bearer Token Middleware | `security` | `easy` | `6` | Case-sensitive `"Bearer "` prefix check and missing whitespace normalization. |
| `02-rate-limiter` | Sliding-Window Rate Limiter Boundary | `concurrency` | `easy` | `6` | Inclusive timestamp retention (`>=` vs `>`) and off-by-one capacity check (`>` vs `>=`). |
| `03-lru-cache` | LRU Cache Order Refresh & Capacity-1 Eviction | `data-structures` | `medium` | `6` | `get()` does not refresh recency order and `put()` checks `size > capacity` instead of `>=`, breaking `capacity=1` eviction. |
| `04-semver-compare` | SemVer Numeric & Prerelease Precedence | `parsing` | `medium` | `6` | Lexicographical minor/patch comparison (`"10" < "2"`) and inverted prerelease precedence against stable releases. |
| `05-retry-backoff` | Retry Backoff Predicate & AbortSignal Cancellation | `resilience` | `medium` | `6` | Ignores `shouldRetry(err) === false` and skips `AbortSignal` checks before attempts and during backoff delays. |

---

## Running Benchmarks

### Deterministic Offline Smoke Run (`--mock`)

`--mock` uses a scripted `LlmProvider` inside `BenchmarkRunner` (`src/bench/runner.ts`) that inspects and patches all 5 cases via `edit_file` through the real `RepairEngine`, `PathGuard`, `WorkspaceTransaction`, and `LocalProcessRunner`, with zero external API calls:

```bash
npm run bench -- --mock
```

Or via the compiled CLI:

```bash
node dist/bin/heimdall.js bench --mock \
  --out-md ./bench-scorecard.md \
  --out-json ./bench-scorecard.json
```

### Live Multi-Model Evaluation

Compare `gemini-3.5-flash-lite`, `gemini-3.8-flash`, and `gemini-4-argon` side-by-side:

```bash
export GEMINI_API_KEY=your_gemini_api_key

node dist/bin/heimdall.js bench \
  --provider gemini \
  --models gemini-3.5-flash-lite,gemini-3.8-flash,gemini-4-argon \
  --out-md ./bench-live.md \
  --out-json ./bench-live.json
```

Or evaluate a local Ollama model on specific cases:

```bash
node dist/bin/heimdall.js bench \
  --provider ollama \
  --models qwen2.5-coder:14b \
  --cases 03-lru-cache,04-semver-compare \
  --out-md ./bench-ollama.md
```

---

## CLI Options (`heimdall bench`)

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--models <list>` | `gemini-3.8-flash` (or `qwen2.5-coder:14b` for Ollama) | Comma-separated list of model IDs to evaluate. |
| `--cases <list>` | All 5 cases | Comma-separated subset of case IDs (`01-auth-middleware`, etc.). |
| `--provider <name>` | `gemini` | Provider backend: `gemini`, `vertex`, or `ollama`. |
| `--mock` | `false` | Use offline deterministic scripted provider (no API keys required). |
| `--max-iterations <n>` | Case `maxIterations` (`6`) | Override max ReAct cycles (`1..25`). |
| `--max-tokens <n>` | `250000` | Override token budget ceiling per case (`1000..2000000`). |
| `--timeout <ms>` | `30000` | Override command timeout in milliseconds. |
| `--sandbox <mode>` | `local` | Sandbox backend: `local` or `docker`. |
| `--docker-image <image>` | `node:22-alpine` | Container image when `--sandbox docker` is used. |
| `--out-md <path>` | - | Write Markdown scorecard (`generateBenchmarkMarkdown`). |
| `--out-json <path>` | - | Write machine-readable JSON scorecard (`generateBenchmarkJson`). |

---

## Execution Isolation & Scorecards

For every `(model, case)` pair, `BenchmarkRunner`:

1. Copies the fixture directory into a fresh temporary directory (`mkdtemp(tmpdir())`), never mutating `benchmarks/cases/`.
2. Executes `RepairEngine` with `dryRun: false` and `benchCase.testCommand` (`node --test`).
3. Deletes the temporary workspace unconditionally in a `finally` block.
4. Aggregates `ModelBenchmarkStats` (`passedCases`, `totalCases`, `passRate`, `avgCycles`, `avgDurationMs`, `totalTokens`, `totalCostUsd`) and per-case `BenchmarkCaseResult` rows into `BenchmarkSummary` (`schemaVersion: "1.0"`).

Example Markdown scorecard output (`src/bench/reporter.ts`):

```markdown
# Heimdall Benchmark Scorecard

- **Schema Version:** `1.0`
- **Provider:** `gemini` (mock mode)
- **Models:** `gemini-3.8-flash`
- **Cases:** 5

## Model Summary

| Model | Passed | Pass Rate | Avg Cycles | Avg Duration | Total Tokens | Total Cost (USD) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `gemini-3.8-flash` | 5/5 | 100.0% | 3.00 | 473 ms | 13,500 | $0.002835 |
```
