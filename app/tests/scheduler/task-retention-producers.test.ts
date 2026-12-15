import { formatTaskRef } from "@/lib/unc-ref";
import {
  agents,
  events,
  integrationActionReceipts,
  pendingAgentInputs,
  projects,
  taskDocumentAttachments,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { archiveFailedTaskClosure } from "@/server/engine/archive-failure";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { wakeConversationalTaskInTransaction } from "@/server/engine/dormancy-wake";
import { acquireGoalChildEntry } from "@/server/engine/goal-child-entry";
import { handleGoalChildReplacementRetire } from "@/server/engine/goal-child-replacement-retirement";
import { mcpCancelGoalChild, mcpCreateGoalChild } from "@/server/engine/goal-tools";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import { terminallyRemovePendingInput } from "@/server/engine/pending-input-outbox";
import { projectRepoSelection } from "@/server/engine/repo";
import { runConversationRetention } from "@/server/engine/retention/conversation-retention";
import { runTaskDataRetention } from "@/server/engine/retention/task-data-retention";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { repointProjectRepository } from "@/server/git/webhook-setup";
import { rebuildTaskLifecycleProjection } from "@/server/lifecycle/projector";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  conversationRetentionColumns,
  taskDataRetentionColumns,
} from "@/server/scheduler/due-work-jobs";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { claimEffects } from "@/server/task-state/effects/claim";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { projectRouter } from "@/server/trpc/routers/project";
import { eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  buildMcpSession,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  connectReplacementRuntime,
  seedReplacementGoalChildFixture,
} from "../helpers/replacement-goal-child";
import {
  claimRetention,
  expectRetentionRollback,
  failRetentionProducerCommit,
  retentionContext,
} from "../helpers/retention-due-work";
import { seedSlackIntegration } from "../helpers/slack";
import {
  DAY_MS,
  loadRetentionState,
  loadRetentionTask,
  RETENTION_NOW as now,
  prepareRetentionPark,
  seedArchivedRetentionTask,
  seedParkedRetentionTask,
  shifted,
} from "../helpers/task-retention-due-work";

vi.mock("@/server/git/validate-project-credentials", async (original) => ({
  ...(await original<typeof import("@/server/git/validate-project-credentials")>()),
  validateProjectGitCredentials: vi.fn(() => Promise.resolve({ login: null, email: null })),
}));
vi.mock("@/server/engine/agent-execution-repo", async (original) => ({
  ...(await original<typeof import("@/server/engine/agent-execution-repo")>()),
  invalidateAgentExecutionTargets: vi.fn(() => Promise.resolve()),
}));
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => {
  vi.restoreAllMocks();
  resetRuntimeConnectionsForTests();
  await destroyTestDatabase(pglite);
});
const failTaskDemand = (id: string) =>
  failRetentionProducerCommit(
    db,
    async (tx) =>
      (await tx.select().from(tasks).where(eq(tasks.id, id)))[0]?.taskDataRetentionDueAt != null,
  );
async function pinChild(child: ScaffoldResult, dormant = false) {
  const host = await scaffoldTask(db, {
    accountId: child.accountId,
    userId: child.userId,
    withWorker: false,
    taskNumber: 2,
    taskStatus: "running",
  });
  if (dormant)
    expect((await applyDormancyPark(db, await prepareRetentionPark(db, host))).parked).toBe(true);
  const id = ulid();
  await db.insert(pendingAgentInputs).values({
    id,
    taskId: host.taskId,
    targetAgentId: host.coordinator.id,
    sourceChildTaskId: child.taskId,
    kind: "goal_child_notice",
    payload: "child",
    refId: id,
  });
  return { host, id };
}
async function documentPin(host: ScaffoldResult, source = host) {
  const actor = { projectId: source.projectId, userId: source.userId };
  const doc = await createDocumentAsHuman(db, actor, {
    placement: "library",
    title: "Pin",
    kind: "general",
    body: "pinned",
    rationale: "Retention test",
  });
  const attached = await grantDocumentAttachmentAsHuman(db, actor, {
    documentId: doc.id,
    taskId: host.taskId,
    revisionId: doc.revision.id,
    role: "reference",
    agentAccess: "read",
  });
  return { actor, doc, attachment: attached.attachment };
}

describe("task retention demand from real writers", () => {
  it("terminal projection commits closure with demand and rolls back its event and state together", async () => {
    const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
    await db.update(tasks).set({ taskDataRetentionDueAt: null }).where(eq(tasks.id, s.taskId));
    const state = await loadRetentionState(db, s.taskId),
      before = await db.select().from(events);
    const close = (writer: TestDb) =>
      claimTaskCloseTransition(writer, s.taskId, {
        status: "completed",
        cause: "user",
        commandId: ulid(),
        ingress: "browser",
        eagerDevNotification: false,
      });
    await expect(close(failTaskDemand(s.taskId))).rejects.toThrow("retention producer rollback");
    expect(await loadRetentionState(db, s.taskId)).toEqual(state);
    expect(await db.select().from(events)).toEqual(before);
    expect((await loadRetentionTask(db, s.taskId)).taskDataRetentionDueAt).toBeNull();
    await close(db);
    expect(await loadRetentionState(db, s.taskId)).toMatchObject({
      phase: "closed",
      outcome: "success",
    });
    expect((await loadRetentionTask(db, s.taskId)).taskDataRetentionDueAt).toBeInstanceOf(Date);
  });

  it.each(["task-data", "conversation"] as const)(
    "%s rebuild re-arms its lifecycle projection in the replay transaction",
    async (family) => {
      const s =
        family === "task-data"
          ? await seedArchivedRetentionTask(db)
          : await seedParkedRetentionTask(db);
      const before = await loadRetentionState(db, s.taskId);
      const due = async () =>
        family === "task-data"
          ? (await loadRetentionTask(db, s.taskId)).taskDataRetentionDueAt
          : (await loadRetentionTask(db, s.taskId)).conversationRetentionDueAt;
      await expectRetentionRollback(db, (tx) => rebuildTaskLifecycleProjection(tx, s.taskId));
      expect(await due()).toBeNull();
      expect(await loadRetentionState(db, s.taskId)).toEqual(before);
      await db.transaction((tx) => rebuildTaskLifecycleProjection(tx, s.taskId));
      expect(await due()).toBeInstanceOf(Date);
      expect((await loadRetentionState(db, s.taskId)).phase).toBe(
        family === "task-data" ? "closed" : "assess",
      );
    },
  );

  it("archive-failure stamps the archive marker and demand atomically", async () => {
    const s = await seedArchivedRetentionTask(db, "failed");
    const archive = (writer: TestDb) =>
      archiveFailedTaskClosure(writer, {
        taskId: s.taskId,
        projectId: s.projectId,
        repoUrl: null,
        commandId: ulid(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
      });
    await expect(archive(failTaskDemand(s.taskId))).rejects.toThrow("retention producer rollback");
    expect(await loadRetentionTask(db, s.taskId)).toMatchObject({
      errorArchivedAt: null,
      taskDataRetentionDueAt: null,
    });
    expect(await archive(db)).toEqual({ outcome: "archived" });
    expect((await loadRetentionTask(db, s.taskId)).errorArchivedAt).toBeInstanceOf(Date);
    expect((await loadRetentionTask(db, s.taskId)).taskDataRetentionDueAt).toBeInstanceOf(Date);
  });

  it.each(["outbox", "dormancy-wake", "dormant-wake"] as const)(
    "%s source-child pin removal commits demand or rolls both back",
    async (path) => {
      const child = await seedArchivedRetentionTask(db),
        { host, id } = await pinChild(child, path === "dormant-wake");
      const produce = async (tx: Parameters<Parameters<TestDb["transaction"]>[0]>[0]) => {
        if (path === "outbox")
          await terminallyRemovePendingInput(tx, {
            identity: { id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
            reason: "task_terminal",
          });
        else
          await wakeConversationalTaskInTransaction(tx, host.taskId, now, { pendingInputId: id });
      };
      await expectRetentionRollback(db, produce);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, id)),
      ).toHaveLength(1);
      expect((await loadRetentionTask(db, child.taskId)).taskDataRetentionDueAt).toBeNull();
      await db.transaction(produce);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, id)),
      ).toEqual([]);
      expect((await loadRetentionTask(db, child.taskId)).taskDataRetentionDueAt).toBeInstanceOf(
        Date,
      );
    },
  );

  it("document revoke commits the lost pin and re-arm in its transaction", async () => {
    const s = await seedArchivedRetentionTask(db),
      pin = await documentPin(s);
    const revoke = (writer: TestDb) =>
      revokeDocumentAttachmentAsHuman(writer, pin.actor, {
        documentId: pin.doc.id,
        taskId: s.taskId,
      });
    await expect(revoke(failTaskDemand(s.taskId))).rejects.toThrow("retention producer rollback");
    expect((await db.select().from(taskDocumentAttachments))[0]?.revokedAt).toBeNull();
    expect((await loadRetentionTask(db, s.taskId)).taskDataRetentionDueAt).toBeNull();
    await revoke(db);
    expect((await db.select().from(taskDocumentAttachments))[0]?.revokedAt).toBeInstanceOf(Date);
    expect((await loadRetentionTask(db, s.taskId)).taskDataRetentionDueAt).toBeInstanceOf(Date);
  });

  it("park commits dormant projection, dormant-episode anchor and demand or rolls all back", async () => {
    const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
    const input = await prepareRetentionPark(db, s, now);
    const before = await loadRetentionState(db, s.taskId);
    const broken = failRetentionProducerCommit(
      db,
      async (tx) =>
        (await tx.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]
          ?.conversationRetentionDueAt != null,
    );
    await expect(applyDormancyPark(broken, input)).rejects.toThrow("retention producer rollback");
    expect(await loadRetentionTask(db, s.taskId)).toMatchObject({
      dormantReleasedAt: null,
      conversationRetentionDueAt: null,
      dormancyStartedAt: input.anchor,
    });
    expect(await loadRetentionState(db, s.taskId)).toEqual(before);
    expect((await applyDormancyPark(db, input)).parked).toBe(true);
    expect(await loadRetentionTask(db, s.taskId)).toMatchObject({
      dormantReleasedAt: now,
      dormancyStartedAt: null,
    });
    expect((await loadRetentionTask(db, s.taskId)).conversationRetentionDueAt).toBeInstanceOf(Date);
    expect(await loadRetentionState(db, s.taskId)).toMatchObject({
      phase: "assess",
      assessMode: "dormant",
    });
  });

  it("goal-tools direct failed-child archive commits demand with its marker", async () => {
    const goal = await scaffoldTask(db, {
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "working",
    });
    await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
    await connectReplacementRuntime(db, goal, goal.taskId);
    const session = buildMcpSession(goal, "coordinator", {
      taskKind: "goal",
      isGoalie: true,
      scopeTaskId: goal.taskId,
    });
    const child = await deferredPostCommitWork.run([], async () => {
      const created = await mcpCreateGoalChild(
        db,
        session,
        { user_managed: false, title: "failed child", assignment: "work", workflow: "W" },
        undefined,
        { commandId: ulid() },
      );
      // The held store keeps the post-commit start, so the test starts the child itself.
      await startRoutedTask(db, created.taskDbId);
      return created;
    });
    const [childState] = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, child.taskDbId));
    if (!childState) throw new Error("child state missing");
    await runGuardedTerminalCommand(db, {
      taskId: child.taskDbId,
      commandId: `retention-failed:${child.taskDbId}`,
      beforeTaskLock: async (tx) => {
        await acquireGoalChildEntry(tx, child.taskDbId, goal.taskId);
      },
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: {
        type: "close",
        fromPhase: childState.phase === "plan" ? "plan" : "execute",
        closure: { outcome: "error", cause: "agent_exit" },
      },
    });
    await db
      .update(tasks)
      .set({ taskDataRetentionDueAt: null })
      .where(eq(tasks.id, child.taskDbId));
    const cancel = (writer: TestDb) =>
      mcpCancelGoalChild(writer, session, { task_id: child.task_id }, { commandId: ulid() });
    await expect(cancel(failTaskDemand(child.taskDbId))).rejects.toThrow(
      "retention producer rollback",
    );
    expect(await loadRetentionTask(db, child.taskDbId)).toMatchObject({
      errorArchivedAt: null,
      taskDataRetentionDueAt: null,
    });
    await cancel(db);
    expect((await loadRetentionTask(db, child.taskDbId)).errorArchivedAt).toBeInstanceOf(Date);
    expect((await loadRetentionTask(db, child.taskDbId)).taskDataRetentionDueAt).toBeInstanceOf(
      Date,
    );
  });

  it.each(["attachment", "receipt"] as const)(
    "project deletion re-arms a surviving cross-project %s owner with cleared demand",
    async (kind) => {
      const host = await seedArchivedRetentionTask(db);
      const source = await scaffoldTask(db, {
        accountId: host.accountId,
        userId: host.userId,
        withWorker: false,
        taskNumber: 2,
      });
      // This cross-project fixture has no runtime execution.
      await db.update(agents).set({ worktreePath: "" }).where(eq(agents.id, source.coordinator.id));
      const receiptId = ulid();
      if (kind === "attachment") await documentPin(host, source);
      else {
        const slack = await seedSlackIntegration(db, source);
        await db.insert(integrationActionReceipts).values({
          accountIntegrationId: slack.integration.id,
          projectIntegrationId: slack.binding.id,
          id: receiptId,
          accountId: host.accountId,
          projectId: source.projectId,
          actingTaskProjectId: host.projectId,
          taskId: host.taskId,
          authorizingUserId: host.userId,
          providerOperation: "fixture",
          target: "external",
          targetKind: "external",
          preparedPayloadHash: "b".repeat(64),
          idempotencyKey: receiptId,
          state: "ambiguous",
        });
      }
      expect((await loadRetentionTask(db, host.taskId)).taskDataRetentionDueAt).toBeNull();
      const remove = (writer: TestDb) =>
        projectRouter
          .createCaller(retentionContext(writer, host))
          .deleteForAccount({ accountId: host.accountId, id: source.projectId });
      await expect(remove(failTaskDemand(host.taskId))).rejects.toThrow(
        "retention producer rollback",
      );
      expect(
        await db.select().from(projects).where(eq(projects.id, source.projectId)),
      ).toHaveLength(1);
      expect((await loadRetentionTask(db, host.taskId)).taskDataRetentionDueAt).toBeNull();
      expect(
        kind === "attachment"
          ? await db.select().from(taskDocumentAttachments)
          : await db.select().from(integrationActionReceipts),
      ).toHaveLength(1);
      await remove(db);
      expect(await db.select().from(projects).where(eq(projects.id, source.projectId))).toEqual([]);
      expect(
        kind === "attachment"
          ? await db.select().from(taskDocumentAttachments)
          : await db.select().from(integrationActionReceipts),
      ).toEqual([]);
      expect((await loadRetentionTask(db, host.taskId)).taskDataRetentionDueAt).toBeInstanceOf(
        Date,
      );
    },
  );
});

describe("replacement retirement retention producers", () => {
  it("unconsumed replacement release rolls its archive demand back and commits it on retry", async () => {
    const f = await seedReplacementGoalChildFixture(db);
    await db
      .update(tasks)
      .set({ taskDataRetentionDueAt: null })
      .where(inArray(tasks.id, [f.replacementTaskId, f.sourceTaskId]));
    const child = await loadRetentionTask(db, f.replacementTaskId);
    const session = buildMcpSession(f.scaffold, "coordinator", {
      taskKind: "goal",
      isGoalie: true,
      scopeTaskId: f.scaffold.taskId,
    });
    const cancel = (writer: TestDb) =>
      mcpCancelGoalChild(
        writer,
        session,
        {
          task_id: formatTaskRef(f.scaffold.projectSlug, child.number),
        },
        { commandId: ulid() },
      );
    await expect(cancel(failTaskDemand(child.id))).rejects.toThrow("retention producer rollback");
    expect(await loadRetentionTask(db, child.id)).toMatchObject({
      errorArchivedAt: null,
      taskDataRetentionDueAt: null,
      replacementSourceAttemptId: child.replacementSourceAttemptId,
    });
    expect((await loadRetentionTask(db, f.sourceTaskId)).taskDataRetentionDueAt).toBeNull();
    await cancel(db);
    expect((await loadRetentionTask(db, child.id)).errorArchivedAt).toBeInstanceOf(Date);
    expect((await loadRetentionTask(db, child.id)).taskDataRetentionDueAt).toBeInstanceOf(Date);
    expect((await loadRetentionTask(db, child.id)).replacementSourceAttemptId).toBeNull();
    expect((await loadRetentionTask(db, f.sourceTaskId)).taskDataRetentionDueAt).toBeInstanceOf(
      Date,
    );
  });

  it("source retirement handler commits its archive marker with demand or rolls back both", async () => {
    const f = await seedReplacementGoalChildFixture(db);
    await db
      .update(tasks)
      .set({ taskDataRetentionDueAt: null })
      .where(eq(tasks.id, f.sourceTaskId));
    await db
      .update(tasks)
      .set({ initialAssignmentHandedOffAt: new Date() })
      .where(eq(tasks.id, f.replacementTaskId));
    await db.transaction((tx) =>
      armOriginKeyEffects(
        tx,
        {
          taskId: f.replacementTaskId,
          originCycle: 1,
          originKey: stableTaskEffectOriginKey("replacement_consumption", ulid()),
        },
        preallocateEffectIntents([
          {
            kind: "goal_child_replacement_retire",
            target: f.result.attempt_id,
            payload: {},
          },
        ]),
      ),
    );
    const effect = must(
      (await db.select().from(taskEffects)).find(
        (row) =>
          row.taskId === f.replacementTaskId && row.effectKind === "goal_child_replacement_retire",
      ),
      "retirement effect",
    );
    const claimed = must(
      (await claimEffects(db, { limit: 1, effectIds: [effect.id], lane: "db" }))[0],
      "retirement claim",
    );
    const result = await handleGoalChildReplacementRetire(claimed, {
      db: failTaskDemand(f.sourceTaskId),
    });
    expect(result).toMatchObject({ outcome: "retryable", error: "Internal server error" });
    expect(await loadRetentionTask(db, f.sourceTaskId)).toMatchObject({
      errorArchivedAt: null,
      taskDataRetentionDueAt: null,
    });
    await handleGoalChildReplacementRetire(claimed, { db });
    expect((await loadRetentionTask(db, f.sourceTaskId)).errorArchivedAt).toBeInstanceOf(Date);
    expect((await loadRetentionTask(db, f.sourceTaskId)).taskDataRetentionDueAt).toBeInstanceOf(
      Date,
    );
  });
});

describe("task-data policy mutation producers", () => {
  it.each(["project.update", "repository-repoint"] as const)(
    "%s re-arms shorten, lengthen, disable and re-enable with transaction rollback",
    async (path) => {
      const s = await seedArchivedRetentionTask(db);
      await db.update(taskStates).set({ finishedAt: now }).where(eq(taskStates.taskId, s.taskId));
      const parked = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        withWorker: false,
        taskStatus: "running",
        taskNumber: 2,
      });
      await db.update(tasks).set({ projectId: s.projectId }).where(eq(tasks.id, parked.taskId));
      expect(
        (await applyDormancyPark(db, await prepareRetentionPark(db, parked, now))).parked,
      ).toBe(true);
      await db
        .update(tasks)
        .set({ conversationRetentionDueAt: null })
        .where(eq(tasks.id, parked.taskId));
      const edit = async (days: number | null, writer = db) => {
        if (path === "project.update")
          return projectRouter.createCaller(retentionContext(writer, s)).update({
            id: s.projectId,
            taskDataRetentionDays: days,
            conversationRetentionOverrideDays: days,
          });
        return repointProjectRepository(
          writer,
          must(
            (
              await db
                .select(projectRepoSelection())
                .from(projects)
                .where(eq(projects.id, s.projectId))
            )[0],
            "project",
          ),
          {
            repoUrl: `https://github.com/retention/repo-${String(days)}.git`,
            taskDataRetentionDays: days,
            conversationRetentionOverrideDays: days,
          },
          () => Promise.resolve(),
        );
      };
      await expect(edit(7, failTaskDemand(s.taskId))).rejects.toThrow(
        "retention producer rollback",
      );
      expect(
        (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]
          ?.taskDataRetentionDays,
      ).toBe(30);
      expect((await loadRetentionTask(db, s.taskId)).taskDataRetentionDueAt).toBeNull();
      expect((await loadRetentionTask(db, parked.taskId)).conversationRetentionDueAt).toBeNull();
      expect(
        (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]
          ?.conversationRetentionOverrideDays,
      ).toBeNull();
      for (const days of [7, 180, null, 30]) {
        await db
          .update(tasks)
          .set({ taskDataRetentionDueAt: days === 180 ? shifted(365 * DAY_MS) : null })
          .where(eq(tasks.id, s.taskId));
        await db
          .update(tasks)
          .set({
            conversationRetentionDueAt: days === 180 ? shifted(365 * DAY_MS) : null,
          })
          .where(eq(tasks.id, parked.taskId));
        await edit(days);
        expect(
          (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]
            ?.taskDataRetentionDays,
        ).toBe(days);
        expect((await loadRetentionTask(db, s.taskId)).taskDataRetentionDueAt).toBeInstanceOf(Date);
        expect(
          (await loadRetentionTask(db, parked.taskId)).conversationRetentionDueAt,
        ).toBeInstanceOf(Date);
        // Evaluate the re-armed rows against the committed policies.
        const taskClaim = await claimRetention(db, taskDataRetentionColumns, s.taskId);
        expect(await runTaskDataRetention(db, taskClaim, now)).toEqual(
          days === null ? null : shifted(days * DAY_MS),
        );
        const conversationClaim = await claimRetention(
          db,
          conversationRetentionColumns,
          parked.taskId,
        );
        expect(await runConversationRetention(db, conversationClaim, now)).toEqual(
          shifted((days ?? 90) * DAY_MS),
        );
        await db
          .update(tasks)
          .set({ taskDataRetentionClaimToken: null, taskDataRetentionClaimUntil: null })
          .where(eq(tasks.id, s.taskId));
        await db
          .update(tasks)
          .set({ conversationRetentionClaimToken: null, conversationRetentionClaimUntil: null })
          .where(eq(tasks.id, parked.taskId));
      }
    },
  );
});
