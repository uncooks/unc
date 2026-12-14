import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { loadLatestContextLengths } from "@/server/engine/task-views";
import {
  eventToExtraSlices,
  insertTaskEventRow,
  insertTaskEventRowsUnpublished,
  mintTaskEventId,
} from "@/server/engine/events";
import { ulid } from "ulid";
import { DEFAULT_MODEL_COMPACTION_POLICY } from "@/lib/model-compaction-policy";
import { eq } from "drizzle-orm";
import { projectModels, projects } from "@/server/db/schema";
import {
  modelCompactionRowsSql,
  resolveModelCompactionPolicy,
  selectModelCompactionPolicy,
} from "@/server/engine/model-compaction-policy";

describe("agent-compaction-count", () => {
  /**
   * The compaction count rides the `ContextLength` payload rather than a column
   * of its own. These cases pin the two things that makes fragile: which row each
   * gauge is read from, and what tells an open sidebar to come back for it.
   */
  describe("agent compaction count", () => {
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let db: TestDb;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    });

    afterEach(async () => {
      await destroyTestDatabase(pglite);
    });

    async function seedContextLength(
      taskId: string,
      agentId: number,
      payload: { tokensUsed: number; tokensMax: number; compactions?: number },
    ) {
      await insertTaskEventRow(db, {
        taskId,
        agentId,
        eventType: "ContextLength",
        source: "runtime",
        payload: {
          type: "ContextLength",
          agentId: String(agentId),
          ...payload,
        },
      });
    }

    it("reports the count from the newest frame", async () => {
      const { taskId, coordinator } = await scaffoldTask(db);
      await seedContextLength(taskId, coordinator.id, {
        tokensUsed: 40_000,
        tokensMax: 200_000,
        compactions: 1,
      });
      await seedContextLength(taskId, coordinator.id, {
        tokensUsed: 90_000,
        tokensMax: 200_000,
        compactions: 2,
      });

      expect(await loadLatestContextLengths(db, taskId)).toEqual([
        { agentId: coordinator.id, tokensUsed: 90_000, tokensMax: 200_000, compactions: 2 },
      ]);
    });

    it("reads a frame written before the field existed as zero", async () => {
      const { taskId, coordinator } = await scaffoldTask(db);
      await seedContextLength(taskId, coordinator.id, { tokensUsed: 10, tokensMax: 200_000 });

      expect(await loadLatestContextLengths(db, taskId)).toEqual([
        { agentId: coordinator.id, tokensUsed: 10, tokensMax: 200_000, compactions: 0 },
      ]);
    });

    /**
     * A restart-then-resume emits the count with whatever occupancy the adapter
     * has cached, which is nothing. Reading both gauges off the newest row would
     * let those zeros stand in for the real sample and blank the readout.
     */
    it("keeps the last real context reading behind a windowless count frame", async () => {
      const { taskId, coordinator } = await scaffoldTask(db);
      await seedContextLength(taskId, coordinator.id, {
        tokensUsed: 120_000,
        tokensMax: 200_000,
        compactions: 1,
      });
      await seedContextLength(taskId, coordinator.id, {
        tokensUsed: 0,
        tokensMax: 0,
        compactions: 2,
      });

      expect(await loadLatestContextLengths(db, taskId)).toEqual([
        { agentId: coordinator.id, tokensUsed: 120_000, tokensMax: 200_000, compactions: 2 },
      ]);
    });

    it.each(["forward", "reverse"])(
      "breaks equal-timestamp ties for count and sized occupancy with %s insertion order",
      async (order) => {
        const { taskId, coordinator } = await scaffoldTask(db);
        const createdAt = new Date("2026-01-01T00:00:00.000Z");
        const frames = [
          { tokensUsed: 40_000, tokensMax: 100_000, compactions: 1 },
          { tokensUsed: 120_000, tokensMax: 200_000, compactions: 1 },
          { tokensUsed: 0, tokensMax: 0, compactions: 2 },
        ].map((payload) => ({
          id: mintTaskEventId(),
          taskId,
          agentId: coordinator.id,
          eventType: "ContextLength",
          source: "runtime" as const,
          payload: { type: "ContextLength" as const, agentId: String(coordinator.id), ...payload },
          createdAt,
        }));
        const ids = frames.map((frame) => frame.id);
        expect(ids).toEqual([...ids].sort());
        expect(new Set(ids).size).toBe(3);
        // Physical insertion order must not decide which equal-timestamp frame wins.
        await insertTaskEventRowsUnpublished(db, order === "reverse" ? frames.reverse() : frames);

        expect(await loadLatestContextLengths(db, taskId)).toEqual([
          { agentId: coordinator.id, tokensUsed: 120_000, tokensMax: 200_000, compactions: 2 },
        ]);
      },
    );

    /** opencode on a model the engine could not size never reports a window. */
    it("still reports an agent whose frames are all windowless", async () => {
      const { taskId, coordinator } = await scaffoldTask(db);
      await seedContextLength(taskId, coordinator.id, {
        tokensUsed: 0,
        tokensMax: 0,
        compactions: 3,
      });

      expect(await loadLatestContextLengths(db, taskId)).toEqual([
        { agentId: coordinator.id, tokensUsed: 0, tokensMax: 0, compactions: 3 },
      ]);
    });

    it("keeps agents apart", async () => {
      const scaffold = await scaffoldTask(db);
      const worker = scaffold.worker;
      if (!worker) throw new Error("scaffold worker missing");
      await seedContextLength(scaffold.taskId, scaffold.coordinator.id, {
        tokensUsed: 1,
        tokensMax: 200_000,
        compactions: 5,
      });
      await seedContextLength(scaffold.taskId, worker.id, {
        tokensUsed: 2,
        tokensMax: 200_000,
        compactions: 0,
      });

      const rows = await loadLatestContextLengths(db, scaffold.taskId);
      expect(new Map(rows.map((r) => [r.agentId, r.compactions]))).toEqual(
        new Map([
          [scaffold.coordinator.id, 5],
          [worker.id, 0],
        ]),
      );
    });

    /**
     * A reset starts a session whose adapter knows no window yet. Pairing its
     * first frame with the previous conversation's occupancy would report a
     * context percentage for a context that no longer exists.
     */
    it("does not carry context or count across a conversation reset", async () => {
      const { taskId, coordinator } = await scaffoldTask(db);
      await seedContextLength(taskId, coordinator.id, {
        tokensUsed: 120_000,
        tokensMax: 200_000,
        compactions: 4,
      });
      await insertTaskEventRow(db, {
        taskId,
        agentId: coordinator.id,
        eventType: "ConversationReset",
        source: "system",
        payload: { type: "ConversationReset" },
      });

      expect(await loadLatestContextLengths(db, taskId)).toEqual([]);

      await seedContextLength(taskId, coordinator.id, {
        tokensUsed: 0,
        tokensMax: 0,
        compactions: 1,
      });

      expect(await loadLatestContextLengths(db, taskId)).toEqual([
        { agentId: coordinator.id, tokensUsed: 0, tokensMax: 0, compactions: 1 },
      ]);
    });

    /**
     * A count-only frame has no `TokenUsage` behind it by construction, so
     * nothing else moves an agent column and nothing else would tell the open
     * sidebar to refetch. `usage` is the slice the client maps to
     * `task.agentSlice`.
     */
    it("names the usage slice so a count-only frame reaches an open sidebar", () => {
      expect(
        eventToExtraSlices({
          type: "ContextLength",
          agentId: "1",
          tokensUsed: 0,
          tokensMax: 0,
          compactions: 2,
        }),
      ).toEqual(["usage"]);
    });
  });
});

describe("model-compaction-policy", () => {
  describe("model compaction policy", () => {
    it("ranks CSV policies by matching entry length and breaks ties by filter text", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId } = await scaffoldTask(db);
        await db.insert(projectModels).values([
          { id: ulid(), projectId, modelMatch: "", autoCompactTokens: 200_000, maxCompactions: 2 },
          {
            id: ulid(),
            projectId,
            modelMatch: "sol, a-very-long-unrelated-model",
            autoCompactTokens: 400_000,
            maxCompactions: 4,
          },
          {
            id: ulid(),
            projectId,
            modelMatch: "gpt-6-sol, astra",
            autoCompactTokens: 500_000,
            maxCompactions: 5,
          },
          {
            id: ulid(),
            projectId,
            modelMatch: "astra, gpt-6-sol",
            autoCompactTokens: 600_000,
            maxCompactions: 6,
          },
          {
            id: ulid(),
            projectId,
            modelMatch: "gpt-6-sol-latest, astra",
            autoCompactTokens: 700_000,
            maxCompactions: 7,
            enabled: false,
          },
        ]);
        for (const model of ["gpt-6-sol-latest", "gpt-6-astra"]) {
          expect(await resolveModelCompactionPolicy(db, projectId, model)).toEqual({
            autoCompactTokens: 600_000,
            maxCompactions: 6,
          });
        }
        const foreign = await scaffoldTask(db);
        await db.insert(projectModels).values({
          id: ulid(),
          projectId: foreign.projectId,
          modelMatch: "gpt-6-sol-latest",
          autoCompactTokens: 900_000,
          maxCompactions: 9,
        });
        const [prepared] = await db
          .select({ rows: modelCompactionRowsSql(projectId) })
          .from(projects)
          .where(eq(projects.id, projectId));
        if (!prepared) throw new Error("Missing project preparation");
        for (const model of ["gpt-6-sol-latest", "gpt-6-astra", "gpt-6-luna"]) {
          expect(selectModelCompactionPolicy(prepared.rows, model)).toEqual(
            await resolveModelCompactionPolicy(db, projectId, model),
          );
        }
        expect(await resolveModelCompactionPolicy(db, projectId, "gpt-6-luna")).toEqual({
          autoCompactTokens: 200_000,
          maxCompactions: 2,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("uses the longest enabled literal substring and falls back when none match", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        const model = "anthropic/claude-opus-4-6";
        expect(await resolveModelCompactionPolicy(db, scaffold.projectId, model)).toEqual(
          DEFAULT_MODEL_COMPACTION_POLICY,
        );

        await db.insert(projectModels).values({
          id: ulid(),
          projectId: scaffold.projectId,
          modelMatch: "",
          autoCompactTokens: 200_000,
          maxCompactions: 2,
        });
        const id = ulid();
        await db.insert(projectModels).values({
          id,
          projectId: scaffold.projectId,
          modelMatch: "CLAUDE-OPUS",
          autoCompactTokens: 450_000,
          maxCompactions: 7,
        });
        expect(await resolveModelCompactionPolicy(db, scaffold.projectId, model)).toEqual({
          autoCompactTokens: 450_000,
          maxCompactions: 7,
        });
        expect(await resolveModelCompactionPolicy(db, scaffold.projectId, "other-model")).toEqual({
          autoCompactTokens: 200_000,
          maxCompactions: 2,
        });

        await db.update(projectModels).set({ enabled: false });
        expect(await resolveModelCompactionPolicy(db, scaffold.projectId, model)).toEqual(
          DEFAULT_MODEL_COMPACTION_POLICY,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
