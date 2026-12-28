import { eq } from "drizzle-orm";
import { taskEntitySchema } from "@/lib/task-state/entity";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { withPublicationBatch } from "@/server/replica/publication-batch";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import {
  TASK_ENTITY_FIELDS,
  TASK_ENTITY_INTERNAL_FIELDS,
} from "@/server/task-state/entity-dependencies";
import { describe, expect, it, vi } from "vitest";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { taskEntityLazySliceEnum, type TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import {
  reconcileTaskEntityFrame,
  type TaskEntityFrameReconcileDependencies,
} from "@/lib/task-entity-frame-reconcile";
import type { TaskEntity } from "@/lib/task-state/entity";
import { tasks } from "@/server/db/schema";
import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import type * as EntityPublication from "@/server/task-state/entity-publication";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { taskEntityFixture } from "../helpers/task-entity";

const published = vi.hoisted((): TaskEntityChangeFrame[] => []);

// Every module copy gets this factory, so both copies publish into one list.
vi.mock("@/server/task-state/entity-publication", async (importOriginal) => {
  const actual = await importOriginal<typeof EntityPublication>();
  return {
    ...actual,
    publishTaskEntityMutationFrame: (
      _db: Parameters<typeof actual.publishTaskEntityMutationFrame>[0],
      input: Parameters<typeof actual.publishTaskEntityMutationFrame>[1],
    ) => {
      published.push(actual.taskEntityChangeFrameFromMutation(input));
      return Promise.resolve();
    },
  };
});

type UserSignals = typeof import("@/server/engine/user-signals");

async function renameThrough(copy: UserSignals, db: TestDb, taskId: string, title: string) {
  const boundary = copy.productionTaskEntityMutationBoundary(db);
  await boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
        await ownerTx.update(tasks).set({ title }).where(eq(tasks.id, taskId));
        return { value: null, sources: ["tasks.title"] };
      }),
    ),
    [taskId],
  );
}

/** The effect-settle shape: the owner already advanced the cursor, the boundary adopts it. */
async function settleCommittedThrough(
  copy: UserSignals,
  db: TestDb,
  target: { taskId: string; projectId: string },
  title: string,
) {
  const boundary = copy.productionTaskEntityMutationBoundary(db);
  await boundary.settle(
    db.transaction(async (tx) => {
      await tx.update(tasks).set({ title }).where(eq(tasks.id, target.taskId));
      registerTaskCardUpsert(tx, target, { touchUpdatedAt: false, boundaryFrame: true });
      return boundary.captureCommittedBatchInTransaction(tx, [
        { taskId: target.taskId, sources: ["tasks.title"] },
      ]);
    }),
    [target.taskId],
  );
}

describe("process-wide task entity store", () => {
  it("coalesces committed refills into one gap that heals and invalidates all lazy slices", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const signals = await import("@/server/engine/user-signals");
      await renameThrough(signals, db, fixture.taskId, "baseline");
      const before = taskEntitySchema.parse(getTaskEntityStore().get(fixture.taskId)?.entity);
      published.length = 0;
      await withPublicationBatch(db, async () => {
        for (const mutation of [
          {
            values: { title: "intermediate", progressPct: 25, progressNote: "retained" },
            sources: ["tasks.title", "tasks.progress"] as const,
          },
          {
            values: { title: "latest", slug: "latest-slug" },
            sources: ["tasks.title", "tasks.identity"] as const,
          },
        ]) {
          await db.transaction(async (tx) => {
            await tx.update(tasks).set(mutation.values).where(eq(tasks.id, fixture.taskId));
            registerTaskCardUpsert(
              tx,
              {
                taskId: fixture.taskId,
                projectId: fixture.projectId,
              },
              { touchUpdatedAt: false, boundaryFrame: true },
            );
          });
          await signals.publishCommittedTaskMutationWithoutPreImage(db, {
            taskId: fixture.taskId,
            signals: [{ tag: "taskChanged" }],
            entitySources: mutation.sources,
          });
        }
      });
      const fresh = await db.transaction((tx) =>
        recomputeTaskEntityFields(tx, fixture.taskId, {
          entityFields: TASK_ENTITY_FIELDS,
          internalFields: TASK_ENTITY_INTERNAL_FIELDS,
        }),
      );
      const after = taskEntitySchema.parse(fresh?.entity);
      expect(published).toHaveLength(1);
      const frame = published[0];
      if (!frame || before.version === null || after.version === null)
        throw new Error("Missing coalesced proof");
      expect(frame.fromVersion).toBeNull();
      expect(frame.toVersion).toBeGreaterThan(before.version + 1);
      expect(frame.toVersion).toBe(after.version);
      expect({ ...frame.entity, version: frame.toVersion }).toEqual(after);
      expect(frame.lazySlices).toEqual(taskEntityLazySliceEnum);
      expect(frame.actions).toEqual(["task.actions"]);
      expect(frame.agentPatch).toBeUndefined();
      const cache = new TaskEntityCache();
      cache.hydrate("list", "list", { projectId: fixture.projectId }, [before]);
      const fetchEntity = vi.fn(() => Promise.resolve(after));
      const invalidateActions = vi.fn();
      const invalidateSlice = vi.fn();
      expect(
        await reconcileTaskEntityFrame(
          {
            cache,
            fetchEntity,
            invalidateActions,
            invalidateSlice,
            invalidateChildren: vi.fn(),
            invalidateDoneReads: () => undefined,
          },
          frame,
        ),
      ).toBe("mismatch");
      const scope = { projectId: fixture.projectId, taskId: fixture.taskId };
      expect(fetchEntity).toHaveBeenCalledExactlyOnceWith(scope);
      expect(invalidateActions).toHaveBeenCalledExactlyOnceWith(scope, after.version);
      // Usage shares the agents query.
      expect(invalidateSlice).toHaveBeenCalledTimes(taskEntityLazySliceEnum.length - 1);
      for (const slice of taskEntityLazySliceEnum.filter((slice) => slice !== "usage")) {
        expect(invalidateSlice).toHaveBeenCalledWith(scope, slice, expect.any(Set), after.version);
      }
      expect(cache.get(fixture.taskId)).toEqual(after);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps frames contiguous across two module copies, so the browser never heals", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const target = { taskId: fixture.taskId, projectId: fixture.projectId };
      const startRef = await db.transaction(
        async (tx) =>
          await Promise.resolve(
            registerTaskCardUpsert(tx, target, { touchUpdatedAt: false, boundaryFrame: true }),
          ),
      );
      const startVersion = startRef.value;
      if (startVersion === null) throw new Error("Dropped start cursor");

      // `server.ts` and the Next route bundle each load their own module graph.
      const tRpcSide = await import("@/server/engine/user-signals");
      vi.resetModules();
      const schedulerSide = await import("@/server/engine/user-signals");
      expect(schedulerSide.productionTaskEntityMutationBoundary(db)).not.toBe(
        tRpcSide.productionTaskEntityMutationBoundary(db),
      );

      published.length = 0;
      await renameThrough(schedulerSide, db, fixture.taskId, "scheduler warm");
      for (const title of ["first edit", "second edit", "third edit"]) {
        await renameThrough(tRpcSide, db, fixture.taskId, title);
      }
      await settleCommittedThrough(schedulerSide, db, target, "settled effect");

      const [owner] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId));
      expect(published.map(({ fromVersion, toVersion }) => [fromVersion, toVersion])).toEqual(
        published.map((_, index) => [startVersion + index, startVersion + index + 1]),
      );
      expect(published.at(-1)?.toVersion).toBe(owner?.version);

      const cache = new TaskEntityCache();
      cache.hydrate("list", "list", { projectId: fixture.projectId }, [
        taskEntityFixture(fixture.taskId, {
          projectId: fixture.projectId,
          version: startVersion,
        }),
      ]);
      const fetchEntity = vi.fn((): Promise<TaskEntity | null> => Promise.resolve(null));
      const deps: TaskEntityFrameReconcileDependencies = {
        cache,
        fetchEntity,
        invalidateActions: vi.fn(),
        invalidateSlice: vi.fn(),
        invalidateChildren: vi.fn(),
        invalidateDoneReads: () => undefined,
      };
      for (const frame of published) {
        expect(await reconcileTaskEntityFrame(deps, frame)).toBe("applied");
      }
      expect(fetchEntity).not.toHaveBeenCalled();
      expect(cache.effectiveVersion(fixture.taskId)).toBe(owner?.version);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
