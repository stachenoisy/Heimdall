import assert from "node:assert/strict";
import test from "node:test";
import { SlidingWindowLimiter } from "../src/limiter.js";

test("allows up to maxRequests and rejects the next request in window", () => {
  const limiter = new SlidingWindowLimiter({ maxRequests: 2, windowMs: 1000 });

  const first = limiter.consume("client-a", 100);
  const second = limiter.consume("client-a", 200);
  const third = limiter.consume("client-a", 300);

  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 1);

  assert.equal(second.allowed, true);
  assert.equal(second.remaining, 0);

  assert.equal(third.allowed, false);
  assert.equal(third.remaining, 0);
  assert.equal(third.retryAfterMs, 800);
});

test("evicts timestamps once exactly windowMs has elapsed", () => {
  const limiter = new SlidingWindowLimiter({ maxRequests: 1, windowMs: 1000 });

  assert.equal(limiter.consume("client-b", 1000).allowed, true);
  assert.equal(limiter.consume("client-b", 1999).allowed, false);

  // At t = 2000 (1000 + windowMs), the t = 1000 event has expired.
  const atBoundary = limiter.consume("client-b", 2000);
  assert.equal(atBoundary.allowed, true);
  assert.equal(atBoundary.remaining, 0);
});

test("prune removes stale client keys", () => {
  const limiter = new SlidingWindowLimiter({ maxRequests: 2, windowMs: 500 });

  limiter.consume("stale-client", 100);
  limiter.consume("fresh-client", 450);

  const removed = limiter.prune(600);
  assert.equal(removed, 1);
  assert.equal(limiter.buckets.has("stale-client"), false);
  assert.equal(limiter.buckets.has("fresh-client"), true);
});
