import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";

import { plans, roles, tasks, validationRounds, validations } from "@/server/db/schema";
import { completeValidationPass, requestValidation } from "@/server/engine/validation";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

function ctx(session: PostgresSession, scaffold: ScaffoldResult) {
  const now = new Date();
  return {
    db: session.db,
    session: {
      session: {
        id: ulid(),
        userId: scaffold.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "plan-cancel-race",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: `${scaffold.userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

function rejectedError<T>(outcome: PromiseSettledResult<T> | undefined): Error {
  if (outcome?.status !== "rejected" || !(outcome.reason instanceof Error)) {
    throw new Error("expected a rejected Error outcome");
  }
  return outcome.reason;
}

describePostgres("Plan validation cancellation races", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let taskNumber = 96_000;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "plan_validation_cancel",
      schema: { kind: "app" },
    });
    seeder = await env.session("Plan cancellation seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function fixture() {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seeder.db, {
      freezeGitExecution: true,
      taskNumber,
      taskSlug: `plan-cancel-race-${String(taskNumber)}`,
      taskStatus: "planning",
      requirePlanApproval: true,
      coordinatorState: "working",
      workerState: "unknown",
    });
    if (!scaffold.worker) throw new Error("validator worker missing");
    await seeder.db
      .update(roles)
      .set({ isValidator: true })
      .where(eq(roles.id, scaffold.workerRoleId));
    await seeder.db
      .update(tasks)
      .set({ validationEffort: "light" })
      .where(eq(tasks.id, scaffold.taskId));
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, {
      planId,
      taskId: scaffold.taskId,
      content: "Plan whose decision races validation.",
    });
    const requested = await requestValidation(seeder.db, {
      taskId: scaffold.taskId,
      kind: "plan",
      automatic: true,
    });
    const [pass] = await seeder.db
      .select()
      .from(validations)
      .where(eq(validations.id, requested.validationId))
      .limit(1);
    if (!pass?.roundId || !pass.assignmentTodoId) {
      throw new Error("validation pass missing");
    }
    return {
      scaffold,
      planId,
      worker: scaffold.worker,
      pass: { ...pass, roundId: pass.roundId, assignmentTodoId: pass.assignmentTodoId },
    };
  }

  it("locks the task before its validator and rejects stale effort-off discovery", async () => {
    const value = await fixture();
    const holder = await env.session("effort-off validator holder");
    const effort = await env.session("effort-off writer");
    const taskProbe = await env.session("effort-off task probe");
    const settler = await env.session("effort-off round settler");
    let holderOpen = true;
    let taskProbeOpen = false;
    let settlerOpen = false;
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [value.worker.id]);

    const turningOff = taskOrchestrationRouter
      .createCaller(ctx(effort, value.scaffold))
      .setValidationEffort({
        projectId: value.scaffold.projectId,
        taskId: value.scaffold.taskId,
        effort: "off",
      });
    const turningOffOutcome = Promise.allSettled([turningOff]);
    try {
      expect(await env.waitUntilBlocked(effort)).toContain(holder.pid);
      await taskProbe.query("BEGIN");
      taskProbeOpen = true;
      await expect(
        taskProbe.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT", [
          value.scaffold.taskId,
        ]),
      ).rejects.toMatchObject({ code: "55P03" });
      await taskProbe.query("ROLLBACK");
      taskProbeOpen = false;

      await settler.query("BEGIN");
      settlerOpen = true;
      await settler.query(
        "UPDATE validations SET status = 'completed', completed_at = now(), result = 'Won before off' WHERE id = $1",
        [value.pass.id],
      );
      await settler.query(
        "UPDATE validation_rounds SET status = 'settled', settled_at = now() WHERE id = $1",
        [value.pass.roundId],
      );
      await settler.query("COMMIT");
      settlerOpen = false;
      await holder.query("COMMIT");
      holderOpen = false;
      expect(await turningOffOutcome).toEqual([{ status: "fulfilled", value: undefined }]);

      expect(
        (await seeder.db.select().from(validations).where(eq(validations.id, value.pass.id)))[0],
      ).toMatchObject({ status: "completed", result: "Won before off" });
      expect(
        (
          await seeder.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, value.pass.roundId))
        )[0],
      ).toMatchObject({ status: "settled" });
      expect(
        (await seeder.db.select().from(tasks).where(eq(tasks.id, value.scaffold.taskId)))[0],
      ).toMatchObject({
        validationEffort: "off",
        automaticReverificationCutoffValidationNumber: value.pass.number,
      });
    } finally {
      await Promise.allSettled([
        ...(taskProbeOpen ? [taskProbe.query("ROLLBACK")] : []),
        ...(settlerOpen ? [settler.query("ROLLBACK")] : []),
        ...(holderOpen ? [holder.query("ROLLBACK")] : []),
      ]);
      await turningOffOutcome;
    }
  });

  it("lets exact approval cancel before a completion queued behind the same task lock", async () => {
    const value = await fixture();
    const approver = await env.session("approval writer");
    const taskHolder = await env.session("approval task holder");
    const completer = await env.session("approval completion contender");
    const credentials = {
      action: {
        kind: "approve_plan" as const,
        ownerKind: "plan" as const,
        ownerId: value.planId,
      },
      commandId: ulid(),
    };

    let taskHolderOpen = true;
    await taskHolder.query("BEGIN");
    await taskHolder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [
      value.scaffold.taskId,
    ]);
    const approval = taskOrchestrationRouter
      .createCaller(ctx(approver, value.scaffold))
      .approvePlan({
        projectId: value.scaffold.projectId,
        taskId: value.scaffold.taskId,
        validationRoundId: value.pass.roundId,
        ...credentials,
      });
    const approvalOutcome = Promise.allSettled([approval]);
    let completionOutcome:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof completeValidationPass>>>[]>
      | undefined;
    try {
      expect(await env.waitUntilBlocked(approver)).toContain(taskHolder.pid);

      const completion = completeValidationPass(completer.db, {
        validationId: value.pass.id,
        todoId: value.pass.assignmentTodoId,
        summary: "Completion racing approval",
        senderAgentId: value.worker.id,
        senderWire: value.worker.wireName,
        commandId: `completion-racing-approval:${value.pass.id}`,
      });
      completionOutcome = Promise.allSettled([completion]);
      expect(await env.waitUntilBlocked(completer)).not.toHaveLength(0);
      await taskHolder.query("COMMIT");
      taskHolderOpen = false;

      expect((await approvalOutcome)[0]).toMatchObject({
        status: "fulfilled",
        value: { ok: true },
      });
      expect(rejectedError((await completionOutcome)[0]).message).toMatch(
        /already cancelled|no longer open/,
      );
      expect(
        (
          await seeder.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, value.pass.roundId))
        )[0]?.status,
      ).toBe("cancelled");
      expect(
        (await seeder.db.select().from(plans).where(eq(plans.id, value.planId)))[0]?.approvalStatus,
      ).toBe("approved");
    } finally {
      if (taskHolderOpen) await taskHolder.query("ROLLBACK");
      await approvalOutcome;
      if (completionOutcome) await completionOutcome;
    }
  });
});
