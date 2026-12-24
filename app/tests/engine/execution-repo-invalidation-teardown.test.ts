import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { OutboxError } from "@/server/integrations/outbound/errors";
import {
  agentDataRemovals,
  agents,
  events,
  runtimes,
  taskEffects,
  tasks,
  taskStates,
  type AgentExecutionRepo,
} from "@/server/db/schema";
import { invalidateAgentExecutionTargets } from "@/server/engine/agent-execution-repo";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  isRuntimeConnected,
  authorityForRuntime,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import {
  connectTestRuntime,
  createTestRuntime,
  seedWorkflowWithTwoAgents,
} from "../helpers/runtime-fixtures";
import { activeAgentsSignal, testSignalContext } from "../helpers/runtime-signal";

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

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return { ...actual, isRuntimeConnected: vi.fn(() => true) };
});

const SPAWN_INCARNATION_ID = "00000000-0000-4000-8000-000000000043";

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
});

afterEach(() => {
  resetRuntimeConnectionsForTests();
});

function fakeCtx(
  runtimeId: string,
  authority: NonNullable<ReturnType<typeof authorityForRuntime>>,
): RuntimeSignalContext {
  return testSignalContext({
    runtimeId,
    connectionId: authority.connectionId,
    sessionAuthority: authority,
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called on ActiveAgents");
    },
  });
}

/** Drive the real reconnect reconcile the way the runtime does after Handshake. */
async function reconnectWithSnapshot(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  runtimeId: string,
  snapshot: Extract<RuntimeSignal, { type: "ActiveAgents" }>["agents"],
): Promise<void> {
  const authority = authorityForRuntime(runtimeId);
  if (!authority) throw new Error("missing stub runtime authority");
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: authority.connectionId,
      activeConnectionSeq: authority.activeConnectionSeq,
    })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  await handleRuntimeSignal(
    activeAgentsSignal(snapshot, authority.connectionId),
    fakeCtx(runtimeId, authority),
  );
}

async function seedProjectWithOneAgent(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
  const accountId = crypto.randomUUID();
  const { runtimeId } = await createTestRuntime(db, { accountId });
  const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
    workerRuntimeId: runtimeId,
    coordinatorRuntimeId: runtimeId,
    executionIdentity: {
      executionGeneration: 0,
      spawnIncarnationId: SPAWN_INCARNATION_ID,
      turnEpoch: 0,
    },
  });
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  if (!task) throw new Error("task missing");
  const executionRepo: AgentExecutionRepo = {
    kind: "git",
    projectId: task.projectId,
    repoUrl: "https://github.com/o/r",
    effectiveRepoUrl: "https://github.com/o/r",
    verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId: "123" },
    defaultBranch: "main",
    gitProvider: "github",
    readOnly: false,
  };
  // Only the worker is scoped to the project — the coordinator stays out of
  // the invalidation set so an over-broad sweep would show up as extra sends.
  await db
    .update(agents)
    .set({ executionProjectId: task.projectId, executionRepo, state: "working", pid: 4242 })
    .where(eq(agents.id, workerAgentId));
  return { projectId: task.projectId, runtimeId, workerAgentId, coordinatorAgentId, taskId };
}

function invalidationEvents(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  agentId: number,
) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.agentId, agentId), eq(events.eventType, "AgentStateChanged")));
}

describe("repository invalidation removal", () => {
  it.each(["connected", "offline", "unassigned"] as const)(
    "commits the fence and records removal only for an assigned runtime (%s)",
    async (connection) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId, runtimeId, workerAgentId, coordinatorAgentId } =
          await seedProjectWithOneAgent(db);
        if (connection === "connected") await connectTestRuntime(db, runtimeId);
        else vi.mocked(isRuntimeConnected).mockReturnValue(false);
        await db
          .update(agents)
          .set({
            ...(connection === "unassigned" ? { runtimeId: null } : {}),
            sessionId: "retained-session",
            retryNotBefore: new Date("2099-01-01T00:00:00Z"),
            retryReason: "network",
          })
          .where(eq(agents.id, workerAgentId));
        const getAgent = async (id: number) =>
          (await db.select().from(agents).where(eq(agents.id, id)))[0];
        const coordinator = await getAgent(coordinatorAgentId);

        await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });

        const row = await getAgent(workerAgentId);
        expect(row).toMatchObject({
          state: "errored",
          errorType: "execution_repo_invalidated",
          stopReason: "execution_repo_invalidated",
          executionGeneration: 1,
          retryNotBefore: null,
          retryReason: null,
          pid: null,
          worktreePath: "/w",
          sessionId: "retained-session",
        });
        expect(row?.intentionalStopAt).toBeInstanceOf(Date);
        expect(await getAgent(coordinatorAgentId)).toEqual(coordinator);
        const removals = await db.select().from(agentDataRemovals);
        if (connection === "unassigned") expect(removals).toEqual([]);
        else
          expect(removals).toMatchObject([
            {
              runtimeId,
              agentId: workerAgentId,
              scope: "agent",
              attemptedAt: null,
              lastError: null,
            },
          ]);

        await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });
        expect(await getAgent(workerAgentId)).toEqual(row);
        expect(await db.select().from(agentDataRemovals)).toEqual(removals);
        expect(await invalidationEvents(db, workerAgentId)).toMatchObject([
          {
            source: "system",
            payload: { executionGeneration: 1, state: { errorType: "execution_repo_invalidated" } },
          },
        ]);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "runtime_stop")),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("rolls back the removal, generation fence and notice when the invalidation cannot commit", async () => {
    const { db, pglite } = await createTestDatabase({ fresh: true });
    try {
      const { projectId, workerAgentId } = await seedProjectWithOneAgent(db);
      const loadAgent = () => db.select().from(agents).where(eq(agents.id, workerAgentId));
      const before = await loadAgent();
      const notices = await invalidationEvents(db, workerAgentId);
      // Sequence increments survive rollback, proving the deferred trigger ran.
      await db.execute(sql`CREATE SEQUENCE attempted_removal_commit`);
      await db.execute(sql`
        CREATE FUNCTION refuse_removal_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM nextval('attempted_removal_commit');
          RAISE EXCEPTION 'invalidation commit refused for test';
        END;
        $$`);
      await db.execute(sql`
        CREATE CONSTRAINT TRIGGER refuse_removal_commit
        AFTER INSERT ON agent_data_removals DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION refuse_removal_commit()`);

      await expect(
        invalidateAgentExecutionTargets(db, { executionProjectId: projectId }),
      ).rejects.toEqual(new OutboxError("outbox_failed"));
      const commit = await db.execute(sql`SELECT is_called FROM attempted_removal_commit`);
      expect(commit.rows).toEqual([{ is_called: true }]);

      expect(await loadAgent()).toEqual(before);
      expect(await invalidationEvents(db, workerAgentId)).toEqual(notices);
      expect(await db.select().from(agentDataRemovals)).toEqual([]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["absent", "original generation", "fenced generation", "different incarnation"] as const)(
    "keeps the original removal and fence through reconnect (%s)",
    async (listing) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
        vi.mocked(isRuntimeConnected).mockReturnValue(false);
        await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });
        const removals = await db.select().from(agentDataRemovals);
        expect(removals).toMatchObject([{ runtimeId, agentId: workerAgentId, scope: "agent" }]);

        vi.mocked(isRuntimeConnected).mockReturnValue(true);
        registerStubRuntimeSocket(runtimeId);
        await reconnectWithSnapshot(
          db,
          runtimeId,
          listing === "absent"
            ? []
            : [
                {
                  agentId: String(workerAgentId),
                  executionGeneration: listing === "fenced generation" ? 1 : 0,
                  spawnIncarnationId:
                    listing === "different incarnation"
                      ? crypto.randomUUID()
                      : SPAWN_INCARNATION_ID,
                  state: "working",
                  pid: 4242,
                  worktreePath: "/reported-checkout",
                },
              ],
        );

        expect(await db.select().from(agentDataRemovals)).toEqual(removals);
        expect(await db.select().from(agents).where(eq(agents.id, workerAgentId))).toMatchObject([
          {
            executionGeneration: 1,
            errorType: "execution_repo_invalidated",
            state: "errored",
            pid: null,
            worktreePath: "/w",
            turnIncarnationId: SPAWN_INCARNATION_ID,
          },
        ]);
        expect(await invalidationEvents(db, workerAgentId)).toHaveLength(1);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([false, true])(
    "hands off an invalidated batch member at the session purge send fence (other member refused=%s)",
    async (refused) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId, runtimeId, workerAgentId, coordinatorAgentId, taskId } =
          await seedProjectWithOneAgent(db);
        await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
        if (!state) throw new Error("Missing task state");
        const closed = await db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId,
            dedupeKey: `test:purge-close:${taskId}`,
            previousLifecycleEventId: state.lastLifecycleEventId,
            source: "system",
            payload: { type: "TaskCompleted", cycle: state.cycle, cause: "user" },
          }),
        );
        expect(closed.applied).toBe(true);
        const parentEffectId = ulid();
        await db.insert(taskEffects).values({
          id: parentEffectId,
          taskId,
          target: taskId,
          effectKind: "task_data_purge",
          originCycle: state.cycle,
          originKey: `lifecycle:${closed.event.id}`,
          state: "succeeded",
          payload: {},
        });
        const child = { id: ulid() };
        await db.insert(taskEffects).values({
          ...child,
          taskId,
          target: runtimeId,
          effectKind: "agent_session_purge",
          originCycle: state.cycle,
          originKey: `task_data_purge:${parentEffectId}:${runtimeId}`,
          payload: {
            parentEffectId,
            cycle: state.cycle,
            runtimeId,
            sessions: [
              {
                agentId: coordinatorAgentId,
                repoUrl: null,
                executionGeneration: 0,
                spawnIncarnationId: SPAWN_INCARNATION_ID,
              },
              {
                agentId: workerAgentId,
                worktreePath: "/w",
                repoUrl: "https://github.com/o/r",
                verifiedOwner: {
                  provider: "github",
                  forgeOrigin: "https://github.com",
                  repositoryId: "123",
                },
                executionGeneration: 0,
                spawnIncarnationId: SPAWN_INCARNATION_ID,
              },
            ],
          },
        });
        const now = new Date();
        await connectTestRuntime(db, runtimeId, { now });
        // Make the marker visible between the optimistic owner check and the wire fence.
        await db.update(agents).set({ errorType: null }).where(eq(agents.id, workerAgentId));
        const sent: string[] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const command = args[1];
          if (command.type !== "PurgeAgentSession") throw new Error("Unexpected command");
          if (command.agentId === String(workerAgentId)) {
            await db
              .update(agents)
              .set({ errorType: "execution_repo_invalidated" })
              .where(eq(agents.id, workerAgentId));
          }
          const ack = await acceptRuntimeCommand(...args);
          sent.push(command.agentId);
          if (refused) throw new CommandAckRejectedError(String(args[4]), "session refused");
          return ack;
        });

        await runEffectSweep(db, { lane: "runtime", effectIds: [child.id], now });

        expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
        expect(sent).toEqual([String(coordinatorAgentId)]);
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.id, child.id)),
        ).toMatchObject([
          {
            state: refused ? "pending" : "succeeded",
            retryAttempts: refused ? 1 : 0,
          },
        ]);
        const later = new Date(now.getTime() + RETRY_GIVE_UP_MS + 2_000);
        await connectTestRuntime(db, runtimeId, { now: later });
        await runEffectSweep(db, { lane: "runtime", effectIds: [child.id], now: later });
        expect(sent.every((agentId) => agentId === String(coordinatorAgentId))).toBe(true);
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.id, child.id)),
        ).toMatchObject([{ state: refused ? "dead" : "succeeded" }]);
        expect(await db.select().from(agentDataRemovals)).toMatchObject([
          {
            runtimeId,
            agentId: workerAgentId,
            scope: "agent",
            attemptedAt: null,
          },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("stale live execution reconciliation", () => {
  /**
   * A live process reporting a spawn incarnation the row has already replaced —
   * the shape a lost or rejected replacement SpawnAgent leaves behind. The
   * execution generation still matches, so only the incarnation distinguishes it.
   *
   * Skipping it silently strands the process: it counts as present, so the
   * absent-from-snapshot loop skips it too, while the row keeps `pid = null` —
   * so the next manual Start skips its stop-first gate and the runtime rejects
   * the spawn with `agent already exists`, permanently.
   */
  it("stops a live process whose spawn incarnation the row has already replaced", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      const replacementIncarnation = crypto.randomUUID();
      const abandonedIncarnation = crypto.randomUUID();
      // The replacement was prepared (new incarnation persisted, pid cleared)
      // but its SpawnAgent never took effect on the runtime.
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, turnIncarnationId: replacementIncarnation })
        .where(eq(agents.id, workerAgentId));

      registerStubRuntimeSocket(runtimeId);
      await reconnectWithSnapshot(db, runtimeId, [
        {
          agentId: String(workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: abandonedIncarnation,
          state: "working",
          pid: 4242,
          worktreePath: "/w",
        },
      ]);

      // Stop only the reported incarnation; the checkout belongs to the replacement.
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1]).toMatchObject({
        type: "StopAgent",
        agentId: String(workerAgentId),
        keepWorktree: true,
        expectedExecutionGeneration: 0,
        expectedSpawnIncarnationId: abandonedIncarnation,
      });

      expect(await db.select().from(agentDataRemovals)).toEqual([]);

      // The replacement's identity and worktree survive.
      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({
        turnIncarnationId: replacementIncarnation,
        worktreePath: "/w",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
