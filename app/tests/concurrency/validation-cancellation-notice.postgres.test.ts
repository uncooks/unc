import { updateTaskPolicy } from "../helpers/fixtures";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { pendingAgentInputs, validationRounds } from "@/server/db/schema";
import { reportValidationCancellation } from "@/server/engine/validation-cancellation-notice";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";

describePostgres("goalie cancellation notice lock order", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "cancel-notice", schema: { kind: "app" } });
    seed = await env.session("cancellation notice seed");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });
  it("waits for the parent before locking the child and commits one durable receipt", async () => {
    const child = await scaffoldTask(seed.db, { withWorker: false, coordinatorState: "working" });
    const goal = await scaffoldTask(seed.db, {
      withWorker: false,
      coordinatorState: "working",
      taskNumber: 2,
      accountId: child.accountId,
      userId: child.userId,
    });
    await updateTaskPolicy(seed.db, goal.taskId, { kind: "goal", projectId: child.projectId });
    await updateTaskPolicy(seed.db, child.taskId, {
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
    });
    const result = await seedSubmittedResultV2(seed.db, child.taskId);
    const round = await seedValidationRound(seed.db, child, {
      target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
      status: "cancelled",
      settlementReason: "target lost authority",
      passes: [
        {
          kind: "result",
          status: "cancelled",
          requestedRoleId: child.workerRoleId,
          requestedRoleSlug: "worker",
          requesterKind: "goalie",
          requestedByAgentId: goal.coordinator.id,
          requesterTaskId: goal.taskId,
          purpose: "fresh",
          isReverification: false,
        },
      ],
    });
    const holder = await env.session("goal holder");
    const reporter = await env.session("cancellation reporter");
    const childWriter = await env.session("child writer");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [goal.taskId]);
    const reporting = reportValidationCancellation(reporter.db, child.taskId, {
      roundId: round.roundId,
      standalone: false,
    });
    try {
      expect(await env.waitUntilBlocked(reporter)).toContain(holder.pid);
      await childWriter.query("BEGIN");
      await childWriter.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT", [child.taskId]);
      await childWriter.query("COMMIT");
    } finally {
      await holder.query("COMMIT");
    }
    await reporting;
    const [receipt] = await seed.db
      .select()
      .from(validationRounds)
      .where(eq(validationRounds.id, round.roundId));
    expect(receipt?.noticeSentAt).not.toBeNull();
    const notices = await seed.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, `validation-round:${round.roundId}:settlement`));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ taskId: goal.taskId, targetAgentId: goal.coordinator.id });
    expect(notices[0]?.payload).toContain("target lost authority");
    await seed.db
      .delete(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, notices[0]?.id ?? "missing"));
    await reportValidationCancellation(reporter.db, child.taskId, {
      roundId: round.roundId,
      standalone: false,
    });
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(
          eq(pendingAgentInputs.notificationId, `validation-round:${round.roundId}:settlement`),
        ),
    ).toHaveLength(0);
  });
});
