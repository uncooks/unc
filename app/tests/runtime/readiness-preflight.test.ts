import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, runtimes, taskEffects, tasks } from "@/server/db/schema";
import { assertForkConfigAvailable } from "@/server/engine/lifecycle";
import { isRuntimeConnectedDb, connectedRuntimeIdsDb } from "@/server/runtime/presence";
import { claimEffects } from "@/server/task-state/effects/claim";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";

const NOW = new Date("2030-01-02T10:00:00Z");

describe("cached model spawn preflight", () => {
  it("accepts family aliases, exact versions, standalone ids and fallback aliases without rewriting the selection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: fixture.accountId,
        availableAdapters: [
          {
            id: "codex",
            name: "Codex",
            models: [
              {
                efforts: [],
                id: "sol",
                family: "sol",
                version: "6",
                label: "Sol",
                resolvesTo: "gpt-6-sol",
              },
              { efforts: [], id: "gpt-6-sol", family: "sol", version: "6", label: "Sol 6" },
              { efforts: [], id: "gpt-5.5" },
            ],
          },
          {
            id: "claude",
            name: "Claude",
            models: [{ efforts: [], id: "opus", family: "opus", label: "Opus" }],
          },
        ],
      });
      await connectTestRuntime(db, runtimeId, { localReady: false });
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.taskId));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
      if (!task) throw new Error("missing scaffold task");
      const beforeAgents = await db.select().from(agents);
      const beforeEffects = await db.select().from(taskEffects);
      for (const model of ["sol", "gpt-6-sol", "gpt-5.5"]) {
        const config = { type: "codex" as const, model };
        await expect(assertForkConfigAvailable(db, task, config)).resolves.toBeUndefined();
        expect(config.model).toBe(model);
      }
      await expect(
        assertForkConfigAvailable(db, task, { type: "claude", model: "opus" }),
      ).resolves.toBeUndefined();
      await expect(
        assertForkConfigAvailable(db, task, { type: "codex", model: "gpt-99-sol" }),
      ).rejects.toThrow(/model "gpt-99-sol" is not available/);
      await expect(
        assertForkConfigAvailable(db, task, { type: "claude", model: "sol" }),
      ).rejects.toThrow(/model "sol" is not available/);
      await expect(
        assertForkConfigAvailable(db, task, { type: "opencode", model: "sol" }),
      ).rejects.toThrow(/adapter "opencode" is not available/);
      expect(await db.select().from(agents)).toEqual(beforeAgents);
      expect(await db.select().from(taskEffects)).toEqual(beforeEffects);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("90 second durable runtime presence and runtime-lane claims", () => {
  it.each([59, 60, 61, 75, 89, 90, 91])(
    "uses the same freshness boundary at lease age %i seconds",
    async (age) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, { withWorker: false });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: fixture.accountId,
        });
        const session = await connectTestRuntime(db, runtimeId, {
          now: new Date(NOW.getTime() - age * 1000),
        });
        const effectId = ulid();
        const activationId = ulid();
        await db.insert(taskEffects).values([
          {
            id: effectId,
            taskId: fixture.taskId,
            originCycle: 1,
            originKey: "readiness-lease",
            effectKind: "runtime_wake",
            target: String(fixture.coordinator.id),
            runtimeId,
            agentId: String(fixture.coordinator.id),
            executionGeneration: 0,
            spawnIncarnationId: crypto.randomUUID(),
            availableAt: NOW,
            payload: { reason: "readiness-test" },
          },
          {
            id: activationId,
            taskId: fixture.taskId,
            originCycle: 1,
            originKey: "readiness-activation",
            effectKind: "db_repair",
            target: String(fixture.coordinator.id),
            availableAt: NOW,
            payload: { repairKey: "conversation_wake:readiness" },
          },
        ]);
        const fresh = age < 90;
        expect(await isRuntimeConnectedDb(db, runtimeId, { now: NOW })).toBe(fresh);
        expect(await connectedRuntimeIdsDb(db, { runtimeIds: [runtimeId], now: NOW })).toEqual(
          fresh ? [runtimeId] : [],
        );
        const claimed = await claimEffects(db, {
          lane: "runtime",
          runtimeId,
          localSessions: [session],
          now: NOW,
          effectIds: [effectId, activationId],
          limit: 2,
        });
        expect(claimed.map((row) => row.id).sort()).toEqual(
          fresh ? [effectId, activationId].sort() : [],
        );
        for (const id of [effectId, activationId]) {
          const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
          expect(row?.state).toBe(fresh ? "leased" : "pending");
          expect(row?.attempts).toBe(fresh ? 1 : 0);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["disconnected", "missing identity", "wrong local connection", "wrong local sequence"])(
    "refuses %s despite a 75 second lease",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, { withWorker: false });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: fixture.accountId,
        });
        const session = await connectTestRuntime(db, runtimeId, {
          now: new Date(NOW.getTime() - 75_000),
        });
        if (reason === "disconnected")
          await db
            .update(runtimes)
            .set({ status: "disconnected" })
            .where(eq(runtimes.id, runtimeId));
        if (reason === "missing identity")
          await db
            .update(runtimes)
            .set({ activeConnectionId: null })
            .where(eq(runtimes.id, runtimeId));
        const effectId = ulid();
        await db.insert(taskEffects).values({
          id: effectId,
          taskId: fixture.taskId,
          originCycle: 1,
          originKey: "readiness-ineligible",
          effectKind: "runtime_wake",
          target: String(fixture.coordinator.id),
          runtimeId,
          agentId: String(fixture.coordinator.id),
          executionGeneration: 0,
          spawnIncarnationId: crypto.randomUUID(),
          availableAt: NOW,
          payload: { reason: "readiness-test" },
        });
        const local = {
          ...session,
          ...(reason === "wrong local connection" ? { connectionId: crypto.randomUUID() } : {}),
          ...(reason === "wrong local sequence"
            ? { activeConnectionSeq: session.activeConnectionSeq + 1 }
            : {}),
        };
        expect(
          await claimEffects(db, {
            lane: "runtime",
            runtimeId,
            localSessions: [local],
            now: NOW,
            effectIds: [effectId],
            limit: 1,
          }),
        ).toEqual([]);
        const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
        expect(row).toMatchObject({ state: "pending", attempts: 0, leaseToken: null });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
