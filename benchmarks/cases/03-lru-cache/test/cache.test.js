import assert from "node:assert/strict";
import test from "node:test";
import { LRUCache } from "../src/cache.js";

test("get refreshes recency order and protects entry from eviction", () => {
  const cache = new LRUCache(2);
  cache.put("a", 1);
  cache.put("b", 2);

  assert.equal(cache.get("a"), 1);
  cache.put("c", 3);

  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("c"), 3);
  assert.equal(cache.size, 2);
});

test("put on existing key refreshes recency order", () => {
  const cache = new LRUCache(2);
  cache.put("a", 1);
  cache.put("b", 2);
  cache.put("a", 10);
  cache.put("c", 3);

  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), 10);
  assert.equal(cache.get("c"), 3);
});

test("capacity=1 cache evicts previous item immediately on new key", () => {
  const cache = new LRUCache(1);
  cache.put("first", 100);
  assert.equal(cache.size, 1);

  cache.put("second", 200);
  assert.equal(cache.size, 1);
  assert.equal(cache.get("first"), undefined);
  assert.equal(cache.get("second"), 200);
});
