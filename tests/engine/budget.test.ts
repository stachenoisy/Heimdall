import { describe, expect, it } from "vitest";
import { BudgetTracker } from "../../src/engine/budget.js";
import { compactConversationHistory, truncateOutput } from "../../src/engine/context.js";
import { BudgetExceededError, ConfigError, ProviderError } from "../../src/errors.js";

describe("BudgetTracker", () => {
  it("accumulates usage and enforces maxTokenBudget", () => {
    const tracker = new BudgetTracker(1000);
    tracker.assertCanStartTurn();
    tracker.record({
      promptTokens: 300,
      candidateTokens: 150,
      thoughtTokens: 50,
      totalTokens: 500,
      estimatedCostUsd: 0.001,
    });

    expect(tracker.getRemainingTokens()).toBe(500);
    expect(tracker.getTotals()).toEqual({
      promptTokens: 300,
      candidateTokens: 150,
      thoughtTokens: 50,
      totalTokens: 500,
      estimatedCostUsd: 0.001,
    });

    expect(() =>
      tracker.record({
        promptTokens: 400,
        candidateTokens: 200,
        thoughtTokens: 0,
        totalTokens: 600,
        estimatedCostUsd: 0.002,
      }),
    ).toThrow(BudgetExceededError);
  });

  it("blocks starting a turn once budget is exhausted", () => {
    const tracker = new BudgetTracker(500);
    tracker.record({
      promptTokens: 400,
      candidateTokens: 100,
      thoughtTokens: 0,
      totalTokens: 500,
      estimatedCostUsd: 0.001,
    });

    expect(() => tracker.assertCanStartTurn()).toThrow(BudgetExceededError);
  });

  it("rejects negative, NaN, and Infinity usage fields", () => {
    const tracker = new BudgetTracker(1000);

    expect(() =>
      tracker.record({
        promptTokens: Number.NaN,
        candidateTokens: 10,
        thoughtTokens: 0,
        totalTokens: 10,
        estimatedCostUsd: 0,
      }),
    ).toThrow(ProviderError);

    expect(() =>
      tracker.record({
        promptTokens: 10,
        candidateTokens: -1,
        thoughtTokens: 0,
        totalTokens: 9,
        estimatedCostUsd: 0,
      }),
    ).toThrow(ProviderError);

    expect(() => new BudgetTracker(0)).toThrow(ConfigError);
    expect(() => new BudgetTracker(Number.NaN)).toThrow(ConfigError);
  });
});

describe("context management", () => {
  it("truncateOutput preserves head and tail within maxChars", () => {
    const text = `HEAD_${"x".repeat(500)}_TAIL`;
    const truncated = truncateOutput(text, 140);
    expect(truncated.length).toBeLessThanOrEqual(140);
    expect(truncated.startsWith("HEAD_")).toBe(true);
    expect(truncated.endsWith("_TAIL")).toBe(true);
    expect(truncated).toContain("[truncated ");
  });

  it("compacts oversized older function responses while preserving initial failure and thought signatures", () => {
    const hugeOutput = "A".repeat(4000);
    const messages = [
      { role: "user", parts: [{ text: "INITIAL_FAILURE_DETAILS" }] },
      {
        role: "model",
        parts: [
          { thought: true, thoughtSignature: "sig-old" },
          { functionCall: { id: "c1", name: "read_file", args: { path: "a.ts" } } },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "c1",
              name: "read_file",
              response: { output: hugeOutput },
            },
          },
        ],
      },
      {
        role: "model",
        parts: [
          { thought: true, thoughtSignature: "sig-recent" },
          { functionCall: { id: "c2", name: "read_file", args: { path: "b.ts" } } },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "c2",
              name: "read_file",
              response: { output: hugeOutput },
            },
          },
        ],
      },
    ];

    const compacted = compactConversationHistory(messages, {
      keepRecentMessages: 2,
      maxOlderToolResultChars: 300,
    });

    // Index 0 preserved verbatim
    expect(compacted[0]).toEqual(messages[0]);
    // Older model turn + thoughtSignature preserved verbatim
    expect(compacted[1]).toEqual(messages[1]);
    // Older tool response compacted
    const olderResp = compacted[2]?.parts?.[0]?.functionResponse?.response?.output as string;
    expect(olderResp.length).toBeLessThanOrEqual(300);
    expect(olderResp).toContain("[truncated ");
    // Recent tool response preserved verbatim
    const recentResp = compacted[4]?.parts?.[0]?.functionResponse?.response?.output as string;
    expect(recentResp.length).toBe(4000);
    // Original input not mutated
    expect(messages[2]?.parts?.[0]?.functionResponse?.response?.output).toBe(hugeOutput);
  });
});
