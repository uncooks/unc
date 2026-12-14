import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { requestGoalChildResultChanges } from "@/server/engine/results/review";
import { scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import { seedResultAtAttemptFive } from "../helpers/result-fixtures";

describePostgres("goalie Result attempt cap under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "goalie_attempt_cap", schema: { kind: "app" } });
    seeder = await env.session("goalie attempt cap seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("locks the open Result while two fifth-attempt change requests are refused", async () => {
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber: 3101,
      taskSlug: "concurrent-fifth-attempt",
      coordinatorState: "idle",
    });
    const result = await seedResultAtAttemptFive(seeder.db, scaffold.taskId);
    for (const attemptId of result.attemptIds) {
      await seedValidationRound(seeder.db, scaffold, {
        target: { targetKind: "result", resultId: result.resultId, attemptId },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            requestedRoleId: scaffold.workerRoleId,
            requestedRoleSlug: "worker",
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
          },
        ],
      });
    }
    const holder = await env.session("fifth attempt holder");
    const first = await env.session("fifth attempt first");
    const second = await env.session("fifth attempt second");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM task_results WHERE id = $1 FOR UPDATE", [result.resultId]);
    const request = (session: PostgresSession, label: string) =>
      requestGoalChildResultChanges(session.db, {
        taskId: scaffold.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        goalTaskId: scaffold.taskId,
        goalieAgentId: scaffold.coordinator.id,
        targetCoordinatorAgentId: scaffold.coordinator.id,
        feedback: `Repair rejected ${label}`,
        commandId: `fifth-attempt-${label}-${ulid()}`,
        goalieProcess: { executionGeneration: 0, spawnIncarnationId: null },
      });
    const firstRequest = request(first, "first");
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const secondRequest = request(second, "second");
    expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
    const outcomes = Promise.allSettled([firstRequest, secondRequest]);
    await holder.query("COMMIT");

    const results = await outcomes;
    expect(results.map((entry) => entry.status)).toEqual(["rejected", "rejected"]);
    for (const entry of results) {
      if (entry.status !== "rejected") throw new Error("fifth attempt request unexpectedly won");
      expect(String(entry.reason)).toMatch(/request_changes_attempt_cap:attempt=5,cap=5/);
    }
    const rows = await env.readCommitted<{
      state: string;
      reviews: string;
      feedback_inputs: string;
    }>(
      `SELECT a.state,
              (SELECT count(*)::text FROM result_reviews rr WHERE rr.attempt_id = a.id) AS reviews,
              (SELECT count(*)::text FROM pending_agent_inputs pai
                WHERE pai.task_id = a.task_id AND pai.ref_id = a.id) AS feedback_inputs
         FROM result_attempts a WHERE a.id = $1`,
      [result.attemptId],
    );
    expect(rows[0]).toEqual({ state: "submitted", reviews: "0", feedback_inputs: "0" });
  });
});
