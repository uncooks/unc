import { importExecutionRepoOwner } from "@/server/engine/execution-repo-owner-import";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { activeAgentsSignal, testSignalContext } from "../helpers/runtime-signal";
/**
 * The repository-invalidation fence has to be VISIBLE, not just durable.
 *
 * Every user-facing description of why an agent is errored is folded out of the
 * event stream (`latestErrorDetailFromUiEvents`, `lib/chat-transcript-events`),
 * never read off `agents.errorType` — that column is shipped to the client and
 * consumed by nothing. So a fence that only writes the row reaches no human:
 * the UI shows a bare "errored" with no cause and no remedy. `nudge_loop` has
 * copy only because `transitionToNudgeLoopErrored` inserts a `source: "system"`
 * `AgentStateChanged` alongside its row write; this file pins the same contract
 * for `execution_repo_invalidated`.
 *
 * The second half is the part that is easy to get wrong in the other
 * direction. `refireExecutionInvalidationFence` re-asserts this same fence on
 * EVERY reconnect (see the ActiveAgents reconcile in `runtime/signals.ts`), so
 * emitting from there too would repeat the line in the user's transcript
 * forever. Only the two sites that ORIGINATE the marker emit.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { agents, events, runtimes, tasks, type AgentExecutionRepo } from "@/server/db/schema";
import type { RuntimeSignalContext } from "@/server/runtime/connection";

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof actual.sendRuntimeCommand>) => {
        const beforeDispatch = args[5];
        await beforeDispatch?.();
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      },
    ),
  };
});

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return { ...actual, isRuntimeConnected: vi.fn(() => true) };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  isRuntimeConnected,
  authorityForRuntime,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import {
  invalidateAgentExecutionTargets,
  snapshotsMatch,
} from "@/server/engine/agent-execution-repo";
import { handleRuntimeSignal } from "@/server/runtime/signals";

const SPAWN_INCARNATION_ID = "00000000-0000-4000-8000-000000000043";

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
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
    defaultBranch: "main",
    gitProvider: "github",
    readOnly: false,
  };
  // Only the worker is scoped to the project, so an over-broad emit would show
  // up as an event on the coordinator too.
  await db
    .update(agents)
    .set({
      executionProjectId: task.projectId,
      executionRepo,
      state: "working",
      pid: 4242,
      worktreePath: "/old/execution-worktree",
    })
    .where(eq(agents.id, workerAgentId));
  return { projectId: task.projectId, runtimeId, workerAgentId, coordinatorAgentId, taskId };
}

/** Every `AgentStateChanged` event recorded against an agent, oldest first. */
async function stateEventsFor(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  agentId: number,
) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.agentId, agentId), eq(events.eventType, "AgentStateChanged")))
    .orderBy(events.id);
}

describe("offline execution owner evidence", () => {
  it("only enriches the exact parked Git execution and verifies persisted ownership", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, workerAgentId: agentId, runtimeId } = await seedProjectWithOneAgent(db);
      const bucket = "github.com-o-r";
      const worktreePath = `/repos/worktrees/${bucket}/${agentId}`;
      const readAgent = async () => {
        const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
        if (!agent) throw new Error("Missing test agent");
        return agent;
      };
      await db
        .update(agents)
        .set({ pid: null, state: "unknown", worktreePath })
        .where(eq(agents.id, agentId));
      const original = await readAgent();
      const verifiedOwner = {
        provider: "github",
        forgeOrigin: "https://github.com",
        repositoryId: "123",
      } as const;
      const evidence = {
        taskId,
        agentId,
        runtimeId,
        executionGeneration: original.executionGeneration,
        spawnIncarnationId: original.turnIncarnationId,
        worktreePath,
        volume: {
          bucket,
          repoUrl: "https://github.com/o/r",
          originUrl: "https://github.com/o/r",
          ...verifiedOwner,
          worktreePaths: [worktreePath],
        },
      };
      const refused = "Execution repository owner import refused";
      for (const other of [
        { ...evidence, runtimeId: "different-runtime" },
        { ...evidence, taskId: "different-task" },
        { ...evidence, agentId: agentId + 1 },
        { ...evidence, executionGeneration: original.executionGeneration + 1 },
        { ...evidence, spawnIncarnationId: crypto.randomUUID() },
        { ...evidence, worktreePath: worktreePath + "-replacement" },
        { ...evidence, volume: { ...evidence.volume, bucket: "wrong-bucket" } },
        { ...evidence, volume: { ...evidence.volume, worktreePaths: [worktreePath + "-other"] } },
        { ...evidence, volume: { ...evidence.volume, repoUrl: evidence.volume.repoUrl + ".git" } },
        { ...evidence, volume: { ...evidence.volume, repoUrl: "https://token@github.com/o/r" } },
        { ...evidence, volume: { ...evidence.volume, provider: "gitlab" } },
        {
          ...evidence,
          volume: { ...evidence.volume, originUrl: "https://github.com/o/elsewhere" },
        },
        { ...evidence, volume: { ...evidence.volume, forgeOrigin: "https://elsewhere.test" } },
      ]) {
        await expect(importExecutionRepoOwner(db, other)).rejects.toThrow(refused);
      }
      await expect(importExecutionRepoOwner(db, evidence, true)).rejects.toThrow(refused);
      expect(await readAgent()).toEqual(original);

      await expect(importExecutionRepoOwner(db, evidence)).resolves.toBe("imported");
      await expect(importExecutionRepoOwner(db, evidence, true)).resolves.toBe("verified");
      await expect(importExecutionRepoOwner(db, evidence)).resolves.toBe("verified");
      const persisted = await readAgent();
      const snapshot = persisted.executionRepo;
      expect(persisted).toEqual({
        ...original,
        executionRepo: {
          ...original.executionRepo,
          effectiveRepoUrl: evidence.volume.repoUrl,
          verifiedOwner,
        },
      });
      if (snapshot?.kind !== "git") throw new Error("Missing test Git snapshot");
      expect(snapshotsMatch(snapshot, snapshot)).toBe(true);
      expect(
        snapshotsMatch(snapshot, {
          ...snapshot,
          verifiedOwner: { ...verifiedOwner, repositoryId: "456" },
        }),
      ).toBe(false);
      await expect(
        importExecutionRepoOwner(db, {
          ...evidence,
          volume: { ...evidence.volume, repositoryId: "456" },
        }),
      ).rejects.toThrow(refused);
      expect(await readAgent()).toEqual(persisted);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("imports two exact parked routes against one independently verified volume origin", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, taskId, workerAgentId, coordinatorAgentId, runtimeId } =
        await seedProjectWithOneAgent(db);
      const bucket = "forge.example.test-team-Repo";
      const parked = [
        {
          agentId: workerAgentId,
          repoUrl: "http://forge.example.test:443/team/Repo.git",
          effectiveRepoUrl: "https://forge.example.test/team/Repo.git",
          generation: 2,
          incarnation: crypto.randomUUID(),
        },
        {
          agentId: coordinatorAgentId,
          repoUrl: "https://forge.example.test/team/Repo/",
          effectiveRepoUrl: "https://forge.example.test/team/Repo/",
          generation: 4,
          incarnation: crypto.randomUUID(),
        },
      ].map((row) => ({ ...row, path: `/repos/worktrees/${bucket}/${row.agentId}` }));
      const owner = {
        provider: "gitlab",
        forgeOrigin: "https://forge.example.test",
        repositoryId: "123",
      } as const;
      const marker = {
        ...owner,
        bucket,
        originUrl: "https://forge.example.test:443/team/Repo",
        worktreePaths: parked.map((row) => row.path),
      };
      for (const row of parked) {
        const snapshot = {
          kind: "git",
          projectId,
          repoUrl: row.repoUrl,
          defaultBranch: "main",
          gitProvider: owner.provider,
          readOnly: false,
        } as const;
        const [original] = await db
          .update(agents)
          .set({
            executionProjectId: projectId,
            executionRepo: snapshot,
            state: "unknown",
            pid: null,
            worktreePath: row.path,
            executionGeneration: row.generation,
            turnIncarnationId: row.incarnation,
          })
          .where(eq(agents.id, row.agentId))
          .returning();
        const evidence = {
          agentId: row.agentId,
          taskId,
          runtimeId,
          executionGeneration: row.generation,
          spawnIncarnationId: row.incarnation,
          worktreePath: row.path,
          volume: { ...marker, repoUrl: row.repoUrl },
        };
        for (const delta of [
          { originUrl: "https://forge.example.test/team/repo" }, // GitLab path case is significant.
          { originUrl: "https://forge.example.test:8443/team/Repo" },
          { originUrl: "https://forge.example.test/team/Other" },
          { originUrl: "https://forge.example.test/team/Repo/", provider: "github" },
          { repoUrl: marker.originUrl }, // An alias is not an exact row witness.
          { worktreePaths: parked.filter((other) => other !== row).map((other) => other.path) },
        ]) {
          await expect(
            importExecutionRepoOwner(db, { ...evidence, volume: { ...evidence.volume, ...delta } }),
          ).rejects.toThrow("Execution repository owner import refused");
        }
        await expect(importExecutionRepoOwner(db, evidence)).resolves.toBe("imported");
        await expect(importExecutionRepoOwner(db, evidence, true)).resolves.toBe("verified");
        await expect(importExecutionRepoOwner(db, evidence)).resolves.toBe("verified");
        const [saved] = await db.select().from(agents).where(eq(agents.id, row.agentId));
        expect(saved).toEqual({
          ...original,
          executionRepo: {
            ...snapshot,
            effectiveRepoUrl: row.effectiveRepoUrl,
            verifiedOwner: owner,
          },
        });
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("execution-repo invalidation — the fence is announced, once", () => {
  it("revokes the accepted spawn reservation when a generic owner mutation invalidates the execution", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, workerAgentId, runtimeId } = await seedProjectWithOneAgent(db);
      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          runtimeSpawnAcceptedIncarnationId: SPAWN_INCARNATION_ID,
          runtimeSpawnAcceptedConnectionSeq: 1,
        })
        .where(eq(agents.id, workerAgentId));
      const [before] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      if (!before) throw new Error("missing agent");
      const { agentInputCapability, hasAcceptedSpawnReservation } =
        await import("@/server/engine/agent-input-capability");
      const runtime = { id: runtimeId, status: "connected" as const, activeConnectionSeq: 1 };
      // The accepted reservation holds input until AgentSpawned commits.
      expect(hasAcceptedSpawnReservation(before, runtime)).toBe(true);
      expect(agentInputCapability(before, runtime).capability).toBe("queue");
      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });
      const [after] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      if (!after) throw new Error("missing invalidated agent");
      expect(after).toMatchObject({
        runtimeSpawnAcceptedIncarnationId: null,
        runtimeSpawnAcceptedConnectionSeq: null,
        runtimeSpawnTerminalIncarnationId: SPAWN_INCARNATION_ID,
      });
      expect(hasAcceptedSpawnReservation(after, runtime)).toBe(false);
      expect(agentInputCapability(after, runtime).capability).not.toBe("send");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("emits exactly one system AgentStateChanged carrying the invalidation errorType", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, workerAgentId, coordinatorAgentId } = await seedProjectWithOneAgent(db);

      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });

      const emitted = await stateEventsFor(db, workerAgentId);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({ source: "system" });
      expect(emitted[0]?.payload).toMatchObject({
        type: "AgentStateChanged",
        agentId: String(workerAgentId),
        state: { newState: "errored", errorType: "execution_repo_invalidated" },
      });

      // The coordinator was never in the invalidation set; announcing it would
      // put a repository error on an agent whose repository did not change.
      expect(await stateEventsFor(db, coordinatorAgentId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still announces when the runtime is disconnected and no teardown was even attempted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, workerAgentId } = await seedProjectWithOneAgent(db);
      // The case the attach-confirmation copy is most careful about: the fence
      // lands, the live process and worktree survive, and the user is told
      // nothing by the runtime. The event is the only signal they get.
      vi.mocked(isRuntimeConnected).mockReturnValue(false);

      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });

      const emitted = await stateEventsFor(db, workerAgentId);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.payload).toMatchObject({
        state: { newState: "errored", errorType: "execution_repo_invalidated" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records the generation the row now carries, not the one it was fenced from", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, workerAgentId } = await seedProjectWithOneAgent(db);
      const before = (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0];
      if (!before) throw new Error("agent missing");

      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });

      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      const emitted = await stateEventsFor(db, workerAgentId);
      expect(row?.executionGeneration).toBe(before.executionGeneration + 1);
      expect(emitted[0]?.payload).toMatchObject({
        executionGeneration: row?.executionGeneration,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not re-announce on reconnect, when the refire re-asserts the same fence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      // Capabilities must be registered or the reconcile skips a generation>0
      // row entirely and this would pass without the refire ever running.
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });
      expect(await stateEventsFor(db, workerAgentId)).toHaveLength(1);
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      registerStubRuntimeSocket(runtimeId);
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

      const [fenced] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      if (!fenced) throw new Error("agent missing");

      // Absent from the snapshot, then present at the fenced generation: both
      // reachable shapes that route through `refireExecutionInvalidationFence`.
      vi.mocked(sendRuntimeCommand).mockClear();
      await handleRuntimeSignal(
        activeAgentsSignal([], authority.connectionId),
        fakeCtx(runtimeId, authority),
      );
      await handleRuntimeSignal(
        activeAgentsSignal(
          [
            {
              agentId: String(workerAgentId),
              executionGeneration: fenced.executionGeneration,
              spawnIncarnationId: SPAWN_INCARNATION_ID,
              state: "working",
              pid: 99,
              worktreePath: "/runtime-still-live-worktree",
            },
          ],
          authority.connectionId,
        ),
        fakeCtx(runtimeId, authority),
      );

      // Prove the refire actually ran before concluding it stayed silent —
      // the reconcile skips a generation>0 row wholesale without the
      // capability, and this assertion would otherwise pass for that reason.
      const reconnectCommands = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, command]) => command.type);
      expect(reconnectCommands).toContain("StopAgent");
      expect(reconnectCommands).toContain("RemoveWorktree");

      // Still one. A line that repeats on every reconnect is noise, not news.
      expect(await stateEventsFor(db, workerAgentId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
