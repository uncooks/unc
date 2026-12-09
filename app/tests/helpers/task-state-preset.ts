import type { AppDb } from "@/server/db/client";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { createTaskEntityMutationBoundary } from "@/server/task-state/entity-mutation";
import {
  installTaskStateFixturePresetInTransaction,
  taskStateFixturePresetForLegacyStatus,
} from "@/server/task-state/fixture-preset";

export type NonCreatedTaskStatus =
  | "planning"
  | "running"
  | "review"
  | "completed"
  | "cancelled"
  | "failed";

export async function installLegacyTaskStatusPreset(
  db: AppDb,
  taskId: string,
  status: NonCreatedTaskStatus,
): Promise<{ revision: number; replayed: boolean }> {
  const previousDevSeed = process.env.DEV_SEED;
  process.env.DEV_SEED = "1";
  const boundary = createTaskEntityMutationBoundary({
    db,
    store: getTaskEntityStore(),
    publish: () => undefined,
  });
  boundary.evict([taskId]);
  try {
    const transaction = db.transaction((tx) =>
      boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
        const preset = await installTaskStateFixturePresetInTransaction(ownerTx, {
          taskId,
          preset: taskStateFixturePresetForLegacyStatus(status),
          expectedRevision: 1,
        });
        return {
          value: { revision: preset.revision, replayed: preset.replayed },
          sources: preset.replayed ? [] : (["reducer"] as const),
        };
      }),
    );
    return await boundary.settle(transaction, [taskId]);
  } finally {
    // Most fixture callers add more owner rows directly after choosing a
    // lifecycle state. Keep their next read cold instead of retaining a
    // snapshot those later fixture writes cannot update.
    boundary.evict([taskId]);
    if (previousDevSeed === undefined) delete process.env.DEV_SEED;
    else process.env.DEV_SEED = previousDevSeed;
  }
}
