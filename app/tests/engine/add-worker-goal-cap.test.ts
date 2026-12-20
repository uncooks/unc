import { updateTaskPolicy } from "../helpers/fixtures";
/**
 * B2: goalie live-agent budget on `mcpAddWorker` (engine/plan.ts).
 *
 * `add_worker` spawns immediately (bypassing the scheduler tick), so the goalie
 * is capped separately: when the acting coordinator is the goalie
 * (`session.isGoalie`), reject if the live agents ON THE GOAL TASK ITSELF + n
 * would exceed `GOALIE_LIVE_AGENT_CAP` (4 — the goalie plus 3 concurrent
 * which sizes child *task* dispatch, and it does not count an agent whose stop
 * is already requested. Child-task coordinators are NOT capped here — the
 * scheduler already bounds child tasks.
 *
 * A fresh worker sits `unknown` until the runtime reports it live, so the cap
 * also counts an `unknown` row whose spawn owner (the `agent_spawn_request`
 * that `mcpAssign` arms) is still pending: the slot is reserved the moment the
 * first call commits. No runtime is connected here: post-commit dispatch fails
 * and leaves the request to the sweeper, which is exactly the window the cap
 * has to cover.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";

import { and, eq } from "drizzle-orm";
import { agents, taskEffects, tasks } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import type { ScaffoldResult } from "../helpers/fixtures";
import type { TestDb } from "../helpers/db";

vi.mock("@/server/engine/lifecycle", { spy: true });
import { assertForkConfigAvailable } from "@/server/engine/lifecycle";
vi.mock("@/server/engine/user-signals", { spy: true });
import { publishCommittedTaskMutation } from "@/server/engine/user-signals";

import { mcpAddWorker } from "@/server/engine/plan";
import { formatGoalAgentCapRefusal } from "@/server/engine/messages";

beforeEach(() => {
  vi.mocked(assertForkConfigAvailable).mockResolvedValue(undefined);
  vi.mocked(publishCommittedTaskMutation).mockResolvedValue(undefined);
  process.env.VITEST = "true";
});

/** Add `n` extra live validator-ish agents to the goal task. */
async function insertLiveWorkers(
  db: TestDb,
  s: ScaffoldResult,
  n: number,
  opts?: { shutdownRequested?: boolean; prefix?: string },
): Promise<void> {
  const prefix = opts?.prefix ?? "validator_extra";
  for (let i = 0; i < n; i++) {
    await db.insert(agents).values({
      taskId: s.taskId,
      roleId: s.workerRoleId,
      state: "working",
      agentConfig: { type: "claude", model: "sonnet", effort: "medium" },
      worktreePath: `/${prefix}${String(i)}`,
      branchName: `b_${prefix}${String(i)}`,
      wireName: `${prefix}_${String(i)}`,
      instanceIndex: 100 + i + prefix.length,
      shutdownRequestedAt: opts?.shutdownRequested === true ? new Date() : null,
    });
  }
}

/** A goal task whose coordinator is the goalie, with `n` live workers alongside. */
async function scaffoldGoal(
  db: TestDb,
  opts?: { extraLive?: number },
): Promise<{ s: ScaffoldResult; session: ReturnType<typeof buildMcpSession> }> {
  const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
  await updateTaskPolicy(db, s.taskId, { kind: "goal" });
  // The worker `add_worker` names: shut down, so it holds no live slot.
  await db.insert(agents).values({
    taskId: s.taskId,
    roleId: s.workerRoleId,
    state: "idle",
    agentConfig: { type: "claude", model: "sonnet", effort: "medium" },
    worktreePath: "/worker",
    branchName: "b_worker",
    wireName: "worker",
    instanceIndex: 1,
    shutdownRequestedAt: new Date(),
  });
  if (opts?.extraLive) await insertLiveWorkers(db, s, opts.extraLive);
  const session = buildMcpSession(s, "coordinator", {
    isGoalie: true,
    taskKind: "goal",
    scopeTaskId: s.taskId,
  });
  return { s, session };
}

describe("mcpAddWorker — goalie live-agent budget", () => {
  it("admits the 3rd concurrent validator and rejects a 4th while it is still spawning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Goalie + 2 live validators = 3 live; +1 = 4, exactly the budget.
      const { session } = await scaffoldGoal(db, { extraLive: 2 });
      const result = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["a"],
      });
      expect(result.workers).toHaveLength(1);
      expect(result.workers[0]?.status).toBe("spawned");

      // The admitted row is still `unknown` (no runtime answered), but its
      // spawn request is pending: the slot is taken.
      const [fresh] = await db.select().from(agents).where(eq(agents.state, "unknown"));
      const admitted = fresh ?? expect.fail("the admitted worker row is missing");
      const owners = await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.effectKind, "agent_spawn_request"),
            eq(
              taskEffects.target,
              `${String(admitted.id)}:${String(admitted.executionGeneration)}`,
            ),
            eq(taskEffects.state, "pending"),
          ),
        );
      expect(owners).toHaveLength(1);

      // Now 4 reserved; a 4th validator would make 5 > 4 → reject.
      await expect(
        mcpAddWorker(db, session, { agent_id: "worker", n: 1, assignments: ["b"] }),
      ).rejects.toThrow(/goal concurrency cap/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses at the cap with the same text request_validation uses", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { session } = await scaffoldGoal(db, { extraLive: 3 });
      await expect(
        mcpAddWorker(db, session, { agent_id: "worker", n: 1, assignments: ["a"] }),
      ).rejects.toThrow(formatGoalAgentCapRefusal({ live: 4, requested: 1, cap: 4 }));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates a new instance in the freed slot without reusing the stopped row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { session } = await scaffoldGoal(db, { extraLive: 2 });
      const first = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["a"],
      });
      expect(first.workers[0]?.status).toBe("spawned");

      // A spawn owner that failed for good (or converged) no longer reserves
      // anything: the row is a dead `unknown` and the cap ignores it.
      await db
        .update(taskEffects)
        .set({ state: "dead" })
        .where(eq(taskEffects.effectKind, "agent_spawn_request"));

      const second = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["b"],
      });
      expect(second.workers).toEqual([
        { agent_id: expect.stringMatching(/^dev_\d+$/u) as string, status: "spawned" },
      ]);
      expect(second.workers[0]?.agent_id).not.toBe(first.workers[0]?.agent_id);
      const workers = await db.select().from(agents).where(eq(agents.taskId, session.taskId));
      expect(workers.filter((agent) => agent.wireName.startsWith("dev"))).toHaveLength(2);
      await expect(
        mcpAddWorker(db, session, { agent_id: "worker", n: 1, assignments: ["c"] }),
      ).rejects.toThrow(/goal concurrency cap/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an over-budget batch outright instead of truncating it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Solo goalie (1 live) + 4 requested = 5 > 4 → reject, no partial spawn.
      const { session } = await scaffoldGoal(db);
      await expect(
        mcpAddWorker(db, session, { agent_id: "worker", n: 4, assignments: ["a", "b", "c", "d"] }),
      ).rejects.toThrow(/goal concurrency cap/);
      const rows = await db.select().from(agents);
      expect(rows.filter((a) => a.wireName.startsWith("dev"))).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows another worker below the fixed goal budget", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // goal rejected this outright.
      const { session } = await scaffoldGoal(db, { extraLive: 1 });
      const result = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["a"],
      });
      expect(result.workers[0]?.status).toBe("spawned");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses another worker at the fixed goal budget", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { session } = await scaffoldGoal(db, { extraLive: 3 });
      await expect(
        mcpAddWorker(db, session, { agent_id: "worker", n: 1, assignments: ["a"] }),
      ).rejects.toThrow(/goal concurrency cap/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies the fixed goal budget", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { session } = await scaffoldGoal(db, { extraLive: 3 });
      await expect(
        mcpAddWorker(db, session, { agent_id: "worker", n: 1, assignments: ["a"] }),
      ).rejects.toThrow(/goal concurrency cap/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("frees the slot of a validator whose stop is already requested", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Goalie + 3 validators = full. `stop_agent` commits `shutdownRequestedAt`
      // before it returns, but the row keeps its `working` state until the
      // runtime's AgentExited lands — the replacement must not be rejected on a
      // slot that is already surrendered.
      const { s, session } = await scaffoldGoal(db, { extraLive: 2 });
      await insertLiveWorkers(db, s, 1, { shutdownRequested: true, prefix: "stopping" });

      const result = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["a"],
      });
      expect(result.workers[0]?.status).toBe("spawned");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("carries the goal's worker agent override onto the fresh validator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await scaffoldGoal(db);
      const goalOverride = { type: "codex" as const, model: "gpt-5", effort: "high" };
      await db
        .update(tasks)
        .set({ workerAgentOverrides: { [s.workerRoleId]: goalOverride } })
        .where(eq(tasks.id, s.taskId));

      const result = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 1,
        assignments: ["a"],
      });
      expect(result.workers).toHaveLength(1);
      const rows = await db.select().from(agents);
      const added = rows.filter((a) => a.wireName.startsWith("dev"));
      expect(added).toHaveLength(1);
      expect(added[0]?.agentConfig).toEqual(goalOverride);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT cap a non-goalie coordinator inside a goal subtree", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // 5 live agents — over the goalie budget — but the caller is a child-task
      // coordinator, not the goalie.
      const s = await scaffoldTask(db, {
        withWorker: true,
        coordinatorState: "working",
        workerState: "working",
      });

      await insertLiveWorkers(db, s, 3);
      const session = buildMcpSession(s, "coordinator", { isGoalie: false });

      const result = await mcpAddWorker(db, session, {
        agent_id: "worker",
        n: 2,
        assignments: ["a", "b"],
      });
      expect(result.workers).toHaveLength(2);
      expect(result.workers.every((w) => w.status === "spawned")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
