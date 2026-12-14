import { recordHumanTaskAction, type HumanTaskAction } from "@/server/engine/task-participants";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { Tx } from "@/server/task-state/tx";

/**
 * Join a standalone human action to its existing collecting owner transaction.
 * Call after its full task-lock prefix and subordinate owner writes, keeping
 * cursor allocation last in the owner lock chain. Re-locking an already-held
 * task is safe after subordinate locks. Text-bearing seams may pass mentionSource.
 * The boundary allocates a durable cursor only when the entity changes.
 */
export async function recordHumanTaskActionInEntityMutation(
  tx: Tx,
  input: HumanTaskAction,
): Promise<void> {
  const boundary = productionTaskEntityMutationBoundary();
  const commit = await boundary.mutateInTransaction(tx, input.taskId, async (tx) => {
    await recordHumanTaskAction(tx, input);
    return { value: undefined, sources: [] };
  });
  boundary.publishAfterCommit(tx, commit, [input.taskId], "human-action", async () => {
    // Entity frames and notification snapshots are the complete publication.
  });
}
