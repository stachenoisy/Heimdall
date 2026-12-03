import { ConfigError } from "../errors.js";
import { DockerProcessRunner } from "../sandbox/docker-runner.js";
import { PathGuard } from "../sandbox/path-guard.js";
import { LocalProcessRunner } from "../sandbox/process-runner.js";
import type { CommandRunner } from "../sandbox/runner.js";
import { WorkspaceTransaction } from "../sandbox/transaction.js";
import { createSecurityPolicy } from "../security/policy.js";
import { SecretRedactor } from "../security/redactor.js";
import { WriteScopeGuard } from "../security/write-scope.js";
import { ToolExecutor } from "../tools/executor.js";
import type { SandboxMode, SecurityPolicy, WriteScopeOptions } from "../types.js";
import {
  EmptyToolArgsSchema,
  extractValidJsonRpcId,
  JSON_RPC_ERRORS,
  type JsonRpcId,
  JsonRpcRequestSchema,
  MAX_MCP_LINE_BYTES,
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS,
  makeErrorResponse,
  makeSuccessResponse,
  ToolsCallParamsSchema,
} from "./protocol.js";

export interface HeimdallMcpServerOptions {
  readonly targetDir: string;
  readonly testCommand: string;
  readonly sandbox?: SandboxMode;
  readonly dockerImage?: string;
  readonly commandTimeoutMs?: number;
  readonly passEnv?: readonly string[];
  readonly policy?: SecurityPolicy;
  readonly redactor?: SecretRedactor;
  readonly writeScope?: WriteScopeOptions;
}

const TOOL_EXECUTOR_MAP: Readonly<Record<string, string>> = {
  heimdall_list_files: "list_files",
  heimdall_search_files: "search_files",
  heimdall_read_file: "read_file",
  heimdall_edit_file: "edit_file",
  heimdall_write_file: "write_file",
  heimdall_run_tests: "run_tests",
};

function createWriteScope(options?: WriteScopeOptions): WriteScopeGuard {
  try {
    return new WriteScopeGuard(options);
  } catch (error) {
    throw new ConfigError(
      `Invalid MCP write scope: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

interface McpToolCallResult {
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly isError: boolean;
}

export class HeimdallMcpServer {
  private readonly executor: ToolExecutor;
  private readonly transaction: WorkspaceTransaction;
  private readonly redactor: SecretRedactor;
  private callCounter = 0;

  private constructor(
    executor: ToolExecutor,
    transaction: WorkspaceTransaction,
    redactor: SecretRedactor,
  ) {
    this.executor = executor;
    this.transaction = transaction;
    this.redactor = redactor;
  }

  public static async create(options: HeimdallMcpServerOptions): Promise<HeimdallMcpServer> {
    if (
      typeof options.targetDir !== "string" ||
      options.targetDir.trim().length === 0 ||
      options.targetDir.includes("\0")
    ) {
      throw new ConfigError("MCP server targetDir must be a non-empty string without null bytes.");
    }
    if (
      typeof options.testCommand !== "string" ||
      options.testCommand.trim().length === 0 ||
      options.testCommand.includes("\0")
    ) {
      throw new ConfigError(
        "MCP server testCommand must be a non-empty string without null bytes.",
      );
    }

    const policy = options.policy ?? createSecurityPolicy();
    const pathGuard = await PathGuard.create(options.targetDir, policy);
    const rootDir = pathGuard.getRoot();
    const transaction = new WorkspaceTransaction(pathGuard, policy);

    const extraSecrets: string[] = [];
    if (process.env.GEMINI_API_KEY) {
      extraSecrets.push(process.env.GEMINI_API_KEY);
    }
    if (process.env.GOOGLE_API_KEY) {
      extraSecrets.push(process.env.GOOGLE_API_KEY);
    }
    const redactor = options.redactor ?? new SecretRedactor(extraSecrets);

    const sandbox: SandboxMode = options.sandbox ?? "local";
    const runner: CommandRunner =
      sandbox === "docker"
        ? new DockerProcessRunner({
            rootDir,
            image: options.dockerImage ?? "node:22-alpine",
            defaultTimeoutMs: options.commandTimeoutMs,
            passEnv: options.passEnv,
          })
        : new LocalProcessRunner({
            rootDir,
            defaultTimeoutMs: options.commandTimeoutMs,
            passEnv: options.passEnv,
          });

    const executor = new ToolExecutor({
      pathGuard,
      runner,
      transaction,
      policy,
      redactor,
      testCommand: options.testCommand,
      commandTimeoutMs: options.commandTimeoutMs,
      writeScope: createWriteScope(options.writeScope),
    });

    return new HeimdallMcpServer(executor, transaction, redactor);
  }

  public async handleMessage(rawLine: string): Promise<string | null> {
    if (Buffer.byteLength(rawLine, "utf8") > MAX_MCP_LINE_BYTES) {
      return JSON.stringify(
        makeErrorResponse(
          null,
          JSON_RPC_ERRORS.INVALID_REQUEST,
          `Incoming JSON-RPC line exceeds ${MAX_MCP_LINE_BYTES} byte limit.`,
        ),
      );
    }

    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return null;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      return JSON.stringify(
        makeErrorResponse(null, JSON_RPC_ERRORS.PARSE_ERROR, "Parse error: invalid JSON."),
      );
    }

    const requestCheck = JsonRpcRequestSchema.safeParse(parsedJson);
    if (!requestCheck.success) {
      const id = extractValidJsonRpcId(parsedJson);
      return JSON.stringify(
        makeErrorResponse(id, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid JSON-RPC 2.0 request."),
      );
    }

    const request = requestCheck.data;
    const hasId = Object.hasOwn(parsedJson as object, "id") && request.id !== undefined;

    // JSON-RPC 2.0 servers must never send a response to notifications (requests without id).
    if (!hasId) {
      return null;
    }

    const responseId: JsonRpcId = request.id ?? null;

    try {
      switch (request.method) {
        case "initialize": {
          return JSON.stringify(
            makeSuccessResponse(responseId, {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: {
                tools: {},
              },
              serverInfo: {
                name: "heimdall",
                version: "1.2.0",
              },
            }),
          );
        }

        case "notifications/initialized": {
          return JSON.stringify(makeSuccessResponse(responseId, {}));
        }

        case "ping": {
          return JSON.stringify(makeSuccessResponse(responseId, {}));
        }

        case "tools/list": {
          return JSON.stringify(
            makeSuccessResponse(responseId, {
              tools: MCP_TOOLS,
            }),
          );
        }

        case "tools/call": {
          const paramsCheck = ToolsCallParamsSchema.safeParse(request.params);
          if (!paramsCheck.success) {
            return JSON.stringify(
              makeErrorResponse(
                responseId,
                JSON_RPC_ERRORS.INVALID_PARAMS,
                "Invalid tools/call parameters.",
              ),
            );
          }

          const { name } = paramsCheck.data;
          const args = paramsCheck.data.arguments ?? {};

          if (name === "heimdall_diff") {
            const result = await this.handleDiff(args);
            return JSON.stringify(makeSuccessResponse(responseId, result));
          }

          if (name === "heimdall_rollback") {
            const result = await this.handleRollback(args);
            return JSON.stringify(makeSuccessResponse(responseId, result));
          }

          const internalToolName = TOOL_EXECUTOR_MAP[name];
          if (!internalToolName) {
            return JSON.stringify(
              makeErrorResponse(
                responseId,
                JSON_RPC_ERRORS.INVALID_PARAMS,
                `Unknown tool "${name}".`,
              ),
            );
          }

          this.callCounter += 1;
          const execution = await this.executor.execute({
            id: `mcp-${this.callCounter}`,
            name: internalToolName,
            args,
          });

          const callResult: McpToolCallResult = {
            content: [
              {
                type: "text",
                text: this.redactor.redact(execution.output),
              },
            ],
            isError: execution.isError,
          };

          return JSON.stringify(makeSuccessResponse(responseId, callResult));
        }

        default: {
          return JSON.stringify(
            makeErrorResponse(
              responseId,
              JSON_RPC_ERRORS.METHOD_NOT_FOUND,
              `Method not found: "${request.method}".`,
            ),
          );
        }
      }
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = this.redactor.redact(rawMessage);
      return JSON.stringify(
        makeErrorResponse(responseId, JSON_RPC_ERRORS.INTERNAL_ERROR, safeMessage),
      );
    }
  }

  public async start(
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const lineChunks: Buffer[] = [];
      let lineBytes = 0;
      let discardingOversized = false;
      let ended = false;
      let processingChain = Promise.resolve();
      let settled = false;

      const writeLine = (line: string): void => {
        output.write(`${line}\n`);
      };

      const enqueueLine = (line: string): void => {
        processingChain = processingChain.then(async () => {
          const response = await this.handleMessage(line);
          if (response !== null) {
            writeLine(response);
          }
        });
      };

      const enqueueOversizedError = (): void => {
        processingChain = processingChain.then(() => {
          writeLine(
            JSON.stringify(
              makeErrorResponse(
                null,
                JSON_RPC_ERRORS.INVALID_REQUEST,
                `Incoming JSON-RPC line exceeds ${MAX_MCP_LINE_BYTES} byte limit.`,
              ),
            ),
          );
        });
      };

      const flushCompleteLine = (): void => {
        if (discardingOversized) {
          lineChunks.length = 0;
          lineBytes = 0;
          discardingOversized = false;
          enqueueOversizedError();
          return;
        }

        if (lineBytes === 0) {
          lineChunks.length = 0;
          return;
        }

        const raw = Buffer.concat(lineChunks, lineBytes).toString("utf8").replace(/\r$/, "");
        lineChunks.length = 0;
        lineBytes = 0;

        if (raw.trim().length > 0) {
          enqueueLine(raw);
        }
      };

      const appendSlice = (slice: Buffer): void => {
        if (slice.length === 0 || discardingOversized) {
          return;
        }
        if (lineBytes + slice.length > MAX_MCP_LINE_BYTES) {
          // Drop buffered bytes immediately so oversized lines cannot exhaust heap memory.
          lineChunks.length = 0;
          lineBytes = 0;
          discardingOversized = true;
          return;
        }
        lineChunks.push(slice);
        lineBytes += slice.length;
      };

      const onData = (chunk: Buffer | string): void => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        let start = 0;

        while (start < buf.length) {
          const nlIndex = buf.indexOf(0x0a, start);
          if (nlIndex === -1) {
            appendSlice(buf.subarray(start));
            break;
          }
          appendSlice(buf.subarray(start, nlIndex));
          flushCompleteLine();
          start = nlIndex + 1;
        }
      };

      const cleanup = (): void => {
        input.removeListener("data", onData);
        input.removeListener("end", onEnd);
        input.removeListener("error", onError);
      };

      const onEnd = (): void => {
        if (ended) {
          return;
        }
        ended = true;
        flushCompleteLine();
        cleanup();
        void processingChain.then(
          () => {
            if (!settled) {
              settled = true;
              resolve();
            }
          },
          (err) => {
            process.stderr.write(
              `[heimdall-mcp] fatal stream error: ${err instanceof Error ? err.message : String(err)}\n`,
            );
            if (!settled) {
              settled = true;
              reject(err);
            }
          },
        );
      };

      const onError = (err: Error): void => {
        cleanup();
        process.stderr.write(`[heimdall-mcp] input error: ${err.message}\n`);
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      input.on("data", onData);
      input.once("end", onEnd);
      input.once("error", onError);
    });
  }

  private async handleDiff(args: Record<string, unknown>): Promise<McpToolCallResult> {
    const parsed = EmptyToolArgsSchema.safeParse(args);
    if (!parsed.success) {
      return {
        content: [{ type: "text", text: "heimdall_diff does not accept arguments." }],
        isError: true,
      };
    }

    const patches = await this.transaction.getPatches();
    if (patches.length === 0) {
      return {
        content: [{ type: "text", text: "No pending workspace modifications." }],
        isError: false,
      };
    }

    const formatted = patches
      .map(
        (patch) =>
          `File: ${patch.path} (${patch.action}, +${patch.additions}/-${patch.deletions})\n${patch.unifiedDiff}`,
      )
      .join("\n");

    return {
      content: [{ type: "text", text: this.redactor.redact(formatted) }],
      isError: false,
    };
  }

  private async handleRollback(args: Record<string, unknown>): Promise<McpToolCallResult> {
    const parsed = EmptyToolArgsSchema.safeParse(args);
    if (!parsed.success) {
      return {
        content: [{ type: "text", text: "heimdall_rollback does not accept arguments." }],
        isError: true,
      };
    }

    const reverted = await this.transaction.rollback();
    const message =
      reverted.length === 0
        ? "No workspace changes to roll back."
        : `Rolled back ${reverted.length} file(s):\n${reverted.join("\n")}`;

    return {
      content: [{ type: "text", text: this.redactor.redact(message) }],
      isError: false,
    };
  }
}
