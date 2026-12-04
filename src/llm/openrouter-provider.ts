import type { FunctionDeclaration, Schema } from "@google/genai";
import type { ConversationMessage, ConversationPart } from "../engine/context.js";
import { ConfigError, ProviderError } from "../errors.js";
import { SecretRedactor } from "../security/redactor.js";
import { AGENT_TOOLS } from "../tools/definitions.js";
import type { TokenUsage, ToolCall } from "../types.js";
import type { LlmProvider, LlmTurnInput, LlmTurnOutput } from "./provider.js";

export interface OpenRouterProviderOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly siteUrl?: string;
  readonly appName?: string;
  readonly temperature?: number;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly redactor?: SecretRedactor;
  readonly fetchImpl?: typeof fetch;
}

interface OpenAiToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

interface OpenAiChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | null;
  readonly tool_calls?: readonly OpenAiToolCall[];
  readonly tool_call_id?: string;
}

interface OpenRouterResponsePayload {
  readonly choices?: readonly {
    readonly message?: {
      readonly role?: string;
      readonly content?: string | readonly unknown[] | null;
      readonly reasoning?: string | null;
      readonly tool_calls?: readonly {
        readonly id?: string;
        readonly type?: string;
        readonly function?: {
          readonly name?: string;
          readonly arguments?: Record<string, unknown> | string;
        };
      }[];
    };
  }[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly total_tokens?: number;
    readonly cost?: number;
    readonly completion_tokens_details?: {
      readonly reasoning_tokens?: number;
    };
  };
}

const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_OPENROUTER_APP_NAME = "Heimdall";
const DEFAULT_TEMPERATURE = 0.2;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const MAX_BACKOFF_DELAY_MS = 8_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4_096;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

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

function validateOpenRouterBaseUrl(rawUrl: string | undefined): string {
  const candidate = (rawUrl ?? DEFAULT_OPENROUTER_BASE_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (error) {
    throw new ConfigError(`Invalid OpenRouter base URL "${candidate}".`, { cause: error });
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigError("OpenRouter base URL must not contain embedded credentials.");
  }

  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(isLoopback && parsed.protocol === "http:")) {
    throw new ConfigError(
      "OpenRouter base URL must use https: (plain http: is permitted only for localhost/127.0.0.1).",
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

function validateSiteUrl(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined) {
    return undefined;
  }
  const candidate = rawUrl.trim();
  if (candidate.length === 0) {
    return undefined;
  }
  if (/[\r\n]/.test(candidate)) {
    throw new ConfigError("OpenRouter site URL must not contain CR or LF characters.");
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (error) {
    throw new ConfigError(`Invalid OpenRouter site URL "${candidate}".`, { cause: error });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(
      `OpenRouter site URL must use http: or https: protocol (received "${parsed.protocol}").`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigError("OpenRouter site URL must not contain embedded credentials.");
  }
  return candidate;
}

function validateAppName(rawName: string | undefined): string {
  if (rawName === undefined) {
    return DEFAULT_OPENROUTER_APP_NAME;
  }
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return DEFAULT_OPENROUTER_APP_NAME;
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new ConfigError("OpenRouter app name must not contain CR or LF characters.");
  }
  return trimmed;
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

function toOpenAiTools(declarations: readonly FunctionDeclaration[]) {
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

function mapPartsToOpenAiToolCalls(parts: readonly ConversationPart[]): OpenAiToolCall[] {
  const calls: OpenAiToolCall[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part?.functionCall?.name) {
      continue;
    }
    const fnName = part.functionCall.name;
    const id =
      typeof part.functionCall.id === "string" && part.functionCall.id.length > 0
        ? part.functionCall.id
        : `call_${i}_${fnName}`;
    const args = isPlainRecord(part.functionCall.args) ? part.functionCall.args : {};
    calls.push({
      id,
      type: "function",
      function: {
        name: fnName,
        arguments: JSON.stringify(args),
      },
    });
  }
  return calls;
}

function mapConversationToOpenAiMessages(
  systemInstruction: string,
  contents: readonly unknown[],
): OpenAiChatMessage[] {
  const messages: OpenAiChatMessage[] = [];

  if (systemInstruction.trim().length > 0) {
    messages.push({ role: "system", content: systemInstruction });
  }

  for (const entry of contents) {
    if (!isPlainRecord(entry)) {
      continue;
    }
    const msg = entry as ConversationMessage;

    if (msg.role === "assistant" && !Array.isArray(msg.parts)) {
      const text = typeof msg.content === "string" ? msg.content : null;
      const rawToolCalls = Array.isArray(msg.tool_calls)
        ? (msg.tool_calls as OpenAiToolCall[])
        : undefined;
      messages.push({
        role: "assistant",
        content: rawToolCalls && rawToolCalls.length > 0 ? text || null : (text ?? ""),
        ...(rawToolCalls && rawToolCalls.length > 0 ? { tool_calls: rawToolCalls } : {}),
      });
      continue;
    }

    if (msg.role === "tool" && !Array.isArray(msg.parts)) {
      const content =
        typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
      const toolCallId =
        typeof msg.tool_call_id === "string" && msg.tool_call_id.length > 0
          ? msg.tool_call_id
          : "call_0";
      messages.push({ role: "tool", tool_call_id: toolCallId, content });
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
      const toolCalls = mapPartsToOpenAiToolCalls(parts);
      const joinedText = textChunks.join("\n\n");
      messages.push({
        role: "assistant",
        content: toolCalls.length > 0 ? (joinedText.length > 0 ? joinedText : null) : joinedText,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    const parts = Array.isArray(msg.parts) ? msg.parts : [];
    if (parts.length === 0 && typeof msg.content === "string") {
      messages.push({ role: "user", content: msg.content });
      continue;
    }

    let pendingText: string[] = [];
    let toolResponseIdx = 0;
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
        const fnName = part.functionResponse.name ?? "tool";
        const toolCallId =
          typeof part.functionResponse.id === "string" && part.functionResponse.id.length > 0
            ? part.functionResponse.id
            : `call_${toolResponseIdx}_${fnName}`;
        toolResponseIdx += 1;
        messages.push({
          role: "tool",
          tool_call_id: toolCallId,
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

function extractAssistantText(
  rawContent: string | readonly unknown[] | null | undefined,
  rawReasoning: string | null | undefined,
): { readonly contentText: string; readonly reasoning?: string } {
  let contentText = "";
  if (typeof rawContent === "string") {
    contentText = rawContent;
  } else if (Array.isArray(rawContent)) {
    const chunks: string[] = [];
    for (const item of rawContent) {
      if (isPlainRecord(item) && typeof item.text === "string") {
        chunks.push(item.text);
      }
    }
    contentText = chunks.join("\n\n");
  }

  const trimmedContent = contentText.trim();
  if (trimmedContent.length > 0) {
    return { contentText, reasoning: trimmedContent };
  }

  const trimmedReasoning = typeof rawReasoning === "string" ? rawReasoning.trim() : "";
  if (trimmedReasoning.length > 0) {
    return { contentText, reasoning: trimmedReasoning };
  }

  return { contentText };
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
        `OpenRouter response exceeded maximum allowed size (${maxBytes} bytes).`,
        { statusCode: response.status, retryable: false },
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
              `OpenRouter response exceeded maximum allowed size (${maxBytes} bytes).`,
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
    throw new ProviderError(
      `OpenRouter response exceeded maximum allowed size (${maxBytes} bytes).`,
      { statusCode: response.status, retryable: false },
    );
  }
  return text;
}

/**
 * OpenRouter OpenAI-compatible `/chat/completions` provider using Node's native `fetch`.
 * Enforces HTTPS (or loopback HTTP for tests), header CR/LF validation, API key redaction,
 * bounded 4 MiB response bodies, retry/backoff on 429/5xx, and tool-calling support.
 */
export class OpenRouterProvider implements LlmProvider {
  public readonly name = "openrouter";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly siteUrl?: string;
  private readonly appName: string;
  private readonly temperature: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly redactor: SecretRedactor;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenRouterProviderOptions) {
    const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
    if (apiKey.length === 0) {
      throw new ConfigError("OpenRouter API key is required.");
    }
    this.apiKey = apiKey;
    this.baseUrl = validateOpenRouterBaseUrl(options.baseUrl);
    this.siteUrl = validateSiteUrl(options.siteUrl);
    this.appName = validateAppName(options.appName);
    this.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    this.maxRetries = Math.max(0, Math.min(5, options.maxRetries ?? DEFAULT_MAX_RETRIES));
    this.baseDelayMs = Math.max(10, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    this.redactor = options.redactor ?? new SecretRedactor([apiKey]);
    this.redactor.addSecret(apiKey);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  public async generateTurn(input: LlmTurnInput): Promise<LlmTurnOutput> {
    const endpoint = `${this.baseUrl}/chat/completions`;
    const body = JSON.stringify({
      model: input.model,
      stream: false,
      messages: mapConversationToOpenAiMessages(input.systemInstruction, input.contents),
      tools: toOpenAiTools(AGENT_TOOLS),
      tool_choice: "auto",
      temperature: this.temperature,
    });

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Title": this.appName,
    };
    if (this.siteUrl) {
      headers["HTTP-Referer"] = this.siteUrl;
    }

    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (input.signal?.aborted) {
        throw new ProviderError("OpenRouter request aborted by caller.", {
          retryable: false,
        });
      }

      try {
        const response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers,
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
          const suffix = detail.trim().length > 0 ? `: ${this.redactText(detail.trim())}` : "";
          throw new ProviderError(`OpenRouter API error (${status})${suffix}`, {
            statusCode: status,
            retryable,
          });
        }

        const rawText = await readBoundedResponseText(response, MAX_RESPONSE_BYTES);
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch (error) {
          throw new ProviderError("OpenRouter returned invalid JSON response.", {
            statusCode: response.status,
            retryable: false,
            cause: error,
          });
        }

        return this.parseResponse(parsed);
      } catch (error) {
        lastError = error;

        if (isAbortError(error, input.signal)) {
          throw new ProviderError("OpenRouter request aborted.", {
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
          throw new ProviderError("OpenRouter request aborted during retry backoff.", {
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
      throw new ProviderError("OpenRouter response payload must be a JSON object.", {
        retryable: false,
      });
    }

    const data = raw as OpenRouterResponsePayload;
    const firstChoice = Array.isArray(data.choices) ? data.choices[0] : undefined;
    if (!isPlainRecord(firstChoice) || !isPlainRecord(firstChoice.message)) {
      throw new ProviderError("OpenRouter response did not include choices[0].message.", {
        retryable: false,
      });
    }

    const message = firstChoice.message;
    const { contentText, reasoning } = extractAssistantText(
      message.content as string | readonly unknown[] | null | undefined,
      message.reasoning as string | null | undefined,
    );

    const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const toolCalls: ToolCall[] = [];
    const preservedToolCalls: OpenAiToolCall[] = [];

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
        type: "function",
        function: {
          name: fnName,
          arguments: JSON.stringify(args),
        },
      });
    }

    const promptTokens = sanitizeCount(data.usage?.prompt_tokens);
    const candidateTokens = sanitizeCount(data.usage?.completion_tokens);
    const thoughtTokens = sanitizeCount(data.usage?.completion_tokens_details?.reasoning_tokens);
    const declaredTotal = sanitizeCount(data.usage?.total_tokens);
    const totalTokens = declaredTotal > 0 ? declaredTotal : promptTokens + candidateTokens;
    const rawCost = data.usage?.cost;
    const estimatedCostUsd =
      typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0
        ? Math.round(rawCost * 1_000_000) / 1_000_000
        : 0;

    const usage: TokenUsage = {
      promptTokens,
      candidateTokens,
      thoughtTokens,
      totalTokens,
      estimatedCostUsd,
    };

    const rawAssistantMessage: OpenAiChatMessage = {
      role: "assistant",
      content: preservedToolCalls.length > 0 ? contentText || null : contentText,
      ...(preservedToolCalls.length > 0 ? { tool_calls: preservedToolCalls } : {}),
    };

    return {
      reasoning,
      toolCalls,
      rawAssistantMessage,
      usage,
    };
  }

  private redactText(text: string): string {
    const withoutKey = text.split(this.apiKey).join("[REDACTED:KEY]");
    return this.redactor.redact(withoutKey);
  }

  private toSafeProviderError(error: unknown, retryable: boolean): ProviderError {
    if (error instanceof ProviderError) {
      return new ProviderError(this.redactText(error.message), {
        statusCode: error.statusCode,
        retryable: error.retryable,
        cause: error.cause,
      });
    }

    const rawMessage = error instanceof Error ? error.message : String(error);
    return new ProviderError(`OpenRouter API error: ${this.redactText(rawMessage)}`, {
      retryable,
      cause: error,
    });
  }
}
