import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { memoryStages, projects, tasks } from "@/server/db/schema";
import {
  analyzeTaskMemoryHeads,
  publishTaskMemoryHeads,
  stageApplyHooks,
} from "@/server/engine/memory/stage-apply";
import {
  seedMemoryStageFixture,
  siblingMemoryStageFixture,
  seedSharedMemory,
  seedMemoryHeads,
} from "../helpers/memory-stage-postgres";
import { barrier, createPostgresTestEnv, describePostgres } from "../helpers/postgres";
import { expectRowLockWait } from "../helpers/postgres-lock-probes";
import type { PostgresSession, PostgresTestEnv } from "../helpers/postgres";

// Lock witnesses need two publishers inside the budget even on a two-core runner.
// Keep the real FIFO semaphore; CPU-derived admission is not the database lock under test.
vi.mock("@/server/scheduler/memory-work-budget", async (original) => {
  const actual = await original<typeof import("@/server/scheduler/memory-work-budget")>();
  const budget = new actual.MemoryWorkBudget(2);
  return {
    ...actual,
    memoryWorkBudget: budget,
    withMemoryWorkPermit: <T>(work: () => Promise<T>) => budget.run(work),
  };
});

vi.mock("@/server/engine/memory/embedding/embed", async (original) => ({
  ...(await original<typeof import("@/server/engine/memory/embedding/embed")>()),
  embed: (texts: readonly string[]) =>
    Promise.resolve(texts.map(() => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)))),
  embedOne: () => Promise.resolve(Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0))),
}));
const lease = { renew: () => Promise.resolve() };
describePostgres("goal memory head finalization", () => {
  let env: PostgresTestEnv, seed: PostgresSession, first: PostgresSession, second: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "goal-memory-finalization",
      schema: { kind: "app" },
    });
    seed = await env.session("goal seed");
    first = await env.session("first child publisher");
    second = await env.session("second child publisher");
  }, 180000);
  afterEach(() => {
    delete stageApplyHooks.beforePhaseBCommit;
    delete stageApplyHooks.afterPhaseA;
    delete stageApplyHooks.afterPrepareBatch;
  });
  afterAll(async () => env.destroy());

  it("serializes two child contributions on the goal row and retains both disjoint edits and origins", async () => {
    const goal = await seedMemoryStageFixture(seed);
    await seed.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.scaffold.taskId));
    const a = await siblingMemoryStageFixture(seed, goal, 2),
      b = await siblingMemoryStageFixture(seed, goal, 3);
    for (const child of [a, b])
      await seed.db
        .update(tasks)
        .set({ goalTaskId: goal.scaffold.taskId, parentTaskId: goal.scaffold.taskId })
        .where(eq(tasks.id, child.scaffold.taskId));
    const base = await seedSharedMemory(seed, goal, 1);
    await seedMemoryHeads(seed, a, [
      { seq: 1, base, content: "First child fact\nMiddle fact\nLast fact" },
    ]);
    await seedMemoryHeads(seed, b, [
      { seq: 1, base, content: "First fact\nMiddle fact\nSecond child fact" },
    ]);
    const destination = { goalTaskId: goal.scaffold.taskId };
    const analysisA = await analyzeTaskMemoryHeads(first.db, {
      ownerTaskId: a.scaffold.taskId,
      destination,
      lease,
    });
    const analysisB = await analyzeTaskMemoryHeads(second.db, {
      ownerTaskId: b.scaffold.taskId,
      destination,
      lease,
    });
    const entered = barrier(),
      release = barrier();
    stageApplyHooks.beforePhaseBCommit = async () => {
      entered.release();
      await release.wait;
    };
    const publishingA = publishTaskMemoryHeads(first.db, {
      ownerTaskId: a.scaffold.taskId,
      destination,
      ...analysisA,
      lease,
      assertOwner: () => Promise.resolve(),
    });
    const observed = Promise.allSettled([publishingA]);
    let publishingB: ReturnType<typeof publishTaskMemoryHeads> | undefined;
    let observedB:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof publishTaskMemoryHeads>>>[]>
      | undefined;
    try {
      await entered.wait;
      delete stageApplyHooks.beforePhaseBCommit;
      publishingB = publishTaskMemoryHeads(second.db, {
        ownerTaskId: b.scaffold.taskId,
        destination,
        ...analysisB,
        lease,
        assertOwner: () => Promise.resolve(),
      });
      observedB = Promise.allSettled([publishingB]);
      await expectRowLockWait(
        env,
        second,
        first,
        { table: "tasks", ids: [goal.scaffold.taskId] },
        { operation: publishingB },
      );
      expect(
        await env.readCommitted("SELECT content FROM memories WHERE id=$1", [base.id]),
      ).toEqual([{ content: base.content }]);
    } finally {
      delete stageApplyHooks.beforePhaseBCommit;
      release.release();
      await observed;
      if (observedB) await observedB;
    }
    expect(await publishingA).toEqual({ status: "applied" });
    expect(await publishingB).toEqual({ status: "applied" });
    expect(
      await env.readCommitted("SELECT content,status FROM memory_stages WHERE owner_task_id=$1", [
        goal.scaffold.taskId,
      ]),
    ).toEqual([{ content: "First child fact\nMiddle fact\nSecond child fact", status: "pending" }]);
    expect(
      await env.readCommitted(
        "SELECT origin_task_id FROM memory_stage_contributions WHERE goal_stage_id=(SELECT id FROM memory_stages WHERE owner_task_id=$1) ORDER BY origin_task_id",
        [goal.scaffold.taskId],
      ),
    ).toEqual(
      [a.scaffold.taskId, b.scaffold.taskId].sort().map((origin_task_id) => ({ origin_task_id })),
    );
    const goalAnalysis = await analyzeTaskMemoryHeads(first.db, {
      ownerTaskId: goal.scaffold.taskId,
      destination: "shared",
      lease,
    });
    expect(
      await publishTaskMemoryHeads(first.db, {
        ownerTaskId: goal.scaffold.taskId,
        destination: "shared",
        ...goalAnalysis,
        lease,
        assertOwner: () => Promise.resolve(),
      }),
    ).toEqual({ status: "applied" });
    expect(await env.readCommitted("SELECT content FROM memories WHERE id=$1", [base.id])).toEqual([
      { content: "First child fact\nMiddle fact\nSecond child fact" },
    ]);
  });

  it("recomputes prepared index settings after a second backend commits a chunk-setting change", async () => {
    const f = await seedMemoryStageFixture(seed),
      base = await seedSharedMemory(
        seed,
        f,
        1,
        "A reusable fact describing the runtime cache and its durable memory index.",
      );
    await seedMemoryHeads(seed, f, [
      {
        seq: 1,
        base,
        content:
          "An updated reusable fact describing the runtime cache and its durable memory index.",
      },
    ]);
    const entered = barrier(),
      release = barrier();
    stageApplyHooks.afterPrepareBatch = async () => {
      entered.release();
      await release.wait;
    };
    const analyzing = analyzeTaskMemoryHeads(first.db, {
      ownerTaskId: f.scaffold.taskId,
      destination: "shared",
      lease,
    });
    const observed = Promise.allSettled([analyzing]);
    try {
      await entered.wait;
      expect(await first.query("SELECT 1 AS free")).toEqual([{ free: 1 }]);
      await second.db
        .update(projects)
        .set({ memorySettings: { chunk: { minWords: 1000 } } })
        .where(eq(projects.id, f.scaffold.projectId));
    } finally {
      delete stageApplyHooks.afterPrepareBatch;
      release.release();
      await observed;
    }
    const stale = await analyzing;
    expect(stale.accepted[0]?.index?.chunks.length).toBeGreaterThan(0);
    expect(
      await publishTaskMemoryHeads(first.db, {
        ownerTaskId: f.scaffold.taskId,
        destination: "shared",
        ...stale,
        lease,
        assertOwner: () => Promise.resolve(),
      }),
    ).toEqual({ status: "applied" });
    expect(
      await env.readCommitted(
        "SELECT count(*)::int AS count FROM memory_chunks WHERE memory_id=$1",
        [base.id],
      ),
    ).toEqual([{ count: 0 }]);
    expect(
      (
        await seed.db
          .select()
          .from(memoryStages)
          .where(eq(memoryStages.ownerTaskId, f.scaffold.taskId))
      )[0]?.status,
    ).toBe("applied");
  });
});
