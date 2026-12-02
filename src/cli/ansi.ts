export interface AnsiPalette {
  readonly enabled: boolean;
  bold(text: string): string;
  dim(text: string): string;
  red(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  cyan(text: string): string;
  gray(text: string): string;
  magenta(text: string): string;
}

export function shouldUseColor(
  stream: { readonly isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return false;
  }
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "" && env.FORCE_COLOR !== "0") {
    return true;
  }
  return Boolean(stream.isTTY);
}

function wrap(enabled: boolean, openCode: string, text: string): string {
  if (!enabled) {
    return text;
  }
  return `\x1b[${openCode}m${text}\x1b[0m`;
}

export function createPalette(enabled: boolean): AnsiPalette {
  return {
    enabled,
    bold: (text: string) => wrap(enabled, "1", text),
    dim: (text: string) => wrap(enabled, "2", text),
    red: (text: string) => wrap(enabled, "31", text),
    green: (text: string) => wrap(enabled, "32", text),
    yellow: (text: string) => wrap(enabled, "33", text),
    cyan: (text: string) => wrap(enabled, "36", text),
    gray: (text: string) => wrap(enabled, "90", text),
    magenta: (text: string) => wrap(enabled, "35", text),
  };
}
