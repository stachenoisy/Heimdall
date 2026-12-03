import { ConfigError, ProviderError } from "../errors.js";
import { generateMarkdownReport } from "../reporting/markdown-report.js";
import { SecretRedactor } from "../security/redactor.js";
import type { PullRequestResult, RepairReport } from "../types.js";
import { GitRepository, validateGitBranchName } from "./git.js";

const DEFAULT_GITHUB_API_URL = "https://api.github.com";
const DEFAULT_BRANCH_PREFIX = "heimdall/fix-";
const GITHUB_REPO_REGEX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_PR_BODY_CHARS = 60_000;
const MAX_GITHUB_RESPONSE_BYTES = 1_048_576;
const GITHUB_API_VERSION = "2022-11-28";

export interface GitHubPrClientOptions {
  readonly token: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly redactor?: SecretRedactor;
}

export interface CreatePullRequestParams {
  readonly repo: string;
  readonly title: string;
  readonly head: string;
  readonly base: string;
  readonly body: string;
  readonly draft: boolean;
}

export interface OpenRepairPullRequestOptions {
  readonly targetDir: string;
  readonly report: RepairReport;
  readonly repo: string;
  readonly baseBranch: string;
  readonly draft: boolean;
  readonly token: string;
  readonly apiBaseUrl?: string;
  readonly branchPrefix?: string;
  readonly fetchImpl?: typeof fetch;
  readonly redactor?: SecretRedactor;
  readonly git?: GitRepository;
}

function validateGitHubApiBaseUrl(rawUrl: string | undefined): string {
  const candidate = (rawUrl ?? DEFAULT_GITHUB_API_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (error) {
    throw new ConfigError(`Invalid GitHub API base URL "${candidate}".`, { cause: error });
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigError("GitHub API base URL must not contain embedded credentials.");
  }

  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(isLoopback && parsed.protocol === "http:")) {
    throw new ConfigError(
      "GitHub API base URL must use https: (plain http: is permitted only for localhost/127.0.0.1).",
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

function validateGitHubRepo(repo: string): string {
  const trimmed = repo.trim();
  if (!GITHUB_REPO_REGEX.test(trimmed)) {
    throw new ConfigError(`Invalid GitHub repository slug "${repo}". Expected "owner/repo".`);
  }
  const [owner, name] = trimmed.split("/");
  if (!owner || !name || owner === "." || owner === ".." || name === "." || name === "..") {
    throw new ConfigError(`Invalid GitHub repository slug "${repo}". Expected "owner/repo".`);
  }
  return trimmed;
}

async function readBoundedBodyText(response: Response, maxBytes: number): Promise<string> {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new ProviderError(
              `GitHub API response exceeded maximum allowed size (${maxBytes} bytes).`,
              { statusCode: response.status, retryable: false },
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }

    return Buffer.concat(chunks, totalBytes).toString("utf8");
  }

  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new ProviderError(
      `GitHub API response exceeded maximum allowed size (${maxBytes} bytes).`,
      { statusCode: response.status, retryable: false },
    );
  }
  return text;
}

/**
 * Minimal GitHub REST API client for opening self-healing pull requests.
 */
export class GitHubPrClient {
  private readonly token: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly redactor: SecretRedactor;

  constructor(options: GitHubPrClientOptions) {
    const token = options.token.trim();
    if (token.length === 0) {
      throw new ConfigError("GitHub token is required to create a pull request.");
    }
    this.token = token;
    this.apiBaseUrl = validateGitHubApiBaseUrl(options.apiBaseUrl);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.redactor = options.redactor ?? new SecretRedactor([token]);
    this.redactor.addSecret(token);
  }

  public async createPullRequest(params: CreatePullRequestParams): Promise<PullRequestResult> {
    const repo = validateGitHubRepo(params.repo);
    const head = validateGitBranchName(params.head);
    const base = validateGitBranchName(params.base);
    const title = this.redactToken(params.title.trim());
    if (title.length === 0) {
      throw new ConfigError("Pull request title must not be empty.");
    }

    const endpoint = `${this.apiBaseUrl}/repos/${repo}/pulls`;

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
          "Content-Type": "application/json",
          "User-Agent": "heimdall-sre-agent",
        },
        body: JSON.stringify({
          title,
          head,
          base,
          body: truncatePullRequestBody(this.redactToken(params.body)),
          draft: params.draft,
        }),
      });
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw new ProviderError(`GitHub PR request failed: ${this.redactToken(rawMessage)}`, {
        retryable: true,
        cause: error,
      });
    }

    const rawText = await readBoundedBodyText(response, MAX_GITHUB_RESPONSE_BYTES);
    if (!response.ok) {
      const safeDetail = this.redactToken(rawText.trim());
      const suffix = safeDetail.length > 0 ? `: ${safeDetail.slice(0, 512)}` : "";
      throw new ProviderError(`GitHub API error (${response.status})${suffix}`, {
        statusCode: response.status,
        retryable: response.status >= 500 || response.status === 429,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      throw new ProviderError("GitHub API returned invalid JSON response.", {
        statusCode: response.status,
        retryable: false,
        cause: error,
      });
    }

    if (!parsed || typeof parsed !== "object") {
      throw new ProviderError("GitHub API returned an unexpected response payload.", {
        statusCode: response.status,
        retryable: false,
      });
    }

    const data = parsed as {
      html_url?: unknown;
      number?: unknown;
      draft?: unknown;
      head?: { ref?: unknown };
      base?: { ref?: unknown };
    };

    if (typeof data.html_url !== "string" || typeof data.number !== "number") {
      throw new ProviderError("GitHub API response is missing pull request url or number.", {
        statusCode: response.status,
        retryable: false,
      });
    }

    return {
      url: data.html_url,
      number: data.number,
      branch: typeof data.head?.ref === "string" ? data.head.ref : head,
      baseBranch: typeof data.base?.ref === "string" ? data.base.ref : base,
      draft: typeof data.draft === "boolean" ? data.draft : params.draft,
    };
  }

  private redactToken(text: string): string {
    const withoutToken = text.split(this.token).join("[REDACTED:TOKEN]");
    return this.redactor.redact(withoutToken);
  }
}

function buildBranchName(runId: string, branchPrefix: string | undefined): string {
  const prefix = (branchPrefix ?? DEFAULT_BRANCH_PREFIX).trim();
  const shortRunId =
    runId
      .replace(/[^A-Za-z0-9]/g, "")
      .slice(0, 8)
      .toLowerCase() || "repair";
  const separator = prefix.endsWith("-") || prefix.endsWith("/") ? "" : "-";
  return validateGitBranchName(`${prefix}${separator}${shortRunId}`);
}

function buildRcaCommitTitle(report: RepairReport, redactor: SecretRedactor): string {
  const lastCycle = report.cycles[report.cycles.length - 1];
  const rawReasoning = lastCycle?.reasoning?.trim() ?? "";
  const firstLine = rawReasoning
    .split(/\r?\n/)[0]
    ?.replace(/[\r\n\t]+/g, " ")
    .trim();

  const fileCount = report.patches.length;
  const fallback = `fix(heimdall): repair failing test suite (${fileCount} file${fileCount === 1 ? "" : "s"})`;

  if (!firstLine) {
    return fallback;
  }

  const sanitized = redactor.redact(firstLine);
  const combined = `fix(heimdall): ${sanitized}`;
  if (combined.length <= 72) {
    return combined;
  }
  return `${combined.slice(0, 69).trimEnd()}...`;
}

function truncatePullRequestBody(markdown: string): string {
  if (markdown.length <= MAX_PR_BODY_CHARS) {
    return markdown;
  }
  const notice = "\n\n---\n*[Report truncated to fit GitHub pull request size limit.]*\n";
  const maxContent = MAX_PR_BODY_CHARS - notice.length;
  return `${markdown.slice(0, maxContent)}${notice}`;
}

/**
 * Creates a repair branch, stages patched files, commits with an RCA title,
 * pushes to `origin`, and opens a GitHub pull request containing the Markdown
 * diagnostic report.
 */
export async function openRepairPullRequest(
  options: OpenRepairPullRequestOptions,
): Promise<PullRequestResult> {
  if (options.report.outcome === "escalated") {
    throw new ConfigError("Cannot open a pull request for an escalated repair.");
  }
  if (options.report.rolledBack) {
    throw new ConfigError("Cannot open a pull request after transactional rollback.");
  }
  if (options.report.patches.length === 0) {
    throw new ConfigError("Cannot open a pull request when no workspace patches were produced.");
  }

  const redactor = options.redactor ?? new SecretRedactor([options.token]);
  redactor.addSecret(options.token);

  const client = new GitHubPrClient({
    token: options.token,
    apiBaseUrl: options.apiBaseUrl,
    fetchImpl: options.fetchImpl,
    redactor,
  });

  const git = options.git ?? new GitRepository(options.targetDir, { redactor });
  if (!(await git.isGitRepo())) {
    throw new ConfigError(
      `Target directory "${options.targetDir}" is not a git repository; cannot open pull request.`,
    );
  }

  const branch = buildBranchName(options.report.runId, options.branchPrefix);
  const title = buildRcaCommitTitle(options.report, redactor);
  const body = truncatePullRequestBody(redactor.redact(generateMarkdownReport(options.report)));

  await git.createBranch(branch);
  await git.stageFiles(options.report.patches.map((patch) => patch.path));
  await git.commit(title);
  await git.push("origin", branch);

  return client.createPullRequest({
    repo: options.repo,
    title,
    head: branch,
    base: options.baseBranch,
    body,
    draft: options.draft,
  });
}
