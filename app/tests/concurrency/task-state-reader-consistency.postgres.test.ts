import { and, eq } from "drizzle-orm";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";

import { plans, taskStates } from "@/server/db/schema";
import { recordPlanRejection } from "@/server/engine/plan";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { nextTaskPlanRevisionTx } from "@/server/engine/plan-serial";
import { scaffoldTask } from "../helpers/fixtures";
import {
  createTaskEntityMutationBoundary,
  type TaskEntityMutationFrame,
} from "@/server/task-state/entity-mutation";
import { InMemoryTaskEntityStore } from "@/server/task-state/entity-store";
import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import type { Tx } from "@/server/task-state/tx";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

interface PlanFixture {
  taskId: string;
  oldPlanId: string;
  newPlanId: string;
  oldRevision: number;
}

describePostgres("task-state reader consistency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "state_reader", schema: { kind: "app" } });
    seeder = await env.session("reader-consistency-seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function seedPlanFixture(): Promise<PlanFixture> {
    const scaffold = await scaffoldTask(seeder.db, {
      taskStatus: "planning",
      requirePlanApproval: true,
      withWorker: false,
      taskSlug: `r-${ulid()}`,
    });
    const oldPlanId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, {
      taskId: scaffold.taskId,
      planId: oldPlanId,
      content: "old plan",
      approvalStatus: "pending",
    });
    const [state] = await seeder.db
      .select({ revision: taskStates.lifecycleVersion })
      .from(taskStates)
      .where(eq(taskStates.taskId, scaffold.taskId));
    if (!state) throw new Error("seeded state missing");
    return {
      taskId: scaffold.taskId,
      oldPlanId,
      newPlanId: ulid(),
      oldRevision: state.revision,
    };
  }

  async function warm(
    boundary: ReturnType<typeof createTaskEntityMutationBoundary>,
    taskId: string,
  ): Promise<void> {
    const resident = await boundary.settleFill(
      seeder.db.transaction((tx) => boundary.fillInTransaction(tx, taskId)),
      taskId,
    );
    if (resident === null) throw new Error(`failed to warm ${taskId}`);
  }

  async function replacePlanOwner(
    boundary: ReturnType<typeof createTaskEntityMutationBoundary>,
    writer: PostgresSession,
    fixture: PlanFixture,
    next: { id: string; content: string },
    hooks: {
      beforeMutation?: (tx: Tx) => Promise<void>;
      afterWrite?: () => Promise<void>;
      failAfterWrite?: boolean;
    } = {},
  ): Promise<void> {
    const transaction = writer.db.transaction(async (tx) => {
      await hooks.beforeMutation?.(tx);
      return boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(plans)
          .set({ isCurrent: false })
          .where(and(eq(plans.taskId, fixture.taskId), eq(plans.isCurrent, true)));
        const revision = await nextTaskPlanRevisionTx(ownerTx, fixture.taskId, 1);
        await ownerTx.insert(plans).values({
          id: next.id,
          taskId: fixture.taskId,
          content: next.content,
          approvalStatus: "pending",
          revision,
          cycle: 1,
          isCurrent: true,
        });
        await hooks.afterWrite?.();
        if (hooks.failAfterWrite === true) throw new Error("forced owner rollback");
        return { value: undefined, sources: ["plans"] };
      });
    });
    await boundary.settle(transaction, [fixture.taskId]);
  }

  it("serves a warmed task entity while another backend holds its row lock", async () => {
    const fixture = await seedPlanFixture();
    const holder = await env.session("warmed-reader-lock-holder");
    const store = new InMemoryTaskEntityStore();
    const boundary = createTaskEntityMutationBoundary({
      db: seeder.db,
      store,
      publish: () => undefined,
    });
    await warm(boundary, fixture.taskId);

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.taskId]);
    try {
      const reading = Promise.resolve(boundary.get(fixture.taskId));
      expect(await settleState(reading)).toBe("fulfilled");
      expect(await reading).toEqual(store.get(fixture.taskId));
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
  });

  it("installs two committed owner changes in task-lock order", async () => {
    const fixture = await seedPlanFixture();
    const first = await env.session("first committed owner writer");
    const second = await env.session("second committed owner writer");
    const store = new InMemoryTaskEntityStore();
    const frames: TaskEntityMutationFrame[] = [];
    const firstPublished = barrier();
    const boundary = createTaskEntityMutationBoundary({
      db: seeder.db,
      store,
      publish: (frame) => {
        frames.push(frame);
        if (frames.length === 1) firstPublished.release();
      },
    });
    await warm(boundary, fixture.taskId);
    const firstPlan = { id: ulid(), content: "first replacement plan" };
    const secondPlan = { id: ulid(), content: "second replacement plan" };
    const firstWrote = barrier();
    const releaseFirst = barrier();

    const firstWrite = replacePlanOwner(boundary, first, fixture, firstPlan, {
      afterWrite: async () => {
        firstWrote.release();
        await releaseFirst.wait;
      },
    });
    await firstWrote.wait;
    const secondWrite = replacePlanOwner(boundary, second, fixture, secondPlan, {
      beforeMutation: async (tx) => {
        // Witness the database lock wait, then let the first committed
        // publication install the process-local pre-image before deriving a diff.
        await lockTaskBatch(tx, [fixture.taskId]);
        await firstPublished.wait;
      },
    });

    try {
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      expect(store.get(fixture.taskId)?.internal.currentPlanId).toBe(fixture.oldPlanId);
      releaseFirst.release();
      await Promise.all([firstWrite, secondWrite]);

      expect(frames).toHaveLength(2);
      expect(frames[1]?.fromVersion).toBe(frames[0]?.toVersion);
      expect(store.get(fixture.taskId)?.internal.currentPlanId).toBe(secondPlan.id);
      await expect(
        seeder.db
          .select({ id: plans.id })
          .from(plans)
          .where(and(eq(plans.taskId, fixture.taskId), eq(plans.isCurrent, true))),
      ).resolves.toEqual([{ id: secondPlan.id }]);
    } finally {
      releaseFirst.release();
      firstPublished.release();
      await Promise.allSettled([firstWrite, secondWrite]);
      await Promise.all([first.end(), second.end()]);
    }
  });

  it("lets a waiting owner writer derive from committed state after its predecessor rolls back", async () => {
    const fixture = await seedPlanFixture();
    const first = await env.session("rolling-back owner writer");
    const second = await env.session("post-rollback owner writer");
    const store = new InMemoryTaskEntityStore();
    const frames: TaskEntityMutationFrame[] = [];
    const boundary = createTaskEntityMutationBoundary({
      db: seeder.db,
      store,
      publish: (frame) => {
        frames.push(frame);
      },
    });
    await warm(boundary, fixture.taskId);
    const rolledBackPlan = { id: ulid(), content: "rolled back plan" };
    const committedPlan = { id: ulid(), content: "committed after rollback" };
    const firstWrote = barrier();
    const releaseFirst = barrier();

    const firstWrite = replacePlanOwner(boundary, first, fixture, rolledBackPlan, {
      afterWrite: async () => {
        firstWrote.release();
        await releaseFirst.wait;
      },
      failAfterWrite: true,
    });
    await firstWrote.wait;
    const secondWrite = replacePlanOwner(boundary, second, fixture, committedPlan);

    try {
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      releaseFirst.release();
      await expect(firstWrite).rejects.toThrow("forced owner rollback");
      await expect(secondWrite).resolves.toBeUndefined();

      expect(frames).toHaveLength(1);
      expect(store.get(fixture.taskId)?.internal.currentPlanId).toBe(committedPlan.id);
      await expect(
        seeder.db
          .select({ id: plans.id })
          .from(plans)
          .where(and(eq(plans.taskId, fixture.taskId), eq(plans.isCurrent, true))),
      ).resolves.toEqual([{ id: committedPlan.id }]);
    } finally {
      releaseFirst.release();
      await Promise.allSettled([firstWrite, secondWrite]);
      await Promise.all([first.end(), second.end()]);
    }
  });

  it("a stale exact plan action after owner replacement mutates nothing", async () => {
    const fixture = await seedPlanFixture();
    const writer = await env.session("stale-action-owner-replacement");
    const boundary = createTaskEntityMutationBoundary({
      db: seeder.db,
      store: getTaskEntityStore(),
      publish: () => undefined,
    });
    await warm(boundary, fixture.taskId);
    await replacePlanOwner(boundary, writer, fixture, {
      id: fixture.newPlanId,
      content: "replacement plan",
    });

    await expect(
      recordPlanRejection(seeder.db, {
        taskId: fixture.taskId,
        planId: fixture.oldPlanId,
        commandId: `stale-reject-${ulid()}`,
        ingress: "browser",
        deliveryPayload: "Plan rejected.",
      }),
    ).rejects.toThrow(/stale|current plan|revision|pending/i);

    const [state] = await seeder.db
      .select({ revision: taskStates.lifecycleVersion })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId));
    const planRows = await seeder.db
      .select({
        id: plans.id,
        approvalStatus: plans.approvalStatus,
        isCurrent: plans.isCurrent,
      })
      .from(plans)
      .where(eq(plans.taskId, fixture.taskId));
    expect(state).toEqual({ revision: fixture.oldRevision });
    expect(planRows).toEqual(
      expect.arrayContaining([
        { id: fixture.oldPlanId, approvalStatus: "pending", isCurrent: false },
        { id: fixture.newPlanId, approvalStatus: "pending", isCurrent: true },
      ]),
    );
  });
});
