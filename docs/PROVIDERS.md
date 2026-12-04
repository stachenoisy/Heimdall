# LLM Providers & Plugin Registry

Heimdall decouples the ReAct repair engine from any single model vendor via the `LlmProvider` interface (`src/llm/provider.ts`) and the provider registry in `src/llm/factory.ts`. Four backends ship out of the box (Google Gemini Developer API, Google Cloud Vertex AI, local/self-hosted Ollama, and OpenRouter), and custom providers can be registered at runtime.

---

## Built-In Providers

| Provider ID | Class (`name`) | Auth / Endpoint | Default Model | Cost Accounting |
| :--- | :--- | :--- | :--- | :--- |
| `gemini` *(Default)* | `GeminiProvider` (`"gemini"`) | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | `gemini-3.8-flash` | `MODEL_CATALOG` per-1M token pricing |
| `vertex` | `VertexProvider` (`"google-vertex"`) | Application Default Credentials (ADC) + `GOOGLE_CLOUD_PROJECT` | `gemini-3.8-flash` | `MODEL_CATALOG` per-1M token pricing |
| `ollama` | `OllamaProvider` (`"ollama"`) | Local or HTTP(S) `/api/chat` (`http://127.0.0.1:11434`) | `qwen2.5-coder:14b` | `$0.00` (`estimatedCostUsd: 0`) |
| `openrouter` | `OpenRouterProvider` (`"openrouter"`) | `OPENROUTER_API_KEY` + `https://openrouter.ai/api/v1` | `anthropic/claude-sonnet-4` | Uses `usage.cost` from API response when provided (`0` fallback) |

---

## 1. Google Gemini Developer API (`gemini`)

Uses `@google/genai` directly against the Gemini Developer API. Preserves opaque `thoughtSignature` metadata across multi-turn tool calls and retries transient `429` / `5xx` / network failures with bounded exponential backoff + jitter (default `maxRetries: 3`, `baseDelayMs: 500`, cap `8,000 ms`).

```bash
export HEIMDALL_PROVIDER=gemini
export GEMINI_API_KEY=your_gemini_api_key

node dist/bin/heimdall.js ./my-repo --cmd "npm test" --model gemini-3.8-flash
```

---

## 2. Google Cloud Vertex AI (`vertex`)

`VertexProvider` instantiates `new GoogleGenAI({ vertexai: true, project, location })` and delegates turn execution to `GeminiProvider`, sharing identical retry/backoff, thought-signature preservation, and token accounting logic. Authentication uses Google Cloud Application Default Credentials (ADC), Workload Identity Federation, or a service account attached to the runner.

```bash
gcloud auth application-default login

export HEIMDALL_PROVIDER=vertex
export GOOGLE_CLOUD_PROJECT=my-gcp-project
export GOOGLE_CLOUD_LOCATION=us-central1

node dist/bin/heimdall.js ./my-repo --cmd "npm test" --provider vertex --model gemini-3.8-flash
```

CLI flags: `--provider vertex`, `--vertex-project <id>`, `--vertex-location <region>` (defaults to `us-central1`).

---

## 3. Local & Self-Hosted Ollama (`ollama`)

`OllamaProvider` sends tool-calling chat requests (`stream: false`, `AGENT_TOOLS` mapped to JSON Schema) to `<baseUrl>/api/chat`, keeping source code and test failures completely on-premise. See [`OLLAMA_QUICKSTART.md`](OLLAMA_QUICKSTART.md) for a shareable zero-egress setup guide, model size recommendations (`7b` / `14b` / `32b`), and local benchmarking.

```bash
ollama pull qwen2.5-coder:14b

node dist/bin/heimdall.js ./my-repo \
  --cmd "npm test" \
  --provider ollama \
  --model qwen2.5-coder:14b \
  --ollama-url http://127.0.0.1:11434
```

### Ollama Security & Resource Guards

- **URL Validation:** `ollamaBaseUrl` defaults to `http://127.0.0.1:11434`. Both `loadConfig` (`src/config/loader.ts`) and `OllamaProvider` (`src/llm/ollama-provider.ts`) reject non-`http:`/`https:` schemes and any URL containing embedded `username:password@` credentials (`ConfigError`).
- **Response Cap & Abort Propagation:** Responses from `/api/chat` are capped at `4 MiB` (`4,194,304` bytes), error bodies are truncated to `4 KiB` and scrubbed through `SecretRedactor`, and `AbortSignal` cancellations abort in-flight `fetch` calls immediately.
- **Tool Calling:** Ensure the chosen Ollama model supports structured tool/function calling (such as `qwen2.5-coder:14b`, `qwen2.5-coder:32b`, or `llama3.3`).

---

## 4. OpenRouter (`openrouter`)

`OpenRouterProvider` (`src/llm/openrouter-provider.ts`) sends OpenAI-compatible tool-calling chat completion requests (`POST <baseUrl>/chat/completions`) so teams can route repairs to any tool-capable model hosted on [OpenRouter](https://openrouter.ai/).

```bash
export HEIMDALL_PROVIDER=openrouter
export OPENROUTER_API_KEY=sk-or-v1-your_openrouter_key

node dist/bin/heimdall.js ./my-repo \
  --cmd "npm test" \
  --provider openrouter \
  --model anthropic/claude-sonnet-4
```

Optional CLI flags and environment variables:
- `--openrouter-url <url>` (`OPENROUTER_BASE_URL`, defaults to `https://openrouter.ai/api/v1`): enforces `https:` (plain `http:` permitted only for loopback `127.0.0.1`/`localhost`/`::1` in tests) with zero embedded credentials.
- `--openrouter-site-url <url>` (`OPENROUTER_SITE_URL`): optional `HTTP-Referer` attribution header (`http:`/`https:` without credentials or CR/LF).
- `--openrouter-app-name <name>` (`OPENROUTER_APP_NAME`, defaults to `Heimdall`): optional `X-Title` header validated against CR/LF injection.
- `OPENROUTER_API_KEY` is added to `SecretRedactor` and stripped from child test/git environments (`buildIsolatedEnv`, `buildSanitizedGitEnv`). Responses are capped at `4 MiB` and error payloads at `4 KiB`.

---

## Model & Cost Comparison

| Model / Backend | Tier | Context Window | Input / 1M Tokens | Output & Thought / 1M Tokens | Typical 2-Cycle Repair Cost |
| :--- | :--- | ---: | ---: | ---: | :--- |
| `gemini-3.5-flash-lite` | Economy | 1,000,000 | $0.075 | $0.30 | ~$0.0002 |
| `gemini-3.8-flash` *(Default)* | Balanced | 1,000,000 | $0.15 | $0.60 | ~$0.0004 – $0.0008 |
| `gemini-4-argon` | Frontier | 2,000,000 | $1.25 | $5.00 | ~$0.0035 – $0.0070 |
| `ollama` (`qwen2.5-coder:14b`) | Self-Hosted | Model-dependent | $0.00 | $0.00 | $0.00 (local compute) |
| `openrouter` | Cloud Gateway | Model-dependent | Model-dependent | Model-dependent | Reported via `usage.cost` when returned |

> [!NOTE]
> `BudgetTracker` enforces `maxTokenBudget` (`1,000..2,000,000`, default `250,000`) across all providers (including Ollama) so runaway loops are bounded regardless of token pricing.

---

## Custom Provider Plugin API (`registerProvider`)

To plug in an internal LLM gateway, Anthropic/OpenAI adapter, or deterministic test harness, implement `LlmProvider` and register a `ProviderFactory` via `registerProvider(name, factory)`:

```ts
import {
  loadConfig,
  RepairEngine,
  SecretRedactor,
  type LlmProvider,
  type LlmTurnInput,
  type LlmTurnOutput,
} from "@heimdall/core";
import {
  createProvider,
  listProviders,
  registerProvider,
} from "./src/llm/factory.js";

class CustomGatewayProvider implements LlmProvider {
  public readonly name = "acme-gateway";

  async generateTurn(input: LlmTurnInput): Promise<LlmTurnOutput> {
    // Translate input.systemInstruction, input.contents, and AGENT_TOOLS
    // into your gateway request, honoring input.signal for cancellation.
    return {
      reasoning: "Inspecting failing test.",
      toolCalls: [{ id: "call-1", name: "list_files", args: {} }],
      rawAssistantMessage: { role: "model", parts: [{ text: "Inspecting failing test." }] },
      usage: {
        promptTokens: 250,
        candidateTokens: 32,
        thoughtTokens: 0,
        totalTokens: 282,
        estimatedCostUsd: 0,
      },
    };
  }
}

registerProvider("acme", (_config, _redactor) => new CustomGatewayProvider());

console.log(listProviders()); // ["gemini", "vertex", "ollama", "acme"]
```

When embedding `RepairEngine` directly, pass `{ provider }` in `RepairEngineOptions`:

```ts
const config = await loadConfig({
  targetDir: "./service",
  testCommand: "npm test",
  provider: "gemini",
});

const provider = createProvider(config, new SecretRedactor([config.apiKey]));
const engine = new RepairEngine(config, { provider });
const report = await engine.run();
```

### Provider Implementation Checklist

1. **Propagate `input.signal`:** Abort network calls promptly when `AbortSignal` fires so `SIGINT` and timeouts roll back the workspace immediately.
2. **Preserve `rawAssistantMessage`:** `RepairEngine` appends `rawAssistantMessage` verbatim to the conversation history for subsequent turns so stateful provider metadata (such as Gemini `thoughtSignature` tokens) survives intact.
3. **Redact Errors:** Scrub API keys and authorization headers through `SecretRedactor` before throwing `ProviderError`.
4. **Report Accurate `TokenUsage`:** Populate `totalTokens` (`promptTokens + candidateTokens + thoughtTokens`) so `BudgetTracker` can enforce `maxTokenBudget`.
