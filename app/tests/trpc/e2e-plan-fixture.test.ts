import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, events, plans, taskEffects, taskStates, tasks } from "@/server/db/schema";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { releaseApprovedPlan } from "@/server/engine/plan";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { taskHeavySlicesRouter } from "@/server/trpc/routers/task-heavy-slices";

const previousE2eDb = process.env.E2E_DB;

afterEach(() => {
  if (previousE2eDb === undefined) delete process.env.E2E_DB;
  else process.env.E2E_DB = previousE2eDb;
});

function ctx(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
) {
  return {
    db,
    session: {
      session: {
        id: "sess-e2e-plan-fixture",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: "test@example.com",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

function renderedPlanEnvelope(
  _db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  _scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
  planId: string,
  kind: "approve_plan" | "reject_plan",
): TaskAvailableAction {
  return { kind, ownerKind: "plan", ownerId: planId };
}

async function removeScaffoldCoordinator(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  agentId: number,
): Promise<void> {
  await db.update(agents).set({ lastLifecycleEventId: null }).where(eq(agents.id, agentId));
  await db.delete(events).where(eq(events.agentId, agentId));
  await db.delete(agents).where(eq(agents.id, agentId));
}

describe("E2E pending-plan fixture", () => {
  it("installs exact cycle ownership and supports a plain rendered-plan approval", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.E2E_DB = "pglite";
      const scaffold = await scaffoldTask(db, {
        taskStatus: "planning",
        coordinatorState: "idle",
        withWorker: false,
        requirePlanApproval: true,
      });
      await removeScaffoldCoordinator(db, scaffold.coordinator.id);

      const injected = await e2eRouter.createCaller(ctx(db, scaffold)).injectPendingPlan({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        content: "# Exact plan",
      });
      const [state] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, scaffold.taskId));
      const [plan] = await db.select().from(plans).where(eq(plans.id, injected.planId));
      expect(state).toMatchObject({
        planGate: "awaiting_user",
      });
      expect(plan).toMatchObject({
        cycle: state?.cycle,
        approvalStatus: "pending",
        isCurrent: true,
      });
      expect(await db.select().from(agents).where(eq(agents.taskId, scaffold.taskId))).toEqual([
        expect.objectContaining({ state: "idle", wireName: "coordinator" }),
      ]);

      await expect(
        taskOrchestrationRouter.createCaller(ctx(db, scaffold)).approvePlan({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          action: renderedPlanEnvelope(db, scaffold, injected.planId, "approve_plan"),
          commandId: ulid(),
        }),
      ).resolves.toEqual({
        ok: true,
        commandOutcome: {
          commandId: expect.any(String) as string,
          kind: "approvePlan",
          replayed: false,
          state: "accepted",
          settleBy: "event",
          eventId: expect.any(String) as string,
          committedVersion: expect.any(Number) as number,
        },
      });
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "UserApprovePlan"))),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, scaffold.taskId),
              eq(taskEffects.effectKind, "approved_plan_release"),
            ),
          ),
      ).toEqual([]);
      // The combined DB-only path releases execution in the approval commit.
      // Repeating the release is an idempotent no-op.
      await releaseApprovedPlan(db, { taskId: scaffold.taskId });
      expect(
        await readTaskStatus(
          db,
          (await db.select().from(tasks).where(eq(tasks.id, scaffold.taskId)))[0]?.id,
        ),
      ).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("supports plain rejection of the exact rendered current plan", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.E2E_DB = "pglite";
      const scaffold = await scaffoldTask(db, {
        taskStatus: "planning",
        coordinatorState: "idle",
        withWorker: false,
        requirePlanApproval: true,
      });
      await removeScaffoldCoordinator(db, scaffold.coordinator.id);
      const injected = await e2eRouter.createCaller(ctx(db, scaffold)).injectPendingPlan({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
      });

      await expect(
        taskOrchestrationRouter.createCaller(ctx(db, scaffold)).rejectPlan({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          feedback: "Please revise",
          action: renderedPlanEnvelope(db, scaffold, injected.planId, "reject_plan"),
          commandId: ulid(),
        }),
      ).resolves.toEqual({
        ok: true,
        commandOutcome: {
          commandId: expect.any(String) as string,
          kind: "rejectPlan",
          replayed: false,
          state: "accepted",
          settleBy: "event",
          eventId: expect.any(String) as string,
          committedVersion: expect.any(Number) as number,
        },
      });
      expect((await db.select().from(plans).where(eq(plans.id, injected.planId)))[0]).toMatchObject(
        {
          approvalStatus: "rejected",
        },
      );
      const rejectedVersion = getTaskEntityStore().get(scaffold.taskId)?.entity.version;
      expect(rejectedVersion).toBeTypeOf("number");
      const replacement = await e2eRouter.createCaller(ctx(db, scaffold)).injectPendingPlan({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        content: "# Revised exact plan",
      });
      expect(
        (
          await taskHeavySlicesRouter
            .createCaller(ctx(db, scaffold))
            .planSlice({ projectId: scaffold.projectId, taskId: scaffold.taskId })
        ).pendingPlan?.id,
      ).toBe(replacement.planId);
      expect(getTaskEntityStore().get(scaffold.taskId)?.entity.version).toBeGreaterThan(
        rejectedVersion ?? -1,
      );
      expect(getTaskEntityStore().get(scaffold.taskId)?.entity.planGate).toBe("awaiting_user");
      expect(
        await db
          .select()
          .from(plans)
          .where(and(eq(plans.taskId, scaffold.taskId), eq(plans.isCurrent, true))),
      ).toEqual([
        expect.objectContaining({
          id: replacement.planId,
          approvalStatus: "pending",
          content: "# Revised exact plan",
        }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
