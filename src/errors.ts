export type HeimdallErrorCode =
  | "CONFIG_INVALID"
  | "SECURITY_VIOLATION"
  | "PATH_BOUNDARY_DENIED"
  | "BUDGET_EXCEEDED"
  | "PROVIDER_ERROR"
  | "SANDBOX_EXECUTION_ERROR";

export class HeimdallError extends Error {
  public readonly code: HeimdallErrorCode;

  constructor(code: HeimdallErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }

  /**
   * Returns an operator-safe summary suitable for CLI output and diagnostic
   * reports without surfacing internal stack frames or raw credential headers.
   */
  public toPublicMessage(): string {
    return `[${this.code}] ${this.message}`;
  }
}

export class ConfigError extends HeimdallError {
  constructor(message: string, options?: ErrorOptions) {
    super("CONFIG_INVALID", message, options);
  }
}

export class SecurityViolationError extends HeimdallError {
  public readonly rule: string;

  constructor(rule: string, message: string, options?: ErrorOptions) {
    super("SECURITY_VIOLATION", message, options);
    this.rule = rule;
  }
}

export class PathBoundaryError extends HeimdallError {
  public readonly requestedPath: string;

  constructor(requestedPath: string, message: string, options?: ErrorOptions) {
    super("PATH_BOUNDARY_DENIED", message, options);
    this.requestedPath = requestedPath;
  }
}

export class BudgetExceededError extends HeimdallError {
  public readonly usedTokens: number;
  public readonly limitTokens: number;

  constructor(usedTokens: number, limitTokens: number) {
    super(
      "BUDGET_EXCEEDED",
      `Token budget exceeded (${usedTokens} used of ${limitTokens} maximum).`,
    );
    this.usedTokens = usedTokens;
    this.limitTokens = limitTokens;
  }
}

export class ProviderError extends HeimdallError {
  public readonly statusCode?: number;
  public readonly retryable: boolean;

  constructor(
    message: string,
    options?: { statusCode?: number; retryable?: boolean; cause?: unknown },
  ) {
    super("PROVIDER_ERROR", message, { cause: options?.cause });
    this.statusCode = options?.statusCode;
    this.retryable = options?.retryable ?? false;
  }
}

export class SandboxExecutionError extends HeimdallError {
  constructor(message: string, options?: ErrorOptions) {
    super("SANDBOX_EXECUTION_ERROR", message, options);
  }
}
