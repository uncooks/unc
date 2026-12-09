/**
 * A coordinator's `assign` racing a retire of the same worker.
 *
 * `assign` revives a stopped worker in the todo transaction
 * (`engine/todo-target-revival.ts`); `retireAgent` claims the row in one
 * transaction and releases its todos in a later one. Both take the task row
 * lock first, so they serialize on it. Whichever commits first, the task must
 * end in one of two states: a retired worker with no open todo and no queued
 * input, or a live worker holding the todo and its input.
 *
 * Each test holds the task row in a third session, queues the two writers
 * behind it in a known order (`waitUntilBlocked` on the first before starting
 * the second), then lets them run.
 */
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, tasks } from "@/server/db/schema";
import { mcpAssign } from "@/server/engine/todo-create";
import { retireAgent } from "@/server/engine/agent-retire";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("assign vs retire on the same worker", () => {
  let env: PostgresTestEnv;
  let taskNumber = 3_700;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "todo_revival_retire", schema: { kind: "app" } });
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  beforeEach(() => {
    process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
    process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  });

  async function seedWorker(
    seed: PostgresSession,
    stop: Partial<typeof agents.$inferInsert>,
  ): Promise<ScaffoldResult & { workerId: number }> {
    taskNumber += 1;
    const s = await scaffoldTask(seed.db, {
      withWorker: true,
      taskNumber,
      taskSlug: `revival-retire-${String(taskNumber)}`,
    });
    if (!s.worker) throw new Error("need a worker");
    await seed.db
      .update(agents)
      .set({ state: "unknown", pid: null, ...stop })
      .where(eq(agents.id, s.worker.id));
    return { ...s, workerId: s.worker.id };
  }

  /** Hold the task row until `release` is called. */
  function holdTask(holder: PostgresSession, taskId: string) {
    const locked = barrier();
    const release = barrier();
    const done = holder.db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for("update");
      locked.release();
      await release.wait;
    });
    return {
      locked: locked.wait,
      release: () => {
        release.release();
      },
      done,
    };
  }

  async function workerState(taskId: string, workerId: number) {
    const [worker] = await env.readCommitted<{
      intentional_stop_at: Date | null;
      stop_reason: string | null;
    }>("SELECT intentional_stop_at, stop_reason FROM agents WHERE id = $1", [workerId]);
    const open = await env.readCommitted<{ id: string }>(
      "SELECT id FROM todos WHERE task_id = $1 AND target_agent_id = $2 AND completed = false",
      [taskId, workerId],
    );
    const pending = await env.readCommitted<{ notification_id: string }>(
      "SELECT notification_id FROM pending_agent_inputs WHERE target_agent_id = $1",
      [workerId],
    );
    return { worker, open, pending };
  }

  it("re-retires and releases the todo when the revive commits first", async () => {
    const seed = await env.session("seed");
    const holder = await env.session("task holder");
    const assigner = await env.session("assign");
    const retirer = await env.session("retire");
    const s = await seedWorker(seed, {
      intentionalStopAt: new Date(),
      stopReason: RETIRED_STOP_REASON,
    });
    const [retiredSnapshot] = await seed.db.select().from(agents).where(eq(agents.id, s.workerId));
    if (!retiredSnapshot) throw new Error("worker missing");

    const hold = holdTask(holder, s.taskId);
    await hold.locked;
    const assign = mcpAssign(assigner.db, buildMcpSession(s, "coordinator"), {
      agent_id: "worker",
      content: "fix finding 885/1",
    }).then(
      () => null,
      (error: Error) => error,
    );
    expect(await env.waitUntilBlocked(assigner)).toContain(holder.pid);
    const retire = retireAgent(retirer.db, retiredSnapshot, {
      reason: "retired by coordinator",
      source: "agent",
    });
    await env.waitUntilBlocked(retirer);

    hold.release();
    await hold.done;
    await retire;
    const assignOutcome = await assign;

    // The assign either returned before the retire's claim, or its post-commit
    // delivery found the row retired again and said so. Never a silent success
    // over a dropped input.
    if (assignOutcome !== null) {
      expect(assignOutcome.message).toMatch(/todo #1 was created, but worker did not receive it/);
    }
    const { worker, open, pending } = await workerState(s.taskId, s.workerId);
    expect(worker?.stop_reason).toBe(RETIRED_STOP_REASON);
    expect(worker?.intentional_stop_at).not.toBeNull();
    expect(open).toEqual([]);
    expect(pending).toEqual([]);
  });

  it("keeps the revived worker's todo when the retire's claim commits first", async () => {
    const seed = await env.session("seed");
    const holder = await env.session("task holder");
    const assigner = await env.session("assign");
    const retirer = await env.session("retire");
    // A dead row with no stop marker: the retire buries it, then the assign
    // finds it retired and revives it before the retire's release runs.
    const s = await seedWorker(seed, {});
    const [deadSnapshot] = await seed.db.select().from(agents).where(eq(agents.id, s.workerId));
    if (!deadSnapshot) throw new Error("worker missing");

    const hold = holdTask(holder, s.taskId);
    await hold.locked;
    const retire = retireAgent(retirer.db, deadSnapshot, {
      reason: "retired by coordinator",
      source: "agent",
    });
    expect(await env.waitUntilBlocked(retirer)).toContain(holder.pid);
    const assign = mcpAssign(assigner.db, buildMcpSession(s, "coordinator"), {
      agent_id: "worker",
      content: "fix finding 885/1",
    });
    await env.waitUntilBlocked(assigner);

    hold.release();
    await hold.done;
    const [retired, assigned] = await Promise.all([retire, assign]);

    expect(retired.releasedCount).toBe(0);
    expect(assigned.queued).toBe(true);
    const { worker, open, pending } = await workerState(s.taskId, s.workerId);
    expect(worker).toEqual({ intentional_stop_at: null, stop_reason: null });
    expect(open).toHaveLength(1);
    expect(pending.map((row) => row.notification_id)).toEqual([`assignment:${assigned.todoId}`]);
  });
});
