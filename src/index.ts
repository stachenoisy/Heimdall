export {
  type BenchmarkCase,
  BenchmarkCaseSchema,
  type BenchmarkDifficulty,
  loadBenchmarkCases,
} from "./bench/catalog.js";
export {
  generateBenchmarkJson,
  generateBenchmarkMarkdown,
} from "./bench/reporter.js";
export {
  type BenchmarkCaseResult,
  type BenchmarkProgressEvent,
  BenchmarkRunner,
  type BenchmarkRunnerOptions,
  type BenchmarkSummary,
  createMockBenchmarkProvider,
  type ModelBenchmarkStats,
} from "./bench/runner.js";
export { type AnsiPalette, createPalette, shouldUseColor } from "./cli/ansi.js";
export type { CliCommand, ParsedCliArgs } from "./cli/args.js";
export { HELP_TEXT, parseCliArgs } from "./cli/args.js";
export { CliRenderer, type CliRendererOptions } from "./cli/renderer.js";
export {
  type CliConfigFlags,
  type LoadConfigOptions,
  loadConfig,
} from "./config/loader.js";
export {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  estimateCostUsd,
  type GeminiModelSpec,
  type GeminiModelTier,
  getModelSpec,
  isLegacyGeminiModel,
  MODEL_CATALOG,
  RECOMMENDED_GEMINI_MODELS,
} from "./config/models.js";
export { BudgetTracker } from "./engine/budget.js";
export {
  type CompactionOptions,
  type ConversationMessage,
  type ConversationPart,
  compactConversationHistory,
  truncateOutput,
} from "./engine/context.js";
export { RepairEngine, type RepairEngineOptions } from "./engine/repair-engine.js";
export {
  BudgetExceededError,
  ConfigError,
  HeimdallError,
  type HeimdallErrorCode,
  PathBoundaryError,
  ProviderError,
  SandboxExecutionError,
  SecurityViolationError,
} from "./errors.js";
export {
  createProvider,
  listProviders,
  type ProviderFactory,
  registerProvider,
} from "./llm/factory.js";
export {
  GeminiProvider,
  type GeminiProviderOptions,
  type GenAiModelsClient,
} from "./llm/gemini-provider.js";
export {
  OllamaProvider,
  type OllamaProviderOptions,
} from "./llm/ollama-provider.js";
export {
  OpenRouterProvider,
  type OpenRouterProviderOptions,
} from "./llm/openrouter-provider.js";
export type {
  LlmProvider,
  LlmTurnInput,
  LlmTurnOutput,
} from "./llm/provider.js";
export {
  VertexProvider,
  type VertexProviderOptions,
} from "./llm/vertex-provider.js";
export {
  MAX_MCP_LINE_BYTES,
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS,
  type McpToolDefinition,
} from "./mcp/protocol.js";
export { HeimdallMcpServer, type HeimdallMcpServerOptions } from "./mcp/server.js";
export {
  loadObserverConfig,
  type ObserverConfig,
  type ObserverTargetConfig,
} from "./observer/config.js";
export {
  DockerEventObserver,
  type DockerEventObserverOptions,
} from "./observer/docker-observer.js";
export {
  type EnqueueOutcome,
  type QueuedRepairJob,
  type RepairJobHandler,
  RepairJobQueue,
  type RepairJobQueueOptions,
  type RepairJobRequest,
} from "./observer/queue.js";
export {
  type ServerListenAddress,
  WebhookObserverServer,
  type WebhookObserverServerOptions,
} from "./observer/webhook-server.js";
export { escapeHtml, generateHtmlReport } from "./reporting/html-report.js";
export {
  generateJsonReport,
  sanitizeReportForOutput,
} from "./reporting/json-report.js";
export { generateMarkdownReport } from "./reporting/markdown-report.js";
export {
  DockerProcessRunner,
  type DockerProcessRunnerOptions,
} from "./sandbox/docker-runner.js";
export { PathGuard, type ResolvedPath } from "./sandbox/path-guard.js";
export {
  LocalProcessRunner,
  type LocalProcessRunnerOptions,
} from "./sandbox/process-runner.js";
export type { CommandRunner, RunOptions } from "./sandbox/runner.js";
export { WorkspaceTransaction } from "./sandbox/transaction.js";
export {
  assertPathAllowed,
  createSecurityPolicy,
  DEFAULT_SECURITY_POLICY,
} from "./security/policy.js";
export { redactSecrets, SecretRedactor } from "./security/redactor.js";
export {
  buildSafetySummary,
  hashExecutionOutput,
  isNarrowVerificationCommand,
  type SafetySummaryInput,
} from "./security/verification.js";
export {
  compileGlob,
  computeStatefulRulesetHash,
  DEFAULT_STATEFUL_PATH_PATTERNS,
  MAX_SCOPE_PATTERN_LENGTH,
  MAX_SCOPE_PATTERNS,
  type ResolvedWriteScope,
  resolveWriteScope,
  STATEFUL_POLICY_VERSION,
  StatefulPathBlockedError,
  type WriteClassification,
  WriteScopeGuard,
} from "./security/write-scope.js";
export { AGENT_TOOLS } from "./tools/definitions.js";
export { ToolExecutor, type ToolExecutorOptions } from "./tools/executor.js";
export type {
  CycleRecord,
  CycleToolSummary,
  ExecutionResult,
  FilePatch,
  HeimdallConfig,
  OutputFormat,
  ProviderName,
  PullRequestOptions,
  PullRequestResult,
  RepairEvent,
  RepairOutcome,
  RepairReport,
  SafetySummary,
  SafetyWarning,
  SafetyWarningCode,
  SandboxMode,
  SecurityEvent,
  SecurityPolicy,
  StatefulPathHit,
  StatefulPathMode,
  TokenUsage,
  ToolCall,
  ToolExecutionResult,
  TouchedFileCheck,
  VerificationMode,
  WriteScopeOptions,
} from "./types.js";
export {
  buildSanitizedGitEnv,
  GIT_BRANCH_REGEX,
  GIT_REMOTE_REGEX,
  type GitExecFileFn,
  type GitExecResult,
  GitRepository,
  type GitRepositoryOptions,
  validateGitBranchName,
  validateGitRemoteName,
} from "./vcs/git.js";
export {
  type CreatePullRequestParams,
  GitHubPrClient,
  type GitHubPrClientOptions,
  type OpenRepairPullRequestOptions,
  openRepairPullRequest,
} from "./vcs/github-pr.js";
