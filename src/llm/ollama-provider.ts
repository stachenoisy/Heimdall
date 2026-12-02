import type { FunctionDeclaration, Schema } from "@google/genai";
import type { ConversationMessage, ConversationPart } from "../engine/context.js";
import { ConfigError, ProviderError } from "../errors.js";
import { SecretRedactor } from "../security/redactor.js";
import { AGENT_TOOLS } from "../tools/definitions.js";
import type { TokenUsage, ToolCall } from "../types.js";
import type { LlmProvider, LlmTurnInput, LlmTurnOutput } from "./provider.js";

export interface OllamaProviderOptions {
  readonly baseUrl?: string;
  readonly temperature?: number;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly redactor?: SecretRedactor;
  readonly fetchImpl?: typeof fetch;
}

interface OllamaToolCall {
  readonly id?: string;
  readonly function?: {
    readonly name?: string;
    readonly arguments?: Record<string, unknown> | string;
  };
}

interface OllamaChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly tool_calls?: readonly OllamaToolCall[];
}

interface OllamaChatResponse {
  readonly message?: {
    readonly role?: string;
    readonly content?: string;
    readonly tool_calls?: readonly OllamaToolCall[];
  };
  readonly prompt_eval_count?: number;
  readonly eval_count?: number;
}

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_TEMPERATURE = 0.2;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const MAX_BACKOFF_DELAY_MS = 8_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4_096;

const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function validateOllamaBaseUrl(rawUrl: string | undefined): string {
  const candidate = (rawUrl ?? DEFAULT_OLLAMA_BASE_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (error) {
    throw new ConfigError(`Invalid Ollama base URL "${candidate}".`, { cause: error });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(
      `Ollama base URL must use http: or https: protocol (received "${parsed.protocol}").`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigError("Ollama base URL must not contain embedded credentials.");
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function schemaTypeToJsonSchema(typeValue: unknown): string | undefined {
  if (typeof typeValue !== "string") {
    return undefined;
  }
  const lowered = typeValue.toLowerCase();
  if (lowered === "type_unspecified") {
    return undefined;
  }
  return lowered;
}

function convertSchemaToJsonSchema(schema: Schema | undefined): Record<string, unknown> {
  if (!schema) {
    return { type: "object", properties: {} };
  }

  const result: Record<string, unknown> = {};
  const mappedType = schemaTypeToJsonSchema(schema.type);
  if (mappedType) {
    result.type = mappedType;
  }
  if (schema.description) {
    result.description = schema.description;
  }
  if (Array.isArray(schema.enum)) {
    result.enum = [...schema.enum];
  }
  if (isPlainRecord(schema.properties)) {
    const properties: Record<string, unknown> = {};
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      properties[key] = convertSchemaToJsonSchema(propSchema);
    }
    result.properties = properties;
  }
  if (schema.items) {
    result.items = convertSchemaToJsonSchema(schema.items);
  }
  if (Array.isArray(schema.required)) {
    result.required = [...schema.required];
  }
  return result;
}

function toOllamaTools(declarations: readonly FunctionDeclaration[]) {
  return declarations.map((decl) => ({
    type: "function" as const,
    function: {
      name: decl.name ?? "",
      description: decl.description ?? "",
      parameters: convertSchemaToJsonSchema(decl.parameters),
    },
  }));
}

function serializeFunctionResponse(response: Record<string, unknown> | undefined): string {
  if (!response) {
    return JSON.stringify({});
  }
  const hasOutput = "output" in response && response.output !== undefined;
  const hasError = "error" in response && response.error !== undefined;

  if (hasOutput || hasError) {
    const payload: Record<string, unknown> = {};
    if (hasOutput) {
      payload.output = response.output;
    }
    if (hasError) {
      payload.error = response.error;
    }
    return JSON.stringify(payload);
  }

  return JSON.stringify(response);
}

function parseToolArguments(
  rawArgs: Record<string, unknown> | string | undefined,
): Record<string, unknown> {
  if (isPlainRecord(rawArgs)) {
    return rawArgs;
  }
  if (typeof rawArgs === "string" && rawArgs.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (isPlainRecord(parsed)) {
        return parsed;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function mapPartsToToolCalls(parts: readonly ConversationPart[]): OllamaToolCall[] {
  const calls: OllamaToolCall[] = [];
  for (const part of parts) {
    if (!part?.functionCall?.name) {
      continue;
    }
    calls.push({
      ...(typeof part.functionCall.id === "string" && part.functionCall.id.length > 0
        ? { id: part.functionCall.id }
        : {}),
      function: {
        name: part.functionCall.name,
        arguments: isPlainRecord(part.functionCall.args) ? part.functionCall.args : {},
      },
    });
  }
  return calls;
}

function mapConversationToOllamaMessages(
  systemInstruction: string,
  contents: readonly unknown[],
): OllamaChatMessage[] {
  const messages: OllamaChatMessage[] = [];

  if (systemInstruction.trim().length > 0) {
    messages.push({ role: "system", content: systemInstruction });
  }

  for (const entry of contents) {
    if (!isPlainRecord(entry)) {
      continue;
    }
    const msg = entry as ConversationMessage;

    if (msg.role === "assistant" && !Array.isArray(msg.parts)) {
      const content = typeof msg.content === "string" ? msg.content : "";
      const rawToolCalls = Array.isArray(msg.tool_calls)
        ? (msg.tool_calls as OllamaToolCall[])
        : undefined;
      messages.push({
        role: "assistant",
        content,
        ...(rawToolCalls && rawToolCalls.length > 0 ? { tool_calls: rawToolCalls } : {}),
      });
      continue;
    }

    if (msg.role === "tool" && !Array.isArray(msg.parts)) {
      const content =
        typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
      messages.push({ role: "tool", content });
      continue;
    }

    if (msg.role === "model" || msg.role === "assistant") {
      const parts = Array.isArray(msg.parts) ? msg.parts : [];
      const textChunks: string[] = [];
      for (const part of parts) {
        if (part && typeof part.text === "string" && !part.thought && part.text.trim().length > 0) {
          textChunks.push(part.text.trim());
        }
      }
      const toolCalls = mapPartsToToolCalls(parts);
      messages.push({
        role: "assistant",
        content: textChunks.join("\n\n"),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    // Map user turns, splitting tool functionResponses into Ollama `tool` messages.
    const parts = Array.isArray(msg.parts) ? msg.parts : [];
    if (parts.length === 0 && typeof msg.content === "string") {
      messages.push({ role: "user", content: msg.content });
      continue;
    }

    let pendingText: string[] = [];
    const flushUserText = (): void => {
      if (pendingText.length > 0) {
        messages.push({ role: "user", content: pendingText.join("\n\n") });
        pendingText = [];
      }
    };

    for (const part of parts) {
      if (!part) {
        continue;
      }
      if (part.functionResponse) {
        flushUserText();
        messages.push({
          role: "tool",
          content: serializeFunctionResponse(part.functionResponse.response),
        });
        continue;
      }
      if (typeof part.text === "string" && part.text.trim().length > 0) {
        pendingText.push(part.text.trim());
      }
    }
    flushUserText();
  }

  return messages;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
}

function isRetryableNetworkError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    return error.retryable;
  }
  if (error && typeof error === "object") {
    const code = (error as Record<string, unknown>).code;
    if (typeof code === "string" && RETRYABLE_NETWORK_CODES.has(code)) {
      return true;
    }
    const cause = (error as Record<string, unknown>).cause;
    if (cause && cause !== error && isRetryableNetworkError(cause)) {
      return true;
    }
  }
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes("fetch failed") ||
      msg.includes("network error") ||
      msg.includes("socket hang up") ||
      msg.includes("econnreset") ||
      msg.includes("econnrefused") ||
      msg.includes("etimedout")
    );
  }
  return false;
}

function computeBackoffMs(attempt: number, baseDelayMs: number): number {
  const exponential = Math.min(MAX_BACKOFF_DELAY_MS, baseDelayMs * 2 ** attempt);
  const jitter = Math.floor(Math.random() * Math.max(50, Math.floor(exponential * 0.25)));
  return Math.min(MAX_BACKOFF_DELAY_MS, exponential + jitter);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers?.get("content-length");
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new ProviderError(
        `Ollama response exceeded maximum allowed size (${maxBytes} bytes).`,
        {
          statusCode: response.status,
          retryable: false,
        },
      );
    }
  }

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new ProviderError(
              `Ollama response exceeded maximum allowed size (${maxBytes} bytes).`,
              { statusCode: response.status, retryable: false },
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }

    return Buffer.concat(chunks, totalBytes).toString("utf8");
  }

  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new ProviderError(`Ollama response exceeded maximum allowed size (${maxBytes} bytes).`, {
      statusCode: response.status,
      retryable: false,
    });
  }
  return text;
}

/**
 * Local/self-hosted Ollama `/api/chat` provider using Node's native `fetch`.
 * Enforces URL validation, bounded 4 MiB response bodies, abort propagation,
 * retry/backoff on transient failures, and zero-cost token accounting.
 */
export class OllamaProvider implements LlmProvider {
  public readonly name = "ollama";
  private readonly baseUrl: string;
  private readonly temperature: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly redactor: SecretRedactor;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaProviderOptions = {}) {
    this.baseUrl = validateOllamaBaseUrl(options.baseUrl);
    this.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    this.maxRetries = Math.max(0, Math.min(5, options.maxRetries ?? DEFAULT_MAX_RETRIES));
    this.baseDelayMs = Math.max(10, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    this.redactor = options.redactor ?? new SecretRedactor();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  public async generateTurn(input: LlmTurnInput): Promise<LlmTurnOutput> {
    const endpoint = `${this.baseUrl}/api/chat`;
    const body = JSON.stringify({
      model: input.model,
      stream: false,
      messages: mapConversationToOllamaMessages(input.systemInstruction, input.contents),
      tools: toOllamaTools(AGENT_TOOLS),
      options: {
        temperature: this.temperature,
      },
    });

    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (input.signal?.aborted) {
        throw new ProviderError("Ollama request aborted by caller.", {
          retryable: false,
        });
      }

      try {
        const response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body,
          signal: input.signal,
        });

        if (!response.ok) {
          let detail = "";
          try {
            detail = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES);
          } catch {
            detail = "";
          }
          const status = response.status;
          const retryable = status === 429 || (status >= 500 && status <= 599);
          const suffix = detail.trim().length > 0 ? `: ${this.redactor.redact(detail.trim())}` : "";
          throw new ProviderError(`Ollama API error (${status})${suffix}`, {
            statusCode: status,
            retryable,
          });
        }

        const rawText = await readBoundedResponseText(response, MAX_RESPONSE_BYTES);
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch (error) {
          throw new ProviderError("Ollama returned invalid JSON response.", {
            statusCode: response.status,
            retryable: false,
            cause: error,
          });
        }

        return this.parseResponse(parsed);
      } catch (error) {
        lastError = error;

        if (isAbortError(error, input.signal)) {
          throw new ProviderError("Ollama request aborted.", {
            retryable: false,
            cause: error,
          });
        }

        const retryable = isRetryableNetworkError(error);
        if (!retryable || attempt >= this.maxRetries) {
          throw this.toSafeProviderError(error, retryable);
        }

        const delayMs = computeBackoffMs(attempt, this.baseDelayMs);
        try {
          await sleepWithAbort(delayMs, input.signal);
        } catch (abortErr) {
          throw new ProviderError("Ollama request aborted during retry backoff.", {
            retryable: false,
            cause: abortErr,
          });
        }
      }
    }

    throw this.toSafeProviderError(lastError, false);
  }

  private parseResponse(raw: unknown): LlmTurnOutput {
    if (!isPlainRecord(raw)) {
      throw new ProviderError("Ollama response payload must be a JSON object.", {
        retryable: false,
      });
    }

    const data = raw as OllamaChatResponse;
    const message = isPlainRecord(data.message) ? data.message : {};
    const contentText = typeof message.content === "string" ? message.content.trim() : "";
    const reasoning = contentText.length > 0 ? contentText : undefined;

    const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const toolCalls: ToolCall[] = [];
    const preservedToolCalls: OllamaToolCall[] = [];

    for (let i = 0; i < rawToolCalls.length; i++) {
      const item = rawToolCalls[i];
      if (!isPlainRecord(item) || !isPlainRecord(item.function)) {
        continue;
      }
      const fnName = item.function.name;
      if (typeof fnName !== "string" || fnName.trim().length === 0) {
        continue;
      }
      const args = parseToolArguments(item.function.arguments as Record<string, unknown> | string);
      const id =
        typeof item.id === "string" && item.id.length > 0 ? item.id : `call_${i}_${fnName}`;

      toolCalls.push({
        id,
        name: fnName,
        args,
      });
      preservedToolCalls.push({
        id,
        function: {
          name: fnName,
          arguments: args,
        },
      });
    }

    const promptTokens = sanitizeCount(data.prompt_eval_count);
    const candidateTokens = sanitizeCount(data.eval_count);
    const usage: TokenUsage = {
      promptTokens,
      candidateTokens,
      thoughtTokens: 0,
      totalTokens: promptTokens + candidateTokens,
      estimatedCostUsd: 0,
    };

    const rawAssistantMessage: OllamaChatMessage = {
      role: "assistant",
      content: typeof message.content === "string" ? message.content : "",
      ...(preservedToolCalls.length > 0 ? { tool_calls: preservedToolCalls } : {}),
    };

    return {
      reasoning,
      toolCalls,
      rawAssistantMessage,
      usage,
    };
  }

  private toSafeProviderError(error: unknown, retryable: boolean): ProviderError {
    if (error instanceof ProviderError) {
      return new ProviderError(this.redactor.redact(error.message), {
        statusCode: error.statusCode,
        retryable: error.retryable,
        cause: error.cause,
      });
    }

    const rawMessage = error instanceof Error ? error.message : String(error);
    return new ProviderError(`Ollama API error: ${this.redactor.redact(rawMessage)}`, {
      retryable,
      cause: error,
    });
  }
}
