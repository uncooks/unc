import { updateTaskPolicy } from "../helpers/fixtures";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agents } from "@/server/db/schema";
import { openRound } from "@/server/engine/validation-rounds";
import { createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("same-role goal reviewers with null reservations", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "goal_reviewer_selection",
      schema: { kind: "app" },
    });
    seeder = await env.session("seeder");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });

  it.each([1, 2])(
    "admits only available distinct reviewers with %i candidates under contention",
    async (count) => {
      const goal = await scaffoldTask(seeder.db, {
        taskNumber: 1,
        taskSlug: "goal",
        withWorker: false,
      });
      await updateTaskPolicy(seeder.db, goal.taskId, { kind: "goal" });
      const topology = await createValidatorTopology(seeder.db, goal, {
        freezeExecution: true,
        count: 1,
      });
      const reviewer = topology.validators[0];
      if (!reviewer) throw new Error("missing reviewer");
      const [row] = await seeder.db.select().from(agents).where(eq(agents.id, reviewer.agent.id));
      if (!row) throw new Error("missing reviewer row");
      if (count === 2)
        await seeder.db.insert(agents).values({
          ...row,
          id: undefined,
          lastLifecycleEventId: null,
          projectionUpdatedAt: null,
          wireName: "reviewer_two",
          instanceIndex: 2,
          sessionId: "second-review-session",
        });
      const targets = [];
      for (const number of [2, 3]) {
        const child = await scaffoldTask(seeder.db, {
          accountId: goal.accountId,
          userId: goal.userId,
          taskNumber: number,
          taskSlug: `child-${number}`,
          withWorker: false,
        });
        await updateTaskPolicy(seeder.db, child.taskId, {
          projectId: goal.projectId,
          goalTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
        });
        targets.push({
          kind: "result" as const,
          taskId: child.taskId,
          ...(await seedSubmittedResultV2(seeder.db, child.taskId)),
        });
      }
      const one = targets[0];
      const two = targets[1];
      if (!one || !two) throw new Error("missing children");
      const requester = {
        kind: "goalie" as const,
        validatorOwnerTaskId: goal.taskId,
        requesterTaskId: goal.taskId,
        requestedByAgentId: goal.coordinator.id,
      };
      const holder = await env.session("selection holder");
      const first = await env.session("first admission");
      const second = await env.session("second admission");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [goal.taskId]);
      const a = openRound(first.db, {
        target: one,
        requester,
        passes: [{ assignment: "First child" }],
      });
      const aResult = a.then(
        (value) => ({ ok: true as const, value }),
        (error: Error) => ({ ok: false as const, error }),
      );
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      const b = openRound(second.db, {
        target: two,
        requester,
        passes: [{ assignment: "Second child" }],
      });
      const bResult = b.then(
        (value) => ({ ok: true as const, value }),
        (error: Error) => ({ ok: false as const, error }),
      );
      try {
        expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
      } finally {
        await holder.query("COMMIT");
      }
      const results = await Promise.all([aResult, bResult]);
      expect(results.filter((result) => result.ok)).toHaveLength(count);
      const rows = await env.readCommitted<{
        validator_agent_id: number;
        reserved_runtime_id: string | null;
        status: string;
      }>(
        "SELECT validator_agent_id, reserved_runtime_id, status FROM validations WHERE requester_task_id = $1",
        [goal.taskId],
      );
      expect(rows).toHaveLength(count);
      expect(new Set(rows.map((row) => row.validator_agent_id)).size).toBe(count);
      expect(
        rows.every((row) => row.reserved_runtime_id === null && row.status === "running"),
      ).toBe(true);
      const rounds = await env.readCommitted<{ count: string }>(
        "SELECT count(*)::text AS count FROM validation_rounds WHERE task_id IN ($1, $2)",
        [one.taskId, two.taskId],
      );
      expect(rounds[0]?.count).toBe(String(count));
    },
  );
});
