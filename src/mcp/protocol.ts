import { z } from "zod";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const MAX_MCP_LINE_BYTES = 1_048_576;

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcSuccessResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: unknown;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: {
    readonly type: "object";
    readonly properties: Record<string, unknown>;
    readonly required?: readonly string[];
    readonly additionalProperties: false;
  };
}

export const JsonRpcIdSchema = z.union([z.string(), z.number().finite(), z.null()]);

export const JsonRpcRequestSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: JsonRpcIdSchema.optional(),
    method: z.string().min(1),
    params: z.unknown().optional(),
  })
  .strict();

export const ToolsCallParamsSchema = z
  .object({
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const EmptyToolArgsSchema = z.object({}).strict();

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "heimdall_list_files",
    description:
      "List files and directories inside the bounded workspace. Sensitive paths (.git, node_modules, .env, keys) are excluded.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative directory path inside the workspace (defaults to '.').",
        },
        maxDepth: {
          type: "integer",
          minimum: 1,
          description: "Optional maximum directory depth to traverse (bounded by policy).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "heimdall_search_files",
    description:
      "Search UTF-8 workspace files for an exact literal substring match with bounded file/match limits.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Literal non-empty text substring to search for.",
        },
        path: {
          type: "string",
          description: "Relative file or directory path to search within (defaults to '.').",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "heimdall_read_file",
    description:
      "Read a UTF-8 workspace file with 1-based line numbers (up to 400 lines per call; use startLine/endLine to paginate).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to the file inside the workspace.",
        },
        startLine: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based starting line number.",
        },
        endLine: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based ending line number.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "heimdall_edit_file",
    description:
      "Apply a targeted substring replacement to an existing workspace file. Search text must match uniquely.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to the file to edit.",
        },
        search: {
          type: "string",
          description: "Exact unique text block in the file to replace.",
        },
        replace: {
          type: "string",
          description: "Replacement text.",
        },
      },
      required: ["path", "search", "replace"],
      additionalProperties: false,
    },
  },
  {
    name: "heimdall_write_file",
    description:
      "Create or overwrite a workspace file with transactional snapshotting and path/size guards.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to the file to write.",
        },
        content: {
          type: "string",
          description: "Complete UTF-8 file contents.",
        },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "heimdall_run_tests",
    description:
      "Execute the operator-configured test command inside the sandbox. Accepts no arguments.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "heimdall_diff",
    description: "Return unified diffs for all workspace modifications recorded in this session.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "heimdall_rollback",
    description:
      "Roll back all workspace modifications recorded in this session, restoring pre-edit state.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

export function makeSuccessResponse(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

export function makeErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

export function extractValidJsonRpcId(rawValue: unknown): JsonRpcId {
  if (typeof rawValue !== "object" || rawValue === null || !("id" in rawValue)) {
    return null;
  }
  const parsedId = JsonRpcIdSchema.safeParse((rawValue as { id?: unknown }).id);
  return parsedId.success ? parsedId.data : null;
}
