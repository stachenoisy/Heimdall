import { BudgetExceededError, ConfigError, ProviderError } from "../errors.js";
import type { TokenUsage } from "../types.js";

function assertValidTokenField(value: number, fieldName: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new ProviderError(`Invalid token usage field "${fieldName}": ${String(value)}`, {
      retryable: false,
    });
  }
  return value;
}

export class BudgetTracker {
  public readonly maxTokenBudget: number;
  private promptTokens = 0;
  private candidateTokens = 0;
  private thoughtTokens = 0;
  private totalTokens = 0;
  private estimatedCostUsd = 0;

  constructor(maxTokenBudget: number) {
    if (!Number.isInteger(maxTokenBudget) || maxTokenBudget <= 0) {
      throw new ConfigError(
        `maxTokenBudget must be a positive integer, received ${String(maxTokenBudget)}.`,
      );
    }
    this.maxTokenBudget = maxTokenBudget;
  }

  public assertCanStartTurn(): void {
    if (this.totalTokens >= this.maxTokenBudget) {
      throw new BudgetExceededError(this.totalTokens, this.maxTokenBudget);
    }
  }

  public record(usage: TokenUsage): void {
    const prompt = assertValidTokenField(usage.promptTokens, "promptTokens");
    const candidate = assertValidTokenField(usage.candidateTokens, "candidateTokens");
    const thought = assertValidTokenField(usage.thoughtTokens, "thoughtTokens");
    const total = assertValidTokenField(usage.totalTokens, "totalTokens");
    const cost = assertValidTokenField(usage.estimatedCostUsd, "estimatedCostUsd");

    const effectiveTotal = total > 0 ? total : prompt + candidate + thought;

    this.promptTokens += prompt;
    this.candidateTokens += candidate;
    this.thoughtTokens += thought;
    this.totalTokens += effectiveTotal;
    this.estimatedCostUsd = Math.round((this.estimatedCostUsd + cost) * 1_000_000) / 1_000_000;

    if (this.totalTokens > this.maxTokenBudget) {
      throw new BudgetExceededError(this.totalTokens, this.maxTokenBudget);
    }
  }

  public getRemainingTokens(): number {
    return Math.max(0, this.maxTokenBudget - this.totalTokens);
  }

  public getTotals(): TokenUsage {
    return {
      promptTokens: this.promptTokens,
      candidateTokens: this.candidateTokens,
      thoughtTokens: this.thoughtTokens,
      totalTokens: this.totalTokens,
      estimatedCostUsd: this.estimatedCostUsd,
    };
  }
}
