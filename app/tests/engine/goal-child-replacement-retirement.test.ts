import { updateTaskPolicy } from "../helpers/fixtures";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import { goalReplacementInputIsCurrent } from "@/server/engine/goal-replacement-inputs";
import {
  agentDataRemovals,
  agents,
  events,
  pendingAgentInputs,
  taskCardChanges,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { retireAgent } from "@/server/engine/agent-retire";
import { settleInitialAssignmentConsumptionWithWriter } from "@/server/engine/pending-input-outbox";
import { terminalTeardownBackfillKey } from "@/server/engine/terminal-teardown-backfill";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { handleGoalChildReplacementRetire } from "@/server/engine/goal-child-replacement-retirement";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { leaseEffects } from "@/server/task-state/effects/claim";
import { isRuntimeConnected, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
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

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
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
  vi.clearAllMocks();
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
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

async function sourceEffects(f: RetirementFixture) {
  return f.db.select().from(taskEffects).where(eq(taskEffects.taskId, f.replacement.sourceTaskId));
}

async function removals(f: RetirementFixture) {
  return f.db.select().from(agentDataRemovals).orderBy(agentDataRemovals.agentId);
}

async function makeDue(db: TestDb, ids: readonly string[]) {
  await db
    .update(taskEffects)
    .set({ availableAt: new Date(0) })
    .where(inArray(taskEffects.id, [...ids]));
}

function retireSource(f: RetirementFixture) {
  return runEffectSweep(f.db, { effectIds: [f.retireEffectId], limit: 1 });
}

const cleanupKinds = new Set(["worktree_cleanup", "agent_session_purge", "runtime_stop"]);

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

      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "StopAgent",
      ]);
      expect(await removals(f)).toMatchObject([
        { agentId: f.replacementAgentId, runtimeId: f.replacement.runtimeId, scope: "checkout" },
      ]);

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

  it("runs a consumption-owned retirement while offline and replays without duplicate facts", async () => {
    const f = await seedRetirement();
    try {
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      const source = () =>
        f.db.select().from(tasks).where(eq(tasks.id, f.replacement.sourceTaskId));
      expect((await source())[0]?.errorArchivedAt).toBeNull();

      expect(await retireSource(f)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
      expect((await source())[0]?.errorArchivedAt).toBeInstanceOf(Date);
      const rows = await removals(f);
      expect(rows).toMatchObject([
        {
          agentId: f.sourceAgentId,
          runtimeId: f.replacement.runtimeId,
          scope: "checkout",
          attemptedAt: null,
        },
      ]);
      expect(
        (await sourceEffects(f)).filter((effect) => cleanupKinds.has(effect.effectKind)),
      ).toEqual([]);
      const lifecycleFacts = () =>
        f.db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, f.replacement.sourceTaskId), eq(events.eventType, "TaskFailed")),
          );
      const cards = () =>
        f.db.$count(taskCardChanges, eq(taskCardChanges.taskId, f.replacement.sourceTaskId));
      const cardCount = await cards();
      await makeDue(f.db, [f.retireEffectId]);
      expect(await retireSource(f)).toMatchObject({ claimed: 0 });
      expect(await lifecycleFacts()).toHaveLength(1);
      expect(await cards()).toBe(cardCount);
      expect(await removals(f)).toEqual(rows);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("replays when archive and removal commit before the retirement effect settles", async () => {
    const f = await seedRetirement();
    try {
      const now = await effectRetryClock(f.db, { effectIds: [f.retireEffectId] });
      const [claimed] = await leaseEffects(f.db, { effectIds: [f.retireEffectId], limit: 1, now });
      if (!claimed) throw new Error("Missing retirement lease");

      expect(await handleGoalChildReplacementRetire(claimed, { db: f.db })).toEqual({
        outcome: "succeeded",
      });
      const pending = await removals(f);
      expect(pending).toMatchObject([
        {
          agentId: f.sourceAgentId,
          runtimeId: f.replacement.runtimeId,
          scope: "checkout",
          attemptedAt: null,
        },
      ]);
      expect(
        await f.db.select().from(taskEffects).where(eq(taskEffects.id, claimed.id)),
      ).toMatchObject([{ state: "leased" }]);

      expect(await runEffectSweep(f.db, { claimedEffects: [claimed], now })).toMatchObject({
        completed: 1,
      });
      expect(await removals(f)).toEqual(pending);
      expect(
        await f.db.$count(
          events,
          and(eq(events.taskId, f.replacement.sourceTaskId), eq(events.eventType, "TaskFailed")),
        ),
      ).toBe(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("records every source owner, including a pathless worker, without waiting", async () => {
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
          worktreePath: "",
          branchName: "unc/frozen-source/worker",
          wireName: "worker",
          instanceIndex: 2,
        })
        .returning();
      if (!second) throw new Error("second retirement owner is missing");
      expect(await retireSource(f)).toMatchObject({ completed: 1 });
      expect(await removals(f)).toMatchObject(
        [f.sourceAgentId, second.id].map((agentId) => ({
          agentId,
          runtimeId: f.replacement.runtimeId,
          scope: "checkout",
          attemptedAt: null,
        })),
      );
      expect(
        (await sourceEffects(f)).filter((effect) => cleanupKinds.has(effect.effectKind)),
      ).toEqual([]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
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
        expect(
          (await sourceEffects(f)).filter((effect) => cleanupKinds.has(effect.effectKind)),
        ).toEqual([]);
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
      expect(await removals(f)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("records a fresh removal when retiring a source that completed and reopened", async () => {
    const f = await seedRetirement({ live: false });
    try {
      const taskId = f.replacement.sourceTaskId;
      await claimTaskCloseTransition(f.db, taskId, {
        status: "completed",
        cause: "user",
        commandId: "source-success",
        ingress: "browser",
        eagerDevNotification: false,
      });
      const [removed] = await removals(f);
      if (!removed) throw new Error("Missing removal from the successful close");
      await settleAgentDataRemoval(f.db, removed, { done: true });
      expect(await removals(f)).toEqual([]);
      const [closed] = await f.db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
      if (!closed) throw new Error("Missing source state");
      expect(
        await f.db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId,
            dedupeKey: "source-reopen",
            previousLifecycleEventId: closed.lastLifecycleEventId,
            source: "user",
            payload: { type: "TaskReopened", previousCycle: closed.cycle, cycle: closed.cycle + 1 },
          }),
        ),
      ).toMatchObject({ applied: true });
      await f.db
        .update(agents)
        .set({
          turnIncarnationId: crypto.randomUUID(),
          worktreePath: "/new-checkout",
        })
        .where(eq(agents.id, f.sourceAgentId));

      expect(await retireSource(f)).toMatchObject({ completed: 1 });
      expect(
        await f.db.select().from(taskStates).where(eq(taskStates.taskId, taskId)),
      ).toMatchObject([{ cycle: closed.cycle + 1, phase: "closed", outcome: "error" }]);
      expect(
        (await f.db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.errorArchivedAt,
      ).toBeInstanceOf(Date);
      const [next] = await removals(f);
      expect(next).toMatchObject({
        agentId: f.sourceAgentId,
        runtimeId: f.replacement.runtimeId,
        scope: "checkout",
        attemptedAt: null,
      });
      expect(next?.id).not.toBe(removed.id);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("records over-budget retirement owners in the closing sweep", async () => {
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
      const workers = await f.db.insert(agents).values(owners).returning({ id: agents.id });
      expect(await retireSource(f)).toMatchObject({ completed: 1 });
      expect(await removals(f)).toMatchObject(
        [f.sourceAgentId, ...workers.map(({ id }) => id)].map((agentId) => ({
          agentId,
          runtimeId: f.replacement.runtimeId,
          scope: "checkout",
          attemptedAt: null,
        })),
      );
      expect(
        (await sourceEffects(f)).filter((effect) => cleanupKinds.has(effect.effectKind)),
      ).toEqual([]);
      expect(
        await f.db.$count(
          taskEffects,
          and(
            eq(taskEffects.taskId, f.replacement.sourceTaskId),
            eq(taskEffects.effectKind, "db_repair"),
            sql`${taskEffects.payload}->>'repairKey' = ${terminalTeardownBackfillKey(f.replacement.sourceTaskId)}`,
          ),
        ),
      ).toBe(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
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
