/* oxlint-disable -- protocol fixtures narrow dynamic JSON through assertions */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_ERROR_KINDS as PROVIDER_ERROR_KINDS,
  type AgentErrorKind,
} from "@/lib/agent-error-kind";
import type { JsonObject } from "@/lib/json-value";
import { renderRead } from "@/server/mcp/render/reads";
import {
  AGENT_ERROR_DETAILS,
  AGENT_ERROR_KINDS,
  ScriptComposer,
  accepts,
  addsWorker,
  answersQuestion,
  asksAgent,
  asksUser,
  assigns,
  awaitsRelease,
  bagRef,
  agentIdentity,
  countPromptOccurrences,
  currentAgentBranch,
  callsTool,
  compacts,
  commits,
  crashes,
  createsChild,
  decidesFindings,
  decidesFindingAsGoalie,
  errors,
  editsFiles,
  finishesAssignment,
  listsTools,
  proposesDocument,
  readAgentAudit,
  readAgentPrompts,
  readAgentSession,
  readAgentSessionHistory,
  readAgentTurns,
  readsDocument,
  readsTodoFromNotice,
  readsMemories,
  recovers,
  releaseAll,
  requestsValidation,
  resolveScriptTurn,
  responds,
  resolvesFindings,
  script,
  stopsAgent,
  submitsPlan,
  submitsResult,
  updatesMemories,
  updatesFindings,
  writeAgentProgram,
  writesScratchFile,
} from "../../e2e/helpers/agent-script";
import { formatAnswerLine, formatAssignmentFinishedLine } from "@/server/engine/messages/delivery";
import { buildCoordinatorReviewPrompt } from "@/server/engine/messages/memory-review";
import {
  formatChildValidationSettlementNotice,
  formatGoalieValidationSettlementNotice,
} from "@/server/engine/messages/validation";
import { formatGoalPlanReviewNotice } from "@/server/engine/messages/notices";

const RUNTIME_RAISED_ERROR_KINDS = [
  "permission_prompt",
] as const satisfies readonly AgentErrorKind[];

const executable = resolve(import.meta.dirname, "../../e2e/fake-agent/opencode.mjs");
// Every poll waits on the fake process, which takes seconds per turn on a loaded runner.
// A passing poll still returns on its first match.
const UNDER_LOAD = { timeout: 30_000, interval: 20 };
const children: ChildProcessWithoutNullStreams[] = [];
const roots: string[] = [];
const servers: Server[] = [];
const rootSessions = new Map<string, string>();
const processSessions = new Map<string, string>();

async function startFake(
  root: string,
  mcp?: string,
  options: {
    branch?: string | null;
    cwd?: string;
    agentDir?: string;
    freshSession?: boolean;
    mcpServers?: Record<string, { url: string; headers?: Record<string, string> }>;
  } = {},
) {
  const config = join(root, `config-${String(Date.now())}-${String(Math.random())}`);
  await mkdir(config, { recursive: true });
  await writeFile(
    join(config, "opencode.json"),
    JSON.stringify({
      mcp: { unc: { url: mcp ?? "http://127.0.0.1:1/mcp" }, ...options.mcpServers },
    }),
  );
  const child = spawn(process.execPath, [executable], {
    cwd: options.cwd ?? root,
    env: {
      ...process.env,
      OPENCODE_CONFIG_DIR: config,
      UNC_AGENT_DIR: options.agentDir ?? root,
      UNC_E2E_FAKE_AGENT_DIR: root,
      UNC_E2E_FAKE_AGENT_BRANCH: options.branch === null ? "" : (options.branch ?? "branch"),
      UNC_E2E_SCENARIO_USER: "user_joe",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const banner = await new Promise<string>((done, reject) => {
    child.stdout.once("data", (chunk) => done(chunk.toString()));
    child.once("error", reject);
  });
  const match = /(http:\/\/127\.0\.0\.1:\d+)/.exec(banner);
  if (!match?.[1]) throw new Error(`bad banner: ${banner}`);
  const baseUrl = match[1];
  let sessionId = options.freshSession ? undefined : rootSessions.get(root);
  if (!sessionId) {
    const created = await (await fetch(`${baseUrl}/session`, { method: "POST" })).json();
    sessionId = created.id as string;
    rootSessions.set(root, sessionId);
  } else {
    const resumed = await fetch(`${baseUrl}/session/${sessionId}`);
    if (!resumed.ok) throw new Error(`resume failed: ${String(resumed.status)}`);
  }
  processSessions.set(baseUrl, sessionId);
  return { child, baseUrl, sessionId };
}

async function makeRoot(program: ReturnType<ScriptComposer["build"]>) {
  const root = await mkdtemp(join(tmpdir(), "unc-agent-script-"));
  roots.push(root);
  await mkdir(join(root, "scratch"), { recursive: true });
  await writeAgentProgram(root, "branch", program);
  return root;
}

async function stop(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((done) => child.once("exit", () => done()));
}

afterEach(async () => {
  await Promise.all(children.splice(0).map(stop));
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  rootSessions.clear();
  processSessions.clear();
});

async function subscribe(baseUrl: string) {
  const response = await fetch(`${baseUrl}/global/event`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("no SSE reader");
  let buffer = "";
  return async () => {
    for (;;) {
      const separator = buffer.indexOf("\n\n");
      if (separator >= 0) {
        const value = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const data = value.split("\n").find((line) => line.startsWith("data: "));
        const parsed = data ? JSON.parse(data.slice(6)) : undefined;
        if (
          parsed &&
          parsed.payload?.type !== "server.connected" &&
          parsed.payload?.type !== "server.heartbeat"
        )
          return parsed;
        // One network chunk can contain several SSE frames.
        continue;
      }
      const result = await reader.read();
      if (result.done) throw new Error("SSE ended");
      buffer += new TextDecoder().decode(result.value);
    }
  };
}

async function prompt(baseUrl: string, input: string) {
  return fetch(`${baseUrl}/session/${processSessions.get(baseUrl)}/prompt_async?directory=x`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parts: [{ type: "text", text: input }] }),
  });
}

async function stubMcp(handler: (name: string, args: any) => unknown) {
  const calls: Array<{ name: string; arguments: any }> = [];
  const authorizations: Array<string | undefined> = [];
  const clients: Array<string | string[] | undefined> = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    // Discovery is independent of the scripted tool-call assertions.
    if (rpc.method === "initialize") {
      response.setHeader("content-type", "application/json");
      response.setHeader("mcp-session-id", "fixture-session");
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            serverInfo: { name: "fixture", version: "1" },
          },
        }),
      );
      return;
    }
    if (rpc.method === "notifications/initialized") {
      response.writeHead(202).end();
      return;
    }
    if (rpc.method === "tools/list" && request.headers["mcp-session-id"] === "fixture-session") {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "read" }] } }),
      );
      return;
    }
    authorizations.push(request.headers.authorization);
    clients.push(request.headers["x-unc-client"]);
    const call =
      rpc.method === "tools/list"
        ? { name: "tools/list", arguments: rpc.params }
        : { name: rpc.params.name, arguments: rpc.params.arguments };
    calls.push(call);
    try {
      const value = handler(call.name, call.arguments);
      const text = typeof value === "string" ? value : JSON.stringify(value);
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: rpc.method === "tools/list" ? value : { content: [{ type: "text", text }] },
        }),
      );
    } catch (error) {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: `error: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
          },
        }),
      );
    }
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("stub MCP did not bind");
  return { url: `http://127.0.0.1:${String(address.port)}/mcp`, calls, authorizations, clients };
}

describe("ScriptComposer resolution", () => {
  it("keeps the release default and accepts only bounded extended timeouts", () => {
    expect(awaitsRelease("default")).toEqual({
      type: "awaitsRelease",
      name: "default",
      busy: false,
    });
    expect(awaitsRelease("long", { busy: true, timeoutMs: 100_000 })).toEqual({
      type: "awaitsRelease",
      name: "long",
      busy: true,
      timeoutMs: 100_000,
    });
    expect(() => awaitsRelease("short", { timeoutMs: 89_999 })).toThrow(/between 90000 and 120000/);
    expect(() => awaitsRelease("too-long", { timeoutMs: 120_001 })).toThrow(
      /between 90000 and 120000/,
    );
  });

  it("repeats only onEach matchers while workflow turns remain single-use", () => {
    const program = script()
      .onEach(/^idle nudge$/, responds("waiting"))
      .on(/^review$/, responds("reviewed"))
      .turn(responds("work"))
      .build();
    const cursor = { consumed: [] as number[] };
    expect(resolveScriptTurn(program, "idle nudge", cursor).index).toBe(0);
    expect(resolveScriptTurn(program, "idle nudge", cursor).index).toBe(0);
    expect(cursor.consumed).toEqual([]);
    expect(resolveScriptTurn(program, "review", cursor).index).toBe(1);
    expect(resolveScriptTurn(program, "work", cursor).index).toBe(2);
    expect(resolveScriptTurn(program, "review", cursor).matcher).toBe("fallback");
    expect(resolveScriptTurn(program, "unmatched", cursor).matcher).toBe("fallback");
    expect(resolveScriptTurn(program, "idle nudge", cursor).index).toBe(0);
    expect(cursor.consumed).toEqual([1, 2]);
  });

  it("consumes identical matched handlers in declaration order, then falls through positionally", () => {
    const program = script()
      .on(/answer/, responds("first"))
      .on(/answer/, responds("second"))
      .turn(responds("positional"))
      .build();
    const cursor = { consumed: [] as number[] };
    expect(resolveScriptTurn(program, "the answer", cursor).turn?.steps[0]).toMatchObject({
      text: "first",
    });
    expect(resolveScriptTurn(program, "the answer", cursor).turn?.steps[0]).toMatchObject({
      text: "second",
    });
    expect(resolveScriptTurn(program, "unmatched", cursor).turn?.steps[0]).toMatchObject({
      text: "positional",
    });
    expect(resolveScriptTurn(program, "exhausted", cursor)).toMatchObject({
      turn: null,
      matcher: "fallback",
    });
  });

  it("round trips through JSON without losing regular-expression flags", () => {
    const built = script()
      .on(/Hello[^]*world/im, responds("ok"))
      .build();
    const parsed = JSON.parse(JSON.stringify(built));
    expect(resolveScriptTurn(parsed, "hello\nworld", { consumed: [] }).turn).not.toBeNull();
  });

  it("matches production delivery formatters without anchoring batched input", () => {
    const assignment = formatAssignmentFinishedLine("dev_1", 4, "done", "abc123");
    const answer = formatAnswerLine("reviewer_1", null, 5, "ship it");
    const dream = buildCoordinatorReviewPrompt([]);
    const settlement = formatChildValidationSettlementNotice({
      passes: [
        {
          validationRef: "unc://demo/validation/7",
          requestedRoleSlug: "validator",
          requesterKind: "coordinator",
          summary: "clean",
          findings: [],
        },
      ],
    } as any);
    const program = script()
      .on(/\[assignment #\d+ finished]/, responds("assignment"))
      .on(/\[question #\d+ answered]/, responds("answer"))
      .on(/Session ending\. Review memories/, responds("dream"))
      .on(/reported on unc:\/\/demo\/validation\/7/, responds("validation"))
      .build();
    const cursor = { consumed: [] as number[] };
    for (const [line, expected] of [
      [assignment, "assignment"],
      [answer, "answer"],
      [dream, "dream"],
      [settlement, "validation"],
    ]) {
      expect(
        resolveScriptTurn(program, `queued first\n${line}`, cursor).turn?.steps[0],
      ).toMatchObject({ text: expected });
    }
  });

  it("refuses to construct an unknown error kind at compile time and scripts every provider kind", () => {
    // Runtime-raised kinds come from the turn-stall watchdog, not a provider
    // error, so no scripted provider failure can produce them.
    const runtimeRaised: readonly string[] = RUNTIME_RAISED_ERROR_KINDS;
    expect(AGENT_ERROR_KINDS).toEqual(
      PROVIDER_ERROR_KINDS.filter((kind) => !runtimeRaised.includes(kind)),
    );
    expect(Object.keys(AGENT_ERROR_DETAILS)).toEqual(AGENT_ERROR_KINDS);
  });
});

describe("scripted process persistence and protocol", () => {
  it("drains buffered SSE events and skips transport frames", async () => {
    const event = { payload: { type: "message.updated", properties: { info: { id: "cmp-1" } } } };
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        [
          { payload: { type: "server.connected" } },
          { payload: { type: "server.heartbeat" } },
          event,
        ]
          .map((value) => `data: ${JSON.stringify(value)}\n\n`)
          .join(""),
      );
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("SSE stub did not bind");
    const next = await subscribe(`http://127.0.0.1:${String(address.port)}`);
    expect(await next()).toEqual(event);
  });

  it.each(AGENT_ERROR_KINDS)("emits the exact %s classifier frame", async (kind) => {
    const root = await makeRoot(script().turn(errors(kind)).build());
    const { baseUrl, sessionId } = await startFake(root);
    const next = await subscribe(baseUrl);
    expect((await prompt(baseUrl, kind)).status).toBe(204);
    const event = await next();
    const expected = AGENT_ERROR_DETAILS[kind];
    expect(event).toEqual({
      payload: {
        type: "session.error",
        properties: {
          sessionID: sessionId,
          error: {
            name: expected.name,
            data: {
              message: expected.message,
              statusCode: expected.statusCode,
              ...(kind === "quota_exceeded" ? { isRetryable: false } : {}),
            },
          },
        },
      },
    });
  });

  it("persists a session and completed compactions across process replacement", async () => {
    const root = await makeRoot(script().turn(compacts()).build());
    const first = await startFake(root);
    const next = await subscribe(first.baseUrl);
    await prompt(first.baseUrl, "arm");
    expect((await next()).payload.properties.status.type).toBe("idle");
    expect(
      (
        await fetch(
          `${first.baseUrl}/session/${processSessions.get(first.baseUrl)}/summarize?directory=x`,
          { method: "POST" },
        )
      ).status,
    ).toBe(204);
    expect((await next()).payload.properties.info.id).toBe("cmp-1");
    expect((await next()).payload.properties.info.finish).toBe("stop");
    await stop(first.child);
    const second = await startFake(root);
    expect(
      await (
        await fetch(`${second.baseUrl}/session/${processSessions.get(second.baseUrl)}`)
      ).json(),
    ).toEqual({ id: first.sessionId, title: expect.stringMatching(/^New session - /) });
    const messages = await (
      await fetch(`${second.baseUrl}/session/${processSessions.get(second.baseUrl)}/message`)
    ).json();
    expect(messages.filter((row: any) => row.info.mode === "compaction")).toMatchObject([
      { info: { id: "cmp-1", mode: "compaction", finish: "stop" }, parts: [] },
    ]);
  });

  it("allocates two compaction ids and persists one row per completed compaction", async () => {
    const root = await makeRoot(
      script()
        .turn(
          compacts({ tokensAfter: 2_000 }),
          compacts({ tokensAfter: 1_000, duplicateCompleted: true }),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root);
    const next = await subscribe(baseUrl);
    await prompt(baseUrl, "arm both");
    await next();
    for (const expected of ["cmp-1", "cmp-2"]) {
      expect(
        (
          await fetch(`${baseUrl}/session/${processSessions.get(baseUrl)}/summarize`, {
            method: "POST",
          })
        ).status,
      ).toBe(204);
      expect((await next()).payload.properties.info).toMatchObject({ id: expected, finish: null });
      expect((await next()).payload.properties.info).toMatchObject({
        id: expected,
        finish: "stop",
      });
      if (expected === "cmp-2") expect((await next()).payload.properties.info.id).toBe("cmp-2");
    }
    await expect
      .poll(
        async () =>
          (
            await (await fetch(`${baseUrl}/session/${processSessions.get(baseUrl)}/message`)).json()
          ).filter((row: any) => row.info.mode === "compaction").length,
        UNDER_LOAD,
      )
      .toBe(2);
  });
});

describe("scripted session identity and history", () => {
  it("creates distinct sessions and keeps their titles and history separate", async () => {
    const root = await makeRoot(script().turn(responds("first response")).build());
    const first = await startFake(root);
    await prompt(first.baseUrl, "first input");
    await completedTurns(root);
    const created = await fetch(`${first.baseUrl}/session`, { method: "POST" });
    expect(created.status).toBe(200);
    const second = await created.json();
    expect(second.id).toEqual(expect.any(String));
    expect(second.id).not.toBe(first.sessionId);
    const patched = await fetch(`${first.baseUrl}/session/${first.sessionId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "original session" }),
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toEqual({ id: first.sessionId, title: "original session" });
    expect(second.title).toMatch(/^New session - \d{4}-\d{2}-\d{2}T/);
    expect(await (await fetch(`${first.baseUrl}/session/${second.id}`)).json()).toEqual({
      id: second.id,
      title: second.title,
    });
    expect(await (await fetch(`${first.baseUrl}/session/${second.id}/message`)).json()).toEqual([]);
    const original = await (
      await fetch(`${first.baseUrl}/session/${first.sessionId}/message`)
    ).json();
    expect(original.map((row: any) => row.parts[0].text)).toEqual([
      "first input",
      "first response",
    ]);
    expect((await readAgentSessionHistory(root, "branch")).createdIds).toEqual([
      first.sessionId,
      second.id,
    ]);
  });

  it.each([
    { method: "GET", suffix: "" },
    { method: "PATCH", suffix: "" },
    { method: "GET", suffix: "/message" },
    { method: "POST", suffix: "/prompt_async" },
  ])(
    "rejects $method on an unknown session$suffix without creating state",
    async ({ method, suffix }) => {
      const root = await makeRoot(script().turn(responds("valid response")).build());
      const { baseUrl, sessionId } = await startFake(root);
      const files = await readdir(join(root, "sessions"));
      const path = `/session/unknown-session${suffix}`;
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        ...(method === "GET"
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                title: "must not exist",
                parts: [{ type: "text", text: "rejected input" }],
              }),
            }),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "unknown session" });
      expect(await readdir(join(root, "sessions"))).toEqual(files);
      expect(await readAgentTurns(root, "branch")).toEqual([]);
      expect(await readAgentSession(root, "branch")).toMatchObject({ id: sessionId, messages: [] });
      expect((await readAgentSessionHistory(root, "branch")).resumedIds).toEqual([]);
      expect(await readAgentAudit(root, "branch")).toContainEqual(
        expect.objectContaining({ method, path, sessionId: "unknown-session", statusCode: 404 }),
      );
      expect(await readAgentPrompts(root, "branch")).toEqual([]);
      expect(await readAgentPrompts(root)).toEqual([]);
      await prompt(baseUrl, "accepted input");
      const turns = await completedTurns(root);
      expect(turns[0]).toMatchObject({ index: 0, input: "accepted input", error: null });
    },
  );

  it("resumes ordinary history and compactions through GET without creating a replacement session", async () => {
    const root = await makeRoot(
      script().turn(compacts(), responds("first reply")).turn(responds("second reply")).build(),
    );
    const first = await startFake(root);
    await prompt(first.baseUrl, "first question");
    await completedTurns(root);
    const summarize = await fetch(`${first.baseUrl}/session/${first.sessionId}/summarize`, {
      method: "POST",
    });
    expect(summarize.status).toBe(204);
    const history = async (baseUrl: string) =>
      (await (await fetch(`${baseUrl}/session/${first.sessionId}/message`)).json()) as any[];
    await expect.poll(async () => (await history(first.baseUrl)).length, UNDER_LOAD).toBe(3);
    const before = await history(first.baseUrl);
    expect(before.map((row) => row.info.role)).toEqual(["user", "assistant", "assistant"]);
    expect(before.filter((row) => row.info.mode === "compaction")).toMatchObject([
      { info: { id: "cmp-1", sessionID: first.sessionId, finish: "stop" }, parts: [] },
    ]);
    expect(before[1].info.parentID).toBe(before[0].info.id);
    for (const row of before) {
      expect(row.info.sessionID).toBe(first.sessionId);
      for (const part of row.parts) {
        expect(part).toMatchObject({
          sessionID: first.sessionId,
          messageID: row.info.id,
          type: "text",
        });
      }
    }
    expect(new Set(before.map((row) => row.info.id)).size).toBe(before.length);
    await stop(first.child);
    const second = await startFake(root);
    expect(second.sessionId).toBe(first.sessionId);
    expect(await history(second.baseUrl)).toEqual(before);
    expect(await readAgentSessionHistory(root, "branch")).toEqual({
      createdIds: [first.sessionId],
      resumedIds: [first.sessionId],
      processes: [
        { pid: first.child.pid, postCount: 1, createdIds: [first.sessionId], resumedIds: [] },
        { pid: second.child.pid, postCount: 0, createdIds: [], resumedIds: [first.sessionId] },
      ],
    });
    await prompt(second.baseUrl, "second question");
    expect((await completedTurns(root, 2)).map((row) => row.index)).toEqual([0, 1]);
    const after = await history(second.baseUrl);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(
      after.filter((row) => row.info.mode !== "compaction").map((row) => row.parts[0].text),
    ).toEqual(["first question", "first reply", "second question", "second reply"]);
    expect(after.filter((row) => row.info.mode === "compaction")).toHaveLength(1);
    expect(new Set(after.map((row) => row.info.id)).size).toBe(after.length);
    expect((await readAgentSession(root, "branch")).messages).toEqual(after);
    expect(await readAgentPrompts(root)).toEqual(await readAgentPrompts(root, "branch"));
    expect((await readAgentPrompts(root)).map((row) => row.promptText)).toEqual([
      "first question",
      "second question",
    ]);
  });

  it("binds simultaneous repo-less agents to spawn-owned programs independent of start order", async () => {
    const root = await makeRoot(script().turn(responds("unused fallback")).build());
    for (const [agent, branch, answer] of [
      ["41", "unc/first-1/coordinator", "first task only"],
      ["42", "unc/second-2/coordinator", "second task only"],
    ] as const) {
      await writeAgentProgram(root, branch, script().turn(responds(answer)).build());
      await mkdir(join(root, "agent-bindings"), { recursive: true });
      await writeFile(
        join(root, "agent-bindings", `${agent}.json`),
        JSON.stringify({ identity: branch }),
      );
      await mkdir(join(root, "agents", agent, "scratch"), { recursive: true });
    }
    const start = (agent: string) =>
      startFake(root, undefined, {
        branch: null,
        freshSession: true,
        agentDir: join(root, "agents", agent),
        cwd: join(root, "agents", agent, "scratch"),
      });
    const second = await start("42");
    const first = await start("41");
    await Promise.all([
      prompt(first.baseUrl, "first assignment"),
      prompt(second.baseUrl, "second assignment"),
    ]);
    for (const [branch, input] of [
      ["unc/first-1/coordinator", "first assignment"],
      ["unc/second-2/coordinator", "second assignment"],
    ] as const) {
      await expect
        .poll(async () => (await readAgentTurns(root, branch)).length, UNDER_LOAD)
        .toBe(1);
      expect((await readAgentTurns(root, branch))[0]).toMatchObject({ input, error: null });
    }
  });

  it("retains the session, program bag and cursor when a follow-up uses another worktree branch", async () => {
    const mcp = await stubMcp(() => "ref: checkpoint");
    const root = await makeRoot(
      script()
        .turn(
          callsTool("read", { ref: "initial" }, { saveAs: "checkpoint" }),
          responds("initial reply"),
        )
        .turn(callsTool("read", { ref: bagRef("checkpoint.ref") }), responds("follow-up reply"))
        .build(),
    );
    const initialWorktree = join(root, "initial-worktree");
    const followupWorktree = join(root, "followup-worktree");
    for (const [cwd, branch] of [
      [initialWorktree, "branch"],
      [followupWorktree, "branch-followup-1"],
    ] as const) {
      await mkdir(cwd);
      execFileSync("git", ["init", `--initial-branch=${branch}`], { cwd, stdio: "ignore" });
    }
    const first = await startFake(root, mcp.url, { cwd: initialWorktree, branch: null });
    await prompt(first.baseUrl, "initial input");
    await completedTurns(root);
    await stop(first.child);
    const second = await startFake(root, mcp.url, { cwd: followupWorktree, branch: null });
    expect(second.sessionId).toBe(first.sessionId);
    expect(agentIdentity(root, "branch-followup-1")).toBe("branch");
    expect(currentAgentBranch(root, "branch")).toBe("branch-followup-1");
    await prompt(second.baseUrl, "follow-up input");
    const turns = await completedTurns(root, 2);
    expect(turns.map((row) => ({ index: row.index, error: row.error }))).toEqual([
      { index: 0, error: null },
      { index: 1, error: null },
    ]);
    expect(await readAgentTurns(root, "branch-followup-1")).toEqual(turns);
    expect(mcp.calls.map((call) => call.arguments.ref)).toEqual(["initial", "checkpoint"]);
    const session = await readAgentSession(root, "branch-followup-1");
    expect(session).toMatchObject({
      id: first.sessionId,
      bag: { checkpoint: { ref: "checkpoint" } },
    });
    expect(session.messages.map((row: any) => row.parts[0].text)).toEqual([
      "initial input",
      "initial reply",
      "follow-up input",
      "follow-up reply",
    ]);
    const audit = await readAgentAudit(root, "branch-followup-1");
    expect(audit).toEqual(await readAgentAudit(root, "branch"));
    expect(audit.map((row) => row.sequence)).toEqual(audit.map((_, index) => index + 1));
    expect((await readAgentPrompts(root)).map((row) => row.branch)).toEqual([
      "branch",
      "branch-followup-1",
    ]);
    expect((await readAgentSessionHistory(root, "branch")).processes[1]).toMatchObject({
      pid: second.child.pid,
      postCount: 0,
      resumedIds: [first.sessionId],
    });
  });

  it("gives a retired validator fresh history while continuing its script cursor and bag", async () => {
    const mcp = await stubMcp(() => "ref: previous-pass");
    const root = await makeRoot(
      script()
        .turn(
          callsTool("read", { ref: "first-pass" }, { saveAs: "pass" }),
          responds("first validation complete"),
        )
        .turn(
          callsTool("read", { ref: bagRef("pass.ref") }),
          responds("second validation complete"),
        )
        .build(),
    );
    const first = await startFake(root, mcp.url);
    await prompt(first.baseUrl, "first validation");
    await completedTurns(root);
    const original = await readAgentSession(root, "branch");
    await stop(first.child);
    const second = await startFake(root, mcp.url, { freshSession: true });
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(await readAgentSession(root, "branch")).toMatchObject({
      id: second.sessionId,
      messages: [],
      bag: { pass: { ref: "previous-pass" } },
    });
    await prompt(second.baseUrl, "second validation");
    const turns = await completedTurns(root, 2);
    expect(turns.map((row) => ({ index: row.index, error: row.error }))).toEqual([
      { index: 0, error: null },
      { index: 1, error: null },
    ]);
    expect(mcp.calls.map((call) => call.arguments.ref)).toEqual(["first-pass", "previous-pass"]);
    const fresh = await readAgentSession(root, "branch");
    expect(fresh.messages.map((row: any) => row.parts[0].text)).toEqual([
      "second validation",
      "second validation complete",
    ]);
    const prior = await (
      await fetch(`${second.baseUrl}/session/${first.sessionId}/message`)
    ).json();
    expect(prior).toEqual(original.messages);
    expect((await readAgentSessionHistory(root, "branch")).processes).toEqual([
      { pid: first.child.pid, postCount: 1, createdIds: [first.sessionId], resumedIds: [] },
      { pid: second.child.pid, postCount: 1, createdIds: [second.sessionId], resumedIds: [] },
    ]);
  });
});

describe("coordination steps", () => {
  it("calls a custom alias from its config and keeps default calls on unc", async () => {
    const unc = await stubMcp(() => "unc-result");
    const custom = await stubMcp((name) =>
      name === "tools/list" ? { tools: [{ name: "echo" }] } : "custom-result",
    );
    const root = await makeRoot(
      script()
        .turn(
          listsTools({ alias: "customer", saveAs: "customerTools" }),
          callsTool("echo", {}, { alias: "customer", saveAs: "customResult" }),
          callsTool("read", {}, { saveAs: "uncResult" }),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, unc.url, {
      mcpServers: {
        customer: {
          url: custom.url,
          headers: { authorization: "Bearer {env:UNC_E2E_SCENARIO_USER}" },
        },
      },
    });
    await prompt(baseUrl, "call both configured MCP servers");
    const [turn] = await completedTurns(root);
    expect(turn?.error).toBeNull();
    expect(custom.calls.map((call) => call.name)).toEqual(["tools/list", "echo"]);
    expect(unc.calls.map((call) => call.name)).toEqual(["read"]);
    expect(custom.authorizations).toEqual(["Bearer user_joe", "Bearer user_joe"]);
    expect(unc.authorizations).toEqual([undefined]);
    expect(turn?.toolCalls[1]).toMatchObject({
      name: "echo",
      alias: "customer",
      result: "custom-result",
    });
    expect((await readAgentSession(root, "branch")).bag).toMatchObject({
      customerTools: ["echo"],
      customResult: "custom-result",
      uncResult: "unc-result",
    });
  });

  it("refuses a missing custom alias without falling back to unc", async () => {
    const unc = await stubMcp(() => "unc-result");
    const root = await makeRoot(
      script()
        .turn(callsTool("echo", {}, { alias: "missing" }))
        .build(),
    );
    const { baseUrl } = await startFake(root, unc.url);
    await prompt(baseUrl, "call a missing alias");
    expect((await completedTurns(root))[0]?.error).toContain("the missing MCP proxy URL is absent");
    expect(unc.calls).toEqual([]);
  });

  it("lists the connected MCP tools and records their names", async () => {
    const mcp = await stubMcp(() => ({
      tools: [{ name: "submit_plan" }, { name: "submit_result" }],
    }));
    const root = await makeRoot(
      script()
        .turn(
          listsTools({ saveAs: "availableTools" }),
          listsTools({ client: "workers" }),
          listsTools({ client: "todos" }),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "inspect available tools");
    expect((await completedTurns(root))[0]?.error).toBeNull();
    expect(mcp.calls).toEqual([
      { name: "tools/list", arguments: {} },
      { name: "tools/list", arguments: {} },
      { name: "tools/list", arguments: {} },
    ]);
    expect(mcp.clients).toEqual([undefined, "workers", "todos"]);
    expect((await readAgentSession(root, "branch")).bag.availableTools).toEqual([
      "submit_plan",
      "submit_result",
    ]);
    expect(
      (await readAgentAudit(root, "branch")).find((row) => row.path === "tools/list"),
    ).toMatchObject({ method: "MCP", toolNames: ["submit_plan", "submit_result"] });
  });

  it("rejects a malformed MCP tools/list reply without recording a list", async () => {
    const mcp = await stubMcp(() => ({ tools: [{ description: "missing name" }] }));
    const root = await makeRoot(script().turn(listsTools()).build());
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "inspect malformed tools");
    expect((await completedTurns(root))[0]?.error).toContain("invalid tool list");
    expect((await readAgentSession(root, "branch")).bag.tools).toBeUndefined();
    expect(
      (await readAgentAudit(root, "branch")).filter((row) => row.path === "tools/list"),
    ).toEqual([]);
  });

  it("captures committed HEAD and resolves it in finish_assignment", async () => {
    const mcp = await stubMcp((name) =>
      name === "list_todos" ? "yours:\n#7\tassignment\topen\nothers:\nnone" : "ok",
    );
    const root = await makeRoot(
      script()
        .turn(
          editsFiles({ "module.ts": "export const checked = true;\n" }),
          commits("test: inspect module", ["module.ts"], { saveHeadAs: "workerHead" }),
          finishesAssignment({ outcome: "Module inspected.", commitSha: bagRef("workerHead") }),
        )
        .build(),
    );
    const cwd = join(root, "repo");
    await mkdir(cwd);
    execFileSync("git", ["init", "--initial-branch=branch"], { cwd, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Scripted worker"], { cwd });
    execFileSync("git", ["config", "user.email", "scripted@example.test"], { cwd });
    const { baseUrl } = await startFake(root, mcp.url, { cwd });
    await prompt(baseUrl, "inspect the module");
    const turns = await completedTurns(root);
    expect(turns[0]?.error).toBeNull();
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect((await readAgentSession<{ workerHead: string }>(root, "branch")).bag.workerHead).toBe(
      sha,
    );
    expect(mcp.calls).toContainEqual({
      name: "finish_assignment",
      arguments: { id: 7, outcome: "Module inspected.", commit_sha: sha },
    });
  });

  it("does not capture HEAD or finish an assignment when commit fails", async () => {
    const mcp = await stubMcp(() => "ok");
    const root = await makeRoot(
      script()
        .turn(
          commits("test: missing file", ["missing.ts"], { saveHeadAs: "workerHead" }),
          finishesAssignment({ outcome: "Must not finish.", commitSha: bagRef("workerHead") }),
        )
        .build(),
    );
    const cwd = join(root, "repo");
    await mkdir(cwd);
    execFileSync("git", ["init", "--initial-branch=branch"], { cwd, stdio: "ignore" });
    const { baseUrl } = await startFake(root, mcp.url, { cwd });
    await prompt(baseUrl, "commit the missing file");
    const turns = await completedTurns(root);
    expect(turns[0]?.error).toContain("missing.ts");
    expect(
      (await readAgentSession<{ workerHead?: string }>(root, "branch")).bag.workerHead,
    ).toBeUndefined();
    expect(mcp.calls).toEqual([]);
  });

  it("turns submitted plan and result refs into completed assistant messages", async () => {
    const planRef = "unc://demo/plan/4-1";
    const resultRef = "unc://demo/result/5";
    const mcp = await stubMcp((name) =>
      name === "submit_plan"
        ? planRef
        : `${resultRef}\tattempt 1 (${resultRef}/attempt/1)\tsubmitted`,
    );
    const root = await makeRoot(
      script()
        .turn(submitsPlan("# Plan"))
        .turn(submitsResult("done", `Published ${resultRef}.`))
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    const next = await subscribe(baseUrl);
    // One reply: the announced message and text part, the streamed text, the
    // closing part, the usage update and the finished message.
    const reply = async () => {
      expect((await next()).payload.properties.status.type).toBe("busy");
      expect((await next()).payload.properties.info).toMatchObject({
        role: "assistant",
        finish: null,
      });
      expect((await next()).payload.properties.part).toMatchObject({ type: "text", text: "" });
      const { delta } = (await next()).payload.properties;
      expect((await next()).payload.properties.part).toMatchObject({ type: "text", text: delta });
      await next();
      expect((await next()).payload.properties.info).toMatchObject({
        role: "assistant",
        finish: "stop",
      });
      expect((await next()).payload.properties.status.type).toBe("idle");
      return delta;
    };

    await prompt(baseUrl, "plan");
    expect(await reply()).toContain(planRef);

    await prompt(baseUrl, "result");
    expect(await reply()).toBe(`Published ${resultRef}.`);
  });

  it("searches memories before reading the selected ids", async () => {
    const mcp = await stubMcp(() => ({}));
    const root = await makeRoot(
      script()
        .turn(readsMemories({ queries: ["tray thermostat"], ids: [4, 9] }))
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);

    await prompt(baseUrl, "read memories");
    await expect.poll(() => mcp.calls.length, UNDER_LOAD).toBe(3);

    expect(mcp.calls).toEqual([
      { name: "memory_search", arguments: { query: "tray thermostat" } },
      { name: "get_memory", arguments: { id: 4 } },
      { name: "get_memory", arguments: { id: 9 } },
    ]);
  });

  it.each(["spawned"])(
    "uses exact tool names and arguments and resolves a %s worker bag entry across turns",
    async (status) => {
      let list = 0;
      const mcp = await stubMcp((name) => {
        if (name === "add_worker") return `dev_1\t${status}`;
        if (name === "list_todos") {
          list++;
          return list === 1
            ? "yours:\n#7\tassignment\topen\nothers:\nnone"
            : "yours:\n#8\tquestion\topen\nothers:\nnone";
        }
        if (name === "assign" || name === "ask_agent") return "#3\tqueued";
        if (name === "ask_user") return "#3";
        if (name === "stop_agent") return "stopped dev_1";
        return "ok";
      });
      const root = await makeRoot(
        script()
          .turn(addsWorker({ agentId: "dev", assignments: ["implement"] }))
          .turn(
            assigns({ worker: "workers.dev[0]", content: "follow up" }),
            asksAgent({ worker: "workers.dev[0]", content: "status?" }),
            stopsAgent({ worker: "workers.dev[0]" }),
            asksUser({ content: "choose", choices: ["yes", "no"] }),
          )
          .turn(finishesAssignment({ outcome: "done" }))
          .turn(answersQuestion({ answer: "answered" }))
          .build(),
      );
      const { baseUrl } = await startFake(root, mcp.url);
      for (const input of ["add", "coordinate", "finish", "answer"]) {
        await prompt(baseUrl, input);
        await expect
          .poll(
            async () =>
              (await readFile(join(root, "turns", "branch.jsonl"), "utf8")).trim().split("\n")
                .length,
            UNDER_LOAD,
          )
          .toBe(["add", "coordinate", "finish", "answer"].indexOf(input) + 1);
      }
      expect(mcp.calls).toEqual([
        { name: "add_worker", arguments: { agent_id: "dev", n: 1, assignments: ["implement"] } },
        { name: "assign", arguments: { agent_id: "dev_1", content: "follow up" } },
        { name: "ask_agent", arguments: { agent_id: "dev_1", content: "status?" } },
        { name: "stop_agent", arguments: { agent_id: "dev_1" } },
        {
          name: "ask_user",
          arguments: {
            user: "user_joe",
            questions: [{ content: "choose", choices: ["yes", "no"] }],
          },
        },
        { name: "list_todos", arguments: {} },
        { name: "finish_assignment", arguments: { id: 7, outcome: "done" } },
        { name: "list_todos", arguments: {} },
        { name: "answer_question", arguments: { id: 8, answer: "answered" } },
      ]);
      expect(mcp.clients).toEqual([
        "workers",
        "todos",
        "todos",
        "workers",
        undefined,
        "todos",
        "todos",
        "todos",
        "todos",
      ]);
    },
  );

  it("fails rationale-only memory updates and still returns the session to idle", async () => {
    const root = await makeRoot(
      script()
        .turn(updatesMemories({ ref: "memory://3", rationale: "reason" }))
        .build(),
    );
    const { baseUrl } = await startFake(root);
    const next = await subscribe(baseUrl);
    await prompt(baseUrl, "update");
    expect((await next()).payload.properties.status.type).toBe("idle");
    await expect
      .poll(async () => {
        try {
          return JSON.parse((await readFile(join(root, "turns", "branch.jsonl"), "utf8")).trim())
            .error;
        } catch {
          return null;
        }
      }, UNDER_LOAD)
      .toContain("requires content or description");
  });

  it("parses assigned and settled findings from realistic production lines", async () => {
    const mcp = await stubMcp((name) =>
      name === "read"
        ? "finding: unc://demo/validation/7/1 | open\nfinding: unc://demo/validation/7/2 | open"
        : "ok",
    );
    const settlement = formatChildValidationSettlementNotice({
      passes: [
        {
          validationRef: "unc://demo/validation/7",
          requestedRoleSlug: "validator",
          requesterKind: "coordinator",
          summary: "two",
          findings: [],
        },
      ],
    } as any);
    const root = await makeRoot(
      script()
        .turn(resolvesFindings("assigned", "fixed"))
        .turn(decidesFindings("all", "fixed"))
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "finding: unc://demo/validation/6/3 | repair this");
    await expect.poll(() => mcp.calls.length, UNDER_LOAD).toBe(1);
    await prompt(baseUrl, settlement);
    await expect.poll(() => mcp.calls.length, UNDER_LOAD).toBe(4);
    expect(mcp.calls).toEqual([
      {
        name: "update_finding",
        arguments: { ref: "unc://demo/validation/6/3", outcome: "resolved", detail: "fixed" },
      },
      { name: "read", arguments: { ref: "unc://demo/validation/7" } },
      {
        name: "finding_decision",
        arguments: { ref: "unc://demo/validation/7/1", decision: "fixed" },
      },
      {
        name: "finding_decision",
        arguments: { ref: "unc://demo/validation/7/2", decision: "fixed" },
      },
    ]);
  });

  it("drives a goalie from child creation through Plan review to accept", async () => {
    const mcp = await stubMcp((name) => (name === "create_child" ? "unc://demo/task/2" : "ok"));
    const planRef = "unc://demo/plan/5-1";
    const refPattern = "unc://[^\\s]+/plan/\\d+-\\d+";
    const root = await makeRoot(
      script()
        .turn(
          createsChild({
            title: "Core dependency",
            assignment: "Build it",
            workflow: "Standard",
            requirePlanApproval: true,
          }),
        )
        .on(/requires your approval/, requestsValidation({ refPattern, assignment: "Check it" }))
        .on(/Validation round settled for Plan revision/, accepts({ refPattern }))
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "start");
    await expect.poll(() => mcp.calls.length, UNDER_LOAD).toBe(1);
    await prompt(
      baseUrl,
      formatGoalPlanReviewNotice(
        { ref: planRef, projectSlug: "demo", childNumber: 2 },
        { changes: [] },
      ),
    );
    await expect.poll(() => mcp.calls.length, UNDER_LOAD).toBe(2);
    await prompt(
      baseUrl,
      formatGoalieValidationSettlementNotice({
        targetKind: "plan",
        planRef,
        passes: [],
        changes: [],
        overAttemptCap: false,
      }),
    );
    await expect.poll(() => mcp.calls.length, UNDER_LOAD).toBe(3);
    expect(mcp.calls).toEqual([
      {
        name: "create_child",
        arguments: {
          title: "Core dependency",
          assignment: "Build it",
          workflow: "Standard",
          require_plan_approval: true,
          user_managed: false,
        },
      },
      { name: "request_validation", arguments: { ref: planRef, assignment: "Check it" } },
      { name: "accept", arguments: { ref: planRef } },
    ]);
  });

  it("records an MCP error and sends idle instead of leaving the session busy", async () => {
    const mcp = await stubMcp(() => {
      throw new Error("scripted MCP failure");
    });
    const root = await makeRoot(
      script()
        .turn(asksUser({ content: "blocked" }), recovers())
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    const next = await subscribe(baseUrl);
    await prompt(baseUrl, "fail");
    expect((await next()).payload.properties.status.type).toBe("idle");
    await expect
      .poll(
        async () =>
          JSON.parse((await readFile(join(root, "turns", "branch.jsonl"), "utf8")).trim()).error,
        UNDER_LOAD,
      )
      .toContain("scripted MCP failure");
  });

  it.each(["dev_1\tfailed: no capacity", "dev_1\tspawned\ndev_2\tfailed: no capacity"])(
    "fails the turn when add_worker includes a failed entry: %s",
    async (reply) => {
      const mcp = await stubMcp(() => reply);
      const root = await makeRoot(
        script()
          .turn(addsWorker({ agentId: "dev", assignments: ["implement"] }))
          .build(),
      );
      const { baseUrl } = await startFake(root, mcp.url);
      await prompt(baseUrl, "add");
      await expect
        .poll(async () => {
          try {
            return JSON.parse((await readFile(join(root, "turns", "branch.jsonl"), "utf8")).trim())
              .error;
          } catch {
            return null;
          }
        }, UNDER_LOAD)
        .toContain("failed entry");
    },
  );

  it.each([0, 2])("finishesAssignment refuses %i open assignments", async (count) => {
    const mcp = await stubMcp(() =>
      [
        "yours:",
        ...(count
          ? Array.from({ length: count }, (_, index) => `#${String(index + 1)}\tassignment\topen`)
          : ["none"]),
        "others:",
        "none",
      ].join("\n"),
    );
    const root = await makeRoot(
      script()
        .turn(finishesAssignment({ outcome: "done" }))
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "finish");
    await expect
      .poll(
        async () =>
          JSON.parse((await readFile(join(root, "turns", "branch.jsonl"), "utf8")).trim()).error,
        UNDER_LOAD,
      )
      .toContain(`expected one open todo, found ${String(count)}`);
  });
});

async function completedTurns(root: string, count = 1) {
  await expect
    .poll(async () => (await readAgentTurns(root, "branch")).length, UNDER_LOAD)
    .toBe(count);
  return readAgentTurns(root, "branch");
}

describe("behavioral case script steps", () => {
  it.each([
    { decision: "answer", option: 2 },
    { decision: "answer", answer: "Keep the existing child order." },
    { decision: "reject", comment: "This is outside the approved goal." },
  ] as const)(
    "sends goalie $decision decisions with the notice's exact finding ref",
    async (decision) => {
      const ref = "unc://demo/validation/12/3";
      const mcp = await stubMcp(() => "ok");
      const root = await makeRoot(script().turn(decidesFindingAsGoalie(decision)).build());
      const { baseUrl } = await startFake(root, mcp.url);
      await prompt(
        baseUrl,
        `Finding ${ref} needs owner review.\noption 1: Reorder\noption 2: Keep`,
      );
      const [record] = await completedTurns(root);
      expect(record?.error).toBeNull();
      expect(mcp.calls).toEqual([{ name: "finding_decision", arguments: { ref, ...decision } }]);
    },
  );

  it("uses explicit goalie refs and saved refs instead of another finding in the notice", async () => {
    const first = "unc://demo/validation/12/1";
    const saved = "unc://demo/validation/12/2";
    const mcp = await stubMcp((name) => (name === "read" ? `ref: ${saved}` : "ok"));
    const root = await makeRoot(
      script()
        .turn(
          readsDocument(saved, "finding"),
          decidesFindingAsGoalie({
            ref: first,
            decision: "answer",
            answer: "Use the first option.",
          }),
          decidesFindingAsGoalie({
            ref: bagRef("finding.ref"),
            decision: "reject",
            comment: "Duplicate.",
          }),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "Finding unc://demo/validation/99/9 needs owner review.");
    const [record] = await completedTurns(root);
    expect(record?.error).toBeNull();
    expect(mcp.calls).toEqual([
      { name: "read", arguments: { ref: saved } },
      {
        name: "finding_decision",
        arguments: { ref: first, decision: "answer", answer: "Use the first option." },
      },
      {
        name: "finding_decision",
        arguments: { ref: saved, decision: "reject", comment: "Duplicate." },
      },
    ]);
  });

  it.each(["No finding here.", "Validation unc://demo/validation/12 settled."])(
    "refuses a goalie decision without an exact finding in %s",
    async (input) => {
      const mcp = await stubMcp(() => "ok");
      const root = await makeRoot(
        script()
          .turn(decidesFindingAsGoalie({ decision: "answer", option: 1 }))
          .build(),
      );
      const { baseUrl } = await startFake(root, mcp.url);
      await prompt(baseUrl, input);
      const [record] = await completedTurns(root);
      expect(record?.error).toContain("turn input has no ref matching");
      expect(mcp.calls).toEqual([]);
    },
  );

  it("reads the owning-task todo ref from a delivery notice and saves the reply", async () => {
    const ref = "unc://owner-project/task/42/7";
    const reply = "path: /agent/owner-project/todo/42/7.md";
    const mcp = await stubMcp(() => reply);
    const root = await makeRoot(script().turn(readsTodoFromNotice("assignment")).build());
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(
      baseUrl,
      `Context unc://recipient/task/99\n[assignment #7] from coordinator: Read ${ref} for the full content and resolution. (use \`todos finish 7 --content TEXT\`)`,
    );
    const [record] = await completedTurns(root);
    expect(record?.error).toBeNull();
    expect(mcp.calls).toEqual([{ name: "read", arguments: { ref } }]);
    expect((await readAgentSession(root, "branch")).bag.assignment).toBe(reply);
  });

  it.each([
    "[assignment #7] from coordinator: Short assignment. (use `todos finish 7 --content TEXT`)",
    "Read unc://demo/task/42 for the full content and resolution.",
    "Read unc://demo/document/42-7 for the full content and resolution.",
    "Read unc://demo/task/42/7/8 for the full content and resolution.",
    "See unc://demo/task/42/7 elsewhere.",
  ])("refuses a missing or invalid todo read instruction: %s", async (input) => {
    const mcp = await stubMcp(() => "ok");
    const root = await makeRoot(script().turn(readsTodoFromNotice("assignment")).build());
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, input);
    const [record] = await completedTurns(root);
    expect(record?.error).toContain("turn input has no todo read instruction");
    expect(mcp.calls).toEqual([]);
  });

  it("records returned data and substitutes nested bag fields across turns", async () => {
    const saved = {
      ref: "unc://demo/document/1-2",
      nested: { successor_ref: "unc://demo/validation/2/3" },
      values: [null, false, 0],
    };
    const mcp = await stubMcp((name) => (name === "read" ? saved : { ok: true }));
    const root = await makeRoot(
      script()
        .turn(
          callsTool(
            "read",
            { ref: "unc://demo/document/1-1" },
            { alias: "custom", saveAs: "source" },
          ),
        )
        .turn(
          callsTool(
            "consume",
            {
              ref: bagRef("source.ref"),
              nested: [bagRef("source.nested.successor_ref"), { value: bagRef("source.values.0") }],
              falsy: [bagRef("source.values.1"), bagRef("source.values.2")],
            },
            { alias: "custom" },
          ),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url, {
      mcpServers: { custom: { url: mcp.url } },
    });
    await prompt(baseUrl, "read source");
    await completedTurns(root);
    await prompt(baseUrl, "consume source");
    const records = await completedTurns(root, 2);
    expect(records.map((record) => record.error)).toEqual([null, null]);
    expect(records[0]?.toolCalls).toEqual([
      {
        name: "read",
        alias: "custom",
        arguments: { ref: "unc://demo/document/1-1" },
        result: saved,
      },
    ]);
    expect(records[1]?.toolCalls).toEqual([
      {
        name: "consume",
        alias: "custom",
        arguments: {
          ref: saved.ref,
          nested: [saved.nested.successor_ref, { value: null }],
          falsy: [false, 0],
        },
        result: { ok: true },
      },
    ]);
  });

  it("records and saves an expected refusal then continues the same turn", async () => {
    const message =
      "cannot submit: plan must be approved by the user before this action is allowed";
    const expected = "plan must be approved by the user";
    const mcp = await stubMcp((name) => {
      if (name === "add_worker") throw new Error(message);
      return "ok";
    });
    const root = await makeRoot(
      script()
        .turn(
          callsTool(
            "add_worker",
            { agent_id: "dev" },
            { expectError: expected, saveAs: "refusal" },
          ),
          callsTool("read", { ref: bagRef("refusal.error") }),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "try worker");
    const [record] = await completedTurns(root);
    expect(record?.error).toBeNull();
    expect(record?.toolCalls).toEqual([
      {
        name: "add_worker",
        arguments: { agent_id: "dev" },
        error: `error: ${message}`,
        expectedError: expected,
      },
      { name: "read", arguments: { ref: `error: ${message}` }, result: "ok" },
    ]);
    expect(mcp.calls).toHaveLength(2);
  });

  it.each([
    { expected: undefined, refusal: "unexpected refusal", error: "unexpected refusal" },
    { expected: "plan must be approved", refusal: "different refusal", error: "different refusal" },
    {
      expected: "plan must be approved",
      refusal: null,
      error: "expected error containing: plan must be approved",
    },
  ])("ends a turn with an undeclared, mismatched or absent refusal: $error", async (input) => {
    const mcp = await stubMcp(() => {
      if (input.refusal !== null) throw new Error(input.refusal);
      return "ok";
    });
    const root = await makeRoot(
      script()
        .turn(
          callsTool("guarded", {}, input.expected ? { expectError: input.expected } : {}),
          callsTool("must_not_run", {}),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "refusal contract");
    const [record] = await completedTurns(root);
    expect(record?.error).toContain(input.error);
    expect(mcp.calls).toEqual([{ name: "guarded", arguments: {} }]);
    expect(record?.toolCalls).toHaveLength(1);
    expect(record?.toolCalls[0]).not.toHaveProperty("expectedError");
    expect(record?.toolCalls[0]).toHaveProperty(
      input.refusal === null ? "result" : "error",
      input.refusal === null ? { ok: true } : `error: ${input.refusal}`,
    );
  });

  it("writes a scratch input and substitutes its saved absolute path into MCP", async () => {
    const mcp = await stubMcp(() => "unc://demo/plan/1-1");
    const root = await makeRoot(
      script()
        .turn(
          writesScratchFile("plan.md", "# Exact scratch Plan\n", "planPath"),
          callsTool("submit_plan", { current_plan: null, path: bagRef("planPath") }),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "prepare scratch input");
    const [record] = await completedTurns(root);
    expect(record?.error).toBeNull();
    expect(await readFile(join(root, "scratch", "plan.md"), "utf8")).toBe("# Exact scratch Plan\n");
    expect(mcp.calls).toEqual([
      {
        name: "submit_plan",
        arguments: { current_plan: null, path: join(root, "scratch", "plan.md") },
      },
    ]);
  });

  it("rejects a scratch filename outside the scratch directory", async () => {
    const mcp = await stubMcp(() => "ok");
    const root = await makeRoot(
      script()
        .turn(writesScratchFile("../escaped.md", "outside"), callsTool("must_not_run", {}))
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "invalid scratch input");
    const [record] = await completedTurns(root);
    expect(record?.error).toBe("scratch file name must be a basename");
    expect(mcp.calls).toEqual([]);
    await expect(readFile(join(root, "escaped.md"), "utf8")).rejects.toHaveProperty(
      "code",
      "ENOENT",
    );
  });

  it("refuses a missing bag field before dispatching MCP", async () => {
    const mcp = await stubMcp(() => "ok");
    const root = await makeRoot(
      script()
        .turn(callsTool("read", { ref: bagRef("missing.ref") }), callsTool("must_not_run", {}))
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "missing field");
    const [record] = await completedTurns(root);
    expect(record?.error).toContain("bag lookup is empty: missing.ref");
    expect(mcp.calls).toEqual([]);
  });

  it("does not swallow a local bag error as a refusal or mutate the prior call", async () => {
    const mcp = await stubMcp(() => "ok");
    const root = await makeRoot(
      script()
        .turn(
          callsTool("successful", {}),
          callsTool("read", { ref: bagRef("missing.ref") }, { expectError: "bag lookup is empty" }),
          callsTool("must_not_run", {}),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "local error");
    const [record] = await completedTurns(root);
    expect(record?.error).toContain("bag lookup is empty: missing.ref");
    expect(mcp.calls).toEqual([{ name: "successful", arguments: {} }]);
    expect(record?.toolCalls[0]).not.toHaveProperty("expectedError");
  });

  it.each(["wont_fix", "needs_decision"] as const)(
    "forwards the %s rationale to every finding",
    async (decision) => {
      const refs = ["unc://demo/validation/7/1", "unc://demo/validation/7/2"];
      const comment = "Extend the approved task to repair the second input.";
      const mcp = await stubMcp((name) =>
        name === "read" ? refs.map((ref) => `finding: ${ref} | open`).join("\n") : "ok",
      );
      const root = await makeRoot(
        script()
          .turn(decidesFindings("all", decision, comment))
          .build(),
      );
      const { baseUrl } = await startFake(root, mcp.url);
      await prompt(baseUrl, "Findings reported on unc://demo/validation/7");
      const [record] = await completedTurns(root);
      expect(record?.error).toBeNull();
      expect(mcp.calls).toEqual([
        { name: "read", arguments: { ref: "unc://demo/validation/7" } },
        ...refs.map((ref) => ({ name: "finding_decision", arguments: { ref, decision, comment } })),
      ]);
    },
  );

  it("captures still-present successors and clears them after a resolved pass", async () => {
    const ref = "unc://demo/validation/7/1";
    const successor = "unc://demo/validation/8/1";
    const detail = "The disputed boundary still fails.";
    const mcp = await stubMcp((name, args) =>
      name === "update_finding"
        ? `${args.ref}\t${args.outcome}${args.outcome === "still_present" ? `\tsuperseded by ${successor}` : ""}`
        : "ok",
    );
    const root = await makeRoot(
      script()
        .turn(
          updatesFindings("assigned", "still_present", detail, { saveAs: "disputed" }),
          callsTool("read", { ref: bagRef("disputed.0.successor_ref") }),
          callsTool("read", { ref: bagRef("successorRefs.0") }),
        )
        .turn(
          updatesFindings([successor], "resolved", "The replacement is fixed."),
          callsTool("read", {
            updates: bagRef("findingUpdates"),
            successors: bagRef("successorRefs"),
          }),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, `finding: ${ref} | assigned`);
    await completedTurns(root);
    await prompt(baseUrl, `finding: ${successor} | assigned`);
    const records = await completedTurns(root, 2);
    expect(records.map((record) => record.error)).toEqual([null, null]);
    expect(mcp.calls).toEqual([
      { name: "update_finding", arguments: { ref, outcome: "still_present", detail } },
      { name: "read", arguments: { ref: successor } },
      { name: "read", arguments: { ref: successor } },
      {
        name: "update_finding",
        arguments: { ref: successor, outcome: "resolved", detail: "The replacement is fixed." },
      },
      {
        name: "read",
        arguments: { updates: [{ ref: successor, outcome: "resolved" }], successors: [] },
      },
    ]);
  });

  it("refuses an outside-pass finding before updating any selected finding", async () => {
    const assigned = "unc://demo/validation/7/1";
    const mcp = await stubMcp(() => "ok");
    const root = await makeRoot(
      script()
        .turn(
          updatesFindings(
            [assigned, "unc://demo/validation/99/1"],
            "still_present",
            "Still failing.",
          ),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, `finding: ${assigned} | assigned`);
    const [record] = await completedTurns(root);
    expect(record?.error).toContain("outside this pass assignment");
    expect(mcp.calls).toEqual([]);
  });

  it("reads a document, proposes a revision and submits the returned proposal ref", async () => {
    const documentRef = "unc://demo/document/4-2";
    const proposalRef = "unc://demo/document/4-2/proposal/1";
    const mcp = await stubMcp((name) =>
      name === "update_document"
        ? { ref: proposalRef }
        : name === "submit_result"
          ? "unc://demo/result/1\tattempt 1 (unc://demo/result/1/attempt/1)\tsubmitted"
          : `ref: ${documentRef}`,
    );
    const root = await makeRoot(
      script()
        .turn(
          readsDocument(documentRef),
          proposesDocument({
            ref: bagRef("document.ref"),
            body: "# Updated\n",
            title: "Spec",
            rationale: "Repair the disputed input.",
          }),
          submitsResult(
            {
              command_id: "proposal-attempt",
              summary: "Rebased spec.",
              include: [bagRef("proposal.ref")],
            },
            "R.",
          ),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "propose document");
    const [record] = await completedTurns(root);
    expect(record?.error).toBeNull();
    expect(mcp.calls).toEqual([
      { name: "read", arguments: { ref: documentRef } },
      {
        name: "update_document",
        arguments: {
          ref: documentRef,
          body: "# Updated\n",
          title: "Spec",
          rationale: "Repair the disputed input.",
        },
      },
      {
        name: "submit_result",
        arguments: {
          command_id: "proposal-attempt",
          summary: "Rebased spec.",
          include: [proposalRef],
        },
      },
    ]);
  });

  it("retains private channel owners and channel flags without mistaking owners for labels", async () => {
    const inventory = {
      channels: [
        {
          id: "private-owned",
          label: "Slack DM thread",
          privacy: "private",
          ownerName: "Alice Example",
          postable: true,
          side: false,
          result: false,
        },
        {
          id: "private-unowned",
          label: "Forge comments",
          privacy: "private",
          postable: false,
          side: true,
          result: false,
        },
        { id: "public", label: "owner team", postable: true, side: false, result: true },
      ],
    };
    const mcp = await stubMcp((name) =>
      name === "list_channels"
        ? "private-owned\tslack\tSlack DM thread\tprivate\towner Alice Example\n" +
          "private-unowned\tForge comments\tread-only\tprivate\tside\n" +
          "public\tslack\towner team\tgets Result"
        : "ok",
    );
    const root = await makeRoot(
      script()
        .turn(
          callsTool("list_channels", {}, { saveAs: "inventory" }),
          callsTool("probe_inventory", { channels: bagRef("inventory.channels") }),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "inspect private channel ownership");
    const [record] = await completedTurns(root);
    expect(record?.error).toBeNull();
    expect(record?.toolCalls[0]?.result).toEqual(inventory);
    expect(mcp.calls[1]).toEqual({ name: "probe_inventory", arguments: inventory });
  });

  it.each<{ label: string; data: JsonObject & { ref: string } }>([
    {
      label: "plan revision",
      data: {
        ref: "unc://demo/plan/2-3",
        path: "/tmp/plan.md",
        approval_status: "approved",
        updated_at: "2030-01-02T10:02:00Z",
      },
    },
    {
      label: "plan claim",
      data: {
        ref: "unc://demo/plan/2",
        task_ref: "unc://demo/task/4",
        cycle: 2,
        created_at: "2030-01-02T10:02:00Z",
        revisions: ["unc://demo/plan/2-1", "unc://demo/plan/2-2"],
      },
    },
    {
      label: "document",
      data: {
        ref: "unc://demo/document/4-2",
        title: "Spec",
        kind: "markdown",
        source: { placement: "task", task_ref: "unc://demo/task/4", backing: "local" },
        path: "/tmp/document.md",
        body: "# Body\nfile: /tmp/not-header.md\nref: unc://demo/document/99-1",
      },
    },
    {
      label: "artifact",
      data: {
        ref: "unc://demo/artifact/8",
        title: "Screenshot",
        path: "/tmp/screenshot.png",
        preview_path: "/tmp/preview.png",
      },
    },
    {
      label: "wireframe",
      data: {
        ref: "unc://demo/wireframe/8-2",
        title: "Proposal",
        path: "/tmp/wireframe.json",
        preview_url: "https://example.com/preview",
      },
    },
    {
      label: "result claim",
      data: {
        ref: "unc://demo/result/5",
        task_ref: "unc://demo/task/4",
        cycle: 2,
        state: "submitted",
        current_attempt_ref: "unc://demo/result/5/attempt/1",
        attempts: 1,
        created_at: "2030-01-02T10:02:00Z",
        updated_at: "2030-01-02T10:03:00Z",
      },
    },
    {
      label: "result attempt",
      data: {
        ref: "unc://demo/result/5/attempt/1",
        path: "/tmp/result.md",
        summary: "Ready",
      },
    },
  ])("keeps $label read headers available to saved bag consumers", async ({ data }) => {
    // Scenario scripts consume the headers; body/source are display content.
    const { body: _body, source: _source, ...expected } = data;
    const mcp = await stubMcp((name) => (name === "read" ? renderRead(data) : "ok"));
    const root = await makeRoot(
      script()
        .turn(
          callsTool("read", { ref: data.ref }, { saveAs: "read" }),
          callsTool(
            "probe_headers",
            Object.fromEntries(Object.keys(expected).map((key) => [key, bagRef(`read.${key}`)])),
          ),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "reuse the saved read headers");
    const [record] = await completedTurns(root);
    expect(record?.error).toBeNull();
    expect(mcp.calls[1]).toEqual({ name: "probe_headers", arguments: expected });
  });

  it("preserves the doc client's machine-readable diff fields for saved bag consumers", async () => {
    const diff = {
      document_ref: "unc://demo/document/4",
      from_ref: "unc://demo/document/4-1",
      to_ref: "unc://demo/document/4-2",
      path: "/tmp/document.diff",
      body: "-old\n+new",
    };
    const mcp = await stubMcp((name) => (name === "diff_document" ? diff : "ok"));
    const root = await makeRoot(
      script()
        .turn(
          callsTool("diff_document", { ref: diff.to_ref }, { saveAs: "diff" }),
          callsTool(
            "probe_diff",
            Object.fromEntries(Object.keys(diff).map((key) => [key, bagRef(`diff.${key}`)])),
          ),
        )
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    await prompt(baseUrl, "reuse the saved diff fields");
    const [record] = await completedTurns(root);
    expect(record?.error).toBeNull();
    expect(mcp.calls[1]).toEqual({ name: "probe_diff", arguments: diff });
  });

  it("overrides the remembered Plan ref for a new cycle and remembers its revision", async () => {
    let revision = 0;
    const refs = [
      "unc://demo/plan/1-1",
      "unc://demo/plan/2-1",
      "unc://demo/plan/2-2",
      "unc://demo/plan/2-3",
    ];
    const mcp = await stubMcp(() => refs[revision++]);
    const root = await makeRoot(
      script()
        .turn(submitsPlan("# First\n", "P."))
        .turn(submitsPlan("# New cycle\n", "P.", { currentPlan: null }))
        .turn(submitsPlan("# Repair\n", "P."))
        .turn(submitsPlan("# Exact ref\n", "P.", { currentPlan: refs[2] }))
        .build(),
    );
    const { baseUrl } = await startFake(root, mcp.url);
    for (let index = 0; index < 4; index++) {
      await prompt(baseUrl, `submit ${String(index)}`);
      const records = await completedTurns(root, index + 1);
      expect(records[index]?.error).toBeNull();
    }
    expect(mcp.calls.map((call) => call.arguments.current_plan)).toEqual([
      null,
      null,
      refs[1],
      refs[2],
    ]);
    expect(
      await Promise.all(mcp.calls.map((call) => readFile(call.arguments.path, "utf8"))),
    ).toEqual(["# First\n", "# New cycle\n", "# Repair\n", "# Exact ref\n"]);
  });

  it("serializes signal crashes, one error idle and mutually exclusive reset sources", () => {
    expect(crashes({ signal: "SIGKILL", gate: "lost" })).toEqual({
      type: "crashes",
      signal: "SIGKILL",
      gate: "lost",
    });
    expect(errors("auth_failure")).toEqual({
      type: "errors",
      kind: "auth_failure",
      thenIdle: true,
    });
    expect(errors("quota_exceeded", { retryAfterSeconds: 120 })).toMatchObject({
      retryAfterSeconds: 120,
      thenIdle: true,
    });
    expect(() =>
      errors("quota_exceeded", { resetAt: "2030-01-02T10:02:00Z", retryAfterSeconds: 120 }),
    ).toThrow("one quota reset source");
    expect(() => errors("quota_exceeded", { resetAt: "tomorrow" })).toThrow("RFC3339");
    expect(() => errors("quota_exceeded", { retryAfterSeconds: -1 })).toThrow("positive integer");
    expect(compacts({ tokensAfter: 2000, gate: "summary" })).toMatchObject({ gate: "summary" });
  });

  it.each([0, -1, 256, 1.5, Number.NaN])("rejects crash exitCode %s", (exitCode) => {
    expect(() => crashes({ exitCode })).toThrow("integer between 1 and 255");
  });

  it.each([undefined, "validator-lost"])(
    "persists the crashed turn and resumes after gate %s",
    async (gate) => {
      const mcp = await stubMcp(() => "ref: unc://demo/document/4-2");
      const root = await makeRoot(
        script()
          .turn(
            callsTool("read", { ref: "unc://demo/document/4-1" }, { saveAs: "source" }),
            crashes({ ...(gate ? { gate } : {}), exitCode: 23 }),
            callsTool("must_not_run", {}),
          )
          .turn(callsTool("read", { ref: bagRef("source.ref") }))
          .build(),
      );
      const { child, baseUrl } = await startFake(root, mcp.url);
      const exited = new Promise<number | null>((done) => child.once("exit", done));
      await prompt(baseUrl, "crash during validation");
      if (gate) {
        await expect
          .poll(
            () => readFile(join(root, "control", `${gate}.waiting`), "utf8").catch(() => ""),
            UNDER_LOAD,
          )
          .toBe("waiting\n");
        expect(child.exitCode).toBeNull();
        await releaseAll(root, [gate]);
      }
      expect(await exited).toBe(23);
      const records = await readAgentTurns(root, "branch");
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        index: 0,
        error: null,
        toolCalls: [{ name: "read", result: { ref: "unc://demo/document/4-2" } }],
      });
      expect(await readAgentAudit(root, "branch")).toContainEqual(
        expect.objectContaining({
          method: "PROCESS",
          path: "/process/exit",
          reason: "scripted-crash",
          exitCode: 23,
          pid: child.pid,
        }),
      );
      const replacement = await startFake(root, mcp.url);
      await prompt(replacement.baseUrl, "resume validation");
      const resumed = await completedTurns(root, 2);
      expect(resumed.map((record) => record.index)).toEqual([0, 1]);
      expect(resumed.map((record) => record.error)).toEqual([null, null]);
      expect(mcp.calls).toEqual([
        { name: "read", arguments: { ref: "unc://demo/document/4-1" } },
        { name: "read", arguments: { ref: "unc://demo/document/4-2" } },
      ]);
    },
  );
});

describe("script filesystem helpers", () => {
  it("counts every literal marker occurrence across prompt bodies", () => {
    const record = {
      identity: "agent",
      branch: "branch",
      pid: 1,
      sequence: 1,
      method: "POST",
      path: "/session/test/prompt_async",
    };
    const prompts = [
      { ...record, promptText: "marker.* marker.*" },
      { ...record, sequence: 2, promptText: "prefix marker.* suffix" },
      { ...record, sequence: 3 },
    ];
    expect(countPromptOccurrences(prompts, "marker.*")).toBe(3);
    expect(countPromptOccurrences(prompts, "absent")).toBe(0);
    expect(countPromptOccurrences([], "marker.*")).toBe(0);
    expect(() => countPromptOccurrences(prompts, "")).toThrow("Prompt marker must not be empty");
  });

  it("reads complete turns in order and ignores only the incomplete trailing row", async () => {
    const root = await makeRoot(script().build());
    await expect(readAgentTurns(root, "branch")).resolves.toEqual([]);
    const first = {
      index: 0,
      matcher: "positional",
      input: "first",
      steps: [],
      toolCalls: [],
      error: null,
    };
    const second = { ...first, index: 1, input: "second" };
    await mkdir(join(root, "turns"));
    await writeFile(
      join(root, "turns", "branch.jsonl"),
      `${JSON.stringify(first)}\n\n${JSON.stringify(second)}\n{"index":`,
    );
    await expect(readAgentTurns(root, "branch")).resolves.toEqual([first, second]);
    await writeFile(join(root, "turns", "branch.jsonl"), `${JSON.stringify(first)}\nmalformed\n`);
    await expect(readAgentTurns(root, "branch")).rejects.toBeInstanceOf(SyntaxError);
  });

  it("propagates filesystem errors other than a missing turn file", async () => {
    const root = await makeRoot(script().build());
    await mkdir(join(root, "turns", "branch.jsonl"), { recursive: true });
    await expect(readAgentTurns(root, "branch")).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("releases every named gate idempotently, including gates not yet awaited", async () => {
    const root = await makeRoot(script().build());
    const gates = new Set(["initial-commit", "validator-held"]);
    await releaseAll(root, gates);
    await releaseAll(root, gates);
    expect(
      await Promise.all([...gates].map((gate) => readFile(join(root, "control", gate), "utf8"))),
    ).toEqual(["released\n", "released\n"]);
  });
});
