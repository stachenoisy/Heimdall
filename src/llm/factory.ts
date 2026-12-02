import { ConfigError } from "../errors.js";
import type { SecretRedactor } from "../security/redactor.js";
import type { HeimdallConfig } from "../types.js";
import { GeminiProvider } from "./gemini-provider.js";
import { OllamaProvider } from "./ollama-provider.js";
import type { LlmProvider } from "./provider.js";
import { VertexProvider } from "./vertex-provider.js";

export type ProviderFactory = (config: HeimdallConfig, redactor: SecretRedactor) => LlmProvider;

const providerRegistry = new Map<string, ProviderFactory>([
  [
    "gemini",
    (config, redactor) => {
      if (!config.apiKey || config.apiKey.trim().length === 0) {
        throw new ConfigError("Gemini API key is required when provider is 'gemini'.");
      }
      return new GeminiProvider({
        apiKey: config.apiKey,
        redactor,
      });
    },
  ],
  [
    "vertex",
    (config, redactor) => {
      if (!config.vertexProject || config.vertexProject.trim().length === 0) {
        throw new ConfigError(
          "Vertex AI project ID (--vertex-project / GOOGLE_CLOUD_PROJECT) is required when provider is 'vertex'.",
        );
      }
      return new VertexProvider({
        project: config.vertexProject,
        location: config.vertexLocation,
        redactor,
      });
    },
  ],
  [
    "ollama",
    (config, redactor) =>
      new OllamaProvider({
        baseUrl: config.ollamaBaseUrl,
        redactor,
      }),
  ],
]);

/**
 * Registers a custom or override LLM provider factory by normalized name.
 */
export function registerProvider(name: string, factory: ProviderFactory): void {
  const normalized = name.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new ConfigError("Provider name must be a non-empty string.");
  }
  providerRegistry.set(normalized, factory);
}

/**
 * Lists all registered provider names in registration order.
 */
export function listProviders(): string[] {
  return [...providerRegistry.keys()];
}

/**
 * Instantiates the configured LLM provider from the plugin registry.
 */
export function createProvider(config: HeimdallConfig, redactor: SecretRedactor): LlmProvider {
  const providerName = (config.provider ?? "gemini").trim().toLowerCase();
  const factory = providerRegistry.get(providerName);
  if (!factory) {
    throw new ConfigError(
      `Unknown LLM provider "${providerName}". Registered providers: ${listProviders().join(", ")}.`,
    );
  }
  return factory(config, redactor);
}
