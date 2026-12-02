export type SandboxMode = "local" | "docker";
export type OutputFormat = "pretty" | "json";
export type ProviderName = "gemini" | "vertex" | "ollama";

export interface PullRequestOptions {
  readonly enabled: boolean;
  readonly repo?: string;
  readonly baseBranch: string;
  readonly draft: boolean;
  readonly token?: string;
  readonly apiBaseUrl?: string;
}

export interface PullRequestResult {
  readonly url: string;
  readonly number: number;
  readonly branch: string;
  readonly baseBranch: string;
  readonly draft: boolean;
}

export interface SecurityPolicy {
  readonly maxFileReadBytes: number;
  readonly maxFileWriteBytes: number;
  readonly maxWriteOperations: number;
  readonly maxListEntries: number;
  readonly maxScanEntries: number;
  readonly maxScanDepth: number;
  readonly maxSearchMatches: number;
  readonly maxSearchFiles: number;
  readonly deniedPathSegments: readonly string[];
  readonly deniedFilePatterns: readonly RegExp[];
}

export interface ExecutionResult {
  readonly success: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

export interface TokenUsage {
  readonly promptTokens: number;
  readonly candidateTokens: number;
  readonly thoughtTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostUsd: number;
}

export interface FilePatch {
  readonly path: string;
  readonly action: "modified" | "created";
  readonly unifiedDiff: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface ToolExecutionResult {
  readonly callId: string;
  readonly name: string;
  readonly output: string;
  readonly isError: boolean;
  readonly mutatedPath?: string;
  readonly securityRule?: string;
}

export interface CycleToolSummary {
  readonly id: string;
  readonly name: string;
  readonly argsPreview: string;
  readonly isError: boolean;
  readonly blockedBySecurity: boolean;
  readonly securityRule?: string;
  readonly durationMs: number;
}

export interface CycleRecord {
  readonly cycle: number;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly reasoning?: string;
  readonly toolCalls: readonly CycleToolSummary[];
  readonly verificationRun?: ExecutionResult;
  readonly usage: TokenUsage;
}

export type RepairOutcome =
  | "already_passing"
  | "resolved"
  | "dry_run_resolved"
  | "max_iterations"
  | "token_budget_exceeded"
  | "aborted"
  | "error";

export interface SecurityEvent {
  readonly timestamp: string;
  readonly cycle: number;
  readonly tool: string;
  readonly rule: string;
  readonly detail: string;
}

export interface RepairReport {
  readonly schemaVersion: "1.0";
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly targetDir: string;
  readonly testCommand: string;
  readonly model: string;
  readonly sandboxMode: SandboxMode;
  readonly dryRun: boolean;
  readonly outcome: RepairOutcome;
  readonly failureReason?: string;
  readonly rolledBack: boolean;
  readonly rolledBackFiles: readonly string[];
  readonly initialFailure: ExecutionResult;
  readonly finalVerification?: ExecutionResult;
  readonly cycles: readonly CycleRecord[];
  readonly patches: readonly FilePatch[];
  readonly totals: TokenUsage;
  readonly securityEvents: readonly SecurityEvent[];
  readonly pullRequest?: PullRequestResult;
}

export type RepairEvent =
  | {
      readonly type: "run:start";
      readonly runId: string;
      readonly targetDir: string;
      readonly model: string;
      readonly sandboxMode: SandboxMode;
      readonly dryRun: boolean;
    }
  | {
      readonly type: "check:initial";
      readonly result: ExecutionResult;
    }
  | {
      readonly type: "cycle:start";
      readonly cycle: number;
      readonly maxIterations: number;
    }
  | {
      readonly type: "model:thought";
      readonly cycle: number;
      readonly text: string;
    }
  | {
      readonly type: "tool:call";
      readonly cycle: number;
      readonly call: ToolCall;
    }
  | {
      readonly type: "tool:result";
      readonly cycle: number;
      readonly result: ToolExecutionResult;
      readonly durationMs: number;
    }
  | {
      readonly type: "tool:blocked";
      readonly cycle: number;
      readonly event: SecurityEvent;
    }
  | {
      readonly type: "verify:result";
      readonly cycle: number;
      readonly result: ExecutionResult;
    }
  | {
      readonly type: "transaction:rollback";
      readonly files: readonly string[];
      readonly reason: string;
    }
  | {
      readonly type: "run:complete";
      readonly report: RepairReport;
    };

export interface HeimdallConfig {
  readonly targetDir: string;
  readonly testCommand: string;
  readonly provider?: ProviderName;
  readonly model: string;
  readonly apiKey: string;
  readonly vertexProject?: string;
  readonly vertexLocation?: string;
  readonly ollamaBaseUrl?: string;
  readonly maxIterations: number;
  readonly maxTokenBudget: number;
  readonly commandTimeoutMs: number;
  readonly sandbox: SandboxMode;
  readonly dockerImage: string;
  readonly dryRun: boolean;
  readonly passEnv: readonly string[];
  readonly pullRequest?: PullRequestOptions;
  readonly reportHtml?: string;
  readonly reportMarkdown?: string;
  readonly reportJson?: string;
  readonly outputFormat: OutputFormat;
  readonly quiet: boolean;
  readonly verbose: boolean;
  readonly policy: SecurityPolicy;
}
