import { claimEffects } from "@/server/task-state/effects/claim";
import { buildExecutionSpawnGitConfig } from "@/server/engine/agent-execution-repo";
import { resolveStoredAgentExecutionTarget } from "@/server/engine/agent-execution-repo";
import { hostExecutionTarget } from "../helpers/fixtures";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { sessionAuthority } from "@/server/runtime/session-authority";
import {
  dispatchArmedRuntimeSpawn,
  runtimeSpawnAttemptFromEffect,
} from "@/server/task-state/effects/runtime-spawn";
import { armDurableSpawnLaunch, dispatchDurableSpawnLaunch } from "@/server/engine/durable-spawn";
import { getMcpJwtSecret, verifyMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import {
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
/** Restart budgets belong to durable start sends; reconnects and waiting remain uncharged. */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  events,
  pendingAgentInputs,
  projects,
  taskEffects,
  tasks,
  taskStates,
  runtimes,
  workflows,
  workflowRoles,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { createTestRuntime, setRuntimeStateStream } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
}));

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

import { isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { respawnAgent, tryAutoRespawn } from "@/server/engine/lifecycle";
import { mcpRaiseBlocker } from "@/server/engine/todo-create";

async function exhaustionEffects(db: TestDb, taskId: string) {
  return db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "coordinator_exhaustion_failure"),
      ),
    );
}

async function closureOf(db: TestDb, taskId: string) {
  const [state] = await db
    .select({
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      closureCause: taskStates.closureCause,
    })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId));
  return state;
}

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

describe("tryAutoRespawn", () => {
  it("defers an inline armed spawn while paused without consuming its identity or retries", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "unknown",
        withWorker: false,
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: f.accountId,
      });
      const connected = await connectTestRuntime(db, runtimeId);
      const authority = sessionAuthority(
        runtimeId,
        connected.connectionId,
        connected.activeConnectionSeq,
      );
      await db.update(agents).set({ runtimeId, pid: null }).where(eq(agents.id, f.coordinator.id));
      const effectId = await armDurableSpawnLaunch({
        db,
        coordinatorRuntimeId: runtimeId,
        workerAgentId: f.coordinator.id,
        executionGeneration: 0,
        initialPrompt: "retained launch",
        mcpSessionToken: "signed-at-dispatch",
        adapterType: "claude",
        model: "opus",
        autoResumeOnQuota: false,
        authority,
      });
      const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
      if (!effect) throw new Error("Missing armed spawn");
      const attempt = runtimeSpawnAttemptFromEffect(effect);
      await db
        .update(taskStates)
        .set({ pausedAt: new Date(), pausedBy: f.userId })
        .where(eq(taskStates.taskId, f.taskId));
      expect(await dispatchArmedRuntimeSpawn(db, attempt)).toBe("retryable");
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0],
      ).toMatchObject({
        state: "pending",
        retryAttempts: 0,
        dispatchedAt: null,
        executionGeneration: effect.executionGeneration,
        spawnIncarnationId: effect.spawnIncarnationId,
      });
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves a paused agent's identity and budget across automatic and manual restart refusal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "errored",
        withWorker: false,
      });
      await db
        .update(taskStates)
        .set({ pausedAt: new Date(), pausedBy: f.userId })
        .where(eq(taskStates.taskId, f.taskId));
      const [before] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
      expect(await tryAutoRespawn(db, f.coordinator.id)).toMatchObject({
        ok: false,
        refused: "task_paused",
      });
      await expect(respawnAgent(db, f.coordinator.id)).rejects.toThrow("Task paused by user.");
      const [after] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
      expect(after).toEqual(before);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId))).toEqual(
        [],
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("signs Manager-role coordinators as coordinators through lifecycle and durable spawn, composing manager tools only on Manager tasks", async () => {
    for (const managerTask of [false, true]) {
      for (const durable of [false, true]) {
        const { db, pglite } = await createTestDatabase();
        try {
          const s = await scaffoldTask(db, {
            freezeGitExecution: true,
            coordinatorState: "unknown",
            withWorker: false,
            taskStatus: "planning",
            requirePlanApproval: false,
          });
          await db
            .update(projects)
            .set({ managerRoleId: s.coordinatorRoleId })
            .where(eq(projects.id, s.projectId));
          await db
            .update(tasks)
            .set({
              ...(managerTask ? { kind: "manager" as const } : {}),
              brief: "Fill this brief",
              title: "",
              content: "",
            })
            .where(eq(tasks.id, s.taskId));
          if (managerTask) {
            await db
              .update(workflows)
              .set({ isManagerWorkflow: true })
              .where(eq(workflows.id, s.workflowId));
            await db.delete(workflowRoles).where(eq(workflowRoles.workflowId, s.workflowId));
          }
          const { runtimeId } = await createTestRuntime(db, {
            accountId: s.accountId,
          });
          const connected = await connectTestRuntime(db, runtimeId);
          const authority = sessionAuthority(
            runtimeId,
            connected.connectionId,
            connected.activeConnectionSeq,
          );
          await db
            .update(agents)
            .set({ runtimeId, pid: null })
            .where(eq(agents.id, s.coordinator.id));
          vi.mocked(sendRuntimeCommand).mockClear();
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
            await runSendBoundary(args, () => undefined);
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: args[4] ?? "test",
              accepted: true,
            };
          });
          let durableAttempt: ReturnType<typeof runtimeSpawnAttemptFromEffect> | undefined;
          if (durable) {
            const [coordinator] = await db
              .select()
              .from(agents)
              .where(eq(agents.id, s.coordinator.id));
            if (!coordinator) throw new Error("Missing coordinator");
            const effectId = await armDurableSpawnLaunch({
              db,
              coordinatorRuntimeId: runtimeId,
              workerAgentId: s.coordinator.id,
              executionGeneration: 0,
              gitConfig: await buildExecutionSpawnGitConfig(
                db,
                await resolveStoredAgentExecutionTarget(db, coordinator),
                {
                  user: undefined,
                  wireName: "coordinator",
                  worktree: (repo) => ({
                    type: "Branch",
                    branch: "b1",
                    parentBranch: repo.defaultBranch,
                  }),
                },
              ),
              initialPrompt: "Workflow coordinator",
              mcpSessionToken: "signed-at-dispatch",
              adapterType: "claude",
              model: "opus",
              autoResumeOnQuota: false,
              authority,
            });
            const [effect] = await claimEffects(db, {
              effectIds: [effectId],
              limit: 1,
              localSessions: [
                {
                  runtimeId,
                  connectionId: connected.connectionId,
                  activeConnectionSeq: connected.activeConnectionSeq,
                },
              ],
            });
            if (!effect) throw new Error("missing durable launch");
            durableAttempt = runtimeSpawnAttemptFromEffect(effect);
            expect(durableAttempt.launch?.jwtRole).toBe("coordinator");
            await dispatchDurableSpawnLaunch(db, durableAttempt, authority, {});
          } else {
            await respawnAgent(db, s.coordinator.id, { authority });
          }
          const spawns = () =>
            vi
              .mocked(sendRuntimeCommand)
              .mock.calls.map(([, command]) => command)
              .filter((command) => command.type === "SpawnAgent");
          const checkToken = async () => {
            const spawn = spawns().at(-1);
            if (!spawn) throw new Error("missing spawned coordinator");
            const token = spawn.config.env.UNC_MCP_SESSION_TOKEN;
            if (!token) throw new Error("spawn token missing");
            expect((await verifyMcpJwt(token, getMcpJwtSecret())).role).toBe("coordinator");
            const request = async (
              method: string,
              params: object,
              client?: "workers" | "todos",
            ) => {
              const response = await handleMcpRequest(
                new Request("http://localhost/mcp", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json, text/event-stream",
                    Authorization: `Bearer ${token}`,
                    "mcp-protocol-version": "2024-11-05",
                    ...(client ? { "x-unc-client": client } : {}),
                  },
                  body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
                }),
              );
              return response.json() as Promise<{
                result?: {
                  tools?: { name: string }[];
                  isError?: boolean;
                  content?: { text: string }[];
                };
              }>;
            };
            const listing = await request("tools/list", {});
            const names = listing.result?.tools?.map((tool) => tool.name) ?? [];
            for (const name of ["submit_plan", "submit_result", "fill_task_details"])
              expect(names, `${managerTask}/${durable}: ${name}`).toContain(name);
            expect(names).not.toContain("assign");
            const workerTools = await request("tools/list", {}, "workers");
            expect(workerTools.result?.tools?.map((tool) => tool.name)).not.toContain("assign");
            const todoTools = await request("tools/list", {}, "todos");
            expect(todoTools.result?.tools?.map((tool) => tool.name)).toContain("assign");
            // Holding the Manager role on a regular task grants no manager tools.
            for (const name of ["create_role", "list_loops"])
              expect(names.includes(name), `${managerTask}/${durable}: ${name}`).toBe(managerTask);
            const filled = await request("tools/call", {
              name: "fill_task_details",
              arguments: { title: "Filled after spawn", content: "Own brief details" },
            });
            expect(filled.result?.isError, JSON.stringify(filled)).not.toBe(true);
            expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.title).toBe(
              "Filled after spawn",
            );
          };
          await checkToken();
          // A provider-session resume goes through lifecycle with the same coordinator transport identity.
          await db
            .update(agents)
            .set({ pid: null, sessionId: "resumed-workflow-session" })
            .where(eq(agents.id, s.coordinator.id));
          await respawnAgent(db, s.coordinator.id, {
            authority,
            ...(durableAttempt ? { spawnAttempt: durableAttempt } : {}),
          });
          await checkToken();
        } finally {
          await destroyTestDatabase(pglite);
        }
      }
    }
  });

  it("holds imperative respawn input past its accepted ACK until AgentSpawned commits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "unknown",
        withWorker: false,
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      const authority = await connectTestRuntime(db, runtimeId);
      await db
        .update(agents)
        .set({ runtimeId, pid: null })
        .where(eq(agents.id, scaffold.coordinator.id));
      await db.insert(pendingAgentInputs).values({
        id: crypto.randomUUID(),
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        payload: "imperative respawn input",
        kind: "review_notice",
      });
      const { makeGate, awaitGateBeforeSettle } = await import("../helpers/db-gate");
      const ackGate = makeGate();
      const sent: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
        await runSendBoundary(args, () => {
          sent.push(args[1].type);
        });
        if (args[1].type === "SpawnAgent") {
          ackGate.arrive();
          await ackGate.released;
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? "test",
          accepted: true,
        };
      });
      const spawning = respawnAgent(db, scaffold.coordinator.id);
      try {
        await awaitGateBeforeSettle(ackGate, spawning, "imperative spawn ACK");
        expect(sent).toEqual(["SpawnAgent"]);
        const [before] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, scaffold.coordinator.id));
        expect(before?.runtimeSpawnAcceptedIncarnationId).toBeNull();
        ackGate.release();
        await spawning;
        // The accepted reservation is recorded, but the process gets no input
        // while its row still lacks the committed spawn.
        expect(sent).toEqual(["SpawnAgent"]);
        const [after] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, scaffold.coordinator.id));
        expect(after).toMatchObject({
          pid: null,
          runtimeSpawnAcceptedIncarnationId: after?.turnIncarnationId,
          runtimeSpawnAcceptedConnectionSeq: authority.activeConnectionSeq,
        });
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentSpawned",
            agentId: String(scaffold.coordinator.id),
            executionGeneration: after?.executionGeneration,
            spawnIncarnationId: after?.turnIncarnationId,
            turnEpoch: 0,
            pid: 4242,
          }),
          testSignalContext({
            runtimeId,
            connectionId: authority.connectionId,
            sessionAuthority: sessionAuthority(
              runtimeId,
              authority.connectionId,
              authority.activeConnectionSeq,
            ),
          }),
        );
        expect(sent).toEqual(["SpawnAgent", "SendInput"]);
      } finally {
        ackGate.release();
        await spawning;
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("charges an unknown-agent reconnect and retains its durable owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct" });
      // Mark runtime as connected with the role's adapter+model so respawnAgent's preflight passes.
      await db
        .update(await import("@/server/db/schema").then((m) => m.runtimes))
        .set({
          status: "connected",
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { efforts: [], id: "sonnet" },
                { efforts: [], id: "opus" },
              ],
            },
          ],
        })
        .where(eq((await import("@/server/db/schema")).runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "unknown",
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      // Own the runtime by the task's own account so the account-scoped
      // resolveTaskRuntime fallback can select it on the unpinned respawn.
      {
        const { runtimes: rtTable } = await import("@/server/db/schema");
        await db.update(rtTable).set({ accountId: s.accountId }).where(eq(rtTable.id, runtimeId));
      }

      const r1 = await tryAutoRespawn(db, s.coordinator.id);
      expect(r1.ok).toBe(true);

      const a1 = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(a1[0]?.autoStartCount).toBe(1);
      expect(a1[0]?.state).toBe("unknown");
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("repeated reconnect calls adopt one durable start and charge it once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct" });
      await db
        .update(await import("@/server/db/schema").then((m) => m.runtimes))
        .set({
          status: "connected",
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { efforts: [], id: "sonnet" },
                { efforts: [], id: "opus" },
              ],
            },
          ],
        })
        .where(eq((await import("@/server/db/schema")).runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "unknown",
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      // Own the runtime by the task's own account so the account-scoped
      // resolveTaskRuntime fallback can select it on the unpinned respawn.
      {
        const { runtimes: rtTable } = await import("@/server/db/schema");
        await db.update(rtTable).set({ accountId: s.accountId }).where(eq(rtTable.id, runtimeId));
      }

      // Repeated requests share the exact start owner.
      const r1 = await tryAutoRespawn(db, s.coordinator.id);
      expect(r1.ok).toBe(true);

      const r2 = await tryAutoRespawn(db, s.coordinator.id);
      expect(r2.ok).toBe(true);

      const r3 = await tryAutoRespawn(db, s.coordinator.id);
      expect(r3.ok).toBe(true);

      const a = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(a[0]?.autoStartCount).toBe(1);
      expect(a[0]?.state).toBe("unknown");
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts durable recovery but refuses its send at the restart cap and emits AutoRespawnRefused", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "errored",
        withWorker: false,
      });

      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
      await connectTestRuntime(db, runtimeId);

      // Pre-seed counter at the cap so the next charged start is refused.
      const baseAgent = await db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id))
        .limit(1);
      if (!baseAgent[0]) throw new Error("agent not found");

      // Update to set the restart columns properly
      const { agents: agentsTable } = await import("@/server/db/schema");
      await db
        .update(agentsTable)
        .set({
          autoStartCount: AUTO_START_MAX,
        })
        .where(eq(agentsTable.id, s.coordinator.id));

      const refused = await tryAutoRespawn(db, s.coordinator.id);
      expect(refused.ok).toBe(true);
      const [start] = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
      expect(start).toMatchObject({ state: "dead", autoStartChargedAt: null });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, s.taskId),
              eq(pendingAgentInputs.kind, "worker_errored"),
            ),
          ),
      ).toHaveLength(0);

      const evRows = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "AutoRespawnRefused")));
      expect(evRows).toHaveLength(1);
      const ev = evRows[0];
      if (!ev) throw new Error("expected event");
      expect(ev.payload.type).toBe("AutoRespawnRefused");
      if (ev.payload.type !== "AutoRespawnRefused") throw new Error("payload type narrowed wrong");
      expect(ev.payload.attempts).toBe(AUTO_START_MAX);
      expect(ev.payload).toMatchObject({ limit: "auto_start_cap" });

      // The refusal installs the fence without spending another start.
      const a = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(a[0]).toMatchObject({
        state: "errored",
        errorType: "restart_loop",
        autoStartCount: AUTO_START_MAX,
      });

      // The refused coordinator fails its task instead of staying degraded.
      const armed = await exhaustionEffects(db, s.taskId);
      expect(armed).toHaveLength(1);
      expect(armed[0]).toMatchObject({
        state: "pending",
        payload: { reason: "restart_cap", errorKind: null, autoStartCount: AUTO_START_MAX },
      });
      await runEffectSweep(db, { kinds: ["coordinator_exhaustion_failure"] });
      expect(await closureOf(db, s.taskId)).toEqual({
        phase: "closed",
        outcome: "error",
        closureCause: "runtime",
      });
      const [failed] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskFailed")));
      expect(failed?.payload).toMatchObject({
        cause: "runtime",
        failureReason: "coordinator restart limit reached",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["a worker", { worker: true, lastErrorKind: null }],
    [
      "a coordinator parked on a quota without reset",
      { worker: false, lastErrorKind: "quota_exceeded" },
    ],
    ["a coordinator on an auth failure", { worker: false, lastErrorKind: "auth_failure" }],
  ] as const)("refuses %s at the restart cap and keeps the task open", async (_label, scenario) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "errored",
        workerState: "errored",
        withWorker: scenario.worker,
      });
      const agentId = scenario.worker ? s.worker?.id : s.coordinator.id;
      if (agentId === undefined) throw new Error("agent missing");
      const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
      await db
        .update(agents)
        .set({
          runtimeId,
          autoStartCount: AUTO_START_MAX,
          lastErrorKind: scenario.lastErrorKind,
        })
        .where(eq(agents.id, agentId));
      await connectTestRuntime(db, runtimeId);

      expect((await tryAutoRespawn(db, agentId)).ok).toBe(true);
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "AutoRespawnRefused"))),
      ).toHaveLength(1);
      const [exhausted] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(exhausted).toMatchObject({
        state: "errored",
        errorType: "restart_loop",
        autoStartCount: AUTO_START_MAX,
      });
      expect(await tryAutoRespawn(db, agentId)).toMatchObject({ ok: false });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, s.taskId),
              eq(pendingAgentInputs.kind, "worker_errored"),
            ),
          ),
      ).toHaveLength(scenario.worker ? 1 : 0);
      expect(await exhaustionEffects(db, s.taskId)).toEqual([]);
      await runEffectSweep(db, { kinds: ["coordinator_exhaustion_failure"] });
      expect(await closureOf(db, s.taskId)).toEqual({
        phase: "execute",
        outcome: null,
        closureCause: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("tryAutoRespawn — nudge_loop short-circuit", () => {
  it("refuses nudge_loop agents without bumping counter or emitting event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "errored",
        withWorker: false,
      });

      // Pre-seed agent as nudge_loop'd
      const { agents: agentsTable } = await import("@/server/db/schema");
      await db
        .update(agentsTable)
        .set({
          errorType: "nudge_loop",
          autoStartCount: 0,
        })
        .where(eq(agentsTable.id, s.coordinator.id));

      // Count events before
      const evCountBefore = await db.select().from(events).where(eq(events.taskId, s.taskId));

      const res = await tryAutoRespawn(db, s.coordinator.id);
      expect(res.ok).toBe(false);
      expect(res.refused).toBe("nudge_loop");

      // Counter should not change
      const a = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(a[0]?.autoStartCount).toBe(0);

      // No event should be emitted
      const evCountAfter = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(evCountAfter.length).toBe(evCountBefore.length);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("queues delivery and refuses automatic restart while manual replacement owns the process", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "errored",
        withWorker: false,
      });
      await db
        .update(agents)
        .set({
          intentionalStopAt: new Date(),
          stopReason: "manual_replacement:01ARZ3NDEKTSV4RRFFQ69G5FAV",
        })
        .where(eq(agents.id, s.coordinator.id));
      expect(await tryAutoRespawn(db, s.coordinator.id)).toEqual({
        ok: false,
        refused: "manual_replacement",
      });
      expect(
        await deliverOrQueueToAgent(db, {
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "arrived during manual replacement",
          interruptAfterInput: false,
          kind: "review_notice",
        }),
      ).toEqual({ outcome: "queued" });
      const queued = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(queued).toHaveLength(1);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a RETIRED agent — only a manual start may resurrect it", async () => {
    // The retire path cancelled this agent's todos. A stray delivery (a late
    // answer, a user message) must not bring it back live against work that no
    // longer exists — and must not clear the intentional-stop marker.
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "unknown",
        withWorker: false,
      });
      await db
        .update(agents)
        .set({ intentionalStopAt: new Date(), stopReason: "retired" })
        .where(eq(agents.id, s.coordinator.id));

      const res = await tryAutoRespawn(db, s.coordinator.id);
      expect(res.ok).toBe(false);
      expect(res.refused).toBe("retired");

      const a = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(a[0]?.autoStartCount).toBe(0);
      expect(a[0]?.intentionalStopAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("tryAutoRespawn offline demand", () => {
  it("preserves an exhausted budget and emits no cap refusal while offline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "errored",
        withWorker: false,
      });
      await db
        .update(agents)
        .set({ autoStartCount: AUTO_START_MAX })
        .where(eq(agents.id, s.coordinator.id));
      for (let i = 0; i < 8; i++) {
        expect(await tryAutoRespawn(db, s.coordinator.id)).toMatchObject({
          ok: true,
        });
      }
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(agent).toMatchObject({
        autoStartCount: AUTO_START_MAX,
        state: "errored",
      });
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "AutoRespawnRefused"))),
      ).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(await db.select().from(runtimes)).toHaveLength(0);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          ),
      ).toMatchObject([{ state: "pending", retryAttempts: 0 }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("respawnAgent({ manual: true })", () => {
  it("resets the lifetime budget at manual Start admission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct" });
      const { runtimes } = await import("@/server/db/schema");
      await db
        .update(runtimes)
        .set({
          status: "connected",
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { efforts: [], id: "sonnet" },
                { efforts: [], id: "opus" },
              ],
            },
          ],
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "errored",
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      // Own the runtime by the task's own account so the account-scoped
      // resolveTaskRuntime fallback can select it on the unpinned respawn.
      {
        const { runtimes: rtTable } = await import("@/server/db/schema");
        await db.update(rtTable).set({ accountId: s.accountId }).where(eq(rtTable.id, runtimeId));
      }

      // Pre-seed the counter as if several auto-attempts had failed.
      const { agents: agentsTable } = await import("@/server/db/schema");
      await db
        .update(agentsTable)
        .set({
          autoStartCount: AUTO_START_MAX,
        })
        .where(eq(agentsTable.id, s.coordinator.id));

      await respawnAgent(db, s.coordinator.id, { manual: true });

      const a = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(a[0]).toMatchObject({ autoStartCount: 0, errorType: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // Respawn uses the stored agent configuration, not the role defaults.
  // The role is set to Sonnet and the agent to Opus; the DB row and outbound
  // spawn command must both carry Opus after respawn.
  it("preserves the agent's existing agentConfig (does not overwrite from role.agent)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct" });
      const { runtimes } = await import("@/server/db/schema");
      await db
        .update(runtimes)
        .set({
          status: "connected",
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { efforts: [], id: "sonnet" },
                { efforts: [], id: "opus" },
              ],
            },
          ],
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId, { localReady: false });

      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "errored",
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      // Own the runtime by the task's own account so the account-scoped
      // resolveTaskRuntime fallback can select it on the unpinned respawn.
      {
        const { runtimes: rtTable } = await import("@/server/db/schema");
        await db.update(rtTable).set({ accountId: s.accountId }).where(eq(rtTable.id, runtimeId));
      }

      // Sanity-check the divergent fixture: role default is "sonnet", agent
      // row holds "opus" (what the user picked in the composer).
      const before = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(before[0]?.agentConfig.model).toBe("opus");
      expect(before[0]?.agentConfig.type).toBe("claude");

      vi.mocked(sendRuntimeCommand).mockClear();

      await respawnAgent(db, s.coordinator.id, { manual: true });

      // DB row keeps the user's selection.
      const after = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(after[0]?.agentConfig.model).toBe("opus");
      expect(after[0]?.agentConfig.type).toBe("claude");

      // A runtime-less request never sends. The child reads agentConfig only
      // after it has an authoritative socket.
      const spawnCalls = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, cmd]) => cmd.type === "SpawnAgent");
      expect(spawnCalls).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears the nudge-loop fence at manual Start admission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "acct" });
      const { runtimes } = await import("@/server/db/schema");
      await db
        .update(runtimes)
        .set({
          status: "connected",
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { efforts: [], id: "sonnet" },
                { efforts: [], id: "opus" },
              ],
            },
          ],
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "errored",
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      // Own the runtime by the task's own account so the account-scoped
      // resolveTaskRuntime fallback can select it on the unpinned respawn.
      {
        const { runtimes: rtTable } = await import("@/server/db/schema");
        await db.update(rtTable).set({ accountId: s.accountId }).where(eq(rtTable.id, runtimeId));
      }

      // Pre-seed as if nudge_loop fired and auto-retries exhausted
      const { agents: agentsTable } = await import("@/server/db/schema");
      await db
        .update(agentsTable)
        .set({
          autoStartCount: AUTO_START_MAX,
          errorType: "nudge_loop",
        })
        .where(eq(agentsTable.id, s.coordinator.id));

      await respawnAgent(db, s.coordinator.id, { manual: true });

      const a = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(a[0]).toMatchObject({ autoStartCount: 0, errorType: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("deliverOrQueueToAgent — errored target", () => {
  it("queues the payload behind a durable spawn claim instead of throwing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "errored",
        withWorker: true,
        workerState: "errored",
      });
      if (!s.worker) throw new Error("need worker");

      const result = await deliverOrQueueToAgent(db, {
        taskId: s.taskId,
        targetAgentId: s.worker.id,
        payload: "from errored to errored",
        interruptAfterInput: false,
        kind: "review_notice",
      });
      expect(result).toEqual({ outcome: "queued" });

      const queuedRows = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.worker.id));
      expect(queuedRows).toHaveLength(1);
      expect(queuedRows[0]?.payload).toBe("from errored to errored");

      // The spawn is owned by a durable claim, not by a fire-and-forget
      // respawn: no runtime is reachable here, and the queued row must still
      // have an owner that retries once one is.
      const { taskEffects } = await import("@/server/db/schema");
      const armed = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "agent_spawn_request")),
        );
      expect(armed).toHaveLength(1);
      expect(armed[0]).toMatchObject({ state: "pending", target: `${String(s.worker.id)}:0` });

      // And waiting for a runtime does not consume a restart attempt.
      const w = await db.select().from(agents).where(eq(agents.id, s.worker.id)).limit(1);
      expect(w[0]?.autoStartCount).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("mcpRaiseBlocker — errored coordinator", () => {
  it("no longer throws; queues the blocker for the errored coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { freezeGitExecution: true, coordinatorState: "errored" });
      if (!s.worker) throw new Error("need worker");
      const worker = buildMcpSession(s, "worker");

      const res = await mcpRaiseBlocker(db, worker, { content: "need help on errored coord" });
      expect(res.todoId).toBeTruthy();
      expect(res.queued).toBe(true);

      // The worker's state is untouched; coordinator gets a queued blocker delivery.
      const w = await db.select().from(agents).where(eq(agents.id, worker.agentId)).limit(1);
      expect(w[0]?.state).toBe("working");

      const queuedRows = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(queuedRows.length).toBeGreaterThanOrEqual(1);
      expect(queuedRows.some((r) => r.kind === "blocker")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("reserves a precreated worker branch on durable activation and reuses it on retry", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, {
      freezeGitExecution: true,
      workerState: "unknown",
      taskSlug: "login",
      taskNumber: 7,
    });
    const worker = s.worker;
    if (!worker) throw new Error("missing precreated worker");
    const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
    const connected = await connectTestRuntime(db, runtimeId);
    const authority = sessionAuthority(
      runtimeId,
      connected.connectionId,
      connected.activeConnectionSeq,
    );
    await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
    await db.update(agents).set({ runtimeId, pid: null }).where(eq(agents.id, s.coordinator.id));
    await db
      .update(agents)
      .set({ runtimeId, branchName: "", pid: null })
      .where(eq(agents.id, worker.id));
    await db
      .update(projects)
      .set({ branchNameTemplate: "work/{number}-{slug}" })
      .where(eq(projects.id, s.projectId));
    const effectId = await armDurableSpawnLaunch({
      db,
      coordinatorRuntimeId: runtimeId,
      workerAgentId: worker.id,
      executionGeneration: 0,
      gitConfig: await buildExecutionSpawnGitConfig(
        db,
        await hostExecutionTarget(db, s.projectId),
        {
          user: undefined,
          wireName: "worker",
          worktree: (repo) => ({
            type: "Branch",
            branch: "work/7-login-worker",
            parentBranch: repo.defaultBranch,
          }),
        },
      ),
      initialPrompt: "Worker initial assignment",
      mcpSessionToken: "signed-at-dispatch",
      adapterType: "claude",
      model: "opus",
      autoResumeOnQuota: false,
      authority,
    });
    const [effect] = await claimEffects(db, {
      effectIds: [effectId],
      limit: 1,
      localSessions: [
        {
          runtimeId,
          connectionId: connected.connectionId,
          activeConnectionSeq: connected.activeConnectionSeq,
        },
      ],
    });
    if (!effect) throw new Error("missing armed worker");
    const attempt = runtimeSpawnAttemptFromEffect(effect);
    const expected = "work/7-login-worker";
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("launch transport interrupted"));
    await expect(respawnAgent(db, worker.id, { authority, spawnAttempt: attempt })).rejects.toThrow(
      "launch transport interrupted",
    );
    expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]?.branchName).toBe(
      expected,
    );
    const first = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.find(([, command]) => command.type === "SpawnAgent")?.[1];
    expect(first).toMatchObject({
      type: "SpawnAgent",
      gitConfig: { worktree: { branch: expected } },
    });
    await db
      .update(projects)
      .set({ branchNameTemplate: "different/{number}" })
      .where(eq(projects.id, s.projectId));
    vi.mocked(sendRuntimeCommand).mockClear();
    await respawnAgent(db, worker.id, { authority, spawnAttempt: attempt });
    expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]?.branchName).toBe(
      expected,
    );
    const spawn = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.find(([, command]) => command.type === "SpawnAgent")?.[1];
    expect(spawn).toMatchObject({
      type: "SpawnAgent",
      gitConfig: { worktree: { branch: expected } },
    });
  } finally {
    await destroyTestDatabase(pglite);
  }
});
