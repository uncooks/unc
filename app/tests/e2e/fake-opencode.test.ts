/* oxlint-disable -- protocol fixtures narrow dynamic JSON through assertions */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  awaitsRelease,
  compacts,
  errors,
  crashes,
  configureAgentStartupFailure,
  readAgentAudit,
  release,
  responds,
  script,
  waitForAgentAudit,
  writeAgentProgram,
} from "../../e2e/helpers/agent-script";

import { mcpHandshake } from "../../e2e/fake-agent/scripted-agent.mjs";
import { HEARTBEAT_INTERVAL_MS, startHeartbeat } from "../../e2e/fake-agent/heartbeat.mjs";

const executable = resolve(import.meta.dirname, "../../e2e/fake-agent/opencode.mjs");
const children: ChildProcessWithoutNullStreams[] = [];
const roots: string[] = [];
const servers: Server[] = [];

async function start(
  program = script().build(),
  options: {
    branchOverride?: string | null;
    programBranch?: string;
    prompt?: string;
    root?: string;
    mcp?: { url: string; enabled?: boolean; headers?: Record<string, string> };
    proxyUrl?: string;
  } = {},
) {
  const root = options.root ?? (await mkdtemp(join(tmpdir(), "unc-fake-opencode-")));
  if (options.root === undefined) roots.push(root);
  await writeAgentProgram(root, options.programBranch ?? "branch", program);
  const config = join(root, "config");
  await mkdir(config, { recursive: true });
  await writeFile(
    join(config, "opencode.json"),
    JSON.stringify({
      mcp: { unc: options.mcp ?? { url: "http://127.0.0.1:1/mcp" } },
      agent: { primary: { prompt: options.prompt ?? "" } },
    }),
  );
  const child = spawn(process.execPath, [executable, "serve", "--port", "0"], {
    cwd: root,
    env: {
      ...process.env,
      OPENCODE_CONFIG_DIR: config,
      ...(options.proxyUrl ? { UNC_MCP_PROXY_URL: options.proxyUrl } : {}),
      UNC_E2E_FAKE_AGENT_DIR: root,
      ...(options.branchOverride === null
        ? {}
        : { UNC_E2E_FAKE_AGENT_BRANCH: options.branchOverride ?? "branch" }),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const banner = await new Promise<string>((resolveBanner, reject) => {
    let stdout = "";
    const timer = setTimeout(() => reject(new Error(`banner timeout: ${stdout}`)), 3_000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      const newline = stdout.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        resolveBanner(stdout.slice(0, newline + 1));
      }
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`fake exited before banner: ${String(code)}`));
    });
  });
  const match = /^opencode server listening on (http:\/\/127\.0\.0\.1:\d+)\n$/.exec(banner);
  if (!match?.[1]) throw new Error(`bad banner: ${banner}`);
  const baseUrl = match[1];
  const response = await fetch(`${baseUrl}/session`, { method: "POST" });
  expect(response.status).toBe(200);
  const { id: sessionId } = await response.json();
  expect(sessionId).toEqual(expect.any(String));
  expect(sessionId).not.toBe("");
  return { root, child, baseUrl, sessionId: sessionId as string, banner };
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((done) => child.once("exit", () => done())).catch(() => undefined);
    }
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
    ),
  );
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function collectFrames(
  url: string,
  count: number,
  action: () => Promise<void>,
  hangGuardMs = 7_000,
) {
  const controller = new AbortController();
  const response = await fetch(`${url}/global/event`, { signal: controller.signal });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("SSE response has no body");
  const frames: unknown[] = [];
  let buffer = "";
  const reading = (async () => {
    while (frames.length < count) {
      const result = await reader.read();
      if (result.done) break;
      buffer += new TextDecoder().decode(result.value);
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end < 0) break;
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = raw.split("\n").find((line) => line.startsWith("data: "));
        const parsed = data ? JSON.parse(data.slice(6)) : undefined;
        if (parsed && parsed.payload?.type !== "server.connected") frames.push(parsed);
      }
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([reading, action()]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("SSE frame timeout")), hangGuardMs);
      }),
    ]);
    return frames;
  } finally {
    clearTimeout(timer);
    controller.abort();
    await reading.catch(() => undefined);
    reader.releaseLock();
  }
}

describe("scripted opencode", () => {
  it.each([{}, { resetAt: "2030-01-02T10:02:00Z" }, { retryAfterSeconds: 120 }])(
    "emits quota data and one plain idle for %j",
    async (options) => {
      const { root, baseUrl, sessionId } = await start(
        script().turn(errors("quota_exceeded", options)).turn(responds("ok")).build(),
      );
      const send = async (text: string) => {
        await fetch(`${baseUrl}/session/${sessionId}/prompt_async`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ parts: [{ type: "text", text }] }),
        });
      };
      const frames = await collectFrames(baseUrl, 10, async () => {
        await send("fail");
        await expect
          .poll(
            async () =>
              (await readFile(join(root, "turns/branch.jsonl"), "utf8")).trim().split("\n").length,
          )
          .toBe(1);
        await send("recover");
      });
      const payloads = frames.map((frame: any) => frame.payload);
      expect(payloads.map((frame: any) => frame.type)).toEqual([
        "session.error",
        "session.status",
        "session.status",
        "message.updated",
        "message.part.updated",
        "message.part.delta",
        "message.part.updated",
        "session.updated",
        "message.updated",
        "session.status",
      ]);
      expect(payloads[1].properties.status).toEqual({ type: "idle" });
      expect(payloads[0].properties.error).toEqual({
        name: "APIError",
        data: {
          statusCode: 429,
          isRetryable: false,
          message:
            "resetAt" in options
              ? `Usage limit exceeded; resets at ${options.resetAt}`
              : "Usage limit exceeded",
          ...("retryAfterSeconds" in options ? { responseHeaders: { "retry-after": "120" } } : {}),
        },
      });
    },
  );

  it("audits a held summary after its 204 and emits completion only after release", async () => {
    const { root, baseUrl, sessionId } = await start(
      script()
        .turn(compacts({ tokensAfter: 1234, gate: "summary-held", duplicateCompleted: true }))
        .build(),
    );
    await fetch(`${baseUrl}/session/${sessionId}/prompt_async`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "arm" }] }),
    });
    await expect
      .poll(async () => readFile(join(root, "turns/branch.jsonl"), "utf8"))
      .toContain("compacts");
    const frames = await collectFrames(baseUrl, 4, async () => {
      const summarized = await fetch(`${baseUrl}/session/${sessionId}/summarize`, {
        method: "POST",
      });
      expect(summarized.status).toBe(204);
      await expect
        .poll(async () => readFile(join(root, "control/summary-held.waiting"), "utf8"))
        .toBe("waiting\n");
      const history = await (await fetch(`${baseUrl}/session/${sessionId}/message`)).json();
      expect(history.filter((message: any) => message.info.summary)).toEqual([]);
      await waitForAgentAudit(root, "branch", { path: `/session/${sessionId}/summarize` });
      await release(root, "summary-held");
    });
    expect(frames.map((frame: any) => frame.payload.type)).toEqual([
      "session.status",
      "message.updated",
      "message.updated",
      "message.updated",
    ]);
    expect((frames[2] as any).payload.properties.info).toEqual(
      (frames[3] as any).payload.properties.info,
    );
  });

  it("audits a SIGKILL and consumes a configured startup failure before listening", async () => {
    const root = await mkdtemp(join(tmpdir(), "unc-fake-failure-"));
    roots.push(root);
    await configureAgentStartupFailure(root, "branch", { count: 1, exitCode: 23 });
    await expect(start(script().build(), { root })).rejects.toThrow(
      "fake exited before banner: 23",
    );
    expect(await readAgentAudit(root, "branch")).toContainEqual(
      expect.objectContaining({ path: "/process/exit", reason: "startup-failure", exitCode: 23 }),
    );
    const replacement = await start(
      script()
        .turn(crashes({ signal: "SIGKILL" }))
        .build(),
      { root },
    );
    const exited = new Promise((resolve) =>
      replacement.child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    await fetch(`${replacement.baseUrl}/session/${replacement.sessionId}/prompt_async`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "crash" }] }),
    });
    expect(await exited).toEqual({ code: null, signal: "SIGKILL" });
    expect(await readAgentAudit(root, "branch")).toContainEqual(
      expect.objectContaining({
        path: "/process/exit",
        reason: "scripted-crash",
        signal: "SIGKILL",
        exitCode: null,
      }),
    );
  });

  it("records that a release gate is waiting before it can be opened", async () => {
    const { root, baseUrl, sessionId } = await start(
      script().turn(awaitsRelease("ready"), responds("released")).build(),
    );

    const response = await fetch(`${baseUrl}/session/${sessionId}/prompt_async`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "start" }] }),
    });
    expect(response.status).toBe(204);
    try {
      await expect
        .poll(async () => readFile(join(root, "control/ready.waiting"), "utf8"))
        .toBe("waiting\n");
    } finally {
      await release(root, "ready");
    }
    await expect
      .poll(async () => readFile(join(root, "turns/branch.jsonl"), "utf8"))
      .toContain('"index":0');
  });

  it("handles repeated matched notices across process replacement without repeating work", async () => {
    const program = script()
      .turn(responds("work"))
      .onEach(/^idle nudge$/, responds("waiting"))
      .build();
    const first = await start(program);
    const records = async () =>
      (await readFile(join(first.root, "turns/branch.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const send = async (
      provider: { baseUrl: string; sessionId: string },
      input: string,
      indices: number[],
    ) => {
      const { baseUrl, sessionId } = provider;
      const response = await fetch(`${baseUrl}/session/${sessionId}/prompt_async`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parts: [{ type: "text", text: input }] }),
      });
      expect(response.status).toBe(204);
      await expect.poll(async () => (await records()).map((row) => row.index)).toEqual(indices);
    };
    await send(first, "work", [0]);
    await send(first, "idle nudge", [0, 1]);
    await send(first, "idle nudge", [0, 1, 1]);
    first.child.kill("SIGTERM");
    await new Promise<void>((done) => first.child.once("exit", () => done()));
    const replacement = await start(program, { root: first.root });
    await send(replacement, "idle nudge", [0, 1, 1, 1]);
    await send(replacement, "work", [0, 1, 1, 1, -1]);
    await send(replacement, "unexpected", [0, 1, 1, 1, -1, -1]);
    expect((await records()).every((row) => row.error === null)).toBe(true);
  });

  it("records ordered provider requests and process replacements per branch", async () => {
    const branch = "task/coordinator";
    const first = await start(script().turn(responds("done")).build(), {
      branchOverride: branch,
      programBranch: branch,
    });
    const processStart = await waitForAgentAudit(first.root, branch, {
      method: "PROCESS",
      path: "/process/start",
    });
    expect(processStart).toMatchObject({ branch, pid: first.child.pid, sequence: 1 });

    await fetch(`${first.baseUrl}/session/${first.sessionId}/prompt_async`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "coordinator prompt" }] }),
    });
    const prompt = await waitForAgentAudit(first.root, branch, {
      afterSequence: processStart.sequence,
      pid: first.child.pid,
      method: "POST",
      path: `/session/${first.sessionId}/prompt_async`,
      promptText: /coordinator prompt/,
    });
    await fetch(`${first.baseUrl}/session/${first.sessionId}/abort`, { method: "POST" });
    const abort = await waitForAgentAudit(first.root, branch, {
      afterSequence: prompt.sequence,
      pid: first.child.pid,
      method: "POST",
      path: `/session/${first.sessionId}/abort`,
    });
    await fetch(`${first.baseUrl}/instance/dispose`, { method: "POST" });
    const dispose = await waitForAgentAudit(first.root, branch, {
      afterSequence: abort.sequence,
      pid: first.child.pid,
      method: "POST",
      path: "/instance/dispose",
    });

    first.child.kill("SIGTERM");
    const processExit = await waitForAgentAudit(first.root, branch, {
      afterSequence: dispose.sequence,
      pid: first.child.pid,
      method: "PROCESS",
      path: "/process/exit",
    });
    if (first.child.exitCode === null)
      await new Promise<void>((done) => first.child.once("exit", () => done()));

    const replacement = await start(script().build(), {
      branchOverride: branch,
      programBranch: branch,
      root: first.root,
    });
    const replacementStart = await waitForAgentAudit(first.root, branch, {
      afterSequence: processExit.sequence,
      pid: replacement.child.pid,
      method: "PROCESS",
      path: "/process/start",
    });
    expect(replacementStart.sequence).toBe(processExit.sequence + 1);
    expect(replacementStart.pid).not.toBe(processStart.pid);

    await fetch(`${replacement.baseUrl}/instance/dispose`, { method: "POST" });
    const replacementDispose = await waitForAgentAudit(first.root, branch, {
      afterSequence: replacementStart.sequence,
      pid: replacement.child.pid,
      path: "/instance/dispose",
    });
    const audit = await readAgentAudit(first.root, branch);
    expect(audit.map((record) => record.sequence)).toEqual(audit.map((_, index) => index + 1));
    expect(
      audit.some(
        (record) =>
          record.pid === replacement.child.pid &&
          record.path.endsWith("/prompt_async") &&
          record.sequence < replacementDispose.sequence,
      ),
    ).toBe(false);
  });

  it("keeps its branch identity while its worktree is detached at a reviewed commit", async () => {
    const branch = "unc/review-task-1/reviewer";
    const root = await mkdtemp(join(tmpdir(), "unc-fake-opencode-"));
    roots.push(root);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: root,
      });
    git("init", "-q", "-b", branch);
    git("commit", "-q", "--allow-empty", "-m", "base");
    // A sibling program the unbound fallback would otherwise pick.
    await writeAgentProgram(root, "unc/review-task-1/coordinator", script().build());
    // A validator spawned into a Result pass starts already detached.
    git("checkout", "-q", "--detach", "HEAD");
    const { baseUrl, sessionId } = await start(script().turn(responds("reviewed")).build(), {
      branchOverride: null,
      programBranch: branch,
      root,
    });
    const processStart = await waitForAgentAudit(root, branch, { path: "/process/start" });
    expect(processStart.branch).toBe(branch);

    // A re-verification moves from one detached commit to the next.
    git("commit", "-q", "--allow-empty", "-m", "fix");
    git("checkout", "-q", "--detach", "HEAD~1");
    await fetch(`${baseUrl}/session/${sessionId}/prompt_async`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "Run a review pass" }] }),
    });
    const prompt = await waitForAgentAudit(root, branch, {
      afterSequence: processStart.sequence,
      path: `/session/${sessionId}/prompt_async`,
      promptText: /Run a review pass/,
    });
    expect(prompt.branch).toBe(branch);
  });

  it("selects a repo-less agent program from its role handle", async () => {
    const { root, baseUrl, sessionId } = await start(
      script().turn(responds("repo-less turn")).build(),
      {
        branchOverride: null,
        programBranch: "unc/answer-task-1/coordinator",
        prompt: "You are @coordinator. Repo-less coordinator prompt.",
      },
    );

    await fetch(`${baseUrl}/session/${sessionId}/prompt_async`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "start" }] }),
    });

    await expect
      .poll(async () => readFile(join(root, "turns/unc/answer-task-1/coordinator.jsonl"), "utf8"))
      .toContain('"index":0');
  });

  it("prints one exact banner and exposes discovery and session endpoints", async () => {
    const { child, baseUrl, sessionId, banner } = await start();
    expect(banner).toMatch(/^opencode server listening on http:\/\/127\.0\.0\.1:\d+\n$/);
    await new Promise((done) => setTimeout(done, 50));
    expect(child.stdout.read()).toBeNull();
    expect(await (await fetch(`${baseUrl}/global/health`)).json()).toEqual({ healthy: true });
    expect(await (await fetch(`${baseUrl}/provider`)).json()).toEqual({
      connected: ["fake"],
      all: [
        {
          id: "fake",
          models: {
            scripted: {
              id: "scripted",
              limit: { context: 100_000, output: 10_000 },
              variants: {},
            },
          },
        },
      ],
    });
    expect(await (await fetch(`${baseUrl}/session/${sessionId}`)).json()).toEqual({
      id: sessionId,
      title: expect.stringMatching(/^New session - /),
    });
  });

  it("acknowledges prompt_async before executing and sends turn frames in order", async () => {
    const { baseUrl, sessionId } = await start(
      script().turn(responds("a streamed scripted response", 321)).build(),
    );
    const frames = await collectFrames(baseUrl, 8, async () => {
      const response = await fetch(`${baseUrl}/session/${sessionId}/prompt_async?directory=x`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parts: [{ type: "text", text: "hello" }] }),
      });
      expect(response.status).toBe(204);
    });
    expect(frames.map((item: any) => item.payload.type)).toEqual([
      "session.status",
      "message.updated",
      "message.part.updated",
      "message.part.delta",
      "message.part.updated",
      "session.updated",
      "message.updated",
      "session.status",
    ]);
    const payloads = frames.map((item: any) => item.payload.properties);
    expect(payloads[0].status.type).toBe("busy");
    // The in-flight message and its empty text part announce the reply before
    // the delta, which names that part; the part closes with the full text.
    expect(payloads[1].info.finish).toBeNull();
    expect(payloads[2].part).toMatchObject({ type: "text", text: "" });
    expect(payloads[3]).toMatchObject({
      messageID: payloads[1].info.id,
      partID: payloads[2].part.id,
      field: "text",
      delta: "a streamed scripted response",
    });
    expect(payloads[4].part).toMatchObject({
      id: payloads[2].part.id,
      text: "a streamed scripted response",
    });
    expect(payloads[6].info.tokens.total).toBe(321);
    expect(payloads[7].status.type).toBe("idle");
  }, 10_000);

  it("closes the SSE collector when its action rejects", async () => {
    const { baseUrl } = await start();
    const error = new Error("action failed");
    await expect(
      collectFrames(baseUrl, 1, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });

  it("opens the stream with server.connected and echoes a title PATCH as session.updated", async () => {
    const { baseUrl, sessionId } = await start();
    const created = await (await fetch(`${baseUrl}/session/${sessionId}`)).json();
    expect(created.title).toMatch(/^New session - \d{4}-\d{2}-\d{2}T/);
    const response = await fetch(`${baseUrl}/global/event`);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("SSE response has no body");
    const first = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(first).toContain('"type":"server.connected"');
    const [echo] = await collectFrames(baseUrl, 1, async () => {
      const patched = await fetch(`${baseUrl}/session/${sessionId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: created.title }),
      });
      expect(patched.status).toBe(200);
    });
    expect(echo).toMatchObject({
      payload: {
        type: "session.updated",
        properties: { info: { id: sessionId, title: created.title } },
      },
    });
  });

  it("sends a heartbeat through the real child SSE stream", async () => {
    const { baseUrl } = await start();
    const [heartbeat] = await collectFrames(baseUrl, 1, async () => undefined, 20_000);
    expect((heartbeat as any).payload.type).toBe("server.heartbeat");
    expect((heartbeat as any).payload.properties).toEqual({});
  }, 30_000);

  it("exits after its original parent dies", async () => {
    const root = await mkdtemp(join(tmpdir(), "unc-fake-parent-"));
    roots.push(root);
    const pidFile = join(root, "pid");
    const logFile = join(root, "log");
    const launcher = join(root, "launcher.mjs");
    // The launcher stays alive until the fake prints its banner, so the fake has
    // already captured the launcher as its original parent when the launcher exits.
    await writeFile(
      launcher,
      [
        `import { spawn } from "node:child_process";`,
        `import { openSync, readFileSync, writeFileSync } from "node:fs";`,
        `const log = ${JSON.stringify(logFile)};`,
        `const fd = openSync(log, "w");`,
        `const child = spawn(process.execPath, [${JSON.stringify(executable)}], { env: process.env, stdio: ["ignore", fd, fd] });`,
        `child.unref();`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        `const deadline = Date.now() + 10_000;`,
        `setInterval(() => {`,
        `  if (readFileSync(log, "utf8").includes("opencode server listening on")) process.exit(0);`,
        `  if (Date.now() > deadline) process.exit(1);`,
        `}, 20);`,
      ].join("\n"),
    );
    const parent = spawn(process.execPath, [launcher], {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const launcherExit = await new Promise<number | null>((done) =>
      parent.once("exit", (code) => done(code)),
    );
    expect(launcherExit, await readFile(logFile, "utf8").catch(() => "")).toBe(0);
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
    await expect
      .poll(
        () => {
          try {
            process.kill(pid, 0);
            return false;
          } catch {
            return true;
          }
        },
        { timeout: 10_000 },
      )
      .toBe(true);
  });
});

it("schedules heartbeats at 5000ms intervals, unreferences and stops once", () => {
  const events: { type: string; properties: Record<string, never> }[] = [];
  const emit = vi.fn(() => {
    events.push({ type: "server.heartbeat", properties: {} });
  });
  let callback: (() => void) | undefined;
  let interval = 0;
  let next = 0;
  const handle = setTimeout(() => undefined, 2_147_483_647);
  const unref = vi.spyOn(handle, "unref");
  const clear = vi.fn((timer: NodeJS.Timeout) => {
    expect(timer).toBe(handle);
    callback = undefined;
  });
  const stop = startHeartbeat(emit, {
    setInterval: (tick, ms) => {
      callback = tick;
      interval = ms;
      next = ms;
      return handle;
    },
    clearInterval: clear,
  });
  const advanceTo = (now: number) => {
    while (callback && next <= now) {
      next += interval;
      callback();
    }
  };
  try {
    expect(HEARTBEAT_INTERVAL_MS).toBe(5000);
    expect(interval).toBe(5000);
    expect(unref).toHaveBeenCalledOnce();
    advanceTo(4999);
    expect(emit).not.toHaveBeenCalled();
    advanceTo(5000);
    expect(emit).toHaveBeenCalledOnce();
    advanceTo(10000);
    expect(events).toEqual([
      { type: "server.heartbeat", properties: {} },
      { type: "server.heartbeat", properties: {} },
    ]);
    stop();
    stop();
    expect(clear).toHaveBeenCalledOnce();
    advanceTo(20000);
    expect(emit).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    clearTimeout(handle);
    unref.mockRestore();
  }
});

async function discoveryServer(
  options: { sse?: boolean; failInit?: boolean; empty?: boolean; hangInit?: boolean } = {},
) {
  const requests: {
    method: string;
    id?: string;
    params?: { protocolVersion?: string };
    session?: string;
    protocol?: string;
    authorization?: string;
  }[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push({
      ...rpc,
      session: request.headers["mcp-session-id"],
      protocol: request.headers["mcp-protocol-version"],
      authorization: request.headers.authorization,
    });
    if (options.hangInit) return;
    if (rpc.method === "notifications/initialized") {
      response.writeHead(202).end();
      return;
    }
    const result =
      rpc.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: {},
            serverInfo: { name: "fixture", version: "1" },
          }
        : { tools: options.empty ? [] : [{ name: "read" }] };
    if (rpc.method === "initialize") response.setHeader("mcp-session-id", "discovered-session");
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: rpc.id,
      ...(options.failInit ? { error: { code: -32603, message: "unavailable" } } : { result }),
    });
    response.setHeader("content-type", options.sse ? "text/event-stream" : "application/json");
    response.end(options.sse ? `event: message\ndata: ${body}\n\n` : body);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP fixture did not listen");
  return { url: `http://127.0.0.1:${String(address.port)}/mcp`, requests };
}

describe("MCP discovery", () => {
  it.each([false, true])("discovers lazily once on GET /mcp, SSE=%s", async (sse) => {
    const upstream = await discoveryServer({ sse });
    const { baseUrl, root } = await start(script().build(), {
      mcp: { url: upstream.url, headers: { authorization: "Bearer fixture" } },
    });
    expect(upstream.requests).toEqual([]);
    const statuses = await Promise.all([fetch(`${baseUrl}/mcp`), fetch(`${baseUrl}/mcp`)]);
    for (const response of statuses)
      expect(await response.json()).toEqual({ unc: { status: "connected" } });
    expect(upstream.requests.map((request) => request.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    expect(upstream.requests[0]?.params?.protocolVersion).toBe("2024-11-05");
    expect(upstream.requests[0]?.session).toBeUndefined();
    for (const request of upstream.requests.slice(1)) {
      expect(request.session).toBe("discovered-session");
      expect(request.protocol).toBe("2025-03-26");
    }
    expect(upstream.requests[1]?.id).toBeUndefined();
    expect(upstream.requests.every((request) => request.authorization === "Bearer fixture")).toBe(
      true,
    );
    expect((await readAgentAudit(root, "branch")).some((row) => row.method === "MCP")).toBe(false);
  });

  it("initializes on first prompt when no status was requested", async () => {
    const upstream = await discoveryServer();
    const { baseUrl, sessionId } = await start(script().turn(responds("ok")).build(), {
      mcp: { url: upstream.url },
    });
    const response = await fetch(`${baseUrl}/session/${sessionId}/prompt_async`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "hello" }] }),
    });
    expect(response.status).toBe(204);
    expect(upstream.requests.map((request) => request.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    expect(await (await fetch(`${baseUrl}/mcp`)).json()).toEqual({ unc: { status: "connected" } });
    expect(upstream.requests).toHaveLength(3);
  });

  it.each([{ failInit: true }, { empty: true }])(
    "reports failed discovery without exiting: %j",
    async (options) => {
      const upstream = await discoveryServer(options);
      const { baseUrl } = await start(script().build(), { mcp: { url: upstream.url } });
      expect(await (await fetch(`${baseUrl}/mcp`)).json()).toEqual({ unc: { status: "failed" } });
      expect(await (await fetch(`${baseUrl}/global/health`)).json()).toEqual({ healthy: true });
    },
  );

  it("keeps disabled unc from falling back to the environment proxy", async () => {
    const upstream = await discoveryServer();
    const { baseUrl } = await start(script().build(), {
      mcp: { url: upstream.url, enabled: false },
      proxyUrl: upstream.url.replace(/\/mcp$/, ""),
    });
    expect(await (await fetch(`${baseUrl}/mcp`)).json()).toEqual({ unc: { status: "disabled" } });
    expect(upstream.requests).toEqual([]);
  });

  it("keeps HTTP live during discovery and bounds an unresponsive initialize", async () => {
    const upstream = await discoveryServer({ hangInit: true });
    const { baseUrl } = await start(script().build(), { mcp: { url: upstream.url } });
    const status = fetch(`${baseUrl}/mcp`);
    await expect.poll(() => upstream.requests.length).toBe(1);
    expect(await (await fetch(`${baseUrl}/global/health`)).json()).toEqual({ healthy: true });
    expect(await (await status).json()).toEqual({ unc: { status: "failed" } });
    expect(upstream.requests.map((request) => request.method)).toEqual(["initialize"]);
  }, 15000);

  it("serializes overlapping handshakes", async () => {
    const upstream = await discoveryServer();
    await Promise.all([mcpHandshake(upstream), mcpHandshake(upstream)]);
    expect(upstream.requests.map((request) => request.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
  });
});
