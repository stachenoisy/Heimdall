const REDACTED_SECRET = "[REDACTED:SECRET]";
const REDACTED_TOKEN = "[REDACTED:TOKEN]";
const REDACTED_KEY = "[REDACTED:KEY]";
const REDACTED_PRIVATE_KEY = "[REDACTED:PRIVATE_KEY]";

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;

const SECRET_PATTERNS: readonly { readonly pattern: RegExp; readonly replace: string }[] = [
  { pattern: /AIza[0-9A-Za-z_-]{35}/g, replace: REDACTED_KEY },
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}/g, replace: REDACTED_KEY },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replace: REDACTED_TOKEN },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replace: REDACTED_TOKEN },
  { pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}/g, replace: REDACTED_TOKEN },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replace: REDACTED_KEY },
  {
    pattern: /\bBearer[ \t]+(?:eyJ[A-Za-z0-9_.-]{10,}|[A-Za-z0-9._~+/-]{24,}={0,2})/gi,
    replace: `Bearer ${REDACTED_TOKEN}`,
  },
  {
    pattern: /\bBasic[ \t]+[A-Za-z0-9+/]{8,}={0,2}/g,
    replace: `Basic ${REDACTED_TOKEN}`,
  },
  {
    pattern: /\b(https?:\/\/)([^\s/:@"'`]{1,128}):([^\s/@"'`]{1,256})@/gi,
    replace: `$1[REDACTED:USER]:[REDACTED:PASSWORD]@`,
  },
];

const KEY_VALUE_SECRET_RE =
  /\b(api[_-]?key|secret|token|password|passwd|auth)(['"]?[ \t]*[:=][ \t]*)(['"]?)([^\s'"`]{8,})/gi;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactPemPrivateKeys(input: string): string {
  // Linear scan avoids quadratic backtracking when multiple BEGIN headers exist without END.
  if (!input.includes("PRIVATE KEY-----")) {
    return input;
  }

  let output = "";
  let cursor = 0;

  while (cursor < input.length) {
    PEM_BEGIN_RE.lastIndex = cursor;
    const beginMatch = PEM_BEGIN_RE.exec(input);
    if (!beginMatch) {
      output += input.slice(cursor);
      break;
    }

    const beginStart = beginMatch.index;
    const searchFrom = beginStart + beginMatch[0].length;
    PEM_END_RE.lastIndex = searchFrom;
    const endMatch = PEM_END_RE.exec(input);

    if (!endMatch) {
      output += input.slice(cursor, beginStart) + REDACTED_PRIVATE_KEY;
      break;
    }

    const endFinish = endMatch.index + endMatch[0].length;
    output += input.slice(cursor, beginStart) + REDACTED_PRIVATE_KEY;
    cursor = endFinish;
  }

  return output;
}

export class SecretRedactor {
  private readonly extraSecrets = new Set<string>();
  private extraSecretsRegex: RegExp | null = null;

  constructor(extraSecrets?: readonly string[]) {
    if (extraSecrets) {
      for (const secret of extraSecrets) {
        this.addSecretInternal(secret);
      }
      this.rebuildExtraRegex();
    }
  }

  public addSecret(secret: string): void {
    if (this.addSecretInternal(secret)) {
      this.rebuildExtraRegex();
    }
  }

  public redact(text: string): string {
    if (!text) {
      return text;
    }

    let result = text;

    if (this.extraSecretsRegex) {
      result = result.replace(this.extraSecretsRegex, REDACTED_SECRET);
    }

    result = redactPemPrivateKeys(result);

    for (const entry of SECRET_PATTERNS) {
      result = result.replace(entry.pattern, entry.replace);
    }

    result = result.replace(
      KEY_VALUE_SECRET_RE,
      (full, key: string, sep: string, quote: string, value: string) => {
        if (value.startsWith("[REDACTED")) {
          return full;
        }
        return `${key}${sep}${quote}${REDACTED_SECRET}${quote}`;
      },
    );

    return result;
  }

  private addSecretInternal(secret: string): boolean {
    const trimmed = secret.trim();
    if (trimmed.length < 4 || this.extraSecrets.has(trimmed)) {
      return false;
    }
    this.extraSecrets.add(trimmed);
    return true;
  }

  private rebuildExtraRegex(): void {
    if (this.extraSecrets.size === 0) {
      this.extraSecretsRegex = null;
      return;
    }
    const sorted = [...this.extraSecrets].sort((a, b) => b.length - a.length);
    this.extraSecretsRegex = new RegExp(sorted.map(escapeRegExp).join("|"), "g");
  }
}

export function redactSecrets(text: string, extraSecrets?: readonly string[]): string {
  return new SecretRedactor(extraSecrets).redact(text);
}
