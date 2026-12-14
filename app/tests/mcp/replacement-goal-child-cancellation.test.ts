import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectRetryClock } from "../helpers/effect-retry-clock";

import { formatTaskRef } from "@/lib/unc-ref";
import {
  agents,
  pendingAgentInputs,
  taskEffects,
  tasks,
  validationFindings,
} from "@/server/db/schema";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import { mcpCancelGoalChild, mcpCreateGoalChild } from "@/server/engine/goal-tools";
import { settleInitialAssignmentConsumptionWithWriter } from "@/server/engine/pending-input-outbox";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { runEffectSweep as runEffectStage } from "@/server/task-state/effects/dispatcher";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession } from "../helpers/fixtures";
import {
  seedReplacementGoalChildFixture,
  type ReplacementGoalChildFixture,
} from "../helpers/replacement-goal-child";

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});
vi.mock("@/server/engine/delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/delivery")>();
  const { eq } = await import("drizzle-orm");
  return {
    ...actual,
    deliverOrQueueToAgent: vi.fn<typeof actual.deliverOrQueueToAgent>(async (db, opts) => {
      const schema = await import("@/server/db/schema");
      const commands = await import("@/server/runtime/commands");
      const [agent] = await db
        .select()
        .from(schema.agents)
        .where(eq(schema.agents.id, opts.targetAgentId));
      if (!agent?.runtimeId || !agent.turnIncarnationId) {
        throw new Error("replacement delivery owner is incomplete");
      }
      await commands.sendRuntimeCommand(
        agent.runtimeId,
        commands.sendInputCommand(String(agent.id), opts.payload, null, {
          expectedExecutionGeneration: agent.executionGeneration,
          expectedSpawnIncarnationId: agent.turnIncarnationId,
        }),
      );
      return { outcome: "sent" };
    }),
  };
});

interface CancellationFixture extends ReplacementGoalChildFixture {
  session: ResolvedMcpSession;
  replacementRef: string;
}

interface StartedReplacement {
  coordinator: typeof agents.$inferSelect;
  assignment: typeof pendingAgentInputs.$inferSelect;
  notificationId: string;
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
});

afterEach(() => {
  resetRuntimeConnectionsForTests();
});

async function seedCancellationFixture(db: TestDb): Promise<CancellationFixture> {
  const fixture = await seedReplacementGoalChildFixture(db);
  const [replacement] = await db
    .select({ number: tasks.number })
    .from(tasks)
    .where(eq(tasks.id, fixture.replacementTaskId));
  if (!replacement) throw new Error("replacement cancellation fixture is incomplete");
  return {
    ...fixture,
    session: buildMcpSession(fixture.scaffold, "coordinator", {
      taskKind: "goal",
      isGoalie: true,
      scopeTaskId: fixture.scaffold.taskId,
    }),
    replacementRef: formatTaskRef(fixture.scaffold.projectSlug, replacement.number),
  };
}

async function cancelReplacement(db: TestDb, fixture: CancellationFixture): Promise<void> {
  await mcpCancelGoalChild(
    db,
    fixture.session,
    { task_id: fixture.replacementRef },
    { commandId: `cancel-replacement:${crypto.randomUUID()}` },
  );
}

async function startReplacement(
  db: TestDb,
  fixture: CancellationFixture,
  taskId = fixture.replacementTaskId,
): Promise<StartedReplacement> {
  const [coordinator] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")));
  const [assignment] = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, taskId));
  if (!coordinator || !assignment || assignment.notificationId === null) {
    throw new Error("started replacement fixture is incomplete");
  }
  await db
    .update(agents)
    .set({ state: "errored", pid: null, retryNotBefore: null })
    .where(eq(agents.id, coordinator.id));
  return { coordinator, assignment, notificationId: assignment.notificationId };
}

async function consumeReplacement(
  db: TestDb,
  taskId: string,
  started: StartedReplacement,
): Promise<void> {
  expect(
    await db.transaction((tx) =>
      settleInitialAssignmentConsumptionWithWriter(tx, started.notificationId, {
        taskId,
        agentId: started.coordinator.id,
        executionGeneration: started.coordinator.executionGeneration,
      }),
    ),
  ).toBe(true);
  const [task] = await db
    .select({ handedOffAt: tasks.initialAssignmentHandedOffAt })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  expect(task?.handedOffAt).toBeInstanceOf(Date);
}

async function expectReleased(
  db: TestDb,
  fixture: CancellationFixture,
  taskId = fixture.replacementTaskId,
): Promise<void> {
  const [replacement] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  expect(replacement?.replacementSourceAttemptId).toBeNull();
  expect(replacement?.errorArchivedAt).toBeInstanceOf(Date);
  expect(await resolveTaskState(db, taskId)).toMatchObject({
    phase: "closed",
    outcome: "abandoned",
  });
  expect(
    await db
      .select({ id: validationFindings.id })
      .from(validationFindings)
      .where(eq(validationFindings.carriedToTaskId, taskId)),
  ).toEqual([]);
}

async function expectPreserved(db: TestDb, fixture: CancellationFixture): Promise<void> {
  const [replacement] = await db
    .select({
      replacementSourceAttemptId: tasks.replacementSourceAttemptId,
      errorArchivedAt: tasks.errorArchivedAt,
    })
    .from(tasks)
    .where(eq(tasks.id, fixture.replacementTaskId));
  expect(replacement).toEqual({
    replacementSourceAttemptId: fixture.result.attempt_id,
    errorArchivedAt: null,
  });
  expect(
    await db
      .select({ id: validationFindings.id })
      .from(validationFindings)
      .where(eq(validationFindings.carriedToTaskId, fixture.replacementTaskId)),
  ).toHaveLength(3);
}

async function createFollowingReplacement(
  db: TestDb,
  fixture: CancellationFixture,
): Promise<{ taskDbId: string; task_id: string }> {
  return deferredPostCommitWork.run([], async () => {
    const created = await mcpCreateGoalChild(
      db,
      fixture.session,
      {
        user_managed: false,
        title: "Replacement after cancellation",
        assignment: "Continue the frozen repair after cancellation.",
        workflow: "W",
        from_result: fixture.result.attempt_ref,
      },
      undefined,
      { commandId: `replacement-after-cancellation:${crypto.randomUUID()}` },
    );
    // The held store keeps the post-commit start, so the test starts the child itself.
    await startRoutedTask(db, created.taskDbId);
    return created;
  });
}

async function retireSource(
  db: TestDb,
  fixture: CancellationFixture,
  replacementTaskId: string,
): Promise<void> {
  const [retire] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, replacementTaskId),
        eq(taskEffects.effectKind, "goal_child_replacement_retire"),
      ),
    );
  if (!retire) throw new Error("replacement retirement effect is missing");
  await runEffectSweep(db, { effectIds: [retire.id], limit: 1 });
  const cleanup = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, fixture.sourceTaskId),
        eq(taskEffects.effectKind, "worktree_cleanup"),
      ),
    );
  await db
    .update(taskEffects)
    .set({ availableAt: new Date(0) })
    .where(eq(taskEffects.taskId, fixture.sourceTaskId));
  if (cleanup.length > 0) {
    await runEffectSweep(db, {
      effectIds: cleanup.map((effect) => effect.id),
      limit: cleanup.length,
    });
  }
  await db
    .update(taskEffects)
    .set({ availableAt: new Date(0) })
    .where(eq(taskEffects.id, retire.id));
  await runEffectSweep(db, { effectIds: [retire.id], limit: 1 });
}

describe("replacement goal-child cancellation", () => {
  it("releases an immediately started replacement before assignment delivery", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedCancellationFixture(db);
      const assignments = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, fixture.replacementTaskId));
      expect(assignments).toHaveLength(1);
      expect(assignments[0]?.kind).toBe("task_assignment");
      expect(assignments[0]?.targetAgentId).not.toBeNull();

      await cancelReplacement(db, fixture);

      await expectReleased(db, fixture);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admits a new replacement from the released capped attempt and re-carries findings", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedCancellationFixture(db);
      await cancelReplacement(db, fixture);
      await expectReleased(db, fixture);

      const following = await createFollowingReplacement(db, fixture);
      expect(typeof following.taskDbId).toBe("string");
      expect(following.taskDbId).not.toBe(fixture.replacementTaskId);
      expect(await db.select().from(tasks).where(eq(tasks.id, following.taskDbId))).toEqual([
        expect.objectContaining({ replacementSourceAttemptId: fixture.result.attempt_id }),
      ]);
      expect(
        await db
          .select({ id: validationFindings.id })
          .from(validationFindings)
          .where(eq(validationFindings.carriedToTaskId, following.taskDbId)),
      ).toHaveLength(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("releases a dispatched replacement whose delivered first block is unconsumed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedCancellationFixture(db);
      const started = await startReplacement(db, fixture);
      expect(started.assignment).toBeDefined();

      await cancelReplacement(db, fixture);

      await expectReleased(db, fixture);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, started.notificationId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps replacement provenance and carry marks after first-block consumption", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedCancellationFixture(db);
      const started = await startReplacement(db, fixture);
      await consumeReplacement(db, fixture.replacementTaskId, started);
      await retireSource(db, fixture, fixture.replacementTaskId);
      const [source] = await db
        .select({ errorArchivedAt: tasks.errorArchivedAt })
        .from(tasks)
        .where(eq(tasks.id, fixture.sourceTaskId));
      expect(source?.errorArchivedAt).toBeInstanceOf(Date);

      await cancelReplacement(db, fixture);

      await expectPreserved(db, fixture);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retires the capped source after a following replacement consumes its block", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedCancellationFixture(db);
      await cancelReplacement(db, fixture);
      const following = await createFollowingReplacement(db, fixture);
      const started = await startReplacement(db, fixture, following.taskDbId);
      await consumeReplacement(db, following.taskDbId, started);

      await retireSource(db, fixture, following.taskDbId);

      const [source] = await db.select().from(tasks).where(eq(tasks.id, fixture.sourceTaskId));
      expect(source?.errorArchivedAt).toBeInstanceOf(Date);
      expect(await resolveTaskState(db, fixture.sourceTaskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
      const [retire] = await db
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, following.taskDbId),
            eq(taskEffects.effectKind, "goal_child_replacement_retire"),
          ),
        );
      expect(retire?.state).toBe("succeeded");
    } finally {
      await destroyTestDatabase(pglite);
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
