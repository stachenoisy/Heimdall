import assert from "node:assert/strict";
import test from "node:test";
import { retryWithBackoff } from "../src/retry.js";

test("retries transient errors until succeeding", async () => {
  let calls = 0;
  const result = await retryWithBackoff(
    async () => {
      calls += 1;
      if (calls < 3) {
        throw new Error(`transient-${calls}`);
      }
      return "ok";
    },
    { maxAttempts: 4, baseDelayMs: 5 },
  );

  assert.equal(result, "ok");
  assert.equal(calls, 3);
});

test("stops immediately when shouldRetry returns false", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      retryWithBackoff(
        async () => {
          calls += 1;
          throw new Error("fatal-auth-error");
        },
        {
          maxAttempts: 4,
          baseDelayMs: 5,
          shouldRetry: (err) => !err.message.includes("fatal"),
        },
      ),
    /fatal-auth-error/,
  );

  assert.equal(calls, 1);
});

test("aborts before first attempt if signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();

  let calls = 0;
  await assert.rejects(
    () =>
      retryWithBackoff(
        async () => {
          calls += 1;
          return "never";
        },
        { signal: controller.signal },
      ),
    (err) => err instanceof Error && err.name === "AbortError",
  );

  assert.equal(calls, 0);
});

test("cancels between attempts when signal aborts during backoff", async () => {
  const controller = new AbortController();
  let calls = 0;

  await assert.rejects(
    () =>
      retryWithBackoff(
        async () => {
          calls += 1;
          setTimeout(() => controller.abort(), 5);
          throw new Error("retryable");
        },
        { maxAttempts: 5, baseDelayMs: 50, signal: controller.signal },
      ),
    (err) => err instanceof Error && err.name === "AbortError",
  );

  assert.equal(calls, 1);
});
