import {
  type ContentListUnion,
  type FunctionDeclaration,
  type GenerateContentResponse,
  GoogleGenAI,
  type Part,
} from "@google/genai";
import { estimateCostUsd } from "../config/models.js";
import { ProviderError } from "../errors.js";
import { SecretRedactor } from "../security/redactor.js";
import { AGENT_TOOLS } from "../tools/definitions.js";
import type { ToolCall } from "../types.js";
import type { LlmProvider, LlmTurnInput, LlmTurnOutput } from "./provider.js";

export interface GenAiModelsClient {
  generateContent(params: {
    model: string;
    contents: ContentListUnion;
    config?: {
      systemInstruction?: string;
      tools?: Array<{ functionDeclarations: FunctionDeclaration[] }>;
      temperature?: number;
      abortSignal?: AbortSignal;
    };
  }): Promise<GenerateContentResponse>;
}

export interface GeminiProviderOptions {
  readonly apiKey: string;
  readonly temperature?: number;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly redactor?: SecretRedactor;
  readonly client?: { readonly models: GenAiModelsClient };
}

const DEFAULT_TEMPERATURE = 0.2;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const MAX_BACKOFF_DELAY_MS = 8_000;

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

function extractStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  for (const key of ["status", "statusCode", "code"] as const) {
    const value = record[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value < 600) {
      return value;
    }
  }
  if (record.response && typeof record.response === "object") {
    const respStatus = (record.response as Record<string, unknown>).status;
    if (typeof respStatus === "number" && Number.isInteger(respStatus)) {
      return respStatus;
    }
  }
  return undefined;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }
  return false;
}

function isRetryableError(error: unknown): boolean {
  const status = extractStatusCode(error);
  if (status !== undefined) {
    return status === 429 || (status >= 500 && status <= 599);
  }

  if (error && typeof error === "object") {
    const code = (error as Record<string, unknown>).code;
    if (typeof code === "string" && RETRYABLE_NETWORK_CODES.has(code)) {
      return true;
    }
    const cause = (error as Record<string, unknown>).cause;
    if (cause && cause !== error && isRetryableError(cause)) {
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
      msg.includes("etimedout") ||
      msg.includes("rate limit") ||
      msg.includes("429") ||
      msg.includes("503") ||
      msg.includes("502")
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

function sanitizeCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class GeminiProvider implements LlmProvider {
  public readonly name = "google-gemini";
  private readonly apiKey: string;
  private readonly temperature: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly redactor: SecretRedactor;
  private readonly client: { readonly models: GenAiModelsClient };

  constructor(options: GeminiProviderOptions) {
    this.apiKey = options.apiKey;
    this.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    this.maxRetries = Math.max(0, Math.min(5, options.maxRetries ?? DEFAULT_MAX_RETRIES));
    this.baseDelayMs = Math.max(10, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    this.redactor = options.redactor ?? new SecretRedactor([options.apiKey]);
    if (options.apiKey) {
      this.redactor.addSecret(options.apiKey);
    }
    this.client = options.client ?? new GoogleGenAI({ apiKey: options.apiKey });
  }

  public async generateTurn(input: LlmTurnInput): Promise<LlmTurnOutput> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (input.signal?.aborted) {
        throw new ProviderError("Gemini request aborted by caller.", {
          retryable: false,
        });
      }

      try {
        const response = await this.client.models.generateContent({
          model: input.model,
          contents: input.contents as ContentListUnion,
          config: {
            systemInstruction: input.systemInstruction,
            tools: [{ functionDeclarations: AGENT_TOOLS as FunctionDeclaration[] }],
            temperature: this.temperature,
            abortSignal: input.signal,
          },
        });
        return this.parseResponse(input.model, response);
      } catch (error) {
        lastError = error;

        if (isAbortError(error, input.signal)) {
          throw new ProviderError("Gemini request aborted.", {
            retryable: false,
            cause: error,
          });
        }

        const retryable = isRetryableError(error);
        if (!retryable || attempt >= this.maxRetries) {
          throw this.toSafeProviderError(error, retryable);
        }

        const delayMs = computeBackoffMs(attempt, this.baseDelayMs);
        try {
          await sleepWithAbort(delayMs, input.signal);
        } catch (abortErr) {
          throw new ProviderError("Gemini request aborted during retry backoff.", {
            retryable: false,
            cause: abortErr,
          });
        }
      }
    }

    throw this.toSafeProviderError(lastError, false);
  }

  private parseResponse(model: string, response: GenerateContentResponse): LlmTurnOutput {
    const candidate = response.candidates?.[0];
    const content = candidate?.content;
    const parts: readonly Part[] = Array.isArray(content?.parts) ? content.parts : [];

    const textSegments: string[] = [];
    const toolCalls: ToolCall[] = [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) {
        continue;
      }
      if (typeof part.text === "string" && !part.thought) {
        const trimmed = part.text.trim();
        if (trimmed.length > 0) {
          textSegments.push(trimmed);
        }
      }
      if (part.functionCall && typeof part.functionCall.name === "string") {
        toolCalls.push({
          id:
            typeof part.functionCall.id === "string" && part.functionCall.id.length > 0
              ? part.functionCall.id
              : `call_${i}_${part.functionCall.name}`,
          name: part.functionCall.name,
          args: isPlainRecord(part.functionCall.args) ? part.functionCall.args : {},
        });
      }
    }

    if (toolCalls.length === 0 && Array.isArray(response.functionCalls)) {
      for (let i = 0; i < response.functionCalls.length; i++) {
        const fc = response.functionCalls[i];
        if (!fc || typeof fc.name !== "string") {
          continue;
        }
        toolCalls.push({
          id: typeof fc.id === "string" && fc.id.length > 0 ? fc.id : `call_${i}_${fc.name}`,
          name: fc.name,
          args: isPlainRecord(fc.args) ? fc.args : {},
        });
      }
    }

    const meta = response.usageMetadata;
    const promptTokens =
      sanitizeCount(meta?.promptTokenCount) + sanitizeCount(meta?.toolUsePromptTokenCount);
    const candidateTokens = sanitizeCount(meta?.candidatesTokenCount);
    const thoughtTokens = sanitizeCount(meta?.thoughtsTokenCount);
    const reportedTotal = sanitizeCount(meta?.totalTokenCount);
    const totalTokens =
      reportedTotal > 0 ? reportedTotal : promptTokens + candidateTokens + thoughtTokens;

    const usage = {
      promptTokens,
      candidateTokens,
      thoughtTokens,
      totalTokens,
      estimatedCostUsd: estimateCostUsd(model, {
        promptTokens,
        candidateTokens,
        thoughtTokens,
      }),
    };

    // Preserve candidate.content verbatim so Gemini thoughtSignature parts survive across turns.
    const rawAssistantMessage = content ?? { role: "model", parts: [] };
    const reasoning = textSegments.length > 0 ? textSegments.join("\n\n") : undefined;

    return {
      reasoning,
      toolCalls,
      rawAssistantMessage,
      usage,
    };
  }

  private toSafeProviderError(error: unknown, retryable: boolean): ProviderError {
    const statusCode = extractStatusCode(error);
    const rawMessage = error instanceof Error ? error.message : String(error);
    const withoutKey =
      this.apiKey.length > 0 ? rawMessage.split(this.apiKey).join("[REDACTED]") : rawMessage;
    const safeMessage = this.redactor.redact(withoutKey);
    const prefix =
      statusCode !== undefined ? `Gemini API error (${statusCode}): ` : "Gemini API error: ";

    return new ProviderError(`${prefix}${safeMessage}`, {
      statusCode,
      retryable,
    });
  }
}
