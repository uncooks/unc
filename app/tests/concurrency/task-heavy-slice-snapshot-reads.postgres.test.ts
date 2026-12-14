import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";

import { validationRounds } from "@/server/db/schema";
import { installExactCurrentPlanSnapshot } from "@/server/task-state/plan-cycle";
import { taskHeavySlicesRouter } from "@/server/trpc/routers/task-heavy-slices";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

function ctxFor(session: PostgresSession, fixture: ScaffoldResult) {
  return {
    db: session.db,
    session: {
      session: {
        id: `slice-session-${crypto.randomUUID()}`,
        userId: fixture.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: fixture.accountId,
      },
      user: {
        id: fixture.userId,
        name: fixture.userId,
        email: `${fixture.userId}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

/**
 * Heavy slices read one repeatable-read snapshot. A locking read of the task
 * row in that snapshot waits behind any task writer and, once the writer
 * commits, fails with 40001. The reader's `lock_timeout` turns a wait into an
 * immediate 55P03, so a slice that takes a row lock fails here instead of
 * hanging.
 */
describePostgres("task heavy slices read the task row without locking it", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "slice_snapshot", schema: { kind: "app" } });
    seeder = await env.session("slice-snapshot-seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function seedTaskUnderPlanValidation(): Promise<ScaffoldResult> {
    const fixture = await scaffoldTask(seeder.db, {
      taskStatus: "planning",
      requirePlanApproval: true,
      withWorker: false,
      taskSlug: `s-${ulid()}`,
    });
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, {
      taskId: fixture.taskId,
      planId,
      content: "plan under validation",
      approvalStatus: "pending",
    });
    await seeder.db.insert(validationRounds).values({
      id: ulid(),
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      targetKind: "plan",
      planId,
      status: "running",
    });
    return fixture;
  }

  for (const slice of ["agentSlice", "validationSlice"] as const) {
    it(`${slice} completes while another backend holds an uncommitted task update`, async () => {
      const fixture = await seedTaskUnderPlanValidation();
      const holder = await env.session(`${slice}-task-writer`);
      const reader = await env.session(`${slice}-reader`);
      await reader.query("SET lock_timeout = '1s'");
      await holder.query("BEGIN");
      await holder.query("UPDATE tasks SET updated_at = now() WHERE id = $1", [fixture.taskId]);
      try {
        const caller = taskHeavySlicesRouter.createCaller(ctxFor(reader, fixture));
        const input = { projectId: fixture.projectId, taskId: fixture.taskId };
        const response = await caller[slice](input);
        expect(response.viewVersion).toBeTypeOf("number");
      } finally {
        await holder.query("ROLLBACK");
        await Promise.all([holder.end(), reader.end()]);
      }
    });
  }
});
