export interface ConversationPart {
  readonly text?: string;
  readonly thought?: boolean;
  readonly thoughtSignature?: string;
  readonly functionCall?: {
    readonly id?: string;
    readonly name?: string;
    readonly args?: Record<string, unknown>;
  };
  readonly functionResponse?: {
    readonly id?: string;
    readonly name?: string;
    readonly response?: Record<string, unknown>;
  };
  readonly [key: string]: unknown;
}

export interface ConversationMessage {
  readonly role?: string;
  readonly parts?: readonly ConversationPart[];
  readonly [key: string]: unknown;
}

export interface CompactionOptions {
  readonly keepRecentMessages?: number;
  readonly maxOlderToolResultChars?: number;
}

const DEFAULT_KEEP_RECENT_MESSAGES = 6;
const DEFAULT_MAX_OLDER_TOOL_RESULT_CHARS = 1_200;

export function truncateOutput(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    return "";
  }
  const limit = Math.floor(maxChars);
  if (text.length <= limit) {
    return text;
  }

  const probeMarker = `\n\n... [truncated ${text.length} chars] ...\n\n`;
  if (limit <= probeMarker.length + 16) {
    return text.slice(0, limit);
  }

  const budget = limit - probeMarker.length;
  const headChars = Math.ceil(budget * 0.6);
  const tailChars = Math.floor(budget * 0.4);
  const omitted = text.length - (headChars + tailChars);
  const marker = `\n\n... [truncated ${omitted} chars] ...\n\n`;

  // Re-adjust head/tail if the exact omitted digit count shifts marker length.
  const overflow = headChars + marker.length + tailChars - limit;
  const finalHead = overflow > 0 ? Math.max(0, headChars - overflow) : headChars;

  return `${text.slice(0, finalHead)}${marker}${text.slice(text.length - tailChars)}`;
}

function compactFunctionResponsePart(part: ConversationPart, maxChars: number): ConversationPart {
  const fnResponse = part.functionResponse;
  if (!fnResponse?.response) {
    return part;
  }

  let changed = false;
  const nextResponse: Record<string, unknown> = { ...fnResponse.response };

  for (const key of ["output", "error"] as const) {
    const raw = nextResponse[key];
    if (typeof raw === "string" && raw.length > maxChars) {
      nextResponse[key] = truncateOutput(raw, maxChars);
      changed = true;
    }
  }

  if (!changed) {
    return part;
  }

  return {
    ...part,
    functionResponse: {
      ...fnResponse,
      response: nextResponse,
    },
  };
}

/**
 * Compacts oversized older tool outputs while preserving the initial failure
 * message (index 0), all model turns (including Gemini thought signatures),
 * and the most recent trailing messages verbatim.
 */
export function compactConversationHistory(
  messages: readonly ConversationMessage[],
  options?: CompactionOptions,
): ConversationMessage[] {
  const keepRecent = Math.max(2, options?.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES);
  const maxOlderChars = Math.max(
    128,
    options?.maxOlderToolResultChars ?? DEFAULT_MAX_OLDER_TOOL_RESULT_CHARS,
  );

  if (messages.length <= keepRecent + 1) {
    return [...messages];
  }

  const recentStartIndex = messages.length - keepRecent;

  return messages.map((message, index) => {
    if (index === 0 || index >= recentStartIndex) {
      return message;
    }
    if (message.role !== "user" || !Array.isArray(message.parts)) {
      return message;
    }

    const compactedParts = message.parts.map((part) =>
      compactFunctionResponsePart(part, maxOlderChars),
    );
    return {
      ...message,
      parts: compactedParts,
    };
  });
}
