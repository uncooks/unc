import { updateTaskPolicy } from "../helpers/fixtures";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import { goalReplacementInputIsCurrent } from "@/server/engine/goal-replacement-inputs";
import {
  agentDataRemovals,
  agents,
  events,
  pendingAgentInputs,
  runtimes,
  taskCardChanges,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { retireAgent } from "@/server/engine/agent-retire";
import { settleInitialAssignmentConsumptionWithWriter } from "@/server/engine/pending-input-outbox";
import { reopenCompletedTaskForAgent } from "@/server/engine/review";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { terminalTeardownBackfillKey } from "@/server/engine/terminal-teardown-backfill";
import { cleanupTaskWorktreeEffect } from "@/server/engine/worktree-cleanup";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { CommandAckRejectedError } from "@/server/runtime/commands";
import { isRuntimeConnected, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { runEffectSweep as runEffectStage } from "@/server/task-state/effects/dispatcher";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  seedReplacementGoalChildFixture,
  type ReplacementGoalChildFixture,
} from "../helpers/replacement-goal-child";
import { runSendBoundary } from "../helpers/runtime-command-mocks";

const runtimeState = { connected: true };

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof actual.sendRuntimeCommand>) => {
        await runSendBoundary(args);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: String(args[4]),
          accepted: true,
        } as const;
      },
    ),
  };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";

interface RetirementFixture {
  db: TestDb;
  pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  replacement: ReplacementGoalChildFixture;
  sourceAgentId: number;
  sourceIncarnation: string;
  replacementAgentId: number;
  notificationId: string;
  retireEffectId: string;
}

beforeEach(() => {
  runtimeState.connected = true;
  vi.mocked(isRuntimeConnected).mockImplementation(() => runtimeState.connected);
  vi.mocked(sendRuntimeCommand)
    .mockReset()
    .mockImplementation(async (...args) => {
      await runSendBoundary(args);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: String(args[4]),
        accepted: true,
      };
    });
  resetRuntimeConnectionsForTests();
});

async function seedRetirement(options: { live?: boolean; consume?: boolean } = {}) {
  const { db, pglite } = await createTestDatabase();
  const replacement = await seedReplacementGoalChildFixture(db);
  const sourceIncarnation = crypto.randomUUID();
  const [sourceAgent] = await db
    .update(agents)
    .set({
      state: options.live === false ? "unknown" : "working",
      pid: options.live === false ? null : 801,
      turnIncarnationId: sourceIncarnation,
      worktreePath: "/tmp/frozen-source",
    })
    .where(and(eq(agents.taskId, replacement.sourceTaskId), eq(agents.wireName, "coordinator")))
    .returning();
  const [replacementAgent] = await db
    .update(agents)
    .set({
      state: "working",
      pid: 802,
      worktreePath: "/tmp/replacement",
      branchName: "unc/replacement/coordinator",
    })
    .where(
      and(eq(agents.taskId, replacement.replacementTaskId), eq(agents.wireName, "coordinator")),
    )
    .returning();
  const [assignment] = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, replacement.replacementTaskId));
  if (!sourceAgent || !replacementAgent || !assignment?.notificationId)
    throw new Error("replacement retirement fixture incomplete");
  await seedAgentLifecycleProjection(db, sourceAgent.id);
  const notificationId = assignment.notificationId;
  if (options.consume !== false) {
    expect(
      await db.transaction((tx) =>
        settleInitialAssignmentConsumptionWithWriter(tx, notificationId, {
          taskId: replacement.replacementTaskId,
          agentId: replacementAgent.id,
          executionGeneration: replacementAgent.executionGeneration,
        }),
      ),
    ).toBe(true);
  }
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, replacement.replacementTaskId),
        eq(taskEffects.effectKind, "goal_child_replacement_retire"),
      ),
    );
  return {
    db,
    pglite,
    replacement,
    sourceAgentId: sourceAgent.id,
    sourceIncarnation,
    replacementAgentId: replacementAgent.id,
    notificationId,
    retireEffectId: effect?.id ?? "",
  } satisfies RetirementFixture;
}

async function effectsFor(f: RetirementFixture, kind: "worktree_cleanup" | "db_repair") {
  return f.db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, f.replacement.sourceTaskId),
        eq(taskEffects.effectKind, kind),
        kind === "db_repair"
          ? sql`${taskEffects.payload}->>'repairKey' = ${terminalTeardownBackfillKey(f.replacement.sourceTaskId)}`
          : undefined,
      ),
    )
    .orderBy(taskEffects.id);
}

async function makeDue(db: TestDb, ids: readonly string[]) {
  if (ids.length === 0) return;
  await db
    .update(taskEffects)
    .set({ availableAt: new Date(0) })
    .where(inArray(taskEffects.id, [...ids]));
}

async function finishRetirement(f: RetirementFixture) {
  const cleanup = await effectsFor(f, "worktree_cleanup");
  await makeDue(
    f.db,
    cleanup.map((effect) => effect.id),
  );
  await runEffectSweep(f.db, {
    effectIds: cleanup.map((effect) => effect.id),
    limit: cleanup.length,
  });
  await makeDue(f.db, [f.retireEffectId]);
  return runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
}

describe("replacement goal-child retirement", () => {
  it("settles an unconsumed replacement assignment when its coordinator is retired", async () => {
    const f = await seedRetirement({ consume: false });
    try {
      await f.db
        .update(tasks)
        .set({ runtimeId: f.replacement.runtimeId })
        .where(eq(tasks.id, f.replacement.replacementTaskId));
      const [replacementAgent] = await f.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.replacementAgentId));
      if (!replacementAgent) throw new Error("replacement coordinator is missing");
      await f.db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: f.replacement.replacementTaskId,
        targetAgentId: replacementAgent.id,
        payload: "ordinary queued input",
        kind: "goal_replacement_notice",
      });

      await retireAgent(f.db, replacementAgent, {
        reason: "replacement coordinator retired in test",
        source: "system",
      });

      const [replacementTask] = await f.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, f.replacement.replacementTaskId));
      const [replacementState] = await f.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, f.replacement.replacementTaskId));
      expect(replacementTask).toMatchObject({
        replacementSourceAttemptId: null,
        initialAssignmentHandedOffAt: null,
      });
      expect(replacementTask?.errorArchivedAt).toBeInstanceOf(Date);
      expect(replacementState).toMatchObject({ phase: "closed", outcome: "error" });
      expect(
        await f.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, f.replacement.replacementTaskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("runs as a consumption-owned causal chain and replays without duplicate facts", async () => {
    const f = await seedRetirement();
    try {
      const [sourceBefore] = await f.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, f.replacement.sourceTaskId));
      expect(sourceBefore?.errorArchivedAt).toBeNull();
      expect(f.retireEffectId).not.toBe("");

      expect(await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 })).toMatchObject(
        { claimed: 1, failed: 1 },
      );
      const [sourceClosed] = await f.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, f.replacement.sourceTaskId));
      const [retireWaiting] = await f.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, f.retireEffectId));
      expect(sourceClosed?.errorArchivedAt).toBeInstanceOf(Date);
      expect(retireWaiting).toMatchObject({
        state: "pending",
        lastError: "replacement retirement cleanup is pending",
      });
      expect(await effectsFor(f, "worktree_cleanup")).toHaveLength(1);

      expect(await finishRetirement(f)).toMatchObject({ completed: 1 });
      const lifecycleCount = await f.db
        .select({ count: sql<number>`count(*)::int` })
        .from(events)
        .where(
          and(eq(events.taskId, f.replacement.sourceTaskId), eq(events.eventType, "TaskFailed")),
        );
      const cardCount = await f.db
        .select({ count: sql<number>`count(*)::int` })
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, f.replacement.sourceTaskId));
      await makeDue(f.db, [f.retireEffectId]);
      expect(await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 })).toMatchObject(
        { claimed: 0 },
      );
      expect(await effectsFor(f, "worktree_cleanup")).toHaveLength(1);
      expect(lifecycleCount[0]?.count).toBe(1);
      expect(
        (
          await f.db
            .select({ count: sql<number>`count(*)::int` })
            .from(taskCardChanges)
            .where(eq(taskCardChanges.taskId, f.replacement.sourceTaskId))
        )[0]?.count,
      ).toBe(cardCount[0]?.count);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("converges when cleanup commits before its effect settles", async () => {
    const f = await seedRetirement({ live: false });
    try {
      await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
      const [cleanup] = await effectsFor(f, "worktree_cleanup");
      if (!cleanup) throw new Error("retirement did not arm cleanup");
      const payload = cleanup.payload as {
        worktreePath: string;
        runtimeId: string | null;
        executionGeneration: number;
        spawnIncarnationId: string | null;
        purgeSessions?: boolean;
        deleteAllUploads?: boolean;
      };

      await expect(
        cleanupTaskWorktreeEffect(f.db, {
          effectId: cleanup.id,
          taskId: cleanup.taskId,
          agentId: Number(cleanup.target),
          worktreePath: payload.worktreePath,
          runtimeId: payload.runtimeId,
          executionGeneration: payload.executionGeneration,
          spawnIncarnationId: payload.spawnIncarnationId,
          purgeSessions: payload.purgeSessions,
          deleteAllUploads: payload.deleteAllUploads,
        }),
      ).resolves.toEqual({ outcome: "removed" });
      expect(
        (await f.db.select().from(taskEffects).where(eq(taskEffects.id, cleanup.id)))[0]?.state,
      ).toBe("pending");

      await makeDue(f.db, [cleanup.id]);
      expect(await runEffectSweep(f.db, { effectIds: [cleanup.id], limit: 1 })).toMatchObject({
        completed: 1,
        failed: 0,
      });
      expect(
        (await f.db.select().from(taskEffects).where(eq(taskEffects.id, cleanup.id)))[0],
      ).toMatchObject({ state: "succeeded", lastError: null });

      await makeDue(f.db, [f.retireEffectId]);
      expect(await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 })).toMatchObject(
        { completed: 1 },
      );
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([
    ["a disconnected owner", "disconnected"],
    ["a rejected live StopAgent", "stop"],
    ["a rejected down RemoveWorktree", "remove"],
  ] as const)(
    "retains the exact cleanup owner after %s and completes on retry",
    async (_name, mode) => {
      const f = await seedRetirement({ live: mode !== "remove" });
      try {
        await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
        const [cleanup] = await effectsFor(f, "worktree_cleanup");
        if (!cleanup) throw new Error("retirement did not arm cleanup");
        if (mode === "disconnected") runtimeState.connected = false;
        else {
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            await runSendBoundary(args);
            if (
              (mode === "stop" && args[1].type === "StopAgent") ||
              (mode === "remove" && args[1].type === "RemoveWorktree")
            ) {
              throw new CommandAckRejectedError(String(args[4]), `${args[1].type} rejected`);
            }
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: String(args[4]),
              accepted: true,
            };
          });
        }
        await makeDue(f.db, [cleanup.id]);
        expect(await runEffectSweep(f.db, { effectIds: [cleanup.id], limit: 1 })).toMatchObject({
          claimed: 1,
          failed: 1,
        });
        const [failedCleanup] = await f.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, cleanup.id));
        const [owner] = await f.db.select().from(agents).where(eq(agents.id, f.sourceAgentId));
        const [retire] = await f.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, f.retireEffectId));
        expect(failedCleanup).toMatchObject({ state: "pending" });
        expect(failedCleanup?.lastError).toEqual(expect.any(String));
        expect(owner?.worktreePath).toBe("/tmp/frozen-source");
        expect(retire?.state).not.toBe("succeeded");

        runtimeState.connected = true;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await runSendBoundary(args);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: String(args[4]),
            accepted: true,
          };
        });
        await makeDue(f.db, [cleanup.id]);
        await runEffectSweep(f.db, { effectIds: [cleanup.id], limit: 1 });
        await makeDue(f.db, [f.retireEffectId]);
        expect(
          await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 }),
        ).toMatchObject({ completed: 1 });
        expect(
          (await f.db.select().from(agents).where(eq(agents.id, f.sourceAgentId)))[0]?.worktreePath,
        ).toBe("");
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("waits for every cleanup owner and replays without duplicating partial work", async () => {
    const f = await seedRetirement({ live: false });
    try {
      const secondIncarnation = crypto.randomUUID();
      const [second] = await f.db
        .insert(agents)
        .values({
          taskId: f.replacement.sourceTaskId,
          runtimeId: f.replacement.runtimeId,
          roleId: f.replacement.scaffold.workerRoleId,
          executionGeneration: 0,
          state: "unknown",
          pid: null,
          turnIncarnationId: secondIncarnation,
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/tmp/frozen-source-worker",
          branchName: "unc/frozen-source/worker",
          wireName: "worker",
          instanceIndex: 2,
        })
        .returning();
      if (!second) throw new Error("second retirement owner is missing");
      await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
      const cleanup = await effectsFor(f, "worktree_cleanup");
      expect(cleanup).toHaveLength(2);
      let rejectSecond = true;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        if (
          rejectSecond &&
          args[1].type === "RemoveWorktree" &&
          args[1].expectedAgentId === String(second.id)
        ) {
          throw new CommandAckRejectedError(String(args[4]), "second owner rejected");
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: String(args[4]),
          accepted: true,
        };
      });
      await makeDue(
        f.db,
        cleanup.map((effect) => effect.id),
      );
      await runEffectSweep(f.db, { effectIds: cleanup.map((effect) => effect.id), limit: 2 });
      const owners = await f.db
        .select({ id: agents.id, worktreePath: agents.worktreePath })
        .from(agents)
        .where(inArray(agents.id, [f.sourceAgentId, second.id]))
        .orderBy(agents.id);
      expect(owners).toEqual([
        { id: f.sourceAgentId, worktreePath: "" },
        { id: second.id, worktreePath: "/tmp/frozen-source-worker" },
      ]);
      await makeDue(f.db, [f.retireEffectId]);
      await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
      expect(
        (await f.db.select().from(taskEffects).where(eq(taskEffects.id, f.retireEffectId)))[0]
          ?.state,
      ).toBe("pending");

      rejectSecond = false;
      const tail = cleanup.find((effect) => effect.target === String(second.id));
      if (!tail) throw new Error("second cleanup intent is missing");
      await makeDue(f.db, [tail.id]);
      await runEffectSweep(f.db, { effectIds: [tail.id], limit: 1 });
      await makeDue(f.db, [f.retireEffectId]);
      expect(await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 })).toMatchObject(
        { completed: 1 },
      );
      expect(await effectsFor(f, "worktree_cleanup")).toHaveLength(2);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([false, true])(
    "settles deleted-runtime cleanup, member-managed=%s",
    async (userManaged) => {
      const f = await seedRetirement({ live: false });
      try {
        await updateTaskPolicy(f.db, f.replacement.sourceTaskId, { userManaged });
        await updateTaskPolicy(f.db, f.replacement.replacementTaskId, { userManaged });
        await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
        const [cleanup] = await effectsFor(f, "worktree_cleanup");
        if (!cleanup) throw new Error("retirement did not arm cleanup");
        await f.db.update(agents).set({ runtimeId: null }).where(eq(agents.id, f.sourceAgentId));
        await makeDue(f.db, [cleanup.id]);
        await runEffectSweep(f.db, { effectIds: [cleanup.id], limit: 1 });
        expect(
          (await f.db.select().from(taskEffects).where(eq(taskEffects.id, cleanup.id)))[0],
        ).toMatchObject({ state: "dead", lastError: "source_runtime_deleted" });
        expect(
          (await f.db.select().from(agents).where(eq(agents.id, f.sourceAgentId)))[0]?.worktreePath,
        ).toBe("/tmp/frozen-source");

        await makeDue(f.db, [f.retireEffectId]);
        await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
        expect(
          (await f.db.select().from(taskEffects).where(eq(taskEffects.id, f.retireEffectId)))[0],
        ).toMatchObject({ state: "dead", lastError: "source_runtime_deleted" });
        const notices = await f.db
          .select()
          .from(pendingAgentInputs)
          .where(
            sql`${pendingAgentInputs.notificationId} LIKE 'replacement-retirement-unrecoverable:%'`,
          );
        expect(notices).toHaveLength(userManaged ? 0 : 1);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("names a permanently denied cleanup instead of retrying the retirement", async () => {
    const f = await seedRetirement({ live: false });
    try {
      await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
      const [cleanup] = await effectsFor(f, "worktree_cleanup");
      if (!cleanup) throw new Error("retirement did not arm cleanup");
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        if (args[1].type === "RemoveWorktree") {
          throw new CommandAckRejectedError(
            String(args[4]),
            'rmdir "data" denied: containing directory is uid 999 gid 999 mode 0700',
            "cleanup_permission_denied",
          );
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: String(args[4]),
          accepted: true,
        };
      });
      await makeDue(f.db, [cleanup.id]);
      await runEffectSweep(f.db, { effectIds: [cleanup.id], limit: 1 });
      const [failed] = await f.db.select().from(taskEffects).where(eq(taskEffects.id, cleanup.id));
      expect(failed?.state).toBe("dead");
      expect(failed?.lastError).toMatch(/^cleanup_permission_denied: /);

      await makeDue(f.db, [f.retireEffectId]);
      await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
      expect(
        (await f.db.select().from(taskEffects).where(eq(taskEffects.id, f.retireEffectId)))[0],
      ).toMatchObject({ state: "dead", lastError: "source_cleanup_permission_denied" });
      const notices = await f.db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.eventType, "ChildTaskTransition"));
      expect(notices.map((entry) => entry.payload)).toContainEqual({
        type: "ChildTaskTransition",
        childTaskId: f.replacement.sourceTaskId,
        relatedTaskId: f.replacement.replacementTaskId,
        transition: "retirement_failed",
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([false, true])(
    "archives the source with a lost runtime (another owner is reachable: %s)",
    async (hasReachableOwner) => {
      const f = await seedRetirement();
      try {
        const sourceTaskId = f.replacement.sourceTaskId;
        await f.db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, sourceTaskId));
        await f.db.update(agents).set({ runtimeId: null }).where(eq(agents.id, f.sourceAgentId));
        const [reachable] = hasReachableOwner
          ? await f.db
              .insert(agents)
              .values({
                taskId: sourceTaskId,
                runtimeId: f.replacement.runtimeId,
                roleId: f.replacement.scaffold.workerRoleId,
                state: "unknown",
                worktreePath: "",
                branchName: "worker",
                wireName: "worker",
                instanceIndex: 2,
                agentConfig: { type: "claude", model: "sonnet" },
              })
              .returning({ id: agents.id })
          : [];
        expect(
          await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 }),
        ).toMatchObject({ completed: 1 });
        expect(
          (await f.db.select().from(taskEffects).where(eq(taskEffects.id, f.retireEffectId)))[0],
        ).toMatchObject({ state: "succeeded" });
        expect(
          (await f.db.select().from(tasks).where(eq(tasks.id, sourceTaskId)))[0]?.errorArchivedAt,
        ).toBeInstanceOf(Date);
        expect(
          (await f.db.select().from(taskStates).where(eq(taskStates.taskId, sourceTaskId)))[0],
        ).toMatchObject({ phase: "closed", outcome: "error" });
        expect(
          (await f.db.select().from(agents).where(eq(agents.id, f.sourceAgentId)))[0],
        ).toMatchObject({
          state: "unknown",
          pid: null,
          worktreePath: "",
          turnIncarnationId: null,
          runtimeSpawnTerminalIncarnationId: f.sourceIncarnation,
        });
        const rows = await f.db.select().from(agentDataRemovals);
        if (reachable) {
          expect(rows).toMatchObject([
            { agentId: reachable.id, runtimeId: f.replacement.runtimeId, scope: "checkout" },
          ]);
        } else {
          expect(rows).toEqual([]);
        }
        expect(await effectsFor(f, "worktree_cleanup")).toEqual([]);
        expect(
          await f.db
            .select()
            .from(pendingAgentInputs)
            .where(
              sql`${pendingAgentInputs.notificationId} LIKE 'replacement-retirement-unrecoverable:%'`,
            ),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("refuses retirement by name when assignment consumption is absent", async () => {
    const f = await seedRetirement();
    try {
      await f.db
        .update(tasks)
        .set({ initialAssignmentHandedOffAt: null })
        .where(eq(tasks.id, f.replacement.replacementTaskId));
      await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
      const [retire] = await f.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, f.retireEffectId));
      const [source] = await f.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, f.replacement.sourceTaskId));
      const [owner] = await f.db.select().from(agents).where(eq(agents.id, f.sourceAgentId));
      expect(retire).toMatchObject({
        state: "dead",
        lastError: "replacement_retirement_assignment_unconsumed",
      });
      expect(source?.errorArchivedAt).toBeNull();
      expect(owner?.worktreePath).toBe("/tmp/frozen-source");
      expect(await effectsFor(f, "worktree_cleanup")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("waits for the source cycle's cleanup rather than accepting an earlier cycle", async () => {
    const f = await seedRetirement({ live: false });
    try {
      const [openState] = await f.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, f.replacement.sourceTaskId));
      if (!openState) throw new Error("source state is missing");
      await claimTaskCloseTransition(f.db, f.replacement.sourceTaskId, {
        status: "completed",
        cause: "user",
        commandId: `test:source-cycle-one-close:${ulid()}`,
        ingress: "browser",
        expectedRevision: openState.lifecycleVersion,
        eagerDevNotification: false,
      });
      await f.db
        .update(taskEffects)
        .set({ state: "succeeded", lastError: null })
        .where(
          and(
            eq(taskEffects.taskId, f.replacement.sourceTaskId),
            eq(taskEffects.effectKind, "worktree_cleanup"),
          ),
        );
      const [closedProjection] = await f.db
        .select({ eventId: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, f.replacement.sourceTaskId));
      const [exitingOwner] = await f.db.select().from(agents).where(eq(agents.id, f.sourceAgentId));
      if (!closedProjection?.eventId || !exitingOwner) {
        throw new Error("closed source lifecycle owner is missing");
      }
      await f.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: f.replacement.sourceTaskId,
          agentId: f.sourceAgentId,
          dedupeKey: `test:source-cycle-one-exit:${closedProjection.eventId}`,
          previousLifecycleEventId: exitingOwner.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: f.sourceAgentId,
            runtimeId: f.replacement.runtimeId,
            executionGeneration: exitingOwner.executionGeneration,
            spawnIncarnationId: f.sourceIncarnation,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
      await f.db
        .update(runtimes)
        .set({
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { efforts: [], id: "opus" },
                { efforts: [], id: "sonnet" },
              ],
            },
          ],
        })
        .where(eq(runtimes.id, f.replacement.runtimeId));
      const [closedOwner] = await f.db.select().from(agents).where(eq(agents.id, f.sourceAgentId));
      if (!closedOwner) throw new Error("closed source owner is missing");
      const reopened = await reopenCompletedTaskForAgent(
        f.db,
        f.replacement.sourceTaskId,
        closedOwner,
        { userId: f.replacement.scaffold.userId, source: "user" },
      );
      if (!reopened.reopened) throw new Error(`source did not reopen: ${JSON.stringify(reopened)}`);
      const [reopenedOwner] = await f.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.sourceAgentId));
      if (!reopenedOwner?.turnIncarnationId) throw new Error("reopened source owner is incomplete");
      await f.db
        .update(agents)
        .set({ state: "unknown", pid: null, worktreePath: "/tmp/frozen-source" })
        .where(eq(agents.id, f.sourceAgentId));
      await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
      const [retiredState] = await f.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, f.replacement.sourceTaskId));
      const [retiredSource] = await f.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, f.replacement.sourceTaskId));
      const [retiredOwner] = await f.db.select().from(agents).where(eq(agents.id, f.sourceAgentId));
      expect(retiredState).toMatchObject({ cycle: 2, phase: "closed", outcome: "error" });
      expect(retiredSource?.errorArchivedAt).toBeInstanceOf(Date);
      expect(retiredOwner).toMatchObject({ stopReason: "goal_child_replacement_retire" });
      expect(retiredOwner?.intentionalStopAt).toBeInstanceOf(Date);
      const currentCleanup = (await effectsFor(f, "worktree_cleanup")).filter(
        (effect) => effect.originCycle === 2,
      );
      if (currentCleanup.length === 0) {
        const [diagnosticRetire] = await f.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, f.retireEffectId));
        const [diagnosticState] = await f.db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, f.replacement.sourceTaskId));
        throw new Error(
          `missing cycle two cleanup: ${JSON.stringify({ diagnosticRetire, diagnosticState })}`,
        );
      }
      expect(currentCleanup).toHaveLength(1);
      const [retire] = await f.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, f.retireEffectId));
      expect(retire).toMatchObject({
        state: "pending",
        lastError: "replacement retirement cleanup is pending",
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("backfills over-budget retirement owners as cleanup and waits for a rejected tail", async () => {
    const f = await seedRetirement({ live: false });
    try {
      const owners = Array.from({ length: 128 }, (_, index) => ({
        taskId: f.replacement.sourceTaskId,
        runtimeId: f.replacement.runtimeId,
        roleId: f.replacement.scaffold.workerRoleId,
        executionGeneration: 0,
        state: "unknown" as const,
        pid: null,
        turnIncarnationId: crypto.randomUUID(),
        agentConfig: { type: "claude" as const, model: "sonnet" },
        worktreePath: `/tmp/frozen-source-${String(index)}`,
        branchName: `unc/frozen-source/worker_${String(index)}`,
        wireName: `worker_${String(index)}`,
        instanceIndex: index + 2,
      }));
      await f.db.insert(agents).values(owners);
      await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
      const cleanup = await effectsFor(f, "worktree_cleanup");
      const [continuation] = await effectsFor(f, "db_repair");
      expect(cleanup).toHaveLength(129);
      expect(continuation).toMatchObject({ state: "succeeded" });
      expect(
        await f.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.replacement.sourceTaskId),
              eq(taskEffects.originCycle, cleanup[0]?.originCycle ?? -1),
              eq(taskEffects.effectKind, "runtime_stop"),
            ),
          ),
      ).toHaveLength(0);

      const tail = cleanup.at(-1);
      if (!tail) throw new Error("cleanup tail is missing");
      let rejectTail = true;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        if (
          rejectTail &&
          args[1].type === "RemoveWorktree" &&
          args[1].expectedAgentId === tail.target
        ) {
          throw new CommandAckRejectedError(String(args[4]), "tail RemoveWorktree rejected");
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: String(args[4]),
          accepted: true,
        };
      });
      await makeDue(
        f.db,
        cleanup.map((effect) => effect.id),
      );
      await runEffectSweep(f.db, { effectIds: cleanup.map((effect) => effect.id), limit: 200 });
      expect(
        (await f.db.select().from(taskEffects).where(eq(taskEffects.id, tail.id)))[0],
      ).toMatchObject({
        state: "pending",
        lastError: "Internal server error",
      });
      expect(
        (
          await f.db
            .select()
            .from(agents)
            .where(eq(agents.id, Number(tail.target)))
        )[0]?.worktreePath,
      ).not.toBe("");
      await makeDue(f.db, [f.retireEffectId]);
      await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
      expect(
        (await f.db.select().from(taskEffects).where(eq(taskEffects.id, f.retireEffectId)))[0]
          ?.state,
      ).toBe("pending");

      rejectTail = false;
      await makeDue(f.db, [tail.id]);
      await runEffectSweep(f.db, { effectIds: [tail.id], limit: 1 });
      await makeDue(f.db, [f.retireEffectId]);
      expect(await runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 })).toMatchObject(
        { completed: 1 },
      );
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  }, 120_000);
});

async function runEffectSweep(
  db: Parameters<typeof runEffectStage>[0],
  options: NonNullable<Parameters<typeof runEffectStage>[1]>,
) {
  return runEffectStage(db, {
    ...options,
    now: options.now ?? (await effectRetryClock(db, options)),
  });
}

describe("replacement content routing fences", () => {
  it.each(["start_failure", "retirement"] as const)(
    "refuses member-managed %s content at delivery admission and queued wake",
    async (kind) => {
      const f = await seedRetirement({ live: false });
      try {
        const identity =
          kind === "start_failure"
            ? `replacement-start-failure:${f.replacement.replacementTaskId}`
            : `replacement-retirement-unrecoverable:${f.retireEffectId}`;
        const opts = {
          taskId: f.replacement.scaffold.taskId,
          targetAgentId: f.replacement.scaffold.coordinator.id,
          kind: "goal_replacement_notice" as const,
          refId: identity,
          notificationId: identity,
          payload: "Replacement failure details must not reach the parent.",
          interruptAfterInput: false,
          forceQueue: true,
        };
        await deliverOrQueueToAgent(f.db, opts);
        const [queued] = await f.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, identity));
        if (!queued) throw new Error("ordinary replacement notice was not queued");
        expect(await goalReplacementInputIsCurrent(f.db, queued)).toBe(true);
        await updateTaskPolicy(f.db, f.replacement.replacementTaskId, { userManaged: true });
        expect(await goalReplacementInputIsCurrent(f.db, queued)).toBe(false);
        expect(
          await f.db.transaction((tx) =>
            goalReplacementInputIsCurrent(tx, queued, { lockChild: true }),
          ),
        ).toBe(false);
        expect((await ensureAgentRunningForPendingInput(f.db, queued.id)).verdict).toBe("refused");
        expect(
          await f.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, queued.id)),
        ).toEqual([]);
        expect(await deliverOrQueueToAgent(f.db, opts)).toMatchObject({
          outcome: "dropped",
          cause: "refused",
        });
        expect(
          await f.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.notificationId, identity)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );
});
