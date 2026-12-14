import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetRegistry } from "../../e2e/harness/reset-registry";
import {
  readRuntimeProcessRecord,
  runtimeProcessDirectory,
  startRuntimeProcess,
  sweepRuntimeProcesses,
  writeRuntimeProcessRecord,
  type RuntimeProcessRecord,
} from "../../e2e/harness/runtime-process";
import {
  lockOwnerToken,
  ownerToken,
  processStat,
  tokenIsAlive,
} from "../../e2e/harness/server-identity";

const BASE_URL = "http://127.0.0.1:24444";
const created: string[] = [];
const processGroups: number[] = [];
const workers: ChildProcess[] = [];

interface FileWriter {
  failure: () => string | null;
  stderr: () => string;
}

function observeProcess(child: ChildProcess): FileWriter {
  let stderr = "";
  let failure: string | null = null;
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.once("error", (error: Error) => {
    failure = `Launcher failed to start: ${error.message}`;
  });
  // close follows stderr draining, so a failure includes the final diagnostic.
  child.once("close", (code, signal) => {
    failure ??= `Launcher exited with code ${String(code)}, signal ${String(signal)}`;
  });
  return { failure: () => failure, stderr: () => stderr };
}

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  created.push(directory);
  return directory;
}

function deadToken(pid = 2_147_483_647): string {
  return `dead-boot:${String(pid)}:1`;
}

function record(overrides: Partial<RuntimeProcessRecord> = {}): RuntimeProcessRecord {
  return {
    version: 1,
    owner: deadToken(),
    child: deadToken(),
    pid: 2_147_483_647,
    pgid: 2_147_483_647,
    runtimeId: "runtime-test",
    baseURL: BASE_URL,
    workdir: temporaryDirectory("unc-runtime-workdir-"),
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function spawnDetachedNode(source: string, args: string[] = []): ChildProcess {
  const child = spawn(process.execPath, ["-e", source, ...args], {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (child.pid === undefined) throw new Error("test child has no pid");
  processGroups.push(child.pid);
  return child;
}

/** Writers create the file before they write to it, so wait for content. */
async function waitForFile(file: string, writer: FileWriter, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file) || statSync(file).size === 0) {
    const failure = writer.failure();
    if (failure !== null || Date.now() >= deadline) {
      throw new Error(
        `${failure ?? "Timed out"} waiting for ${file}\nLauncher stderr:\n${writer.stderr() || "(empty)"}`,
      );
    }
    await delay(20);
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const worker of workers.splice(0)) worker.kill("SIGKILL");
  for (const pgid of processGroups.splice(0)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // The test or sweep already reaped the group.
    }
  }
  await delay(25);
  while (created.length > 0) rmSync(created.pop() ?? "", { recursive: true, force: true });
});

describe("waitForFile", () => {
  it("waits for content across a slow startup without spending the deadline asleep", async () => {
    const file = path.join(temporaryDirectory("unc-runtime-wait-"), "ready");
    writeFileSync(file, "");
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    let checks = 0;
    try {
      await waitForFile(file, {
        failure: () => {
          checks += 1;
          clock.mockReturnValue(4_000);
          if (checks === 2) writeFileSync(file, "ready");
          return null;
        },
        stderr: () => "",
      });
      expect(checks).toBe(2);
      expect(readFileSync(file, "utf8")).toBe("ready");
    } finally {
      clock.mockRestore();
    }
  });

  it.each([0, 23])("reports exit code %i and stderr before readiness", async (code) => {
    const file = path.join(temporaryDirectory("unc-runtime-wait-"), "ready");
    writeFileSync(file, "");
    const child = spawnDetachedNode(
      `process.stderr.write("launcher diagnostic"); process.exit(${String(code)})`,
    );
    await expect(waitForFile(file, observeProcess(child))).rejects.toThrow(
      `Launcher exited with code ${String(code)}, signal null waiting for ${file}\nLauncher stderr:\nlauncher diagnostic`,
    );
  });

  it("reports a launcher signal and stderr before readiness", async () => {
    const file = path.join(temporaryDirectory("unc-runtime-wait-"), "ready");
    const child = spawnDetachedNode(
      `process.stderr.write("signal diagnostic"); process.kill(process.pid, "SIGTERM")`,
    );
    await expect(waitForFile(file, observeProcess(child))).rejects.toThrow(
      `Launcher exited with code null, signal SIGTERM waiting for ${file}\nLauncher stderr:\nsignal diagnostic`,
    );
  });

  it("reports a spawn error instead of waiting for the deadline", async () => {
    const directory = temporaryDirectory("unc-runtime-wait-");
    const child = spawn(path.join(directory, "missing-launcher"), [], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    workers.push(child);
    await expect(waitForFile(path.join(directory, "ready"), observeProcess(child))).rejects.toThrow(
      /Launcher failed to start: .*ENOENT/,
    );
  });

  it("includes stderr when a live launcher reaches the deadline", async () => {
    const file = path.join(temporaryDirectory("unc-runtime-wait-"), "ready");
    await expect(
      waitForFile(file, { failure: () => null, stderr: () => "startup stalled" }, 0),
    ).rejects.toThrow(`Timed out waiting for ${file}\nLauncher stderr:\nstartup stalled`);
  });
});

describe("runtime process registry", () => {
  it("round-trips an atomically written process record", () => {
    const registry = temporaryDirectory("unc-runtime-registry-");
    const expected = record();

    const recordPath = writeRuntimeProcessRecord(expected, registry, "known-record");

    expect(recordPath).toBe(
      path.join(runtimeProcessDirectory(registry) ?? "", "known-record.json"),
    );
    expect(readRuntimeProcessRecord(recordPath)).toEqual(expected);
    expect(readdirSync(path.dirname(recordPath))).toEqual(["known-record.json"]);
  });

  it("refuses to reclaim a record whose worker owner is alive", async () => {
    const registry = temporaryDirectory("unc-runtime-registry-");
    const active = record({ owner: lockOwnerToken() });
    const recordPath = writeRuntimeProcessRecord(active, registry);

    await expect(
      sweepRuntimeProcesses({ baseURL: BASE_URL, registryDirectory: registry }),
    ).rejects.toThrow(/owner .* is still alive/);

    expect(existsSync(recordPath)).toBe(true);
    expect(existsSync(active.workdir)).toBe(true);
  });

  it("removes a dead owner's mismatched child record without signalling the reused pid", async () => {
    const registry = temporaryDirectory("unc-runtime-registry-");
    const child = spawnDetachedNode("setInterval(() => {}, 1000)");
    const pid = child.pid;
    if (pid === undefined) throw new Error("test child has no pid");
    const workdir = temporaryDirectory("unc-runtime-workdir-");
    const stale = record({
      child: deadToken(pid),
      pid,
      pgid: pid,
      workdir,
    });
    const recordPath = writeRuntimeProcessRecord(stale, registry);

    await sweepRuntimeProcesses({ baseURL: BASE_URL, registryDirectory: registry });

    expect(isRunning(pid)).toBe(true);
    expect(existsSync(recordPath)).toBe(false);
    expect(existsSync(workdir)).toBe(false);
  });

  it("counts an unreaped zombie as dead", async () => {
    // `sleep 0.2` exits under a parent that exec'd into `sleep` and never waits:
    // the orphan a container's PID 1 may never reap after a group SIGKILL.
    const shell = spawn("sh", ["-c", "sleep 0.2 & echo $!; exec sleep 5"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      const pid = await new Promise<number>((resolve) => {
        shell.stdout.once("data", (chunk: Buffer) => {
          resolve(Number.parseInt(chunk.toString("utf8"), 10));
        });
      });
      const token = ownerToken(pid);
      if (token === null) throw new Error("missing process token");
      await vi.waitFor(() => {
        expect(processStat(pid)?.state).toBe("Z");
      });
      expect(tokenIsAlive(token)).toBe(false);
    } finally {
      shell.kill("SIGKILL");
    }
  });

  it("signals the matching process group and retains the workdir until the owner exits", async () => {
    const registry = temporaryDirectory("unc-runtime-registry-");
    const workdir = temporaryDirectory("unc-runtime-workdir-");
    const childPidFile = path.join(temporaryDirectory("unc-runtime-observe-"), "child-pid");
    const termMarker = path.join(path.dirname(childPidFile), "term-received");
    const source = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      process.on("SIGTERM", () => {
        fs.writeFileSync(process.argv[2], "term");
      });
      const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(process.argv[1], String(child.pid));
      setInterval(() => {}, 1000);
    `;
    const parent = spawnDetachedNode(source, [childPidFile, termMarker]);
    const writer = observeProcess(parent);
    const pid = parent.pid;
    if (pid === undefined) throw new Error("test parent has no pid");
    await waitForFile(childPidFile, writer);
    const descendantPid = Number.parseInt(readFileSync(childPidFile, "utf8"), 10);
    const parentToken = ownerToken(pid);
    const descendantToken = ownerToken(descendantPid);
    if (parentToken === null || descendantToken === null) throw new Error("missing process token");
    const tracked = record({ child: parentToken, pid, pgid: pid, workdir });
    const recordPath = writeRuntimeProcessRecord(tracked, registry);

    const sweeping = sweepRuntimeProcesses({
      baseURL: BASE_URL,
      registryDirectory: registry,
      termTimeoutMs: 150,
      killTimeoutMs: 1_000,
    });
    await waitForFile(termMarker, writer);
    expect(existsSync(workdir)).toBe(true);
    await sweeping;

    expect(tokenIsAlive(parentToken)).toBe(false);
    expect(tokenIsAlive(descendantToken)).toBe(false);
    expect(existsSync(recordPath)).toBe(false);
    expect(existsSync(workdir)).toBe(false);
  });

  it("makes reset refuse a registry containing an active-owner record", async () => {
    const registry = temporaryDirectory("unc-runtime-registry-");
    const active = record({ owner: lockOwnerToken() });
    const recordPath = writeRuntimeProcessRecord(active, registry);

    const result = await resetRegistry([registry]);

    expect(result).toEqual({ cleared: [], failed: [registry] });
    expect(existsSync(recordPath)).toBe(true);
    expect(existsSync(registry)).toBe(true);
  });
});

describe("startRuntimeProcess", () => {
  it("preserves runtime identity and directories across crash, shutdown and restart", async () => {
    const registry = temporaryDirectory("unc-runtime-registry-");
    const fixture = temporaryDirectory("unc-runtime-restart-");
    const workdir = path.join(fixture, "workdir");
    const fakeAgentDir = path.join(fixture, "fake-agent");
    mkdirSync(fakeAgentDir);
    const config = path.join(fixture, "config");
    mkdirSync(config);
    writeFileSync(path.join(config, "opencode.json"), "{}");
    const fakeExecutable = path.resolve(process.cwd(), "e2e/fake-agent/opencode.mjs");
    const runtime = path.join(fixture, "unc-fixture");
    const launches = path.join(fixture, "launches");
    writeFileSync(
      runtime,
      `#!/bin/sh
printf '%s|%s|%s\\n' "$$" "$UNC_RUNTIME_API_KEY" "$*" >> ${JSON.stringify(launches)}
OPENCODE_CONFIG_DIR=${JSON.stringify(config)} UNC_E2E_FAKE_AGENT_BRANCH=branch setsid ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeExecutable)} serve >/dev/null 2>&1 &
trap 'exit 0' TERM
while :; do sleep 0.1; done
`,
    );
    chmodSync(runtime, 0o755);
    const handle = await startRuntimeProcess({
      baseURL: BASE_URL,
      runtimeId: "stable-runtime",
      apiKey: "same-key",
      runtimeWsURL: "ws://127.0.0.1:12345/ws/runtime",
      workdir,
      reposDir: path.join(workdir, "repos"),
      pathPrefix: fixture,
      fakeAgentDir,
      runtimeBinary: runtime,
      registryDirectory: registry,
    });
    const records = runtimeProcessDirectory(registry) ?? "";
    await vi.waitFor(() => {
      expect(readFileSync(launches, "utf8").trim().split("\n")).toHaveLength(1);
    });
    const providerToken = async () =>
      vi.waitFor(() => {
        const row = JSON.parse(
          readFileSync(path.join(fakeAgentDir, "agents/branch.json"), "utf8"),
        ) as { pid: number };
        const token = ownerToken(row.pid);
        if (token === null) throw new Error("provider did not start");
        return token;
      });
    const firstProvider = await providerToken();
    writeFileSync(path.join(workdir, "session-state"), "retained");
    await handle.crash();
    expect(tokenIsAlive(firstProvider)).toBe(false);
    expect(readFileSync(path.join(workdir, "session-state"), "utf8")).toBe("retained");
    expect(readdirSync(records)).toEqual([]);
    await handle.restart();
    await vi.waitFor(() => {
      expect(readFileSync(launches, "utf8").trim().split("\n")).toHaveLength(2);
    });
    const secondProvider = await providerToken();
    expect(secondProvider).not.toBe(firstProvider);
    await handle.shutdown();
    expect(tokenIsAlive(secondProvider)).toBe(false);
    expect(existsSync(workdir)).toBe(true);
    await handle.restart();
    await vi.waitFor(() => {
      expect(readFileSync(launches, "utf8").trim().split("\n")).toHaveLength(3);
    });
    const rows = readFileSync(launches, "utf8").trim().split("\n");
    expect(new Set(rows.map((row) => row.split("|")[0])).size).toBe(3);
    for (const row of rows) {
      expect(row).toContain("same-key|connect --url ws://127.0.0.1:12345/ws/runtime");
      expect(row).toContain("--mcp-url http://127.0.0.1:24444/mcp");
      expect(row).toContain("--runtime-id stable-runtime");
    }
    // dispose() ends the providers registered at that moment; wait for the
    // third launch's provider so it cannot start after teardown and write into
    // the fixture while it is removed.
    const thirdProvider = await providerToken();
    expect(thirdProvider).not.toBe(secondProvider);
    await handle.dispose();
    await handle.dispose();
    await handle.stop();
    expect(tokenIsAlive(thirdProvider)).toBe(false);
    expect(existsSync(workdir)).toBe(false);
    await expect(handle.restart()).rejects.toThrow("disposed runtime");
  });

  it.each([
    {
      adapters: undefined,
      expectedAdapters: "opencode",
      anthropic: true,
      githubGitProxy: undefined,
    },
    {
      adapters: undefined,
      expectedAdapters: "opencode",
      anthropic: true,
      githubGitProxy: "http://127.0.0.1:18888",
    },
    {
      adapters: ["opencode", "claude"] as const,
      expectedAdapters: "opencode,claude",
      anthropic: false,
      githubGitProxy: undefined,
    },
  ])(
    "isolates host state with adapters $expectedAdapters",
    async ({ adapters, expectedAdapters, anthropic, githubGitProxy }) => {
      const registry = temporaryDirectory("unc-runtime-registry-");
      const fixture = temporaryDirectory("unc-runtime-launch-");
      const workdir = path.join(fixture, "workdir");
      const reposDir = path.join(workdir, "repos");
      const fakeAgentDir = path.join(workdir, "fake-agent");
      const binDir = path.join(fixture, "bin");
      const runtime = path.join(fixture, "unc-fixture");
      const capturedEnvironment = path.join(fixture, "child-environment");
      for (const directory of [workdir, reposDir, fakeAgentDir, binDir]) {
        mkdirSync(directory, { recursive: true });
      }
      vi.stubEnv("HTTPS_PROXY", "http://host-proxy.invalid:9999");
      vi.stubEnv("NO_PROXY", "github.com");
      vi.stubEnv("UNC_DOCKER_OWNED", "1");
      vi.stubEnv("UNC_DOCKER_SOCKET", "/run/shared/docker.sock");
      vi.stubEnv("DOCKER_HOST", "unix:///run/shared/docker.sock");
      vi.stubEnv("HOME", "/home/shared");
      vi.stubEnv("XDG_DATA_HOME", "/home/shared/xdg-data");
      vi.stubEnv("XDG_CONFIG_HOME", "/home/shared/xdg-config");
      vi.stubEnv("XDG_CACHE_HOME", "/home/shared/xdg-cache");
      vi.stubEnv("TMPDIR", "/tmp/shared");
      vi.stubEnv("CODEX_HOME", "/home/shared/codex");
      vi.stubEnv("CLAUDE_CONFIG_DIR", "/home/shared/claude");
      vi.stubEnv("UNC_RUNTIME_ADAPTERS", "codex");
      vi.stubEnv("UNC_UPSTREAM_CA_BUNDLE", "/host/unrelated-ca.pem");
      vi.stubEnv("ANTHROPIC_API_KEY", "host-anthropic-key");
      vi.stubEnv("UNC_E2E_SCENARIO_USER", "shared-user");
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "https://telemetry.shared.test");
      vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", "authorization=shared-secret");
      vi.stubEnv("OTEL_SERVICE_NAME", "shared-runtime");
      vi.stubEnv("HYPERDX_API_KEY", "shared-api-key");
      writeFileSync(
        runtime,
        `#!/bin/sh
env -0 > ${JSON.stringify(`${capturedEnvironment}.tmp`)}
mv ${JSON.stringify(`${capturedEnvironment}.tmp`)} ${JSON.stringify(capturedEnvironment)}
trap 'exit 0' TERM
while :; do sleep 1; done
`,
      );
      chmodSync(runtime, 0o755);

      const handle = await startRuntimeProcess({
        baseURL: BASE_URL,
        runtimeId: "runtime-env-test",
        apiKey: "api-key-test",
        workdir,
        reposDir,
        pathPrefix: binDir,
        fakeAgentDir,
        scenarioUser: "scenario-user",
        adapters,
        githubGitProxy,
        runtimeBinary: runtime,
        registryDirectory: registry,
      });
      const [recordName] = readdirSync(runtimeProcessDirectory(registry) ?? "");
      if (recordName === undefined) throw new Error("runtime process record missing");
      const runtimeRecord = readRuntimeProcessRecord(
        path.join(runtimeProcessDirectory(registry) ?? "", recordName),
      );
      // Read the environment captured after exec from an atomically published file.
      // /proc/<pid>/environ can change while setpriv execs the runtime.
      let childEnvironment: string[] = [];
      await vi.waitFor(() => {
        childEnvironment = readFileSync(capturedEnvironment, "utf8").split("\0").filter(Boolean);
        expect(childEnvironment).toContain("UNC_RUNTIME_API_KEY=api-key-test");
      });
      expect(runtimeRecord.runtimeId).toBe("runtime-env-test");
      if (githubGitProxy) {
        for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) {
          expect(childEnvironment).toContain(`${key}=${githubGitProxy}`);
        }
        expect(childEnvironment).toContain("NO_PROXY=127.0.0.1,localhost");
        expect(childEnvironment).toContain("no_proxy=127.0.0.1,localhost");
        expect(process.env.HTTPS_PROXY).toBe("http://host-proxy.invalid:9999");
        expect(process.env.NO_PROXY).toBe("github.com");
      }
      expect(childEnvironment).toContain(`UNC_RUNTIME_ADAPTERS=${expectedAdapters}`);
      expect(childEnvironment.includes("ANTHROPIC_API_KEY=host-anthropic-key")).toBe(anthropic);

      expect(process.env.UNC_DOCKER_OWNED).toBe("1");
      expect(childEnvironment).not.toContain("UNC_DOCKER_OWNED=1");
      expect(childEnvironment.every((entry) => !entry.startsWith("UNC_DOCKER_OWNED="))).toBe(true);
      expect(childEnvironment).toContain(
        `UNC_DOCKER_SOCKET=${path.join(workdir, ".docker-unavailable.sock")}`,
      );
      expect(childEnvironment.every((entry) => !entry.startsWith("DOCKER_HOST="))).toBe(true);
      expect(existsSync(path.join(workdir, ".docker-unavailable.sock"))).toBe(true);
      for (const [name, directory] of Object.entries({
        HOME: "home",
        XDG_DATA_HOME: "xdg-data",
        XDG_CONFIG_HOME: "xdg-config",
        XDG_CACHE_HOME: "xdg-cache",
        TMPDIR: "tmp",
        CODEX_HOME: "codex-home",
        CLAUDE_CONFIG_DIR: "claude-config",
      })) {
        const isolatedDirectory = path.join(workdir, directory);
        expect(childEnvironment).toContain(`${name}=${isolatedDirectory}`);
        expect(existsSync(isolatedDirectory)).toBe(true);
      }
      expect(childEnvironment).toContain("UNC_E2E_SCENARIO_USER=scenario-user");
      expect(childEnvironment.some((entry) => entry.startsWith("UNC_UPSTREAM_CA_BUNDLE="))).toBe(
        false,
      );
      expect(
        childEnvironment.every(
          (entry) => !entry.startsWith("OTEL_") && !entry.startsWith("HYPERDX_"),
        ),
      ).toBe(true);

      await handle.stop();
    },
  );

  it.each([
    { allowPrivateUpstreams: true, withCa: false },
    { allowPrivateUpstreams: false, withCa: true },
    { allowPrivateUpstreams: true, withCa: true },
  ])(
    "passes explicit upstream options $allowPrivateUpstreams/$withCa",
    async ({ allowPrivateUpstreams, withCa }) => {
      const registry = temporaryDirectory("unc-runtime-registry-");
      const fixture = temporaryDirectory("unc-runtime-upstreams-");
      const workdir = path.join(fixture, "workdir");
      const capture = path.join(fixture, "argv");
      const runtime = path.join(fixture, "unc-fixture");
      const caBundle = path.join(fixture, "fixture ca.pem");
      writeFileSync(
        runtime,
        `#!/bin/sh
printf '%s\\0' "$@" > ${JSON.stringify(`${capture}.tmp`)}
mv ${JSON.stringify(`${capture}.tmp`)} ${JSON.stringify(capture)}
trap 'exit 0' TERM
while :; do sleep 0.1; done
`,
      );
      chmodSync(runtime, 0o755);
      const handle = await startRuntimeProcess({
        baseURL: BASE_URL,
        runtimeId: "runtime-upstreams",
        apiKey: "synthetic-key",
        workdir,
        reposDir: path.join(workdir, "repos"),
        pathPrefix: fixture,
        fakeAgentDir: fixture,
        runtimeBinary: runtime,
        registryDirectory: registry,
        allowPrivateUpstreams,
        upstreamCaBundle: withCa ? caBundle : undefined,
      });
      try {
        await vi.waitFor(
          () => {
            expect(existsSync(capture)).toBe(true);
          },
          { timeout: 30_000 },
        );
        const argv = readFileSync(capture, "utf8").split("\0");
        expect(argv.includes("--allow-private-upstreams")).toBe(allowPrivateUpstreams);
        expect(argv.includes("--upstream-ca-bundle")).toBe(withCa);
        if (withCa) expect(argv[argv.indexOf("--upstream-ca-bundle") + 1]).toBe(caBundle);
      } finally {
        await handle.stop();
      }
    },
  );

  it("launches through setpriv, exports fake-agent state, and stops the process group", async () => {
    const registry = temporaryDirectory("unc-runtime-registry-");
    const fixture = temporaryDirectory("unc-runtime-launch-");
    const workdir = path.join(fixture, "workdir");
    const reposDir = path.join(workdir, "repos");
    const fakeAgentDir = path.join(workdir, "fake-agent");
    const binDir = path.join(fixture, "bin");
    const capture = path.join(fixture, "capture");
    const runtime = path.join(fixture, "unc-fixture");
    for (const directory of [workdir, reposDir, fakeAgentDir, binDir]) {
      mkdirSync(directory, { recursive: true });
    }
    writeFileSync(
      runtime,
      `#!/bin/sh\nprintf '%s\\n%s\\n%s\\n' "$UNC_E2E_FAKE_AGENT_DIR" "$PATH" "$*" > ${JSON.stringify(`${capture}.tmp`)}\nmv ${JSON.stringify(`${capture}.tmp`)} ${JSON.stringify(capture)}\ntrap 'exit 0' TERM\nwhile :; do sleep 1; done\n`,
    );
    chmodSync(runtime, 0o755);

    const handle = await startRuntimeProcess({
      baseURL: BASE_URL,
      runtimeId: "runtime-start-test",
      apiKey: "api-key-test",
      workdir,
      reposDir,
      pathPrefix: binDir,
      fakeAgentDir,
      runtimeBinary: runtime,
      registryDirectory: registry,
    });
    const recordsDirectory = runtimeProcessDirectory(registry) ?? "";
    const runtimeRecord = readRuntimeProcessRecord(
      path.join(recordsDirectory, readdirSync(recordsDirectory)[0] ?? ""),
    );
    try {
      await waitForFile(capture, {
        failure: () =>
          tokenIsAlive(runtimeRecord.child)
            ? null
            : `Runtime launcher pid ${String(runtimeRecord.pid)} exited`,
        stderr: () => "Runtime stderr is written to the test log",
      });
    } catch (error) {
      await handle.stop();
      throw error;
    }
    const [capturedFakeDir, capturedPath, capturedArgs] = readFileSync(capture, "utf8").split("\n");
    expect(capturedFakeDir).toBe(fakeAgentDir);
    expect(capturedPath?.startsWith(`${binDir}${path.delimiter}`)).toBe(true);
    expect(capturedArgs).toContain("connect --url ws://127.0.0.1:24444/ws/runtime");
    expect(capturedArgs).toContain("--mcp-url http://127.0.0.1:24444/mcp");
    expect(capturedArgs).toContain(`--workdir ${workdir} --repos-dir ${reposDir}`);
    expect(capturedArgs).not.toContain("--allow-private-upstreams");
    expect(capturedArgs).not.toContain("--upstream-ca-bundle");
    expect(handle.runtimeId).toBe("runtime-start-test");
    expect(readdirSync(runtimeProcessDirectory(registry) ?? "")).toHaveLength(1);

    await handle.stop();

    expect(existsSync(workdir)).toBe(false);
    expect(readdirSync(runtimeProcessDirectory(registry) ?? "")).toEqual([]);
  });

  it("kills the nested runtime and scripted agent when its test worker dies", async () => {
    const registry = temporaryDirectory("unc-runtime-registry-");
    const fixture = temporaryDirectory("unc-runtime-pdeath-");
    const workdir = path.join(fixture, "workdir");
    const reposDir = path.join(workdir, "repos");
    const fakeAgentDir = path.join(workdir, "fake-agent");
    const binDir = path.join(fixture, "bin");
    const runtimePidFile = path.join(fixture, "runtime.pid");
    const agentPidFile = path.join(fixture, "agent.pid");
    const agentLogFile = path.join(fixture, "agent.log");
    const readyFile = path.join(fixture, "ready");
    const runtime = path.join(fixture, "unc-fixture");
    const launcher = path.join(fixture, "launcher.ts");
    for (const directory of [workdir, reposDir, fakeAgentDir, binDir]) {
      mkdirSync(directory, { recursive: true });
    }
    copyFileSync(
      path.resolve(process.cwd(), "e2e/fake-agent/opencode.mjs"),
      path.join(binDir, "opencode"),
    );
    copyFileSync(
      path.resolve(process.cwd(), "e2e/fake-agent/scripted-agent.mjs"),
      path.join(binDir, "scripted-agent.mjs"),
    );
    copyFileSync(
      path.resolve(process.cwd(), "e2e/fake-agent/heartbeat.mjs"),
      path.join(binDir, "heartbeat.mjs"),
    );
    chmodSync(path.join(binDir, "opencode"), 0o755);
    writeFileSync(
      runtime,
      `#!/bin/sh
printf '%s' "$$" > ${JSON.stringify(runtimePidFile)}
setsid ${JSON.stringify(path.join(binDir, "opencode"))} serve > ${JSON.stringify(agentLogFile)} 2>&1 &
printf '%s' "$!" > ${JSON.stringify(agentPidFile)}
trap 'exit 0' TERM
while :; do sleep 1; done
`,
    );
    chmodSync(runtime, 0o755);
    writeFileSync(
      launcher,
      `import { writeFileSync } from "node:fs";
import { startRuntimeProcess } from ${JSON.stringify(path.resolve(process.cwd(), "e2e/harness/runtime-process.ts"))};
async function main() {
await startRuntimeProcess(${JSON.stringify({
        baseURL: BASE_URL,
        runtimeId: "runtime-pdeath-test",
        apiKey: "api-key-test",
        workdir,
        reposDir,
        pathPrefix: binDir,
        fakeAgentDir,
        runtimeBinary: runtime,
        registryDirectory: registry,
      })});
writeFileSync(${JSON.stringify(readyFile)}, "ready");
setInterval(() => {}, 1_000);
}
void main();
`,
    );

    const worker = spawn(process.execPath, ["--import", "tsx", launcher], {
      cwd: process.cwd(),
      stdio: ["ignore", "ignore", "pipe"],
    });
    workers.push(worker);
    const writer = observeProcess(worker);
    await Promise.all([
      waitForFile(readyFile, writer),
      waitForFile(runtimePidFile, writer),
      waitForFile(agentPidFile, writer),
    ]);
    await expect
      .poll(() => (existsSync(agentLogFile) ? readFileSync(agentLogFile, "utf8") : ""), {
        timeout: 30_000,
      })
      .toContain("opencode server listening on http://127.0.0.1:");
    const runtimePid = Number.parseInt(readFileSync(runtimePidFile, "utf8"), 10);
    const agentPid = Number.parseInt(readFileSync(agentPidFile, "utf8"), 10);
    const runtimeToken = ownerToken(runtimePid);
    const agentToken = ownerToken(agentPid);
    expect(runtimeToken).not.toBeNull();
    expect(agentToken).not.toBeNull();

    worker.kill("SIGKILL");
    await new Promise<void>((resolve) =>
      worker.once("exit", () => {
        resolve();
      }),
    );

    await expect
      .poll(() => (runtimeToken === null ? false : tokenIsAlive(runtimeToken)), { timeout: 5_000 })
      .toBe(false);
    await expect
      .poll(() => (agentToken === null ? false : tokenIsAlive(agentToken)), { timeout: 5_000 })
      .toBe(false);
  });
});
