import { describe, expect, it } from "vitest";
import { redactSecrets, SecretRedactor } from "../../src/security/redactor.js";

describe("SecretRedactor", () => {
  it("redacts cloud and provider API keys", () => {
    const googleKey = `AIza${"A".repeat(35)}`;
    const openaiKey = `sk-${"b1".repeat(12)}`;
    const githubPat = `ghp_${"c9".repeat(12)}`;
    const githubOauth = `gho_${"d8".repeat(12)}`;
    const slackToken = `xoxb-1234567890-abcdef12345`;
    const awsKey = `AKIA${"Z1".repeat(8)}`;

    const input = [
      `google=${googleKey}`,
      `openai=${openaiKey}`,
      `gh=${githubPat} ${githubOauth}`,
      `slack=${slackToken}`,
      `aws=${awsKey}`,
    ].join("\n");

    const redacted = redactSecrets(input);
    expect(redacted).not.toContain(googleKey);
    expect(redacted).not.toContain(openaiKey);
    expect(redacted).not.toContain(githubPat);
    expect(redacted).not.toContain(githubOauth);
    expect(redacted).not.toContain(slackToken);
    expect(redacted).not.toContain(awsKey);
  });

  it("redacts PEM private key blocks including unclosed headers", () => {
    const pem = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA1234567890abcdef",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");

    const output = redactSecrets(pem);
    expect(output).toBe("before\n[REDACTED:PRIVATE_KEY]\nafter");

    const unclosed = "header\n-----BEGIN PRIVATE KEY-----\nsecret-body-data";
    expect(redactSecrets(unclosed)).toBe("header\n[REDACTED:PRIVATE_KEY]");
  });

  it("redacts real Bearer/Basic tokens and JWTs while preserving short harmless fixtures", () => {
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig";
    const longBearer = `Bearer ${"x".repeat(24)}`;
    const basic = "Basic dXNlcjpwYXNzd29yZDEyMw==";
    const harmless = "Authorization: Bearer abc-123";

    const output = redactSecrets(
      `${harmless}\nAuthorization: Bearer ${jwt}\n${longBearer}\n${basic}`,
    );

    expect(output).toContain("Bearer abc-123");
    expect(output).not.toContain(jwt);
    expect(output).not.toContain("x".repeat(24));
    expect(output).not.toContain("dXNlcjpwYXNzd29yZDEyMw==");
  });

  it("redacts URLs with embedded user:pass credentials and key-value secrets", () => {
    const url = "https://deploy_user:s3cr3tPass!@registry.example.com/pkg";
    const kv = [
      'api_key="my-super-secret-value"',
      "password: super_secret_password",
      '{"token": "tok_abcdefghij"}',
    ].join("\n");

    const output = redactSecrets(`${url}\n${kv}`);
    expect(output).not.toContain("deploy_user");
    expect(output).not.toContain("s3cr3tPass!");
    expect(output).toContain(
      "https://[REDACTED:USER]:[REDACTED:PASSWORD]@registry.example.com/pkg",
    );
    expect(output).not.toContain("my-super-secret-value");
    expect(output).not.toContain("super_secret_password");
    expect(output).not.toContain("tok_abcdefghij");

    // Redacting twice must remain idempotent.
    expect(redactSecrets(output)).toBe(output);
  });

  it("supports constructor and dynamic extraSecrets with regex metacharacters", () => {
    const redactor = new SecretRedactor(["short", "short-extended-secret"]);
    redactor.addSecret("a+b*c?d[1]");

    const result = redactor.redact("vals: short-extended-secret, short, literal a+b*c?d[1]");
    expect(result).toBe("vals: [REDACTED:SECRET], [REDACTED:SECRET], literal [REDACTED:SECRET]");
  });

  it("handles adversarial long strings in linear time without ReDoS", () => {
    const repeatedBegin = "-----BEGIN PRIVATE KEY-----".repeat(2000);
    const repeatedUrl = `https://${"a:b:".repeat(5000)}no-at-sign`;
    const repeatedKv = `token=${" ".repeat(10_000)}short`;

    const start = performance.now();
    const out1 = redactSecrets(repeatedBegin);
    const out2 = redactSecrets(repeatedUrl);
    const out3 = redactSecrets(repeatedKv);
    const elapsedMs = performance.now() - start;

    expect(out1).toBe("[REDACTED:PRIVATE_KEY]");
    expect(out2.length).toBeGreaterThan(0);
    expect(out3.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(200);
  });
});
