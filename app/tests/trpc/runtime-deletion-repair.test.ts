import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import { getAuth } from "@/server/auth/auth";
import {
  agents,
  members,
  runtimes,
  tasks,
  taskStates,
  userNotifications,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { findNextWorkerDreamCandidate } from "@/server/engine/lifecycle";
import { loadResultAssessmentSafetyFacts } from "@/server/engine/results/assessment-safety";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { flushBackgroundWork } from "@/server/engine/background";
import { must } from "../helpers/assert";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { subscribeTestNotifications } from "../helpers/notifications";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";

async function ownerCaller() {
  const identity = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: "runtime-delete-owner@example.com",
    password: "password12345",
    handle: "runtime-delete-owner",
    organizationHandle: "runtime-delete-account",
  });
  const caller = appRouter.createCaller(await createTRPCContext(identity.headers));
  return { ...identity, caller };
}

describe("runtime deletion repair demand", () => {
  it("arms orphan repair while preserving its active claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await ownerCaller();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: owner.organizationId,
      });
      const task = await scaffoldTask(db, {
        accountId: owner.organizationId,
        userId: owner.userId,
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: runtimeId },
      });
      const firstFailedAt = new Date(Date.now() - 10_000);
      const retryNotBefore = new Date(Date.now() + 30_000);
      const claimUntil = new Date(Date.now() + 60_000);
      await db
        .update(agents)
        .set({
          strandedRepairAt: null,
          strandedRepairClaimToken: "active-repair",
          strandedRepairClaimUntil: claimUntil,
          strandedRepairRetryAttempts: 4,
          strandedRepairRetryFirstFailedAt: firstFailedAt,
          strandedRepairRetryNotBefore: retryNotBefore,
          strandedRepairRetryLastError: "protected",
        })
        .where(eq(agents.id, task.coordinator.id));
      await owner.caller.runtime.delete({ id: runtimeId });
      const [agent] = await db.select().from(agents).where(eq(agents.id, task.coordinator.id));
      expect(agent).toMatchObject({
        runtimeId: null,
        strandedRepairClaimToken: "active-repair",
        strandedRepairClaimUntil: claimUntil,
        strandedRepairRetryAttempts: 4,
        strandedRepairRetryFirstFailedAt: firstFailedAt,
        strandedRepairRetryNotBefore: retryNotBefore,
        strandedRepairRetryLastError: "protected",
        strandedRepairAt: retryNotBefore,
      });
      expect(agent?.strandedRepairAt).toBeInstanceOf(Date);
      expect(await db.select().from(runtimes).where(eq(runtimes.id, runtimeId))).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("releases the review of a disconnected worker whose runtime is deleted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await ownerCaller();
      const lost = await createTestRuntime(db, { accountId: owner.organizationId });
      const connected = await createTestRuntime(db, { accountId: owner.organizationId });
      const task = await scaffoldTask(db, {
        accountId: owner.organizationId,
        userId: owner.userId,
        withRuntime: {
          coordinatorRuntimeId: connected.runtimeId,
          workerRuntimeId: lost.runtimeId,
        },
      });
      const reviewerId = task.worker?.id;
      if (reviewerId === undefined) throw new Error("missing worker");
      const at = new Date(Date.now() - 60_000);
      const [reviewer] = await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          processUnconfirmedAt: at,
          shutdownRequestedAt: at,
          dreamingRequestedAt: at,
        })
        .where(eq(agents.id, reviewerId))
        .returning();
      if (!reviewer) throw new Error("missing reviewer");
      const [queued] = await db
        .insert(agents)
        .values({
          taskId: task.taskId,
          runtimeId: connected.runtimeId,
          roleId: reviewer.roleId,
          state: "idle",
          pid: 4600,
          agentConfig: reviewer.agentConfig,
          worktreePath: "/queued",
          branchName: "main",
          wireName: "worker_2",
          instanceIndex: 2,
          turnIncarnationId: crypto.randomUUID(),
          dreamingQueuedAt: at,
        })
        .returning({ id: agents.id });
      await db.update(tasks).set({ quiescenceDueAt: null }).where(eq(tasks.id, task.taskId));
      expect(await findNextWorkerDreamCandidate(db, task.taskId)).toBeUndefined();
      expect(
        (await loadResultAssessmentSafetyFacts(db, task.taskId, task.coordinator.id))
          .liveUnstoppedWorkerCount,
      ).toBe(2);

      await owner.caller.runtime.delete({ id: lost.runtimeId });

      const [released] = await db.select().from(agents).where(eq(agents.id, reviewerId));
      expect(released).toMatchObject({
        runtimeId: null,
        dreamingRequestedAt: null,
        dreamingQueuedAt: null,
      });
      const [row] = await db
        .select({ due: tasks.quiescenceDueAt })
        .from(tasks)
        .where(eq(tasks.id, task.taskId));
      expect(row?.due).toBeInstanceOf(Date);
      expect((await findNextWorkerDreamCandidate(db, task.taskId))?.id).toBe(queued?.id);
      expect(
        (await loadResultAssessmentSafetyFacts(db, task.taskId, task.coordinator.id))
          .liveUnstoppedWorkerCount,
      ).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps an exhausted orphan repair episode settled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await ownerCaller();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: owner.organizationId,
      });
      const task = await scaffoldTask(db, {
        accountId: owner.organizationId,
        userId: owner.userId,
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: runtimeId },
      });
      const gaveUpAt = new Date();
      const firstFailedAt = new Date(gaveUpAt.getTime() - 86_400_000);
      await db
        .update(agents)
        .set({
          strandedRepairAt: null,
          strandedRepairRetryAttempts: 9,
          strandedRepairRetryFirstFailedAt: firstFailedAt,
          strandedRepairRetryGaveUpAt: gaveUpAt,
        })
        .where(eq(agents.id, task.coordinator.id));
      await owner.caller.runtime.delete({ id: runtimeId });
      expect(
        (await db.select().from(agents).where(eq(agents.id, task.coordinator.id)))[0],
      ).toMatchObject({
        runtimeId: null,
        strandedRepairAt: null,
        strandedRepairRetryAttempts: 9,
        strandedRepairRetryFirstFailedAt: firstFailedAt,
        strandedRepairRetryGaveUpAt: gaveUpAt,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ends the running and queued reviews of a validator whose runtime is deleted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await ownerCaller();
      const deleted = await createTestRuntime(db, { accountId: owner.organizationId });
      const kept = await createTestRuntime(db, { accountId: owner.organizationId });
      let taskNumber = 0;
      const task = async (coordinatorRuntimeId?: string) => {
        taskNumber += 1;
        return scaffoldTask(db, {
          accountId: owner.organizationId,
          userId: owner.userId,
          withWorker: false,
          taskNumber,
          taskSlug: `task-${String(taskNumber)}`,
          ...(coordinatorRuntimeId ? { withRuntime: { coordinatorRuntimeId } } : {}),
        });
      };
      const busy = await task(deleted.runtimeId);
      const other = await task(kept.runtimeId);
      const review = async (host: typeof busy, status: "running" | "queued") => {
        const reviewed = await task();
        const result = await seedSubmittedResultV2(db, reviewed.taskId);
        const round = await seedValidationRound(db, reviewed, {
          target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
          passes: [
            {
              kind: "result",
              status,
              validatorAgentId: host.coordinator.id,
              requestedRoleId: host.coordinatorRoleId,
              requestedRoleSlug: "reviewer",
              requesterKind: "system",
              purpose: "fresh",
              isReverification: false,
            },
          ],
        });
        return async () => {
          const [row] = await db
            .select({
              status: validations.status,
              code: validations.unavailableCode,
              reason: validations.unavailableReason,
              round: validationRounds.status,
            })
            .from(validations)
            .innerJoin(validationRounds, eq(validationRounds.id, validations.roundId))
            .where(eq(validations.roundId, round.roundId));
          return row;
        };
      };
      const running = await review(busy, "running");
      await db
        .update(validations)
        .set({ reservedRuntimeId: deleted.runtimeId })
        .where(eq(validations.validatorAgentId, busy.coordinator.id));
      const queued = await review(busy, "queued");
      const unrelated = await review(other, "queued");
      await owner.caller.runtime.delete({ id: deleted.runtimeId });
      const ended = await running();
      expect(ended).toMatchObject({ status: "unavailable", code: "runtime_deleted" });
      expect(ended?.reason).toContain(deleted.runtimeId);
      expect(ended?.round).not.toBe("running");
      expect(await queued()).toEqual(ended);
      expect(await unrelated()).toMatchObject({ status: "queued", round: "running" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("tells the owner once that a Plan waits when its queued reviewer's runtime is deleted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await ownerCaller();
      const { runtimeId } = await createTestRuntime(db, { accountId: owner.organizationId });
      const task = await scaffoldTask(db, {
        accountId: owner.organizationId,
        userId: owner.userId,
        withWorker: false,
        taskStatus: "planning",
        withRuntime: { coordinatorRuntimeId: runtimeId },
      });
      await db
        .update(taskStates)
        .set({ phase: "plan", planGate: "authoring" })
        .where(eq(taskStates.taskId, task.taskId));
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, {
        planId,
        taskId: task.taskId,
        content: "Wait for one reviewer",
      });
      await seedValidationRound(db, task, {
        target: { targetKind: "plan", planId },
        passes: [
          {
            kind: "plan",
            status: "queued",
            validatorAgentId: task.coordinator.id,
            requestedRoleId: task.coordinatorRoleId,
            requestedRoleSlug: "reviewer",
            requesterKind: "system",
            purpose: "fresh",
            isReverification: false,
          },
        ],
      });
      await db
        .update(taskStates)
        .set({ planGate: "validating" })
        .where(eq(taskStates.taskId, task.taskId));
      const [membership] = await db
        .select({ id: members.id })
        .from(members)
        .where(eq(members.userId, owner.userId));
      const live = subscribeTestNotifications({
        userId: owner.userId,
        accountId: owner.organizationId,
        membershipId: must(membership, "membership").id,
      });
      try {
        await owner.caller.runtime.delete({ id: runtimeId });
        await flushBackgroundWork();
        const [raised] = await db
          .select({ id: userNotifications.id, title: userNotifications.title })
          .from(userNotifications)
          .where(eq(userNotifications.subjectRef, `plan:${planId}`));
        expect(raised?.title).toBe("Plan needs a decision");
        const cardIds = live.clients.map((frames) =>
          frames.map((frame) => frame.cards.map((card) => card.id)),
        );
        expect(cardIds).toEqual([[[raised?.id]], [[raised?.id]]]);
      } finally {
        live.close();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("deletes account-owned and scoped user runtimes and arms surviving agents", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await ownerCaller();
      const owned = await createTestRuntime(db, {
        accountId: owner.organizationId,
      });
      const scoped = await createTestRuntime(db, {
        assigneeUserId: owner.userId,
        accountId: owner.organizationId,
      });
      const surviving = await scaffoldTask(db, {
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: scoped.runtimeId },
      });
      const second = await scaffoldTask(db, {
        accountId: surviving.accountId,
        userId: surviving.userId,
        withWorker: false,
        taskNumber: 2,
        withRuntime: { coordinatorRuntimeId: owned.runtimeId },
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: surviving.accountId,
        userId: owner.userId,
        role: "member",
        createdAt: new Date(),
      });
      const otherAccountRuntime = await createTestRuntime(db, {
        assigneeUserId: owner.userId,
        accountId: surviving.accountId,
      });
      const sibling = await createTestRuntime(db, {
        assigneeUserId: owner.userId,
        accountId: surviving.accountId,
      });
      await db
        .update(agents)
        .set({ strandedRepairAt: null })
        .where(eq(agents.id, surviving.coordinator.id));
      await db
        .update(agents)
        .set({ strandedRepairAt: null })
        .where(eq(agents.id, second.coordinator.id));
      await owner.caller.account.delete({ accountId: owner.organizationId });
      for (const task of [surviving, second]) {
        const [agent] = await db.select().from(agents).where(eq(agents.id, task.coordinator.id));
        expect(agent?.runtimeId).toBeNull();
        expect(agent?.strandedRepairAt).toBeInstanceOf(Date);
      }
      const remaining = await db.select({ id: runtimes.id }).from(runtimes);
      expect(remaining.map((runtime) => runtime.id).sort()).toEqual(
        [otherAccountRuntime.runtimeId, sibling.runtimeId].sort(),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
