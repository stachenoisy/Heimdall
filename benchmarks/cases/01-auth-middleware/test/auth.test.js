import assert from "node:assert/strict";
import test from "node:test";
import { authenticateRequest, extractBearerToken } from "../src/auth.js";

test("extractBearerToken handles standard Bearer header", () => {
  assert.equal(extractBearerToken("Bearer tok_live_123"), "tok_live_123");
});

test("extractBearerToken is case-insensitive on scheme per RFC 9110", () => {
  assert.equal(extractBearerToken("bearer tok_live_123"), "tok_live_123");
  assert.equal(extractBearerToken("BEARER tok_live_123"), "tok_live_123");
});

test("extractBearerToken normalizes surrounding and separator whitespace", () => {
  assert.equal(extractBearerToken("  Bearer   tok_live_123  "), "tok_live_123");
});

test("extractBearerToken rejects non-Bearer schemes and empty tokens", () => {
  assert.equal(extractBearerToken("Basic dXNlcjpwYXNz"), null);
  assert.equal(extractBearerToken("Bearer   "), null);
  assert.equal(extractBearerToken("BearerTokenWithoutSpace"), null);
  assert.equal(extractBearerToken(undefined), null);
});

test("authenticateRequest accepts lowercase authorization scheme", () => {
  const result = authenticateRequest(
    { authorization: "bearer   valid-session-key" },
    (token) => (token === "valid-session-key" ? { userId: "u_42" } : null),
  );

  assert.deepEqual(result, {
    authenticated: true,
    status: 200,
    principal: { userId: "u_42" },
  });
});
