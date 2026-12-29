import { and, eq, ne } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { agents, runtimes, taskStates, tasks } from "@/server/db/schema";
import { lockLifecycleOwnerProjection } from "@/server/task-state/lifecycle-owner-projection";
import {
  appendRuntimeAgentLifecycle,
  appendRuntimeAgentLifecycleWithMutations,
  prepareRuntimeLifecyclePublication,
} from "@/server/runtime/signals/lifecycle";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { verifyAgentLifecycleProjection } from "../helpers/lifecycle-projection";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { committedTaskCard } from "@/server/engine/user-signals";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

describe("runtime lifecycle owner projection", () => {
  it("refuses a runtime owner mutation without a task-state projection", async () => {
    const { pglite } = await createTestDatabase();
    const { db } = observeTestDatabase(pglite);
    try {
      const { taskId, coordinator } = await scaffoldTask(db, {
        taskNumber: 2647,
        taskSlug: "owner-missing-projection",
        coordinatorState: "working",
      });
      await db.delete(taskStates).where(eq(taskStates.taskId, taskId));
      await expect(
        db.transaction((tx) =>
          appendRuntimeAgentLifecycleWithMutations(tx, {
            taskId,
            agentId: coordinator.id,
            signalId: "missing-projection",
            payload: {
              type: "WorktreeChanged",
              agentId: coordinator.id,
              runtimeId: "runtime-missing-projection",
              executionGeneration: 0,
              spawnIncarnationId: null,
              dirty: true,
              changedFileCount: 1,
              uncommittedOnly: true,
            },
            ownerMutations: [
              {
                ownerKind: "agent",
                ownerId: coordinator.id,
                expected: { state: "working" },
                changes: { state: "idle" },
              },
            ],
          }),
        ),
      ).rejects.toThrow(`Task ${taskId} has no lifecycle projection`);
      const [owner] = await db.select().from(agents).where(eq(agents.id, coordinator.id));
      expect(owner?.state).toBe("working");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes an owner mutation when its lifecycle projection is unchanged", async () => {
    const { pglite } = await createTestDatabase();
    const { db, queries } = observeTestDatabase(pglite);
    try {
      const runtimeId = "runtime-owner-publication";
      const seeded = await scaffoldTask(db, {
        taskNumber: 2646,
        taskSlug: "owner-mutation-publication",
        coordinatorState: "working",
      });
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: seeded.accountId,
        name: runtimeId,
        apiKeyHash: "0".repeat(64),
        status: "connected",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
      });
      const identity = {
        type: "WorktreeChanged" as const,
        agentId: seeded.coordinator.id,
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: null,
        dirty: true,
        changedFileCount: 1,
        uncommittedOnly: true as const,
      };
      await db.transaction((tx) =>
        appendRuntimeAgentLifecycle(tx, {
          taskId: seeded.taskId,
          agentId: seeded.coordinator.id,
          signalId: "owner-publication-baseline",
          payload: identity,
        }),
      );

      const retryNotBefore = new Date("2026-09-08T12:00:00.000Z");
      let published = false;
      const result = await db.transaction(async (tx) => {
        const result = await appendRuntimeAgentLifecycleWithMutations(tx, {
          taskId: seeded.taskId,
          agentId: seeded.coordinator.id,
          signalId: "owner-publication-mutation",
          payload: identity,
          ownerMutations: [
            {
              ownerKind: "agent",
              ownerId: seeded.coordinator.id,
              expected: { retryNotBefore: null },
              changes: { retryNotBefore },
            },
          ],
        });
        expect(
          prepareRuntimeLifecyclePublication(
            tx,
            seeded.taskId,
            [result.publicationIntent],
            "prepared-runtime-card",
          ),
        ).toBe(true);
        // A mutation after registration must be visible in the final card fact.
        await tx
          .update(tasks)
          .set({ title: "final owner title" })
          .where(eq(tasks.id, seeded.taskId));
        collectPostcommitPublication(tx, "check-committed-card", async (root) => {
          const before = queries.length;
          const card = await committedTaskCard(root, seeded.taskId);
          expect(card?.title).toBe("final owner title");
          expect(queries.length).toBe(before);
          const [owner] = await root
            .select({ version: tasks.cardChangeSeq })
            .from(tasks)
            .where(eq(tasks.id, seeded.taskId));
          expect(card?.version).toBeTypeOf("number");
          expect(card?.version).toBe(owner?.version);
          published = true;
        });
        return result;
      });
      expect(published).toBe(true);

      expect(result).toMatchObject({
        applied: true,
        projectionChanged: false,
        domainTaskViewsChanged: true,
        publicationIntent: { taskViewsChanged: true },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears dev server and Playwright sessions on an exit owner mutation that omits them", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldTask(db, {
        taskNumber: 2649,
        taskSlug: "exit-clears-services",
        coordinatorState: "idle",
        withWorker: false,
      });
      const runtimeId = "runtime-exit-clears-services";
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: seeded.accountId,
        name: runtimeId,
        apiKeyHash: "0".repeat(64),
        status: "connected",
      });
      const agentId = seeded.coordinator.id;
      await db
        .update(agents)
        .set({
          runtimeId,
          pid: 9001,
          devServerId: "dev-exit",
          devServerUrl: "http://127.0.0.1:4200",
          playwrightSessions: [{ name: "main", browser: "chromium", startedAt: 1 }],
        })
        .where(eq(agents.id, agentId));
      await seedAgentLifecycleProjection(db, agentId);
      const [live] = await db.select().from(agents).where(eq(agents.id, agentId));
      if (!live) throw new Error("missing coordinator fixture");

      const result = await db.transaction((tx) =>
        appendRuntimeAgentLifecycleWithMutations(tx, {
          taskId: seeded.taskId,
          agentId,
          signalId: "exit-clears-services",
          payload: {
            type: "AgentLifecycleExited",
            agentId,
            runtimeId,
            executionGeneration: live.executionGeneration,
            spawnIncarnationId: live.turnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "clean",
            state: "unknown",
          },
          // The AgentExited handler's owner mutation names state and pid, not services.
          ownerMutations: [
            {
              ownerKind: "agent",
              ownerId: agentId,
              expected: { state: live.state, pid: live.pid },
              changes: { state: "unknown", pid: null },
            },
          ],
        }),
      );
      expect(result.applied).toBe(true);
      expect(result.publicationIntent?.sources).toContain("agents.status");
      const [exited] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(exited).toMatchObject({
        state: "unknown",
        pid: null,
        devServerId: null,
        devServerUrl: null,
        playwrightSessions: null,
      });
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, seeded.taskId, agentId));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays replacement admission after late idle evidence from the stopped process", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldTask(db, {
        taskNumber: 2648,
        taskSlug: "manual-replacement-replay",
        coordinatorState: "errored",
      });
      const runtimeId = "runtime-manual-replacement-replay";
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: seeded.accountId,
        name: runtimeId,
        apiKeyHash: "0".repeat(64),
        status: "connected",
      });
      const oldIncarnation = crypto.randomUUID();
      const newIncarnation = crypto.randomUUID();
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, seeded.coordinator.id));
      if (!coordinator) throw new Error("missing coordinator fixture");
      const [manualAgent] = await db
        .insert(agents)
        .values({
          taskId: seeded.taskId,
          roleId: coordinator.roleId,
          runtimeId,
          turnIncarnationId: oldIncarnation,
          pid: 8001,
          state: "errored",
          agentConfig: coordinator.agentConfig,
          worktreePath: "",
          branchName: "replay",
          wireName: "replacement-worker",
          instanceIndex: 2,
        })
        .returning();
      if (!manualAgent) throw new Error("missing manual replacement fixture");
      const agentId = manualAgent.id;
      await seedAgentLifecycleProjection(db, agentId);
      const append = async (
        payload: Parameters<typeof appendAndProjectAgentLifecycle>[1]["payload"],
      ) =>
        db.transaction(async (tx) => {
          const [agent] = await tx
            .select()
            .from(agents)
            .where(eq(agents.id, agentId))
            .for("update");
          if (!agent) throw new Error("missing replacement replay owner");
          return appendAndProjectAgentLifecycle(tx, {
            taskId: seeded.taskId,
            agentId: agent.id,
            previousLifecycleEventId: agent.lastLifecycleEventId,
            dedupeKey: crypto.randomUUID(),
            source: "system",
            subjectAlreadyLocked: true,
            payload,
          });
        });
      const process = {
        agentId: agentId,
        runtimeId,
        executionGeneration: manualAgent.executionGeneration,
        spawnIncarnationId: oldIncarnation,
      };
      await append({
        type: "AgentLifecycleStopRequested",
        ...process,
        reason: "manual replacement",
      });
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, seeded.taskId, agentId));
      const [stopping] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(stopping).toMatchObject({ state: "errored", pid: 8001 });
      await append({ type: "AgentLifecycleStateChanged", ...process, state: "idle", turnEpoch: 0 });
      const wrong = await append({
        type: "AgentLifecycleSpawnRequested",
        ...process,
        spawnIncarnationId: newIncarnation,
        replacesStoppedIncarnationId: crypto.randomUUID(),
      });
      expect(wrong.applied).toBe(false);
      const replaced = await append({
        type: "AgentLifecycleSpawnRequested",
        ...process,
        spawnIncarnationId: newIncarnation,
        replacesStoppedIncarnationId: oldIncarnation,
      });
      expect(replaced.applied).toBe(true);
      const [replacement] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(replacement).toMatchObject({
        state: "unknown",
        pid: null,
        turnIncarnationId: newIncarnation,
      });
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, seeded.taskId, agentId));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("locks a bounded owner set with a large stopped-agent history", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldTask(db, {
        taskNumber: 2647,
        taskSlug: "bounded-owner-projection",
        coordinatorState: "working",
      });
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, seeded.coordinator.id));
      if (!coordinator) throw new Error("missing coordinator");
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(and(eq(agents.taskId, seeded.taskId), ne(agents.id, coordinator.id)));
      await db.insert(agents).values(
        Array.from({ length: 512 }, (_, index) => ({
          taskId: seeded.taskId,
          roleId: coordinator.roleId,
          state: "unknown" as const,
          agentConfig: coordinator.agentConfig,
          worktreePath: "",
          branchName: `history-${String(index)}`,
          wireName: `history_${String(index)}`,
          instanceIndex: index + 2,
        })),
      );

      const observed = await db.transaction(async (tx) => {
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, seeded.taskId)).limit(1);
        const [stateRow] = await tx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, seeded.taskId))
          .limit(1);
        if (!task || !stateRow) throw new Error("missing task projection");
        const locked = await lockLifecycleOwnerProjection(tx, task, stateRow, [], [coordinator.id]);
        return locked.agentIds;
      });

      expect(observed).toEqual([coordinator.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
