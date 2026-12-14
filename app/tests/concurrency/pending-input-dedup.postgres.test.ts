import { afterAll, beforeAll, expect, it } from "vitest";
import { agents } from "@/server/db/schema";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

describePostgres("pending-input insert dedup", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ProjectFixture;
  let taskId: string;
  let firstAgentId: number;
  let secondAgentId: number;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "pending-input-dedup", schema: { kind: "app" } });
    seeder = await env.session("pending input dedup seeder");
    fixture = await seedProjectFixture(seeder);
    taskId = await insertTaskWithBaselineState(seeder, fixture, {
      number: 1,
      preserveCreationCard: true,
    });
    const inserted = await seeder.db
      .insert(agents)
      .values([
        {
          taskId,
          roleId: fixture.roleId,
          state: "idle",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/worktrees/dedup-a",
          branchName: "dedup-a",
          wireName: "dedup-a",
          instanceIndex: 1,
        },
        {
          taskId,
          roleId: fixture.roleId,
          state: "idle",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/worktrees/dedup-b",
          branchName: "dedup-b",
          wireName: "dedup-b",
          instanceIndex: 2,
        },
      ])
      .returning({ id: agents.id });
    if (!inserted[0] || !inserted[1]) throw new Error("agent insert returned too few rows");
    firstAgentId = inserted[0].id;
    secondAgentId = inserted[1].id;
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("converges concurrent notification and agent-scoped content identities", async () => {
    const left = await env.session("dedup left");
    const right = await env.session("dedup right");
    const insert = (
      session: PostgresSession,
      id: string,
      agentId: number,
      notificationId: string | null,
      contentHash: string | null,
    ) =>
      session.query(
        `INSERT INTO pending_agent_inputs
           (id, task_id, target_agent_id, payload, kind, notification_id, content_hash)
         VALUES ($1, $2, $3, 'same text', 'review_notice', $4, $5)
         ON CONFLICT DO NOTHING`,
        [id, taskId, agentId, notificationId, contentHash],
      );

    await Promise.all([
      insert(left, "notification-left", firstAgentId, "stable-notification", null),
      insert(right, "notification-right", firstAgentId, "stable-notification", null),
    ]);
    const notificationRows = await seeder.query<{ id: string }>(
      `SELECT id FROM pending_agent_inputs WHERE notification_id = 'stable-notification'`,
    );
    expect(notificationRows).toHaveLength(1);

    await Promise.all([
      insert(left, "content-left", firstAgentId, null, "same-content-hash"),
      insert(right, "content-right", firstAgentId, null, "same-content-hash"),
    ]);
    const firstAgentContent = await seeder.query<{ id: string }>(
      `SELECT id FROM pending_agent_inputs
       WHERE target_agent_id = $1 AND content_hash = 'same-content-hash'`,
      [firstAgentId],
    );
    expect(firstAgentContent).toHaveLength(1);
    const firstContentRow = firstAgentContent[0];
    if (!firstContentRow) throw new Error("content insert did not return a row");

    await insert(left, "content-other-agent", secondAgentId, null, "same-content-hash");
    const allContent = await seeder.query<{ id: string }>(
      `SELECT id FROM pending_agent_inputs WHERE content_hash = 'same-content-hash'`,
    );
    expect(allContent).toHaveLength(2);

    await seeder.query(`DELETE FROM pending_agent_inputs WHERE id = $1`, [firstContentRow.id]);
    await insert(right, "content-reinserted", firstAgentId, null, "same-content-hash");
    const reinserted = await seeder.query<{ id: string }>(
      `SELECT id FROM pending_agent_inputs
       WHERE target_agent_id = $1 AND content_hash = 'same-content-hash'`,
      [firstAgentId],
    );
    expect(reinserted).toEqual([{ id: "content-reinserted" }]);
  });
});
