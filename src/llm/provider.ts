import type { TokenUsage, ToolCall } from "../types.js";

export interface LlmTurnInput {
  readonly model: string;
  readonly systemInstruction: string;
  readonly contents: readonly unknown[];
  readonly signal?: AbortSignal;
}

export interface LlmTurnOutput {
  readonly reasoning?: string;
  readonly toolCalls: readonly ToolCall[];
  readonly rawAssistantMessage: unknown;
  readonly usage: TokenUsage;
}

export interface LlmProvider {
  readonly name: string;
  generateTurn(input: LlmTurnInput): Promise<LlmTurnOutput>;
}
