import type { AppDb } from "@/server/db/client";
import { joinTaskPublicationTail, publishTaskEntitySources } from "@/server/engine/user-signals";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { collectTaskEntitySources } from "@/server/scheduler/dispatch-collection";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";

/**
 * Declare the dependency sources an owner write changed for a task. Inside a
 * collecting transaction a task entity mutation that locks the task takes them
 * into its frame; otherwise they publish after commit. A plain handle publishes
 * immediately.
 */
export async function declareTaskEntitySources(
  tx: AppDbOrTx,
  taskId: string,
  sources: readonly TaskEntityDependencySource[],
): Promise<void> {
  if (sources.length === 0) return;
  const publish = (
    db: AppDb,
    declared: readonly TaskEntityDependencySource[],
    authority?: Parameters<typeof publishTaskEntitySources>[2],
  ) => publishTaskEntitySources(db, [{ taskId, sources: declared }], authority);
  const joinOwnerRefill = (declared: readonly TaskEntityDependencySource[]) =>
    joinTaskPublicationTail(taskId, declared);
  if (collectTaskEntitySources(tx, taskId, sources, publish, joinOwnerRefill)) return;
  await publish(tx as AppDb, sources);
}
