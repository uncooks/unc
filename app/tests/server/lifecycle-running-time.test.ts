import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { agents, analyticsArchivedAgents, analyticsArchivedTasks } from "@/server/db/schema";
import type { AgentState } from "@/server/db/schema";
import { runningTimeFor, stoppedAtFor } from "@/server/db/lifecycle";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";

async function transition(db: AppDbOrTx, agentId: number, state: AgentState) {
  await db
    .update(agents)
    .set({ state, ...stoppedAtFor(state), ...runningTimeFor(state) })
    .where(eq(agents.id, agentId));
}

async function row(db: AppDbOrTx, agentId: number) {
  return must(
    (await db.select().from(agents).where(eq(agents.id, agentId)).limit(1))[0],
    "agent row",
  );
}

describe("runningTimeFor — running-time accumulator", () => {
  it("accumulates working time, keeps interval open on working→working, restarts on idle→working", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "x" });
      const { coordinatorAgentId: agentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Fresh agent: defaults.
      const fresh = await row(db, agentId);
      expect(fresh.runningMs).toBe(0);
      expect(fresh.runningSince).toBeNull();

      // idle → working: stamps a fresh runningSince, no accumulation yet.
      await transition(db, agentId, "working");
      const working = await row(db, agentId);
      expect(working.runningMs).toBe(0);
      expect(working.runningSince).not.toBeNull();
      const firstSince = new Date("2001-01-01T00:00:00.000Z").getTime();
      await db
        .update(agents)
        .set({ runningSince: new Date(firstSince) })
        .where(eq(agents.id, agentId));

      // working → working keeps the open interval (runningSince unchanged, no fold).
      await transition(db, agentId, "working");
      const stillWorking = await row(db, agentId);
      expect(stillWorking.runningMs).toBe(0);
      expect(must(stillWorking.runningSince, "runningSince").getTime()).toBe(firstSince);

      const idle = await fold("idle", 5);
      expect(idle.runningSince).toBeNull();
      const accumulated = idle.runningMs;

      // idle → working starts a fresh interval without touching the accumulator.
      await transition(db, agentId, "working");
      const reworking = await row(db, agentId);
      expect(reworking.runningMs).toBe(accumulated);
      expect(reworking.runningSince).not.toBeNull();

      const errored = await fold("errored", 3);
      expect(errored.runningSince).toBeNull();

      async function fold(state: AgentState, seconds: number) {
        return db.transaction(async (tx) => {
          await tx
            .update(agents)
            .set({
              runningSince: sql`date_trunc('milliseconds', now()) - ${seconds} * interval '1 second'`,
            })
            .where(eq(agents.id, agentId));
          const expected = must(
            (
              await tx
                .select({
                  ms: sql<number>`${agents.runningMs} + (extract(epoch from (now() - ${agents.runningSince})) * 1000)::bigint`.mapWith(
                    Number,
                  ),
                })
                .from(agents)
                .where(eq(agents.id, agentId))
            )[0],
            "expected fold",
          );
          await transition(tx, agentId, state);
          const folded = await row(tx, agentId);
          expect(folded.runningMs).toBe(expected.ms);
          return folded;
        });
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not subtract working time when runningSince is ahead of the transaction clock", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "x" });
      const {
        coordinatorAgentId: agentId,
        taskId,
        projectId,
      } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      for (const runningMs of [0, 1_500]) {
        await db.transaction(async (tx) => {
          await tx
            .update(agents)
            .set({
              state: "working",
              runningMs,
              runningSince: sql`date_trunc('milliseconds', now()) + interval '5 seconds'`,
            })
            .where(eq(agents.id, agentId));
          await transition(tx, agentId, "unknown");
          expect(await row(tx, agentId)).toMatchObject({ runningMs, runningSince: null });
        });
      }
      await expect(
        db.update(agents).set({ runningMs: -1 }).where(eq(agents.id, agentId)),
      ).rejects.toMatchObject({
        cause: { code: "23514", constraint: "agents_running_ms_nonnegative" },
      });
      await db.insert(analyticsArchivedTasks).values({ taskId, projectId });
      await expect(
        db.insert(analyticsArchivedAgents).values({
          agentId,
          taskId,
          createdAt: new Date(),
          runningMs: -1,
        }),
      ).rejects.toMatchObject({
        cause: { code: "23514", constraint: "analytics_archived_agents_running_ms_nonnegative" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not accumulate across non-running transitions (idle→dreaming)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: "x" });
      const { coordinatorAgentId: agentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      await transition(db, agentId, "idle");
      await transition(db, agentId, "dreaming");
      const dreaming = await row(db, agentId);
      expect(dreaming.runningMs).toBe(0);
      expect(dreaming.runningSince).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
