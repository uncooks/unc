import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { plans } from "@/server/db/schema";
import { scheduleReverificationForTarget } from "@/server/engine/validation";
import { ValidationRoundRefusalError } from "@/server/engine/validation-rounds";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";

describePostgres("validation re-verification fan-out under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "validation_reverification",
      schema: { kind: "app" },
    });
    seeder = await env.session("re-verification seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("lets one of two schedulers create the target's single re-verification fan-out", async () => {
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber: 3201,
      taskSlug: "reverification-scheduler-race",
      taskStatus: "planning",
      coordinatorState: "idle",
      requirePlanApproval: true,
    });
    const topology = await createValidatorTopology(seeder.db, scaffold, {
      count: 1,
      state: "working",
      sessionIds: ["reverification-session"],
    });
    const validator = topology.validators[0];
    if (!validator) throw new Error("re-verification validator missing");
    const oldPlanId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, {
      taskId: scaffold.taskId,
      planId: oldPlanId,
      content: "Plan with an open finding",
    });
    await seeder.db
      .update(plans)
      .set({ isCurrent: false, approvalStatus: "rejected" })
      .where(eq(plans.id, oldPlanId));
    const currentPlanId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, {
      taskId: scaffold.taskId,
      planId: currentPlanId,
      content: "Repair plan ready for re-verification",
    });
    const original = await seedValidationRound(seeder.db, scaffold, {
      target: { targetKind: "plan", planId: oldPlanId },
      status: "settled",
      settlementReason: "finding reported",
      passes: [
        {
          kind: "plan",
          status: "completed",
          requestedRoleId: validator.roleId,
          requestedRoleSlug: validator.roleName,
          purpose: "fresh",
          isReverification: false,
          requesterKind: "system",
          requesterTaskId: scaffold.taskId,
          validatorAgentId: validator.agent.id,
          result: "One issue remains",
        },
      ],
    });
    const originalValidationId = original.passes[0]?.id;
    if (!originalValidationId) throw new Error("original validation pass missing");
    const finding = await seedValidationFinding(seeder.db, scaffold, {
      validationId: originalValidationId,
      severity: "MAJOR",
      title: "Repair this before approval",
      decision: "fix",
      decisionStatus: "none",
    });

    const holder = await env.session("re-verification task holder");
    const first = await env.session("re-verification scheduler first");
    const second = await env.session("re-verification scheduler second");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [scaffold.taskId]);
    const target = { kind: "plan" as const, taskId: scaffold.taskId, planId: currentPlanId };
    const firstSchedule = scheduleReverificationForTarget(first.db, {
      target,
      commandId: `reverify-first-${ulid()}`,
    });
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const secondSchedule = scheduleReverificationForTarget(second.db, {
      target,
      commandId: `reverify-second-${ulid()}`,
    });
    expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
    const outcomes = Promise.allSettled([firstSchedule, secondSchedule]);
    await holder.query("COMMIT");

    const results = await outcomes;
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const loser = results.find((result) => result.status === "rejected");
    if (loser?.status !== "rejected") throw new Error("one scheduler must lose admission");
    expect(loser.reason).toBeInstanceOf(ValidationRoundRefusalError);
    const rows = await env.readCommitted<{
      round_count: string;
      pass_count: string;
      reverify_count: string;
      bound_validation_id: string | null;
    }>(
      `SELECT
         (SELECT count(*)::text FROM validation_rounds
           WHERE task_id = $1 AND plan_id = $2 AND status = 'running') AS round_count,
         (SELECT count(*)::text FROM validations
           WHERE task_id = $1 AND plan_id = $2 AND status = 'running') AS pass_count,
         (SELECT count(*)::text FROM validations
           WHERE task_id = $1 AND plan_id = $2 AND purpose = 'reverify') AS reverify_count,
         (SELECT reverify_validation_id FROM validation_findings WHERE id = $3) AS bound_validation_id`,
      [scaffold.taskId, currentPlanId, finding.findingId],
    );
    expect(rows[0]).toMatchObject({
      round_count: "1",
      pass_count: "1",
      reverify_count: "1",
    });
    expect(rows[0]?.bound_validation_id).not.toBeNull();
  });
});
