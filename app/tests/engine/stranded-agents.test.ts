import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { agents } from "@/server/db/schema";
import { sweepStrandedAgents } from "@/server/engine/stranded-agents";
import * as retirement from "@/server/engine/agent-retire";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { strandedRepairValues } from "@/server/scheduler/due-work-producers";

const start = new Date("2030-01-01T00:00:00Z");
afterEach(() => vi.restoreAllMocks());

it("backs off runtime-attached retirement failures to give-up across passes", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const task = await scaffoldTask(db, { withWorker: false });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: task.accountId,
    });
    await db
      .update(agents)
      .set({ runtimeId, pid: null, intentionalStopAt: new Date(start.getTime() - 300_001) })
      .where(eq(agents.id, task.coordinator.id));
    const retire = vi
      .spyOn(retirement, "retireAgent")
      .mockRejectedValue(new Error("retire unavailable"));
    const read = async () =>
      (await db.select().from(agents).where(eq(agents.id, task.coordinator.id)))[0];
    let at = start;
    for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000]) {
      const result = await sweepStrandedAgents(db, { runtimeId, now: at });
      expect(result.dispositions).toMatchObject([
        { agentId: task.coordinator.id, disposition: "failed" },
      ]);
      const next = new Date(at.getTime() + delay);
      expect(result.nextDueAt).toEqual(next);
      expect(await read()).toMatchObject({
        state: "working",
        strandedRepairRetryFirstFailedAt: start,
        strandedRepairRetryNotBefore: next,
      });
      const calls = retire.mock.calls.length;
      await sweepStrandedAgents(db, { runtimeId, now: new Date(next.getTime() - 1) });
      expect(retire).toHaveBeenCalledTimes(calls);
      at = next;
    }
    // Projection demand keeps the occurrence's retry clock.
    await db
      .update(agents)
      .set(strandedRepairValues(start))
      .where(eq(agents.id, task.coordinator.id));
    expect((await read())?.strandedRepairRetryFirstFailedAt).toEqual(start);
    await sweepStrandedAgents(db, { runtimeId, now: new Date(start.getTime() + RETRY_GIVE_UP_MS) });
    expect(await read()).toMatchObject({
      state: "working",
      strandedRepairAt: null,
      strandedRepairRetryGaveUpAt: new Date(start.getTime() + RETRY_GIVE_UP_MS),
    });
    const calls = retire.mock.calls.length;
    await sweepStrandedAgents(db, {
      runtimeId,
      now: new Date(start.getTime() + RETRY_GIVE_UP_MS + 300000),
    });
    expect(retire).toHaveBeenCalledTimes(calls);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("returns an exact-agent retirement failure for its due-work completion", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const task = await scaffoldTask(db, { withWorker: false });
    await db
      .update(agents)
      .set({ pid: null, intentionalStopAt: new Date(start.getTime() - 300_001) })
      .where(eq(agents.id, task.coordinator.id));
    const error = new Error("retire unavailable");
    vi.spyOn(retirement, "retireAgent").mockRejectedValue(error);
    expect(
      (await sweepStrandedAgents(db, { runtimeId: null, agentId: task.coordinator.id, now: start }))
        .dispositions,
    ).toEqual([{ agentId: task.coordinator.id, disposition: "failed", error }]);
    expect(
      (await db.select().from(agents).where(eq(agents.id, task.coordinator.id)))[0]
        ?.strandedRepairRetryAttempts,
    ).toBe(0);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("resets retirement retry metadata after the lifecycle owner retires the agent", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const task = await scaffoldTask(db, { withWorker: false });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: task.accountId,
    });
    await db
      .update(agents)
      .set({
        runtimeId,
        pid: null,
        intentionalStopAt: new Date(start.getTime() - 300_001),
        strandedRepairRetryAttempts: 2,
        strandedRepairRetryFirstFailedAt: new Date(start.getTime() - 10000),
        strandedRepairRetryNotBefore: start,
        strandedRepairRetryLastError: "earlier failure",
      })
      .where(eq(agents.id, task.coordinator.id));
    expect((await sweepStrandedAgents(db, { runtimeId, now: start })).dispositions).toMatchObject([
      { agentId: task.coordinator.id, disposition: "retired" },
    ]);
    expect(
      (await db.select().from(agents).where(eq(agents.id, task.coordinator.id)))[0],
    ).toMatchObject({
      state: "unknown",
      strandedRepairRetryAttempts: 0,
      strandedRepairRetryFirstFailedAt: null,
      strandedRepairRetryNotBefore: null,
      strandedRepairRetryGaveUpAt: null,
      strandedRepairRetryLastError: null,
    });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("keeps same-generation marker demand and resets only a changed stop occurrence", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const task = await scaffoldTask(db, { withWorker: false });
    const [agent] = await db.select().from(agents).where(eq(agents.id, task.coordinator.id));
    if (!agent) throw new Error("agent missing");
    const marker = new Date(start.getTime() - 300000);
    const gaveUp = new Date(start.getTime() + RETRY_GIVE_UP_MS);
    await db
      .update(agents)
      .set({
        intentionalStopAt: marker,
        strandedRepairAt: null,
        strandedRepairRetryAttempts: 10,
        strandedRepairRetryFirstFailedAt: start,
        strandedRepairRetryGaveUpAt: gaveUp,
        strandedRepairClaimToken: "old-episode",
        strandedRepairClaimUntil: new Date(gaveUp.getTime() + 60000),
      })
      .where(eq(agents.id, task.coordinator.id));
    const { strandedRepairEpisodeValues } = await import("@/server/scheduler/stranded-retry");
    await db
      .update(agents)
      .set({
        intentionalStopAt: marker,
        executionGeneration: agent.executionGeneration,
        ...strandedRepairEpisodeValues({
          intentionalStopAt: marker,
          executionGeneration: agent.executionGeneration,
        }),
      })
      .where(eq(agents.id, task.coordinator.id));
    expect(
      (await db.select().from(agents).where(eq(agents.id, task.coordinator.id)))[0],
    ).toMatchObject({
      strandedRepairAt: null,
      strandedRepairRetryAttempts: 10,
      strandedRepairRetryFirstFailedAt: start,
      strandedRepairRetryGaveUpAt: gaveUp,
      strandedRepairClaimToken: "old-episode",
    });
    const newMarker = new Date(marker.getTime() + 1);
    await db
      .update(agents)
      .set({
        intentionalStopAt: newMarker,
        ...strandedRepairEpisodeValues({ intentionalStopAt: newMarker }),
      })
      .where(eq(agents.id, task.coordinator.id));
    expect(
      (await db.select().from(agents).where(eq(agents.id, task.coordinator.id)))[0],
    ).toMatchObject({
      intentionalStopAt: newMarker,
      strandedRepairRetryAttempts: 0,
      strandedRepairRetryFirstFailedAt: null,
      strandedRepairRetryGaveUpAt: null,
      strandedRepairClaimToken: null,
      strandedRepairClaimUntil: null,
    });
  } finally {
    await destroyTestDatabase(pglite);
  }
});
