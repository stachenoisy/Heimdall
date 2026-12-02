import { type FunctionDeclaration, Type } from "@google/genai";

export const AGENT_TOOLS: FunctionDeclaration[] = [
  {
    name: "list_files",
    description:
      "List files and directories inside the workspace. Sensitive paths (.git, node_modules, .env, keys) are automatically excluded.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: "Relative directory path inside the workspace (defaults to '.').",
        },
        maxDepth: {
          type: Type.INTEGER,
          description: "Optional maximum directory depth to traverse (bounded by policy).",
        },
      },
    },
  },
  {
    name: "search_files",
    description:
      "Search text files in the workspace for an exact literal substring match. Returns file paths, line numbers, and matching lines.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Literal non-empty text substring to search for.",
        },
        path: {
          type: Type.STRING,
          description: "Relative file or directory path to search within (defaults to '.').",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "read_file",
    description:
      "Read a text file in the workspace with 1-based line numbers. Capped at 400 lines per call; use startLine and endLine to paginate.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: "Relative path to the file inside the workspace.",
        },
        startLine: {
          type: Type.INTEGER,
          description: "Optional 1-based starting line number.",
        },
        endLine: {
          type: Type.INTEGER,
          description: "Optional 1-based ending line number.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "edit_file",
    description:
      "Apply a targeted replacement to an existing workspace file. The search string must match exactly once in the file.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: "Relative path to the file to edit.",
        },
        search: {
          type: Type.STRING,
          description: "Exact unique text block in the file to replace.",
        },
        replace: {
          type: Type.STRING,
          description: "Replacement text.",
        },
      },
      required: ["path", "search", "replace"],
    },
  },
  {
    name: "write_file",
    description:
      "Create a new file or overwrite an existing file inside the workspace with full UTF-8 contents.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: "Relative path to the file to write.",
        },
        content: {
          type: Type.STRING,
          description: "Complete UTF-8 file contents.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "run_tests",
    description:
      "Execute the operator-configured test command in the workspace sandbox. Takes no arguments.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
];
