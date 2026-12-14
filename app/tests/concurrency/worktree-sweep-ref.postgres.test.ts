import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ulid } from "ulid";
import { agents, runtimes } from "@/server/db/schema";
import { clearObservedWorktreeRef, type ObservedWorktreeRef } from "@/server/engine/worktree-sweep";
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

describePostgres("worktree stale-reference owner CAS", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let holder: PostgresSession;
  let clearer: PostgresSession;
  let fixture: ProjectFixture;
  let runtimeId: string;
  let agentId: number;
  let taskId: string;
  let observed: ObservedWorktreeRef;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "worktree-ref-cas", schema: { kind: "app" } });
    seed = await env.session("worktree ref seeder");
    holder = await env.session("replacement owner");
    clearer = await env.session("stale ref clearer");
    fixture = await seedProjectFixture(seed);
    taskId = await insertTaskWithBaselineState(seed, fixture, { number: 1 });
    runtimeId = `runtime-${ulid()}`;
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
      ],
    });
    const [agent] = await seed.db
      .insert(agents)
      .values({
        taskId,
        runtimeId,
        roleId: fixture.roleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/repos/worktrees/repo/owner-old",
        branchName: "owner",
        wireName: "coordinator",
        executionGeneration: 5,
        turnIncarnationId: "spawn-old",
      })
      .returning({ id: agents.id });
    if (!agent) throw new Error("agent insert failed");
    agentId = agent.id;
    observed = {
      agentId,
      runtimeId,
      agentState: "unknown",
      worktreePath: "/repos/worktrees/repo/owner-old",
      executionGeneration: 5,
      spawnIncarnationId: "spawn-old",
    };
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("preserves a replacement that wins between observation and clear, then clears an exact orphan ref", async () => {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [agentId]);

    const staleClear = clearObservedWorktreeRef(clearer.db, observed);
    expect(await env.waitUntilBlocked(clearer, { timeoutMs: 10_000 })).toContain(holder.pid);

    await holder.query(
      `UPDATE agents
          SET worktree_path = $2,
              execution_generation = $3,
              turn_incarnation_id = $4
        WHERE id = $1`,
      [agentId, "/repos/worktrees/repo/owner-new", 6, "spawn-new"],
    );
    await holder.query("COMMIT");

    await expect(staleClear).resolves.toBe(false);
    const replacement = await env.readCommitted<{
      worktree_path: string;
      execution_generation: number;
      turn_incarnation_id: string | null;
    }>(
      `SELECT worktree_path, execution_generation, turn_incarnation_id
         FROM agents WHERE id = $1`,
      [agentId],
    );
    expect(replacement[0]).toEqual({
      worktree_path: "/repos/worktrees/repo/owner-new",
      execution_generation: 6,
      turn_incarnation_id: "spawn-new",
    });

    await expect(
      clearObservedWorktreeRef(clearer.db, {
        ...observed,
        worktreePath: "/repos/worktrees/repo/owner-new",
        executionGeneration: 6,
        spawnIncarnationId: "spawn-new",
      }),
    ).resolves.toBe(true);
    const [cleared] = await clearer.db
      .select({ worktreePath: agents.worktreePath })
      .from(agents)
      .where(eq(agents.id, agentId));
    expect(cleared?.worktreePath).toBe("");
  });
  it("preserves an exact cleanup intent committed while the clear waits on the task lock", async () => {
    await seed.db
      .update(agents)
      .set({
        worktreePath: observed.worktreePath,
        executionGeneration: observed.executionGeneration,
        turnIncarnationId: observed.spawnIncarnationId,
        state: observed.agentState,
      })
      .where(eq(agents.id, agentId));
    await holder.query("BEGIN");
    try {
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [taskId]);
      const staleClear = clearObservedWorktreeRef(clearer.db, observed);
      const settled = Promise.allSettled([staleClear]);
      try {
        expect(await env.waitUntilBlocked(clearer, { timeoutMs: 10_000 })).toContain(holder.pid);
        await holder.query(
          `INSERT INTO task_effects (id, task_id, effect_kind, target, origin_cycle, payload)
           SELECT $1, $2, 'worktree_cleanup', $3, cycle, $4::jsonb
             FROM task_states WHERE task_id = $2`,
          [
            ulid(),
            taskId,
            String(agentId),
            JSON.stringify({
              runtimeId,
              worktreePath: observed.worktreePath,
              executionGeneration: observed.executionGeneration,
              spawnIncarnationId: observed.spawnIncarnationId,
            }),
          ],
        );
      } finally {
        await holder.query("COMMIT");
        await settled;
      }
      await expect(staleClear).resolves.toBe(false);
      const [retained] = await clearer.db
        .select({ worktreePath: agents.worktreePath })
        .from(agents)
        .where(eq(agents.id, agentId));
      expect(retained?.worktreePath).toBe(observed.worktreePath);
    } finally {
      await holder.query("ROLLBACK");
    }
  });
});
