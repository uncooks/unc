import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { agents, members, runtimes, validationRounds, validations } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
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
