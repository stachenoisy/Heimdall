import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError } from "../../src/errors.js";

interface SpawnInvocation {
  command: string;
  args: string[];
  options: Record<string, unknown>;
}

const spawnInvocations: SpawnInvocation[] = [];
let mockBehavior: "success" | "hang" | "info_unavailable" = "success";

vi.mock("node:child_process", () => {
  return {
    spawn: (command: string, args: string[], options: Record<string, unknown>) => {
      spawnInvocations.push({ command, args, options });
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {
        queueMicrotask(() => child.emit("close", 137));
        return true;
      };

      if (args[0] === "rm") {
        queueMicrotask(() => child.emit("close", 0));
      } else if (args[0] === "info") {
        queueMicrotask(() => child.emit("close", mockBehavior === "info_unavailable" ? 1 : 0));
      } else if (mockBehavior === "success") {
        queueMicrotask(() => {
          child.stdout.write("docker-test-ok\n");
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0);
        });
      }

      return child;
    },
  };
});

import { DockerProcessRunner } from "../../src/sandbox/docker-runner.js";

describe("DockerProcessRunner", () => {
  beforeEach(() => {
    spawnInvocations.length = 0;
    mockBehavior = "success";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("validates Docker image format against flag and whitespace injection", () => {
    expect(
      () =>
        new DockerProcessRunner({
          rootDir: "/tmp/work",
          image: "--privileged",
        }),
    ).toThrow(ConfigError);

    expect(
      () =>
        new DockerProcessRunner({
          rootDir: "/tmp/work",
          image: "node:22 --network=host",
        }),
    ).toThrow(ConfigError);

    expect(
      () =>
        new DockerProcessRunner({
          rootDir: "/tmp/work",
          image: "",
        }),
    ).toThrow(ConfigError);

    const runner = new DockerProcessRunner({
      rootDir: "/tmp/work",
      image: "ghcr.io/heimdall/node-test:22-alpine",
    });
    expect(runner.mode).toBe("docker");
  });

  it("spawns docker with shell: false, all hardening flags, and safe passEnv only", async () => {
    const prevSafe = process.env.SAFE_DOCKER_FLAG;
    const prevSecret = process.env.GEMINI_API_KEY;
    process.env.SAFE_DOCKER_FLAG = "1";
    process.env.GEMINI_API_KEY = "AIzaSecretShouldNotBePassedToDocker";

    try {
      const runner = new DockerProcessRunner({
        rootDir: "/tmp/repo",
        image: "node:22-alpine",
        passEnv: ["SAFE_DOCKER_FLAG", "GEMINI_API_KEY", "AWS_SECRET_ACCESS_KEY"],
      });

      const result = await runner.run("npm test");
      expect(result.success).toBe(true);
      expect(result.stdout).toContain("docker-test-ok");

      expect(spawnInvocations).toHaveLength(1);
      const call = spawnInvocations[0];
      expect(call?.command).toBe("docker");
      expect(call?.options.shell).toBe(false);
      expect(call?.args).toContain("--rm");
      expect(call?.args).toContain("--network=none");
      expect(call?.args).toContain("--cap-drop=ALL");
      expect(call?.args).toContain("--security-opt=no-new-privileges");
      expect(call?.args).toContain("--pids-limit=128");
      expect(call?.args).toContain("--memory=512m");
      expect(call?.args).toContain("--cpus=1");
      expect(call?.args).toContain("/tmp/repo:/workspace");
      expect(call?.args).toContain("/workspace");
      expect(call?.args.slice(-3)).toEqual(["sh", "-lc", "npm test"]);

      // Safe env var passed via -e, secret vars stripped.
      const envIndex = call?.args.indexOf("-e") ?? -1;
      expect(envIndex).toBeGreaterThan(-1);
      expect(call?.args[envIndex + 1]).toBe("SAFE_DOCKER_FLAG");
      expect(call?.args).not.toContain("GEMINI_API_KEY");
      expect(call?.args).not.toContain("AWS_SECRET_ACCESS_KEY");

      const childEnv = call?.options.env as Record<string, string>;
      expect(childEnv.GEMINI_API_KEY).toBeUndefined();
      expect(childEnv.SAFE_DOCKER_FLAG).toBe("1");
    } finally {
      if (prevSafe === undefined) delete process.env.SAFE_DOCKER_FLAG;
      else process.env.SAFE_DOCKER_FLAG = prevSafe;
      if (prevSecret === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevSecret;
    }
  });

  it("force-removes the container on timeout and sets exitCode 124", async () => {
    mockBehavior = "hang";
    const runner = new DockerProcessRunner({
      rootDir: "/tmp/repo",
      image: "node:22-alpine",
      defaultTimeoutMs: 60,
    });

    const result = await runner.run("sleep 30");
    expect(result.success).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);

    const rmCall = spawnInvocations.find((inv) => inv.args[0] === "rm");
    expect(rmCall).toBeDefined();
    expect(rmCall?.args[1]).toBe("-f");
    expect(rmCall?.args[2]).toMatch(/^heimdall-/);
  });

  it("reports availability via DockerProcessRunner.isAvailable()", async () => {
    mockBehavior = "success";
    await expect(DockerProcessRunner.isAvailable()).resolves.toBe(true);

    mockBehavior = "info_unavailable";
    await expect(DockerProcessRunner.isAvailable()).resolves.toBe(false);
  });
});
