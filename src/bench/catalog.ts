import type { Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ConfigError } from "../errors.js";

const MAX_CASE_JSON_BYTES = 65_536;

const BENCHMARK_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const BenchmarkCaseSchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(BENCHMARK_ID_REGEX, "Benchmark id must be a safe path segment.")
      .refine((val) => !val.includes(".."), "Benchmark id must not contain '..'."),
    title: z.string().trim().min(1),
    category: z.string().trim().min(1),
    difficulty: z.enum(["easy", "medium", "hard"]),
    testCommand: z.string().trim().min(1),
    maxIterations: z.number().int().min(1).max(25),
    description: z.string().trim().min(1),
  })
  .strict();

export type BenchmarkDifficulty = z.infer<typeof BenchmarkCaseSchema>["difficulty"];

export interface BenchmarkCase extends z.infer<typeof BenchmarkCaseSchema> {
  readonly caseDir: string;
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const key = issue.path.length > 0 ? issue.path.join(".") : "case";
      return `${key}: ${issue.message}`;
    })
    .join("; ");
}

async function readBoundedCaseJson(caseJsonPath: string): Promise<string> {
  let linkStats: Awaited<ReturnType<typeof lstat>>;
  try {
    linkStats = await lstat(caseJsonPath);
  } catch (error) {
    throw new ConfigError(`Missing benchmark metadata file: ${caseJsonPath}`, { cause: error });
  }

  if (linkStats.isSymbolicLink()) {
    throw new ConfigError(`Refusing symlinked benchmark metadata file: ${caseJsonPath}`);
  }
  if (!linkStats.isFile()) {
    throw new ConfigError(`Benchmark metadata path is not a regular file: ${caseJsonPath}`);
  }
  if (linkStats.size > MAX_CASE_JSON_BYTES) {
    throw new ConfigError(
      `Benchmark metadata file ${caseJsonPath} exceeds ${MAX_CASE_JSON_BYTES} bytes.`,
    );
  }

  const handle = await open(caseJsonPath, "r");
  try {
    const fdStats = await handle.stat();
    if (!fdStats.isFile() || fdStats.size > MAX_CASE_JSON_BYTES) {
      throw new ConfigError(`Invalid benchmark metadata file size or type: ${caseJsonPath}`);
    }

    const buffer = Buffer.allocUnsafe(MAX_CASE_JSON_BYTES + 1);
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        buffer.length - totalRead,
        totalRead,
      );
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }

    if (totalRead > MAX_CASE_JSON_BYTES) {
      throw new ConfigError(
        `Benchmark metadata file ${caseJsonPath} exceeds ${MAX_CASE_JSON_BYTES} bytes.`,
      );
    }

    return buffer.subarray(0, totalRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

export async function loadBenchmarkCases(
  casesRoot: string,
  filterIds?: readonly string[],
): Promise<BenchmarkCase[]> {
  const resolvedRoot = path.resolve(casesRoot);
  let entries: Dirent[];
  try {
    entries = await readdir(resolvedRoot, { withFileTypes: true });
  } catch (error) {
    throw new ConfigError(`Failed to read benchmark cases directory: ${resolvedRoot}`, {
      cause: error,
    });
  }

  const dirs = entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const casesById = new Map<string, BenchmarkCase>();

  for (const dirName of dirs) {
    const caseDir = path.join(resolvedRoot, dirName);
    const caseJsonPath = path.join(caseDir, "case.json");
    const rawText = await readBoundedCaseJson(caseJsonPath);

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (error) {
      throw new ConfigError(`Invalid JSON in benchmark case file ${caseJsonPath}.`, {
        cause: error,
      });
    }

    const validated = BenchmarkCaseSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new ConfigError(
        `Invalid benchmark case in ${caseJsonPath}: ${formatZodIssues(validated.error.issues)}`,
      );
    }

    if (casesById.has(validated.data.id)) {
      throw new ConfigError(`Duplicate benchmark case id "${validated.data.id}" in ${caseDir}.`);
    }

    casesById.set(validated.data.id, {
      ...validated.data,
      caseDir,
    });
  }

  if (casesById.size === 0) {
    throw new ConfigError(`No benchmark cases found in ${resolvedRoot}.`);
  }

  if (!filterIds || filterIds.length === 0) {
    return [...casesById.values()];
  }

  const selected: BenchmarkCase[] = [];
  const seen = new Set<string>();
  for (const rawId of filterIds) {
    const id = rawId.trim();
    if (id.length === 0 || seen.has(id)) {
      continue;
    }
    const found = casesById.get(id);
    if (!found) {
      const available = [...casesById.keys()].join(", ");
      throw new ConfigError(`Unknown benchmark case id "${id}". Available cases: ${available}`);
    }
    seen.add(id);
    selected.push(found);
  }

  if (selected.length === 0) {
    throw new ConfigError("Benchmark case filter produced no matching cases.");
  }

  return selected;
}
