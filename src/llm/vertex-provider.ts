import { GoogleGenAI } from "@google/genai";
import { ConfigError } from "../errors.js";
import type { SecretRedactor } from "../security/redactor.js";
import { GeminiProvider, type GenAiModelsClient } from "./gemini-provider.js";
import type { LlmProvider, LlmTurnInput, LlmTurnOutput } from "./provider.js";

const DEFAULT_VERTEX_LOCATION = "us-central1";
export const VERTEX_PROJECT_REGEX = /^(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const VERTEX_LOCATION_REGEX = /^(?:global|us|eu|[a-z]+-[a-z0-9]+(?:-[a-z0-9]+)*)$/;

export function validateVertexProject(raw: string): string {
  const project = raw.trim();
  if (!VERTEX_PROJECT_REGEX.test(project) || project.includes("..")) {
    throw new ConfigError(
      `Invalid Vertex AI project ID "${raw}". Expected a valid GCP project identifier.`,
    );
  }
  return project;
}

export function validateVertexLocation(raw: string | undefined): string {
  const location = raw?.trim() || DEFAULT_VERTEX_LOCATION;
  if (!VERTEX_LOCATION_REGEX.test(location)) {
    throw new ConfigError(
      `Invalid Vertex AI location "${raw}". Expected a GCP region (e.g., "us-central1") or "global".`,
    );
  }
  return location;
}

export interface VertexProviderOptions {
  readonly project: string;
  readonly location?: string;
  readonly temperature?: number;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly redactor?: SecretRedactor;
  readonly client?: { readonly models: GenAiModelsClient };
}

/**
 * Google Cloud Vertex AI provider backed by `@google/genai` in `vertexai: true`
 * mode. Delegates turn execution to `GeminiProvider` so retry/backoff,
 * `thoughtSignature` preservation, and token accounting share one path.
 */
export class VertexProvider implements LlmProvider {
  public readonly name = "google-vertex";
  private readonly delegate: GeminiProvider;

  constructor(options: VertexProviderOptions) {
    const project = validateVertexProject(options.project);
    const location = validateVertexLocation(options.location);
    const client =
      options.client ??
      new GoogleGenAI({
        vertexai: true,
        project,
        location,
      });

    this.delegate = new GeminiProvider({
      apiKey: "",
      temperature: options.temperature,
      maxRetries: options.maxRetries,
      baseDelayMs: options.baseDelayMs,
      redactor: options.redactor,
      client,
    });
  }

  public async generateTurn(input: LlmTurnInput): Promise<LlmTurnOutput> {
    return this.delegate.generateTurn(input);
  }
}
