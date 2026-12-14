import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { todos } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { mcpAskAgent } from "@/server/engine/todo-create";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createPostgresTestEnv, describePostgres, type PostgresTestEnv } from "../helpers/postgres";

describePostgres("outstanding agent question guard", () => {
  let env: PostgresTestEnv;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "agent_question_guard", schema: { kind: "app" } });
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("serializes duplicate asks under the task lock and rejects the loser", async () => {
    const seed = await env.session("question-seed");
    const fixture = await scaffoldTask(seed.db, { withWorker: true, requirePlanApproval: false });
    if (!fixture.worker) throw new Error("expected worker");
    const caller = buildMcpSession(fixture, "coordinator");
    const input = { agent_id: fixture.worker.wireName, content: "Which version?" };
    const first = await env.session("question-first");
    const second = await env.session("question-second");
    const holder = await env.session("question-lock-holder");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.taskId]);

    // Both calls reach the production insert boundary while neither can insert.
    const runs = Promise.allSettled([
      mcpAskAgent(first.db, caller, input),
      mcpAskAgent(second.db, caller, { ...input, content: "Any update?" }),
    ]);
    try {
      expect((await env.waitUntilBlocked(first)).length).toBeGreaterThan(0);
      expect((await env.waitUntilBlocked(second)).length).toBeGreaterThan(0);
    } finally {
      await holder.query("COMMIT");
    }
    const results = await runs;
    const successes = results.filter((result) => result.status === "fulfilled");
    const failures = results.filter((result) => result.status === "rejected");
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    const winner = successes[0];
    const loser = failures[0];
    if (!winner || !loser) throw new Error("expected winner and loser");
    expect(loser.reason).toBeInstanceOf(McpToolError);
    expect((loser.reason as McpToolError).message).toBe(
      `You already have an outstanding question for this colleague: todo #${winner.value.id}. Continue independent work or end your turn; their response will be delivered when ready.`,
    );
    expect(
      await seed.db
        .select()
        .from(todos)
        .where(and(eq(todos.taskId, fixture.taskId), eq(todos.kind, "question"))),
    ).toHaveLength(1);
  }, 60_000);
});
