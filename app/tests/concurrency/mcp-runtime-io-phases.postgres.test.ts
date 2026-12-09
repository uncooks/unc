import { agentManagerAuthoritySql } from "@/server/engine/manager-authority";
import { insertTaskEventRow, collectTaskEventPublication } from "@/server/engine/events";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { stageWriteHooks } from "@/server/engine/memory/stage-store";
import { seedMemoryStageFixture, stagedWrite } from "../helpers/memory-stage-postgres";
import { testCompletionAuthority } from "../helpers/runtime-signal";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { mcpTaskState } from "../helpers/fixtures";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { formatArtifactRef } from "@/lib/unc-ref";
import type { JsonValue } from "@/lib/json-value";
import { agents, artifacts, events, runtimes, tasks, userApiTokens } from "@/server/db/schema";
import { withRuntimeMcpIoMutationPhases } from "@/server/mcp/mutation-authority";
import { generatePat } from "@/server/mcp/pat";
import {
  errText,
  okJson,
  type RunRuntimeIoMutationTool,
  type RunTool,
} from "@/server/mcp/register-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { resolvePatSession } from "@/server/mcp/session";
import { registerDevServerTools } from "@/server/mcp/tools/dev-server";
import { resolveArtifactWaiter } from "@/server/runtime/artifact-waiter";
import { CommandAckRejectedError, type sendRuntimeCommand } from "@/server/runtime/commands";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import {
  resolveDevServerWaiter,
  completeDevServerRequest,
} from "@/server/runtime/dev-server-waiter";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

vi.mock("@/server/engine/memory/embedding/embed", async (original) => ({
  ...(await original<typeof import("@/server/engine/memory/embedding/embed")>()),
  embed: (texts: readonly string[]) =>
    Promise.resolve(texts.map(() => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)))),
  embedOne: () => Promise.resolve(Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0))),
}));

type Handler = (input: Record<string, JsonValue>) => Promise<{
  content: { type: "text"; text: string }[];
  isError?: true;
}>;

function captureServer(): { server: McpServer; handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: object, handler: Handler) {
      handlers.set(name, handler);
      return {};
    },
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- test server implements only the registration boundary this spec calls.
  } as unknown as McpServer;
  return { server, handlers };
}

const passthroughRunTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as JsonValue);

function errorMessage(result: Awaited<ReturnType<Handler>>): string {
  const value = JSON.parse(result.content[0]?.text ?? "{}") as { error?: string };
  return value.error ?? "";
}

describePostgres("runtime-awaiting MCP phase authorization", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let actor: PostgresSession;
  let signal: PostgresSession;
  let takeover: PostgresSession;
  let fixture: ProjectFixture;
  let taskId: string;
  let runtimeId: string;
  let replacementRuntimeId: string;
  let agentId: number;
  let patAgentId: number;
  let patRaw: string;
  let generation = 0;
  let incarnation = crypto.randomUUID();
  let artifactSeq = 0;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "mcp-runtime-io", schema: { kind: "app" } });
    seed = await env.session("runtime io seeder");
    actor = await env.session("runtime io mcp actor");
    signal = await env.session("runtime io signal writer");
    takeover = await env.session("runtime io takeover");
    fixture = await seedProjectFixture(seed);
    taskId = await insertTaskWithBaselineState(seed, fixture, { number: 1, slug: "runtime-io" });
    runtimeId = `runtime-${ulid()}`;
    replacementRuntimeId = `runtime-${ulid()}`;
    await seed.db.insert(runtimes).values([
      {
        id: runtimeId,
        accountId: fixture.accountId,
        name: runtimeId,
        apiKeyHash: "0".repeat(64),
        status: "connected",
      },
      {
        id: replacementRuntimeId,
        accountId: fixture.accountId,
        name: replacementRuntimeId,
        apiKeyHash: "1".repeat(64),
        status: "connected",
      },
    ]);
    await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, taskId));
    const [agent] = await seed.db
      .insert(agents)
      .values({
        taskId,
        runtimeId,
        roleId: fixture.roleId,
        state: "working",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/tmp/runtime-io",
        branchName: "runtime-io",
        wireName: "coordinator",
        executionGeneration: generation,
        turnIncarnationId: incarnation,
      })
      .returning({ id: agents.id });
    if (!agent) throw new Error("agent insert failed");
    agentId = agent.id;
    const managerTaskId = await insertTaskWithBaselineState(seed, fixture, {
      number: 2,
      slug: "pat-runtime-io",
    });
    await seed.db
      .update(tasks)
      .set({ kind: "manager", workflowId: null, runtimeId })
      .where(eq(tasks.id, managerTaskId));
    const [patAgent] = await seed.db
      .insert(agents)
      .values({
        taskId: managerTaskId,
        runtimeId,
        roleId: fixture.roleId,
        source: "client_mcp",
        state: "working",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/tmp/runtime-io",
        branchName: "pat-runtime-io",
        wireName: "manager",
        executionGeneration: generation,
        turnIncarnationId: incarnation,
      })
      .returning({ id: agents.id });
    if (!patAgent) throw new Error("PAT agent insert failed");
    patAgentId = patAgent.id;
    await seed.query(
      "INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'admin', now())",
      [ulid(), fixture.accountId, fixture.userId],
    );
    const pat = generatePat();
    patRaw = pat.raw;
    await seed.db.insert(userApiTokens).values({
      id: ulid(),
      userId: fixture.userId,
      accountId: fixture.accountId,
      projectId: fixture.projectId,
      agentId: patAgentId,
      label: "runtime-I/O authority PAT",
      tokenPrefix: pat.prefix,
      tokenLastFour: pat.lastFour,
      tokenHash: pat.hash,
    });
    const resolvedPat = await resolvePatSession(seed.db, pat.raw);
    if (!resolvedPat) throw new Error("PAT session resolution failed");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  function session(source: ResolvedMcpSession["source"] = "runtime"): ResolvedMcpSession {
    return {
      agentId,
      roleId: fixture.roleId,
      agentWire: "coordinator",
      taskId,
      taskNumber: 1,
      taskWire: "task_1",
      projectId: fixture.projectId,
      projectSlug: fixture.projectId,
      projectWire: `project_${fixture.projectId}`,
      accountId: fixture.accountId,
      role: "coordinator",
      isValidator: false,
      agentState: "working",
      agentRuntimeId: runtimeId,
      executionGeneration: generation,
      taskKind: "regular",
      taskOrigin: "ui",
      taskDeliveryCode: "required",
      taskState: mcpTaskState("running"),
      requirePlanApproval: false,
      validationEffort: "off",
      workflowId: fixture.workflowId,
      solo: true,
      source,
      isGoalie: false,
      scopeTaskId: null,
      scopeProjectId: null,
      goalEscalationTaskId: null,
      memoryEnabled: true,
      memoryLinkedProjectAvailable: false,
      invocationScope: {
        runtimeCallId: null,
        mcpSessionId: `mcp-session-${String(agentId)}`,
        credentialNonce: `spawn-${String(agentId)}`,
      },
    };
  }

  function phasedRunner(current: ResolvedMcpSession): RunRuntimeIoMutationTool {
    return async (name, _input, fn) => {
      try {
        return okJson(
          (await withRuntimeMcpIoMutationPhases(actor.db, current, name, fn)) as JsonValue,
        );
      } catch (error) {
        return errText(error instanceof Error ? error.message : "error");
      }
    };
  }

  function register(
    options: {
      source?: ResolvedMcpSession["source"];
      session?: ResolvedMcpSession;
      afterRuntimeIo?: (
        tool: "run_dev_server" | "stop_dev_server" | "present_file",
      ) => Promise<void>;
      sendCommand?: typeof sendRuntimeCommand;
    } = {},
  ) {
    const current = options.session ?? session(options.source);
    const { server, handlers } = captureServer();
    const defaultSendCommand: typeof sendRuntimeCommand = async (_rid, command) => {
      if (
        !(
          command.type === "RunDevServer" ||
          command.type === "StopDevServer" ||
          command.type === "PresentFile"
        )
      )
        throw new Error(`unexpected command ${command.type}`);
      expect(command.expectedExecutionGeneration).toBe(generation);
      expect(command.expectedSpawnIncarnationId).toBe(incarnation);
      if (command.type === "RunDevServer") {
        await signal.db
          .update(agents)
          .set({ devServerId: command.devServerId, devServerUrl: "http://127.0.0.1:4010" })
          .where(andOwner(current));
        await completeDevServerRequest(
          signal.db,
          _rid,
          {
            type: "DevServerStarted",
            agentId: command.agentId,
            devServerId: command.devServerId,
            url: "http://127.0.0.1:4010",
            executionGeneration: generation,
            spawnIncarnationId: incarnation,
          },
          testCompletionAuthority(_rid),
        );
        resolveDevServerWaiter(command.devServerId);
      } else if (command.type === "StopDevServer") {
        const [stopping] = await signal.db
          .select({ devServerId: agents.devServerId })
          .from(agents)
          .where(andOwner(current))
          .limit(1);
        expect(command.expectedDevServerId).toBe(stopping?.devServerId);
        await signal.db.update(agents).set({ devServerUrl: null }).where(andOwner(current));
      } else {
        artifactSeq += 1;
        const [artifact] = await signal.db
          .insert(artifacts)
          .values({
            id: ulid(),
            taskId: current.taskId,
            agentId: current.agentId,
            type: "file",
            title: command.title,
            seq: artifactSeq,
            presentId: command.presentId,
            refData: {
              storedPath: command.path,
              filename: command.path.split("/").at(-1) ?? "file",
              mimeType: "text/plain",
            },
          })
          .returning({ id: artifacts.id });
        if (!artifact) throw new Error("artifact signal persistence failed");
        resolveArtifactWaiter(command.presentId);
      }
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: ulid(),
        accepted: true,
        ...(command.type === "PresentFile" ? { result: { sizeBytes: 0 } } : {}),
      };
    };
    registerDevServerTools(server, actor.db, current, passthroughRunTool, phasedRunner(current), {
      sendCommand: options.sendCommand ?? defaultSendCommand,
      runtimeConnected: () => true,
      afterRuntimeIo: options.afterRuntimeIo,
    });
    return handlers;
  }

  function andOwner(current: ResolvedMcpSession) {
    return eq(agents.id, current.agentId);
  }

  it("reads manager authority from the principal returned after an agent lock wait", async () => {
    const ownerTaskId = await insertTaskWithBaselineState(seed, fixture, {
      number: 3,
      slug: "locked-principal",
    });
    const [principal] = await seed.db
      .insert(agents)
      .values({
        taskId: ownerTaskId,
        roleId: fixture.roleId,
        wireName: "worker",
        state: "unknown",
        worktreePath: "",
        branchName: "",
        agentConfig: { type: "claude", model: "sonnet" },
      })
      .returning({ id: agents.id });
    if (!principal) throw new Error("principal missing");
    for (const source of ["client_mcp", "runtime"] as const) {
      await seed.query("BEGIN");
      await seed.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [principal.id]);
      const reading = actor.db
        .select({ authority: agentManagerAuthoritySql(agents.id) })
        .from(agents)
        .where(eq(agents.id, principal.id))
        .for("update")
        .then((rows) => rows[0]);
      void reading.catch(() => undefined);
      let committed = false;
      try {
        expect(await env.waitUntilBlocked(actor, { operation: reading })).toContain(seed.pid);
        await seed.db.update(agents).set({ source }).where(eq(agents.id, principal.id));
        await seed.query("COMMIT");
        committed = true;
        expect((await reading)?.authority).toBe(source === "client_mcp");
      } finally {
        if (!committed) await seed.query("ROLLBACK");
        await Promise.allSettled([reading]);
      }
    }
  });

  it.each([
    ["read", "", true],
    ["read", "/tmp/original", false],
    ["accept", "", false],
  ] as const)("fences %s worktree publication from %s", async (tool, initial, allowed) => {
    await seed.db.update(agents).set({ worktreePath: initial }).where(eq(agents.id, agentId));
    const operation = withRuntimeMcpIoMutationPhases(actor.db, session(), tool, async () => {
      // A committed signal publication between the two tool phases.
      await signal.db
        .update(agents)
        .set({ worktreePath: "/tmp/assigned" })
        .where(eq(agents.id, agentId));
      return "materialized";
    });
    if (allowed) await expect(operation).resolves.toBe("materialized");
    else await expect(operation).rejects.toThrow("worktree assignment changed");
  });

  it("retries only the accept journal phase and discards rolled-back publication intents", async () => {
    const command = `journal-retry-${ulid()}`;
    let ioRuns = 0;
    let attempts = 0;
    const published: number[] = [];
    const result = await withRuntimeMcpIoMutationPhases(
      actor.db,
      session(),
      "accept",
      async () => {
        ioRuns++;
        // An independent backend can own both rows while I/O runs.
        await signal.db.transaction(async (tx) => {
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .for("update", { noWait: true });
          await tx
            .select({ id: agents.id })
            .from(agents)
            .where(eq(agents.id, agentId))
            .for("update", { noWait: true });
        });
        return { ok: true };
      },
      {
        afterRevalidate: async (tx, result) => {
          const attempt = ++attempts;
          const row = await insertTaskEventRow(tx, {
            taskId,
            agentId,
            source: "agent",
            eventType: "McpToolCall",
            payload: {
              type: "McpToolCall",
              tool: "accept",
              args: command,
              invocation: { canonicalInput: command, response: result },
            },
          });
          if (!row) throw new Error("journal insert missing");
          await collectTaskEventPublication(tx, row);
          expect(
            collectPostcommitPublication(tx, `${command}:${attempt}`, () => {
              published.push(attempt);
              return Promise.resolve();
            }),
          ).toBe(true);
          if (attempt === 1)
            await tx.execute(
              sql`DO $$ BEGIN RAISE EXCEPTION 'retry journal' USING ERRCODE = '40001'; END $$`,
            );
        },
      },
    );
    expect(result).toEqual({ ok: true });
    expect(ioRuns).toBe(1);
    expect(attempts).toBe(2);
    expect(published).toEqual([2]);
    const rows = await seed.db
      .select({ payload: events.payload })
      .from(events)
      .where(eq(events.taskId, taskId));
    expect(
      rows.filter((r) => r.payload.type === "McpToolCall" && r.payload.args === command),
    ).toHaveLength(1);
  });

  it("does not expose the receipt-backed journal hook to other runtime I/O tools", async () => {
    const io = vi.fn(() => Promise.resolve({ ok: true }));
    const hook = vi.fn(() => Promise.resolve());
    await expect(
      withRuntimeMcpIoMutationPhases(actor.db, session(), "run_dev_server", io, {
        afterRevalidate: hook,
      }),
    ).rejects.toThrow("receipt-backed accept");
    expect(io).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
  });

  it("rejects accept journaling after a phase-2 owner lock wait observes takeover", async () => {
    for (const field of ["runtime", "generation", "incarnation", "worktree"] as const) {
      generation++;
      incarnation = crypto.randomUUID();
      await seed.db
        .update(agents)
        .set({
          runtimeId,
          executionGeneration: generation,
          turnIncarnationId: incarnation,
          worktreePath: "/tmp/runtime-io",
        })
        .where(eq(agents.id, agentId));
      const entered = barrier();
      const commit = barrier();
      let takeoverCommit: Promise<void> | undefined;
      const hook = vi.fn(() => Promise.resolve());
      const pending = withRuntimeMcpIoMutationPhases(
        actor.db,
        session(),
        "accept",
        async () => {
          takeoverCommit = takeover.db.transaction(async (tx) => {
            await tx
              .update(agents)
              .set(
                field === "runtime"
                  ? { runtimeId: replacementRuntimeId }
                  : field === "generation"
                    ? { executionGeneration: generation + 1 }
                    : field === "incarnation"
                      ? { turnIncarnationId: crypto.randomUUID() }
                      : { worktreePath: "/tmp/replacement" },
              )
              .where(eq(agents.id, agentId));
            entered.release();
            await commit.wait;
          });
          await entered.wait;
          return { ok: true };
        },
        { afterRevalidate: hook },
      );
      void pending.catch(() => undefined);
      try {
        await entered.wait;
        await env.waitUntilBlocked(actor);
      } finally {
        commit.release();
      }
      await expect(pending, field).rejects.toThrow(
        `Runtime I/O ${field === "worktree" ? "worktree assignment" : field} changed`,
      );
      await takeoverCommit;
      expect(hook, field).not.toHaveBeenCalled();
    }
    await seed.db
      .update(agents)
      .set({
        runtimeId,
        executionGeneration: generation,
        turnIncarnationId: incarnation,
        worktreePath: "/tmp/runtime-io",
      })
      .where(eq(agents.id, agentId));
  });

  it("commits phase 1 so normal dev-server and artifact signals persist and wake waiters", async () => {
    const handlers = register();
    const run = handlers.get("run_dev_server");
    const present = handlers.get("present_file");
    if (!run || !present) throw new Error("runtime tools not registered");

    const runResult = await run({ command: "pnpm dev", cwd: "/tmp/runtime-io" });
    expect(runResult.isError).toBeUndefined();
    expect(JSON.parse(runResult.content[0]?.text ?? "{}")).toMatchObject({
      url: "http://127.0.0.1:4010",
    });

    const presentResult = await present({ path: "/tmp/runtime-io/result.txt", title: "Result" });
    expect(presentResult.isError).toBeUndefined();
    expect(JSON.parse(presentResult.content[0]?.text ?? "{}")).toMatchObject({
      id: artifactSeq,
      url: formatArtifactRef(fixture.projectId, artifactSeq),
    });
    const persisted = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM artifacts WHERE task_id = $1",
      [taskId],
    );
    expect(persisted[0]?.count).toBe("1");
  });

  it("revalidates every phase-1 authority fact for JWT, client_mcp, and PAT-shaped callers", async () => {
    const callerKinds = [
      { label: "runtime MCP-JWT", agentId, makeSession: () => Promise.resolve(session("runtime")) },
      { label: "client_mcp", agentId, makeSession: () => Promise.resolve(session("client_mcp")) },
      {
        label: "PAT",
        agentId: patAgentId,
        makeSession: async () => {
          const resolved = await resolvePatSession(seed.db, patRaw);
          if (!resolved) throw new Error("PAT session resolution failed");
          return resolved;
        },
      },
    ];
    const tools = ["run_dev_server", "stop_dev_server", "present_file"] as const;
    const takeovers = [
      "runtime",
      "generation",
      "incarnation",
      "worktree",
      "dev-server",
      "dev-server-replaced-then-stopped",
    ] as const;

    for (const caller of callerKinds) {
      const agentId = caller.agentId;
      for (const tool of tools) {
        for (const takeoverKind of takeovers) {
          if (takeoverKind.startsWith("dev-server") && tool === "present_file") continue;
          generation += 1;
          incarnation = crypto.randomUUID();
          const initialDevServerId = tool === "stop_dev_server" ? `old-${ulid()}` : null;
          await seed.db
            .update(agents)
            .set({
              runtimeId,
              executionGeneration: generation,
              turnIncarnationId: incarnation,
              worktreePath: "/tmp/runtime-io",
              devServerId: initialDevServerId,
              devServerUrl: initialDevServerId ? "http://127.0.0.1:4010" : null,
            })
            .where(eq(agents.id, agentId));

          const entered = barrier();
          const release = barrier();
          const handlers = register({
            session: await caller.makeSession(),
            afterRuntimeIo: async (waitingTool) => {
              if (waitingTool !== tool) return;
              entered.release();
              await release.wait;
            },
          });
          const handler = handlers.get(tool);
          if (!handler) throw new Error(`${tool} not registered`);
          const pending =
            tool === "run_dev_server"
              ? handler({ command: "pnpm dev", cwd: "/tmp/runtime-io" })
              : tool === "present_file"
                ? handler({ path: "/tmp/runtime-io/stale.txt", title: "Stale" })
                : handler({});
          void pending.catch(() => undefined);
          await Promise.race([
            entered.wait,
            pending.then((result) => {
              throw new Error(
                `${caller.label} ${tool} ${takeoverKind} settled before phase gate: ${JSON.stringify(result)}`,
              );
            }),
          ]);

          if (takeoverKind === "runtime") {
            await takeover.db
              .update(agents)
              .set({ runtimeId: replacementRuntimeId })
              .where(eq(agents.id, agentId));
          } else if (takeoverKind === "generation") {
            await takeover.db
              .update(agents)
              .set({ executionGeneration: generation + 1 })
              .where(eq(agents.id, agentId));
          } else if (takeoverKind === "incarnation") {
            await takeover.db
              .update(agents)
              .set({ turnIncarnationId: crypto.randomUUID() })
              .where(eq(agents.id, agentId));
          } else if (takeoverKind === "worktree") {
            await takeover.db
              .update(agents)
              .set({ worktreePath: "/tmp/runtime-io-reassigned" })
              .where(eq(agents.id, agentId));
          } else if (takeoverKind === "dev-server") {
            await takeover.db
              .update(agents)
              .set({
                devServerId: `replacement-${ulid()}`,
                devServerUrl: "http://127.0.0.1:4999",
              })
              .where(eq(agents.id, agentId));
          } else {
            const replacementId = `replacement-${ulid()}`;
            await takeover.db
              .update(agents)
              .set({
                devServerId: replacementId,
                devServerUrl: "http://127.0.0.1:4999",
              })
              .where(eq(agents.id, agentId));
            await takeover.db
              .update(agents)
              .set({ devServerUrl: null })
              .where(eq(agents.id, agentId));
          }
          release.release();

          const result = await pending;
          const label = `${caller.label} ${tool} ${takeoverKind}`;
          expect(result.isError, label).toBe(true);
          expect(errorMessage(result), label).toContain(
            takeoverKind.startsWith("dev-server")
              ? "Dev-server authority"
              : `Runtime I/O ${takeoverKind === "worktree" ? "worktree assignment" : takeoverKind} changed`,
          );
        }
      }
    }
  });

  it("rejects all stale runtime commands at send after phase-1 takeover without side effects", async () => {
    for (let repeat = 0; repeat < 3; repeat += 1) {
      for (const tool of ["run_dev_server", "stop_dev_server", "present_file"] as const) {
        generation += 1;
        incarnation = crypto.randomUUID();
        const beforeUrl = tool === "stop_dev_server" ? "http://127.0.0.1:4010" : null;
        const beforeDevServerId = tool === "stop_dev_server" ? `dev-${ulid()}` : null;
        await seed.db
          .update(agents)
          .set({
            runtimeId,
            executionGeneration: generation,
            turnIncarnationId: incarnation,
            worktreePath: "/tmp/runtime-io",
            devServerId: beforeDevServerId,
            devServerUrl: beforeUrl,
          })
          .where(eq(agents.id, agentId));

        const enteredSend = barrier();
        const releaseSend = barrier();
        let sideEffects = 0;
        const staleGeneration = generation;
        const staleIncarnation = incarnation;
        const sendCommand: typeof sendRuntimeCommand = async (_runtimeId, command) => {
          enteredSend.release();
          await releaseSend.wait;
          const [live] = await signal.db
            .select({
              executionGeneration: agents.executionGeneration,
              spawnIncarnationId: agents.turnIncarnationId,
              worktreePath: agents.worktreePath,
              devServerId: agents.devServerId,
            })
            .from(agents)
            .where(eq(agents.id, agentId))
            .limit(1);
          if (!runtimeCommandMatches(command, live)) {
            throw new CommandAckRejectedError(
              `stale-${tool}-${String(repeat)}`,
              "runtime rejected stale execution authority",
            );
          }
          sideEffects += 1;
          throw new Error("test harness unexpectedly admitted stale command");
        };
        const handlers = register({ sendCommand });
        const handler = handlers.get(tool);
        if (!handler) throw new Error(`${tool} not registered`);
        const pending =
          tool === "run_dev_server"
            ? handler({ command: "pnpm dev", cwd: "/tmp/runtime-io" })
            : tool === "present_file"
              ? handler({ path: "/tmp/runtime-io/stale.txt", title: "Stale" })
              : handler({});

        await enteredSend.wait;
        generation += 1;
        incarnation = crypto.randomUUID();
        await takeover.db
          .update(agents)
          .set({
            executionGeneration: generation,
            turnIncarnationId: incarnation,
            worktreePath: "/tmp/runtime-io-replacement",
          })
          .where(eq(agents.id, agentId));
        releaseSend.release();

        const result = await pending;
        expect(result.isError, `${tool} repeat ${String(repeat)}`).toBe(true);
        expect(errorMessage(result)).toContain("runtime rejected stale execution authority");
        expect(sideEffects).toBe(0);
        const [after] = await seed.db
          .select({ devServerUrl: agents.devServerUrl })
          .from(agents)
          .where(eq(agents.id, agentId))
          .limit(1);
        expect(after?.devServerUrl).toBe(beforeUrl);
        expect(staleGeneration).not.toBe(generation);
        expect(staleIncarnation).not.toBe(incarnation);
      }
    }
  });
  it("prepares staged memory outside a transaction and rechecks generation before any stage writes", async () => {
    const f = await seedMemoryStageFixture(seed);
    const entered = barrier(),
      release = barrier();
    stageWriteHooks.afterPrepare = async () => {
      entered.release();
      await release.wait;
    };
    const writing = stagedWrite(actor, f, "save_memory", {
      description: "Prepared knowledge",
      content: "Reusable memory prepared without holding locks",
      kind: f.kindName,
    });
    const observed = Promise.allSettled([writing]);
    try {
      await entered.wait;
      expect(await actor.query("SELECT 1 AS free")).toEqual([{ free: 1 }]);
      await takeover.db
        .update(agents)
        .set({ executionGeneration: 1 })
        .where(eq(agents.id, f.scaffold.coordinator.id));
    } finally {
      delete stageWriteHooks.afterPrepare;
      release.release();
      await observed;
    }
    await expect(writing).rejects.toThrow(/generation changed/);
    expect(
      await env.readCommitted(
        "SELECT count(*)::int AS count FROM memory_stages WHERE owner_task_id=$1",
        [f.scaffold.taskId],
      ),
    ).toEqual([{ count: 0 }]);
    expect(
      await env.readCommitted(
        "SELECT count(*)::int AS count FROM memory_changelog WHERE task_id=$1",
        [f.scaffold.taskId],
      ),
    ).toEqual([{ count: 0 }]);
  });
});

function runtimeCommandMatches(
  command: RuntimeCommandBody,
  live:
    | {
        executionGeneration: number;
        spawnIncarnationId: string | null;
        worktreePath: string;
        devServerId: string | null;
      }
    | undefined,
): boolean {
  if (
    !live ||
    !(
      command.type === "RunDevServer" ||
      command.type === "StopDevServer" ||
      command.type === "PresentFile"
    )
  )
    return false;
  return (
    command.expectedExecutionGeneration === live.executionGeneration &&
    command.expectedSpawnIncarnationId === live.spawnIncarnationId &&
    (command.type !== "StopDevServer" || command.expectedDevServerId === live.devServerId)
  );
}
