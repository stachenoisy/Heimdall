import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  JSON_RPC_ERRORS,
  MAX_MCP_LINE_BYTES,
  MCP_PROTOCOL_VERSION,
} from "../../src/mcp/protocol.js";
import { HeimdallMcpServer } from "../../src/mcp/server.js";

interface RpcResponseShape {
  jsonrpc: string;
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function parseRpc(raw: string | null): RpcResponseShape {
  expect(raw).not.toBeNull();
  return JSON.parse(raw as string) as RpcResponseShape;
}

describe("HeimdallMcpServer", () => {
  let rootDir: string;
  let server: HeimdallMcpServer;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "heimdall-mcp-test-"));
    await mkdir(path.join(rootDir, "src"), { recursive: true });
    await writeFile(
      path.join(rootDir, "src", "math.mjs"),
      "export function add(a, b) {\n  return a + b;\n}\n",
      "utf8",
    );
    await writeFile(path.join(rootDir, ".env"), "SECRET_TOKEN=super-secret-value-12345\n", "utf8");
    await writeFile(
      path.join(rootDir, "src", "leak.txt"),
      "token=AIzaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n",
      "utf8",
    );

    server = await HeimdallMcpServer.create({
      targetDir: rootDir,
      testCommand: "node -e \"process.stdout.write('tests-ok\\n')\"",
    });
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("handles initialize, notifications/initialized, ping, and tools/list", async () => {
    const initResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "test-client", version: "1.0.0" },
          },
        }),
      ),
    );
    expect(initResp.id).toBe(1);
    expect(initResp.result).toMatchObject({
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "heimdall" },
    });

    const notifResp = await server.handleMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    );
    expect(notifResp).toBeNull();

    const pingResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "ping-1",
          method: "ping",
        }),
      ),
    );
    expect(pingResp.id).toBe("ping-1");
    expect(pingResp.result).toEqual({});

    const listResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        }),
      ),
    );
    const tools = (listResp.result?.tools ?? []) as Array<{ name: string }>;
    expect(tools.map((t) => t.name)).toEqual([
      "heimdall_list_files",
      "heimdall_search_files",
      "heimdall_read_file",
      "heimdall_edit_file",
      "heimdall_write_file",
      "heimdall_run_tests",
      "heimdall_diff",
      "heimdall_rollback",
    ]);
  });

  it("supports file listing, searching, reading, and secret redaction while blocking .env", async () => {
    const listResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "heimdall_list_files", arguments: {} },
        }),
      ),
    );
    const listResult = listResp.result as { content: Array<{ text: string }>; isError: boolean };
    expect(listResult.isError).toBe(false);
    expect(listResult.content[0]?.text).toContain("src/math.mjs");
    expect(listResult.content[0]?.text).not.toContain(".env");

    const searchResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "heimdall_search_files", arguments: { query: "return a + b" } },
        }),
      ),
    );
    const searchResult = searchResp.result as {
      content: Array<{ text: string }>;
      isError: boolean;
    };
    expect(searchResult.isError).toBe(false);
    expect(searchResult.content[0]?.text).toContain("src/math.mjs:2:");

    const readLeakResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { name: "heimdall_read_file", arguments: { path: "src/leak.txt" } },
        }),
      ),
    );
    const readLeakResult = readLeakResp.result as {
      content: Array<{ text: string }>;
      isError: boolean;
    };
    expect(readLeakResult.isError).toBe(false);
    expect(readLeakResult.content[0]?.text).not.toContain("AIza");
    expect(readLeakResult.content[0]?.text).toContain("[REDACTED:");

    const readEnvResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: { name: "heimdall_read_file", arguments: { path: ".env" } },
        }),
      ),
    );
    const readEnvResult = readEnvResp.result as {
      content: Array<{ text: string }>;
      isError: boolean;
    };
    expect(readEnvResult.isError).toBe(true);
    expect(readEnvResult.content[0]?.text).toContain("SECURITY_VIOLATION");
  });

  it("edits/writes files, computes unified diffs with heimdall_diff, and reverts with heimdall_rollback", async () => {
    const editResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: {
            name: "heimdall_edit_file",
            arguments: {
              path: "src/math.mjs",
              search: "return a + b;",
              replace: "return Number(a) + Number(b);",
            },
          },
        }),
      ),
    );
    expect((editResp.result as { isError: boolean }).isError).toBe(false);

    const writeResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "heimdall_write_file",
            arguments: {
              path: "src/extra.mjs",
              content: "export const extra = true;\n",
            },
          },
        }),
      ),
    );
    expect((writeResp.result as { isError: boolean }).isError).toBe(false);

    const diffResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 22,
          method: "tools/call",
          params: { name: "heimdall_diff", arguments: {} },
        }),
      ),
    );
    const diffResult = diffResp.result as { content: Array<{ text: string }>; isError: boolean };
    expect(diffResult.isError).toBe(false);
    expect(diffResult.content[0]?.text).toContain("--- a/src/math.mjs");
    expect(diffResult.content[0]?.text).toContain("+++ b/src/math.mjs");
    expect(diffResult.content[0]?.text).toContain("+  return Number(a) + Number(b);");
    expect(diffResult.content[0]?.text).toContain("src/extra.mjs (created");

    const rollbackResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 23,
          method: "tools/call",
          params: { name: "heimdall_rollback", arguments: {} },
        }),
      ),
    );
    const rollbackResult = rollbackResp.result as {
      content: Array<{ text: string }>;
      isError: boolean;
    };
    expect(rollbackResult.isError).toBe(false);
    expect(rollbackResult.content[0]?.text).toContain("src/math.mjs");
    expect(rollbackResult.content[0]?.text).toContain("src/extra.mjs");

    const restoredMath = await readFile(path.join(rootDir, "src", "math.mjs"), "utf8");
    expect(restoredMath).toBe("export function add(a, b) {\n  return a + b;\n}\n");

    await expect(readFile(path.join(rootDir, "src", "extra.mjs"), "utf8")).rejects.toThrow();

    const emptyDiffResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 24,
          method: "tools/call",
          params: { name: "heimdall_diff", arguments: {} },
        }),
      ),
    );
    expect((emptyDiffResp.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
      "No pending workspace modifications.",
    );
  });

  it("executes operator testCommand on heimdall_run_tests and rejects supplied arguments", async () => {
    const okResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 30,
          method: "tools/call",
          params: { name: "heimdall_run_tests", arguments: {} },
        }),
      ),
    );
    const okResult = okResp.result as { content: Array<{ text: string }>; isError: boolean };
    expect(okResult.isError).toBe(false);
    expect(okResult.content[0]?.text).toContain("Exit code: 0");
    expect(okResult.content[0]?.text).toContain("tests-ok");

    const rejectedResp = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 31,
          method: "tools/call",
          params: {
            name: "heimdall_run_tests",
            arguments: { command: "echo injected" },
          },
        }),
      ),
    );
    const rejectedResult = rejectedResp.result as {
      content: Array<{ text: string }>;
      isError: boolean;
    };
    expect(rejectedResult.isError).toBe(true);
    expect(rejectedResult.content[0]?.text).toContain("does not accept arguments");
  });

  it("returns structured JSON-RPC errors for malformed, invalid, unknown, and oversized lines", async () => {
    const parseErr = parseRpc(await server.handleMessage("{not valid json"));
    expect(parseErr.error?.code).toBe(JSON_RPC_ERRORS.PARSE_ERROR);
    expect(parseErr.id).toBeNull();

    const invalidReq = parseRpc(
      await server.handleMessage(
        JSON.stringify({ jsonrpc: "1.0", id: 40, method: "ping", extra: true }),
      ),
    );
    expect(invalidReq.error?.code).toBe(JSON_RPC_ERRORS.INVALID_REQUEST);
    expect(invalidReq.id).toBe(40);

    const unknownMethod = parseRpc(
      await server.handleMessage(JSON.stringify({ jsonrpc: "2.0", id: 41, method: "nope/test" })),
    );
    expect(unknownMethod.error?.code).toBe(JSON_RPC_ERRORS.METHOD_NOT_FOUND);

    const unknownTool = parseRpc(
      await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "tools/call",
          params: { name: "heimdall_nonexistent", arguments: {} },
        }),
      ),
    );
    expect(unknownTool.error?.code).toBe(JSON_RPC_ERRORS.INVALID_PARAMS);

    const oversizedLine = "x".repeat(MAX_MCP_LINE_BYTES + 10);
    const oversizedResp = parseRpc(await server.handleMessage(oversizedLine));
    expect(oversizedResp.error?.code).toBe(JSON_RPC_ERRORS.INVALID_REQUEST);
  });

  it("frames newline-delimited JSON-RPC over stdio streams without crashing on oversized lines", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    const serverRun = server.start(input, output);

    const pingMsg = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const notifMsg = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    const oversized = "a".repeat(MAX_MCP_LINE_BYTES + 128);
    const secondPing = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });

    // Split across chunks to exercise partial-line buffering.
    const combined = `${pingMsg.slice(0, 10)}`;
    input.write(combined);
    input.write(`${pingMsg.slice(10)}\r\n${notifMsg}\n${oversized}\n${secondPing}\n`);
    input.end();

    await serverRun;

    const lines = Buffer.concat(chunks)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as RpcResponseShape);

    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ jsonrpc: "2.0", id: 1, result: {} });
    expect(lines[1]?.error?.code).toBe(JSON_RPC_ERRORS.INVALID_REQUEST);
    expect(lines[2]).toMatchObject({ jsonrpc: "2.0", id: 2, result: {} });
  });
});
