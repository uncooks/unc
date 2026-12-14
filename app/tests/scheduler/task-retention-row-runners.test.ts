import { analyzeTaskMemoryHeads, publishTaskMemoryHeads } from "@/server/engine/memory/stage-apply";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  tasks,
  memoryKinds,
  memoryStages,
  taskRetentionClaims,
  pendingAgentInputs,
  projects,
  events,
  agents,
  providerEventReceipts,
  forgeSelfOperations,
  taskEffects,
  taskStates,
  resultItems,
  resultAttemptPublications,
  analyticsArchivedTasks,
} from "@/server/db/schema";
import { runTaskDataRetention } from "@/server/engine/retention/task-data-retention";
import { runConversationRetention } from "@/server/engine/retention/conversation-retention";
import {
  taskDataRetentionColumns,
  conversationRetentionColumns,
} from "@/server/scheduler/due-work-jobs";
import { RetentionLeaseExpiredError } from "@/server/scheduler/retention-lease";
import { claimDueRows, completeDueRow, dueWorkOutcome } from "@/server/scheduler/due-work";
import { armTaskDataRetention } from "@/server/scheduler/due-work-producers";
import * as cleanup from "@/server/engine/worktree-cleanup";
import { terminallyRemovePendingInput } from "@/server/engine/pending-input-outbox";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import {
  armForTest,
  claimRetention,
  failRetentionProducerCommit,
} from "../helpers/retention-due-work";
import {
  seedArchivedRetentionTask,
  seedParkedRetentionTask,
  loadRetentionTask,
  loadRetentionState,
  RETENTION_NOW as now,
  shifted,
  DAY_MS,
} from "../helpers/task-retention-due-work";
import { seedAcceptedResult } from "../helpers/result-fixtures";
import { must } from "../helpers/assert";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => {
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});

describe("task-owned retention row runners", () => {
  it("arms exact direct memory publication in a retained conversation's success transaction", async () => {
    const s = await seedParkedRetentionTask(db);
    const kindId = ulid(),
      stageId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
    await db.insert(memoryStages).values({
      id: stageId,
      projectId: s.projectId,
      ownerTaskId: s.taskId,
      cycle: 1,
      seq: 1,
      op: "create",
      baseKind: "none",
      description: "Conversation knowledge",
      content: "Durable conversation knowledge",
      kindId,
    });
    await armForTest(db, conversationRetentionColumns, s.taskId);
    const claim = await claimRetention(db, conversationRetentionColumns, s.taskId);
    await runConversationRetention(db, claim, now);
    expect(await loadRetentionState(db, s.taskId)).toMatchObject({
      phase: "closed",
      outcome: "success",
    });
    expect(
      (await db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0]?.status,
    ).toBe("pending");
    const effects = await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, s.taskId),
          eq(taskEffects.effectKind, "memory_stage_publish_direct"),
        ),
      );
    expect(effects).toHaveLength(1);
    expect(effects[0]?.payload).toMatchObject({ closureStamp: { kind: "success" } });
    await runConversationRetention(db, claim, now);
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "memory_stage_publish_direct"),
          ),
        ),
    ).toHaveLength(1);
  });

  it("re-arms a parked task after its last conflicted head settles, then deletes its settled history", async () => {
    const s = await seedArchivedRetentionTask(db);
    const kindId = ulid(),
      stageId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
    await db.insert(memoryStages).values({
      id: stageId,
      projectId: s.projectId,
      ownerTaskId: s.taskId,
      cycle: 1,
      seq: 908,
      op: "create",
      baseKind: "none",
      description: "Parked knowledge",
      content: "proposal",
      kindId,
      status: "conflict",
    });
    await armForTest(db, taskDataRetentionColumns, s.taskId);
    const row = await claimRetention(db, taskDataRetentionColumns, s.taskId);
    expect(await runTaskDataRetention(db, row, now)).toBeNull();
    await completeDueRow(db, {
      ...taskDataRetentionColumns,
      id: row.id,
      token: must(row.taskDataRetentionClaimToken, "claim"),
      nextDueAt: null,
      now,
    });
    expect((await loadRetentionTask(db, s.taskId)).taskDataRetentionDueAt).toBeNull();
    await db
      .update(memoryStages)
      .set({ status: "pending", conflict: null })
      .where(eq(memoryStages.id, stageId));
    const lease = { renew: () => Promise.resolve() };
    const analysis = await analyzeTaskMemoryHeads(db, {
      ownerTaskId: s.taskId,
      destination: "shared",
      lease,
      mode: "direct",
    });
    await publishTaskMemoryHeads(db, {
      ownerTaskId: s.taskId,
      destination: "shared",
      ...analysis,
      lease,
      assertOwner: () => Promise.resolve(),
    });
    expect((await loadRetentionTask(db, s.taskId)).taskDataRetentionDueAt).toBeInstanceOf(Date);
    expect(
      (await db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0]?.status,
    ).toBe("applied");
    await runTaskDataRetention(
      db,
      await claimRetention(db, taskDataRetentionColumns, s.taskId),
      now,
    );
    expect(await db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual([]);
    expect(await db.select().from(memoryStages).where(eq(memoryStages.id, stageId))).toEqual([]);
  });

  it.each(["task-data", "conversation"] as const)(
    "%s keeps its owner before the exact age boundary and acts at it",
    async (family) => {
      const s =
        family === "task-data"
          ? await seedArchivedRetentionTask(db)
          : await seedParkedRetentionTask(db);
      const columns =
        family === "task-data" ? taskDataRetentionColumns : conversationRetentionColumns;
      const execute = family === "task-data" ? runTaskDataRetention : runConversationRetention;
      await armForTest(db, columns, s.taskId, shifted(-1));
      const row = await claimRetention(db, columns, s.taskId, shifted(-1));
      const before = await loadRetentionState(db, s.taskId);
      expect(await execute(db, row, shifted(-1))).toEqual(now);
      expect(await loadRetentionState(db, s.taskId)).toEqual(before);
      expect(await db.select().from(analyticsArchivedTasks)).toEqual([]);
      expect(await execute(db, row, now)).toBeNull();
      if (family === "task-data") {
        expect(await db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual([]);
        // The same transaction archived the deleted task for analytics.
        expect(await db.select().from(analyticsArchivedTasks)).toEqual([
          expect.objectContaining({ taskId: s.taskId, projectId: s.projectId }),
        ]);
      } else {
        expect(await loadRetentionState(db, s.taskId)).toMatchObject({
          phase: "closed",
          outcome: "success",
        });
        expect(
          await db.select().from(events).where(eq(events.eventType, "TaskCompleted")),
        ).toHaveLength(1);
      }
    },
  );

  it.each(["task-data", "conversation"] as const)(
    "%s makes recovered claim A inert and lets B act",
    async (family) => {
      const s =
        family === "task-data"
          ? await seedArchivedRetentionTask(db)
          : await seedParkedRetentionTask(db);
      const columns =
        family === "task-data" ? taskDataRetentionColumns : conversationRetentionColumns;
      const execute = family === "task-data" ? runTaskDataRetention : runConversationRetention;
      await armForTest(db, columns, s.taskId);
      const a = await claimRetention(db, columns, s.taskId);
      expect(await claimDueRows(db, { ...columns, limit: 1, now: shifted(61_000) })).toEqual([]);
      const recoveredAt = shifted(62_000);
      const b = await claimRetention(db, columns, s.taskId, recoveredAt);
      const before = await loadRetentionTask(db, s.taskId),
        state = await loadRetentionState(db, s.taskId);
      expect(await execute(db, a, recoveredAt)).toBeNull();
      expect(await loadRetentionTask(db, s.taskId)).toEqual(before);
      expect(await loadRetentionState(db, s.taskId)).toEqual(state);
      expect(await execute(db, b, recoveredAt)).toBeNull();
      if (family === "task-data")
        expect(await db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual([]);
      else
        expect(await loadRetentionState(db, s.taskId)).toMatchObject({
          phase: "closed",
          outcome: "success",
        });
    },
  );

  it.each(["task-data", "conversation"] as const)(
    "%s leaves its business owner untouched when its matching lease has expired",
    async (family) => {
      const s =
        family === "task-data"
          ? await seedArchivedRetentionTask(db)
          : await seedParkedRetentionTask(db);
      const columns =
        family === "task-data" ? taskDataRetentionColumns : conversationRetentionColumns;
      const execute = family === "task-data" ? runTaskDataRetention : runConversationRetention;
      await armForTest(db, columns, s.taskId);
      const row = await claimRetention(db, columns, s.taskId);
      const before = await loadRetentionTask(db, s.taskId),
        state = await loadRetentionState(db, s.taskId);
      await expect(execute(db, row, shifted(60_000))).rejects.toThrow(RetentionLeaseExpiredError);
      expect(await loadRetentionTask(db, s.taskId)).toEqual(before);
      expect(await loadRetentionState(db, s.taskId)).toEqual(state);
      expect(await db.select().from(taskRetentionClaims)).toEqual([]);
    },
  );
  it("replaces a stranded task_retention_claim with B before cleanup and removes its owned claim", async () => {
    const s = await seedArchivedRetentionTask(db);
    await db.insert(taskRetentionClaims).values({ taskId: s.taskId, token: "stranded-A" });
    await armForTest(db, taskDataRetentionColumns, s.taskId);
    const b = await claimRetention(db, taskDataRetentionColumns, s.taskId);
    const original = cleanup.cleanupTaskWorktrees;
    let checked = false;
    vi.spyOn(cleanup, "cleanupTaskWorktrees").mockImplementation(async (...args) => {
      expect((await db.select().from(taskRetentionClaims))[0]?.token).toBe(
        b.taskDataRetentionClaimToken,
      );
      checked = true;
      return original(...args);
    });
    expect(await runTaskDataRetention(db, b, now)).toBeNull();
    expect(checked).toBe(true);
    expect(await db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual([]);
    expect(await db.select().from(taskRetentionClaims)).toEqual([]);
  });

  it("parks a pinned task at NULL until the real pending-input writer removes its pin and re-arms it", async () => {
    const child = await seedArchivedRetentionTask(db);
    const host = await scaffoldTask(db, {
      accountId: child.accountId,
      userId: child.userId,
      withWorker: false,
      taskNumber: 2,
    });
    const id = ulid();
    await db.insert(pendingAgentInputs).values({
      id,
      taskId: host.taskId,
      targetAgentId: host.coordinator.id,
      sourceChildTaskId: child.taskId,
      kind: "goal_child_notice",
      payload: "pin",
      refId: id,
    });
    await armForTest(db, taskDataRetentionColumns, child.taskId);
    const row = await claimRetention(db, taskDataRetentionColumns, child.taskId);
    expect(await runTaskDataRetention(db, row, now)).toBeNull();
    await completeDueRow(db, {
      ...taskDataRetentionColumns,
      id: row.id,
      token: must(row.taskDataRetentionClaimToken, "claim"),
      nextDueAt: null,
      now,
    });
    expect((await loadRetentionTask(db, child.taskId)).taskDataRetentionDueAt).toBeNull();
    await terminallyRemovePendingInput(db, {
      identity: { id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
      reason: "task_terminal",
    });
    expect((await loadRetentionTask(db, child.taskId)).taskDataRetentionDueAt).toBeInstanceOf(Date);
    expect(
      await runTaskDataRetention(
        db,
        await claimRetention(db, taskDataRetentionColumns, child.taskId),
        now,
      ),
    ).toBeNull();
    expect(await db.select().from(tasks).where(eq(tasks.id, child.taskId))).toEqual([]);
  });

  it.each(["disabled", "unarchived-failure", "active"] as const)(
    "task-data ignores %s owner",
    async (kind) => {
      const s =
        kind === "active"
          ? await scaffoldTask(db, { withWorker: false, taskStatus: "running" })
          : await seedArchivedRetentionTask(
              db,
              kind === "unarchived-failure" ? "failed" : "completed",
            );
      if (kind === "disabled")
        await db
          .update(projects)
          .set({ taskDataRetentionDays: null })
          .where(eq(projects.id, s.projectId));
      await armForTest(db, taskDataRetentionColumns, s.taskId);
      const row = await claimRetention(db, taskDataRetentionColumns, s.taskId),
        before = await loadRetentionState(db, s.taskId);
      expect(await runTaskDataRetention(db, row, now)).toBeNull();
      expect(await loadRetentionState(db, s.taskId)).toEqual(before);
      expect(await loadRetentionTask(db, s.taskId)).toBeDefined();
    },
  );
  it("archived deletion arms a surviving source child in the same transaction as the input FK cascade", async () => {
    const host = await seedArchivedRetentionTask(db);
    const child = await scaffoldTask(db, {
      accountId: host.accountId,
      userId: host.userId,
      withWorker: false,
      taskStatus: "completed",
      taskNumber: 2,
    });
    await db.update(tasks).set({ taskDataRetentionDueAt: null }).where(eq(tasks.id, child.taskId));
    const id = ulid();
    await db.insert(pendingAgentInputs).values({
      id,
      taskId: host.taskId,
      targetAgentId: host.coordinator.id,
      sourceChildTaskId: child.taskId,
      kind: "goal_child_notice",
      payload: "pin",
      refId: id,
    });
    await armForTest(db, taskDataRetentionColumns, host.taskId);
    const claim = await claimRetention(db, taskDataRetentionColumns, host.taskId);
    const broken = failRetentionProducerCommit(
      db,
      async (tx) =>
        (await tx.select().from(tasks).where(eq(tasks.id, child.taskId)))[0]
          ?.taskDataRetentionDueAt != null,
    );
    expect(await runTaskDataRetention(broken, claim, now)).toHaveProperty("retryable");
    expect(await loadRetentionTask(db, host.taskId)).toBeDefined();
    expect((await loadRetentionTask(db, child.taskId)).taskDataRetentionDueAt).toBeNull();
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, id)),
    ).toHaveLength(1);
    expect(await runTaskDataRetention(db, claim, now)).toBeNull();
    expect(await db.select().from(tasks).where(eq(tasks.id, host.taskId))).toEqual([]);
    expect(await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, id))).toEqual(
      [],
    );
    expect((await loadRetentionTask(db, child.taskId)).taskDataRetentionDueAt).toEqual(now);
  });

  it("an archived error measures its deadline from the later archive marker", async () => {
    const s = await seedArchivedRetentionTask(db, "failed");
    await db
      .update(tasks)
      .set({ errorArchivedAt: shifted(-7 * DAY_MS) })
      .where(eq(tasks.id, s.taskId));
    await armForTest(db, taskDataRetentionColumns, s.taskId);
    const claim = await claimRetention(db, taskDataRetentionColumns, s.taskId);
    expect(await runTaskDataRetention(db, claim, now)).toEqual(shifted(23 * DAY_MS));
    expect(await loadRetentionTask(db, s.taskId)).toBeDefined();
  });
});

async function seedReceipt(
  task: Awaited<ReturnType<typeof seedArchivedRetentionTask>>,
  values: Partial<typeof providerEventReceipts.$inferInsert> = {},
) {
  const state = await loadRetentionState(db, task.taskId);
  const id = ulid();
  await db.insert(providerEventReceipts).values({
    id,
    projectId: task.projectId,
    provider: "github",
    deliveryId: id,
    payloadHash: "a".repeat(64),
    eventKind: "pull_request_merged",
    subjectKind: "pull_request",
    providerSubjectId: "77",
    providerSubjectNumber: 77,
    taskId: task.taskId,
    eventPayload: {
      providerPullRequestId: "77",
      number: 77,
      headBranch: "task",
      terminalHeadSha: "a".repeat(40),
      occurredAt: now.toISOString(),
    },
    ingressLifecycleSubjectKind: "task",
    ingressLifecycleEventId: state.lastLifecycleEventId,
    resolution: "unmatched",
    resolvedAt: shifted(-1000),
    ...values,
  });
  return id;
}

describe("task retention provider receipts", () => {
  it("deletes settled unmatched receipts and the full task-owned lifecycle graph", async () => {
    const task = await seedArchivedRetentionTask(db);
    const receiptId = await seedReceipt(task);
    const other = await seedArchivedRetentionTask(db);
    const otherReceiptId = await seedReceipt(other);
    const effectId = ulid();
    await db.insert(taskEffects).values({
      id: effectId,
      taskId: task.taskId,
      originKey: "retention-test",
      originCycle: 1,
      effectKind: "db_repair",
      target: task.taskId,
      state: "succeeded",
      payload: { repairKey: "retention" },
    });
    expect(
      (
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, task.taskId), eq(events.lifecycleSubjectKind, "agent")))
      ).length,
    ).toBeGreaterThan(0);
    await armForTest(db, taskDataRetentionColumns, task.taskId);
    const claimed = await claimRetention(db, taskDataRetentionColumns, task.taskId);
    expect(await runTaskDataRetention(db, claimed, now)).toBeNull();
    expect(
      await db.select().from(providerEventReceipts).where(eq(providerEventReceipts.id, receiptId)),
    ).toEqual([]);
    expect(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).toEqual([]);
    expect(await db.select().from(taskStates).where(eq(taskStates.taskId, task.taskId))).toEqual(
      [],
    );
    expect(await db.select().from(agents).where(eq(agents.taskId, task.taskId))).toEqual([]);
    expect(await db.select().from(events).where(eq(events.taskId, task.taskId))).toEqual([]);
    expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, task.taskId))).toEqual(
      [],
    );
    expect(
      await db
        .select()
        .from(taskRetentionClaims)
        .where(eq(taskRetentionClaims.taskId, task.taskId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.id, otherReceiptId)),
    ).toHaveLength(1);
    expect(await db.select().from(tasks).where(eq(tasks.id, other.taskId))).toHaveLength(1);
  });

  it("keeps PR cleanup evidence until the live cleanup effect settles and deletes it with the task", async () => {
    const task = await seedArchivedRetentionTask(db);
    await db.insert(forgeSelfOperations).values({
      accountId: task.accountId,
      taskId: task.taskId,
      ownerKey: "retention-cleanup",
      kind: "pr_open",
      provider: "github",
      host: "github.com",
      repoId: "7",
      target: "b1",
    });
    const effectId = ulid();
    await db.insert(taskEffects).values({
      id: effectId,
      taskId: task.taskId,
      originKey: "retention-pr-cleanup",
      originCycle: 1,
      effectKind: "pr_close",
      target: "operation",
      state: "pending",
      payload: {},
    });
    await armForTest(db, taskDataRetentionColumns, task.taskId);
    const claimed = await claimRetention(db, taskDataRetentionColumns, task.taskId);
    expect(await runTaskDataRetention(db, claimed, now)).toHaveProperty("retryable");
    expect(
      await db
        .select()
        .from(forgeSelfOperations)
        .where(eq(forgeSelfOperations.taskId, task.taskId)),
    ).toHaveLength(1);
    await db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.id, effectId));
    expect(await runTaskDataRetention(db, claimed, now)).toBeNull();
    expect(
      await db
        .select()
        .from(forgeSelfOperations)
        .where(eq(forgeSelfOperations.taskId, task.taskId)),
    ).toEqual([]);
  });

  it.each([
    "unresolved",
    "pending-repair",
    "live-repair",
    "pending-reconciliation",
    "leased-reconciliation",
    "ambiguous-reconciliation",
  ] as const)("defers %s before invoking filesystem cleanup", async (kind) => {
    const task = await seedArchivedRetentionTask(db);
    const receiptId = await seedReceipt(
      task,
      kind === "unresolved"
        ? { resolution: "pending", resolvedAt: null }
        : kind === "pending-repair"
          ? { repairDueAt: shifted(1000) }
          : kind === "live-repair"
            ? { repairClaimToken: "live-repair", repairClaimUntil: shifted(60_000) }
            : {},
    );
    if (kind.endsWith("reconciliation")) {
      const state =
        kind === "pending-reconciliation"
          ? "pending"
          : kind === "leased-reconciliation"
            ? "leased"
            : "ambiguous";
      await db.insert(taskEffects).values({
        id: ulid(),
        taskId: task.taskId,
        originKey: "retention-test",
        originCycle: 1,
        effectKind: "provider_merge_reconcile",
        target: receiptId,
        state,
        ...(state === "leased"
          ? { leaseToken: "reconcile-lease", leaseExpiresAt: shifted(60_000) }
          : {}),
        payload: { mode: "receipt", receiptId },
      });
    }
    const cleanupSpy = vi.spyOn(cleanup, "cleanupTaskWorktrees");
    await armForTest(db, taskDataRetentionColumns, task.taskId);
    const claimed = await claimRetention(db, taskDataRetentionColumns, task.taskId);
    expect(await runTaskDataRetention(db, claimed, now)).toHaveProperty("retryable");
    expect(cleanupSpy).not.toHaveBeenCalled();
    expect(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).toHaveLength(1);
    expect(
      await db.select().from(providerEventReceipts).where(eq(providerEventReceipts.id, receiptId)),
    ).toHaveLength(1);
  });
  it("rechecks pending repair before a filesystem cleanup chunk", async () => {
    const task = await seedArchivedRetentionTask(db);
    const receiptId = await seedReceipt(task);
    let touchedFiles = false;
    vi.spyOn(cleanup, "cleanupTaskWorktrees").mockImplementation(
      async (_db, _taskId, _repoUrl, options) => {
        await db
          .update(providerEventReceipts)
          .set({ repairDueAt: shifted(1000) })
          .where(eq(providerEventReceipts.id, receiptId));
        await options?.beforeCleanup?.();
        touchedFiles = true;
      },
    );
    await armForTest(db, taskDataRetentionColumns, task.taskId);
    const claimed = await claimRetention(db, taskDataRetentionColumns, task.taskId);
    expect(await runTaskDataRetention(db, claimed, now)).toHaveProperty("retryable");
    expect(touchedFiles).toBe(false);
    expect(
      await db.select().from(providerEventReceipts).where(eq(providerEventReceipts.id, receiptId)),
    ).toHaveLength(1);
  });

  it.each(["expired-lease", "changed-cycle"] as const)(
    "preserves receipts when the final %s fence refuses deletion",
    async (fence) => {
      const task = await seedArchivedRetentionTask(db);
      const receiptId = await seedReceipt(task);
      vi.spyOn(cleanup, "cleanupTaskWorktrees").mockImplementation(
        async (_db, _taskId, _repoUrl, options) => {
          await options?.beforeCleanup?.();
          if (fence === "expired-lease")
            await db
              .update(tasks)
              .set({ taskDataRetentionClaimUntil: shifted(-1) })
              .where(eq(tasks.id, task.taskId));
          else
            await db.update(taskStates).set({ cycle: 2 }).where(eq(taskStates.taskId, task.taskId));
        },
      );
      await armForTest(db, taskDataRetentionColumns, task.taskId);
      const claimed = await claimRetention(db, taskDataRetentionColumns, task.taskId);
      if (fence === "expired-lease")
        await expect(runTaskDataRetention(db, claimed, now)).rejects.toThrow(
          RetentionLeaseExpiredError,
        );
      else await runTaskDataRetention(db, claimed, now);
      expect(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).toHaveLength(1);
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.id, receiptId)),
      ).toHaveLength(1);
      expect(await db.select().from(agents).where(eq(agents.taskId, task.taskId))).toHaveLength(1);
      expect(await db.select().from(taskRetentionClaims)).toEqual([]);
    },
  );

  it.each(["result-pin", "matched-receipt"] as const)(
    "deletes settled %s evidence with its task",
    async (pin) => {
      const task = await seedArchivedRetentionTask(db);
      const result = await seedAcceptedResult(db, task.taskId, "Retain Result evidence");
      let publicationId: string | null = null;
      if (pin === "matched-receipt") {
        const itemId = ulid();
        await db.insert(resultItems).values({
          id: itemId,
          projectId: task.projectId,
          attemptId: result.attemptId,
          position: 0,
          registeredType: "repository_snapshot",
          role: "primary",
          title: "Repository",
          displayMetadata: {},
          snapshotSourceTaskId: task.taskId,
          snapshotBranch: "task",
          snapshotHeadSha: "a".repeat(40),
        });
        publicationId = ulid();
        await db.insert(resultAttemptPublications).values({
          id: publicationId,
          projectId: task.projectId,
          taskId: task.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
          primaryItemId: itemId,
          provider: "github",
          providerPullRequestId: "77",
          providerPullRequestNumber: 77,
          providerPullRequestUrl: "https://github.com/o/r/pull/77",
          baseBranch: "main",
          headBranch: "task",
          submittedHeadSha: "a".repeat(40),
          publicationCommandId: "retention-publication",
        });
      }
      const receiptId = await seedReceipt(
        task,
        publicationId ? { resolution: "matched", resultPublicationId: publicationId } : {},
      );
      const cleanupSpy = vi.spyOn(cleanup, "cleanupTaskWorktrees");
      await armForTest(db, taskDataRetentionColumns, task.taskId);
      const claimed = await claimRetention(db, taskDataRetentionColumns, task.taskId);
      expect(await runTaskDataRetention(db, claimed, now)).toBeNull();
      expect(cleanupSpy).toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.id, receiptId)),
      ).toHaveLength(0);
    },
  );
  it("backs off repeated retention failures and parks exhaustion for a fresh daily recheck", async () => {
    const task = await seedArchivedRetentionTask(db);
    const cleanupSpy = vi
      .spyOn(cleanup, "cleanupTaskWorktrees")
      .mockRejectedValue(new Error("retention_failed"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await armForTest(db, taskDataRetentionColumns, task.taskId);
    for (const offset of [0, 1000]) {
      const at = shifted(offset);
      const claimed = await claimRetention(db, taskDataRetentionColumns, task.taskId, at);
      await completeDueRow(db, {
        ...taskDataRetentionColumns,
        id: task.taskId,
        token: claimed.taskDataRetentionClaimToken ?? "",
        now: at,
        outcome: dueWorkOutcome(await runTaskDataRetention(db, claimed, at)),
      });
      if (offset === 0) {
        await armTaskDataRetention(db, task.taskId, { now: shifted(1) });
        const owner = await loadRetentionTask(db, task.taskId);
        expect(owner).toMatchObject({
          taskDataRetentionRetryAttempts: 1,
          taskDataRetentionRetryFirstFailedAt: now,
          taskDataRetentionRetryNotBefore: shifted(1000),
          taskDataRetentionDueAt: shifted(1000),
        });
        expect(
          await claimDueRows(db, { ...taskDataRetentionColumns, limit: 1, now: shifted(999) }),
        ).toEqual([]);
      }
    }
    expect(await loadRetentionTask(db, task.taskId)).toMatchObject({
      taskDataRetentionRetryAttempts: 2,
      taskDataRetentionRetryFirstFailedAt: now,
      taskDataRetentionRetryNotBefore: shifted(3000),
    });
    expect(
      await claimDueRows(db, { ...taskDataRetentionColumns, limit: 1, now: shifted(DAY_MS) }),
    ).toEqual([]);
    const recheck = shifted(2 * DAY_MS);
    expect(await loadRetentionTask(db, task.taskId)).toMatchObject({
      taskDataRetentionRetryAttempts: 0,
      taskDataRetentionRetryFirstFailedAt: null,
      taskDataRetentionRetryGaveUpAt: null,
      taskDataRetentionRetryNotBefore: recheck,
      taskDataRetentionRetryLastError: "retry_exhausted_24h",
      taskDataRetentionDueAt: recheck,
      taskDataRetentionClaimToken: null,
    });
    // Producer demand during the park clamps to the recheck.
    await armTaskDataRetention(db, task.taskId, { now: shifted(DAY_MS + 1) });
    expect(await loadRetentionTask(db, task.taskId)).toMatchObject({
      taskDataRetentionDueAt: recheck,
    });
    expect(
      await claimDueRows(db, {
        ...taskDataRetentionColumns,
        limit: 1,
        now: shifted(2 * DAY_MS - 1),
      }),
    ).toEqual([]);
    cleanupSpy.mockReset();
    const reclaimed = await claimRetention(db, taskDataRetentionColumns, task.taskId, recheck);
    await completeDueRow(db, {
      ...taskDataRetentionColumns,
      id: task.taskId,
      token: reclaimed.taskDataRetentionClaimToken ?? "",
      now: recheck,
      outcome: dueWorkOutcome(await runTaskDataRetention(db, reclaimed, recheck)),
    });
    expect(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).toEqual([]);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(
      warning.mock.calls.filter(
        ([, detail]) =>
          (detail as { reason?: string } | undefined)?.reason === "retry_exhausted_24h",
      ),
    ).toHaveLength(1);
  });
});
