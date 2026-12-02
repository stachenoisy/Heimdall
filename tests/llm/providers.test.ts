import { describe, expect, it, vi } from "vitest";
import { ConfigError, ProviderError } from "../../src/errors.js";
import { createProvider, listProviders, registerProvider } from "../../src/llm/factory.js";
import type { GenAiModelsClient } from "../../src/llm/gemini-provider.js";
import { OllamaProvider } from "../../src/llm/ollama-provider.js";
import type { LlmProvider } from "../../src/llm/provider.js";
import { VertexProvider } from "../../src/llm/vertex-provider.js";
import { createSecurityPolicy } from "../../src/security/policy.js";
import { SecretRedactor } from "../../src/security/redactor.js";
import type { HeimdallConfig } from "../../src/types.js";

function makeConfig(overrides: Partial<HeimdallConfig> = {}): HeimdallConfig {
  return {
    targetDir: process.cwd(),
    testCommand: "npm test",
    provider: "gemini",
    model: "gemini-3.8-flash",
    apiKey: "AIzaFakeGeminiTestKey12345678901234567890",
    maxIterations: 8,
    maxTokenBudget: 250_000,
    commandTimeoutMs: 60_000,
    sandbox: "local",
    dockerImage: "node:22-alpine",
    dryRun: false,
    passEnv: [],
    outputFormat: "pretty",
    quiet: true,
    verbose: false,
    policy: createSecurityPolicy(),
    ...overrides,
  };
}

describe("VertexProvider", () => {
  it("rejects empty, malformed, or injection-prone project IDs and locations", () => {
    expect(() => new VertexProvider({ project: "   " })).toThrow(ConfigError);
    expect(() => new VertexProvider({ project: "my-proj/../../evil" })).toThrow(ConfigError);
    expect(
      () => new VertexProvider({ project: "my-gcp-project", location: "attacker.example#" }),
    ).toThrow(ConfigError);
    expect(
      () => new VertexProvider({ project: "my-gcp-project", location: "us-central1/evil" }),
    ).toThrow(ConfigError);
  });

  it("delegates turns, preserves thought signatures, retries 429, and tracks usage", async () => {
    let attempts = 0;
    const fakeClient: { models: GenAiModelsClient } = {
      models: {
        generateContent: vi.fn(async () => {
          attempts += 1;
          if (attempts === 1) {
            const err = new Error("quota exceeded") as Error & { status?: number };
            err.status = 429;
            throw err;
          }
          return {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    { thought: true, text: "internal", thoughtSignature: "vertex-sig-1" },
                    { text: "Reading src/math.ts" },
                    {
                      functionCall: { id: "v-1", name: "read_file", args: { path: "src/math.ts" } },
                    },
                  ],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 25,
              thoughtsTokenCount: 15,
              totalTokenCount: 140,
            },
          } as never;
        }),
      },
    };

    const provider = new VertexProvider({
      project: "my-gcp-project",
      location: "europe-west4",
      baseDelayMs: 10,
      maxRetries: 2,
      client: fakeClient,
    });

    expect(provider.name).toBe("google-vertex");

    const turn = await provider.generateTurn({
      model: "gemini-3.8-flash",
      systemInstruction: "Fix tests.",
      contents: [{ role: "user", parts: [{ text: "Test failed" }] }],
    });

    expect(attempts).toBe(2);
    expect(turn.reasoning).toBe("Reading src/math.ts");
    expect(turn.toolCalls).toEqual([
      { id: "v-1", name: "read_file", args: { path: "src/math.ts" } },
    ]);
    expect(turn.usage.totalTokens).toBe(140);
    expect(turn.usage.estimatedCostUsd).toBeGreaterThan(0);
    expect(turn.rawAssistantMessage).toEqual({
      role: "model",
      parts: [
        { thought: true, text: "internal", thoughtSignature: "vertex-sig-1" },
        { text: "Reading src/math.ts" },
        { functionCall: { id: "v-1", name: "read_file", args: { path: "src/math.ts" } } },
      ],
    });
  });

  it("constructs default GoogleGenAI client when no custom client is passed", () => {
    const provider = new VertexProvider({ project: "prod-vertex-proj" });
    expect(provider.name).toBe("google-vertex");
  });
});

describe("OllamaProvider", () => {
  it("validates baseUrl protocol and rejects embedded credentials", () => {
    expect(() => new OllamaProvider({ baseUrl: "ftp://127.0.0.1:11434" })).toThrow(ConfigError);
    expect(() => new OllamaProvider({ baseUrl: "not-a-url" })).toThrow(ConfigError);
    expect(() => new OllamaProvider({ baseUrl: "http://user:pass@127.0.0.1:11434" })).toThrow(
      ConfigError,
    );
    expect(() => new OllamaProvider({ baseUrl: "https://ollama.internal:11434/" })).not.toThrow();
  });

  it("maps conversation messages and tools to /api/chat and preserves tool_calls", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          message: {
            role: "assistant",
            content: "Applying fix now.",
            tool_calls: [
              {
                id: "call_edit_1",
                function: {
                  name: "edit_file",
                  arguments: { path: "a.ts", search: "a", replace: "b" },
                },
              },
            ],
          },
          prompt_eval_count: 80,
          eval_count: 20,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const provider = new OllamaProvider({
      baseUrl: "http://127.0.0.1:11434/",
      temperature: 0.1,
      fetchImpl: fetchMock,
    });

    expect(provider.name).toBe("ollama");

    const turn = await provider.generateTurn({
      model: "qwen2.5-coder:14b",
      systemInstruction: "Be minimal.",
      contents: [
        { role: "user", parts: [{ text: "Fix failing test" }] },
        {
          role: "assistant",
          content: "Reading file",
          tool_calls: [{ id: "c1", function: { name: "read_file", arguments: { path: "a.ts" } } }],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "c1",
                name: "read_file",
                response: { output: "1: export const x = 1;" },
              },
            },
            {
              functionResponse: {
                id: "c2",
                name: "edit_file",
                response: { error: "search mismatch" },
              },
            },
          ],
        },
      ],
    });

    expect(capturedUrl).toBe("http://127.0.0.1:11434/api/chat");
    expect(capturedBody.stream).toBe(false);
    expect(capturedBody.model).toBe("qwen2.5-coder:14b");
    expect(capturedBody.options).toEqual({ temperature: 0.1 });

    const tools = capturedBody.tools as Array<{
      type: string;
      function: { name: string; parameters: { type: string } };
    }>;
    expect(tools).toHaveLength(6);
    expect(tools[0]?.type).toBe("function");
    expect(tools[0]?.function.parameters.type).toBe("object");

    const messages = capturedBody.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toEqual({ role: "system", content: "Be minimal." });
    expect(messages[1]).toEqual({ role: "user", content: "Fix failing test" });
    expect(messages[2]).toEqual({
      role: "assistant",
      content: "Reading file",
      tool_calls: [{ id: "c1", function: { name: "read_file", arguments: { path: "a.ts" } } }],
    });
    expect(messages[3]).toEqual({
      role: "tool",
      content: JSON.stringify({ output: "1: export const x = 1;" }),
    });
    expect(messages[4]).toEqual({
      role: "tool",
      content: JSON.stringify({ error: "search mismatch" }),
    });

    expect(turn.reasoning).toBe("Applying fix now.");
    expect(turn.toolCalls).toEqual([
      { id: "call_edit_1", name: "edit_file", args: { path: "a.ts", search: "a", replace: "b" } },
    ]);
    expect(turn.usage).toEqual({
      promptTokens: 80,
      candidateTokens: 20,
      thoughtTokens: 0,
      totalTokens: 100,
      estimatedCostUsd: 0,
    });
    expect(turn.rawAssistantMessage).toEqual({
      role: "assistant",
      content: "Applying fix now.",
      tool_calls: [
        {
          id: "call_edit_1",
          function: {
            name: "edit_file",
            arguments: { path: "a.ts", search: "a", replace: "b" },
          },
        },
      ],
    });
  });

  it("retries on 5xx/network errors and does not retry on 400 while redacting secrets", async () => {
    let calls = 0;
    const redactor = new SecretRedactor(["super-secret-token-value"]);
    const retryFetch = vi.fn<typeof fetch>(async () => {
      calls += 1;
      if (calls === 1) {
        const netErr = new Error("connect ECONNREFUSED") as Error & { code?: string };
        netErr.code = "ECONNREFUSED";
        throw netErr;
      }
      if (calls === 2) {
        return new Response("upstream 503", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          message: { role: "assistant", content: "ok" },
          prompt_eval_count: 5,
          eval_count: 2,
        }),
        { status: 200 },
      );
    });

    const provider = new OllamaProvider({
      baseDelayMs: 10,
      maxRetries: 3,
      redactor,
      fetchImpl: retryFetch,
    });

    const okTurn = await provider.generateTurn({
      model: "qwen2.5-coder:14b",
      systemInstruction: "sys",
      contents: [],
    });
    expect(calls).toBe(3);
    expect(okTurn.usage.totalTokens).toBe(7);

    const badFetch = vi.fn<typeof fetch>(
      async () => new Response("bad payload super-secret-token-value", { status: 400 }),
    );
    const badProvider = new OllamaProvider({
      baseDelayMs: 10,
      maxRetries: 3,
      redactor,
      fetchImpl: badFetch,
    });

    await expect(
      badProvider.generateTurn({
        model: "qwen2.5-coder:14b",
        systemInstruction: "sys",
        contents: [],
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      statusCode: 400,
      retryable: false,
    });
    expect(badFetch).toHaveBeenCalledTimes(1);

    try {
      await badProvider.generateTurn({
        model: "qwen2.5-coder:14b",
        systemInstruction: "sys",
        contents: [],
      });
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as Error).message).not.toContain("super-secret-token-value");
      expect((err as Error).message).toContain("[REDACTED:SECRET]");
    }
  });

  it("enforces 4 MiB max response body size", async () => {
    const oversizedChunk = new Uint8Array(4 * 1024 * 1024 + 1024);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversizedChunk);
        controller.close();
      },
    });

    const fetchMock = vi.fn<typeof fetch>(async () => new Response(stream, { status: 200 }));
    const provider = new OllamaProvider({ fetchImpl: fetchMock, maxRetries: 0 });

    await expect(
      provider.generateTurn({ model: "qwen2.5-coder:14b", systemInstruction: "sys", contents: [] }),
    ).rejects.toThrow(/maximum allowed size/i);
  });

  it("propagates AbortSignal before and during requests", async () => {
    const controller = new AbortController();
    controller.abort();

    const fetchMock = vi.fn<typeof fetch>();
    const provider = new OllamaProvider({ fetchImpl: fetchMock });

    await expect(
      provider.generateTurn({
        model: "qwen2.5-coder:14b",
        systemInstruction: "sys",
        contents: [],
        signal: controller.signal,
      }),
    ).rejects.toThrow(/aborted/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Provider Factory", () => {
  it("lists built-in providers and creates gemini, vertex, and ollama providers", () => {
    const registered = listProviders();
    expect(registered).toContain("gemini");
    expect(registered).toContain("vertex");
    expect(registered).toContain("ollama");

    const redactor = new SecretRedactor();

    const gemini = createProvider(makeConfig({ provider: "gemini" }), redactor);
    expect(gemini.name).toBe("google-gemini");

    const vertex = createProvider(
      makeConfig({ provider: "vertex", vertexProject: "proj-123", vertexLocation: "us-central1" }),
      redactor,
    );
    expect(vertex.name).toBe("google-vertex");

    const ollama = createProvider(
      makeConfig({ provider: "ollama", ollamaBaseUrl: "http://127.0.0.1:11434" }),
      redactor,
    );
    expect(ollama.name).toBe("ollama");
  });

  it("throws ConfigError on unknown provider or missing provider credentials", () => {
    const redactor = new SecretRedactor();

    expect(() => createProvider(makeConfig({ provider: "unknown" as never }), redactor)).toThrow(
      ConfigError,
    );
    expect(() => createProvider(makeConfig({ provider: "gemini", apiKey: "" }), redactor)).toThrow(
      ConfigError,
    );
    expect(() =>
      createProvider(makeConfig({ provider: "vertex", vertexProject: undefined }), redactor),
    ).toThrow(ConfigError);
  });

  it("supports registerProvider for custom factories and rejects empty names", () => {
    expect(() => registerProvider("   ", vi.fn())).toThrow(ConfigError);

    const mockProvider: LlmProvider = {
      name: "custom-mock",
      generateTurn: vi.fn(),
    };
    registerProvider("Custom-Mock", () => mockProvider);

    expect(listProviders()).toContain("custom-mock");
    const created = createProvider(
      makeConfig({ provider: "custom-mock" as never }),
      new SecretRedactor(),
    );
    expect(created).toBe(mockProvider);
  });
});
