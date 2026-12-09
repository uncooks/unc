import { getIntegrationProvider } from "../routing/registry";
import { refreshChannelStatusSnapshots } from "./status-snapshot";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { integrationStatusRefreshes, taskChannels, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";

/** Leaf-only demand. A caller taking task locks must own that prefix before writing this leaf. */
export async function requestChannelStatusRefresh(tx: AppDb | Tx, taskId: string): Promise<void> {
  await tx
    .insert(integrationStatusRefreshes)
    .values({ taskId })
    .onConflictDoUpdate({
      target: integrationStatusRefreshes.taskId,
      set: { updatedAt: dbNow() },
    });
}

/** Binding owners request leaf work without taking any task/channel locks. */
export async function requestBindingChannelStatusRefresh(
  tx: AppDb | Tx,
  binding: { projectId: string; provider: string; connectionKey: string },
): Promise<void> {
  const provider = getIntegrationProvider(binding.provider);
  const channels = await tx
    .select({ channel: taskChannels })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .where(
      and(
        eq(tasks.projectId, binding.projectId),
        eq(taskChannels.provider, binding.provider),
        ne(taskChannels.status, "closed"),
      ),
    )
    .orderBy(asc(taskChannels.taskId), asc(taskChannels.id));
  const taskIds = new Set(
    channels
      .filter(
        ({ channel }) =>
          provider.channelKinds?.[channel.kind]?.connectionKey(channel.coordinates) ===
          binding.connectionKey,
      )
      .map(({ channel }) => channel.taskId),
  );
  for (const taskId of taskIds) await requestChannelStatusRefresh(tx, taskId);
}

export function pendingChannelStatusRefreshes(db: AppDb, limit: number) {
  return db
    .select({ taskId: integrationStatusRefreshes.taskId })
    .from(integrationStatusRefreshes)
    .orderBy(asc(integrationStatusRefreshes.updatedAt), asc(integrationStatusRefreshes.taskId))
    .limit(limit);
}

export async function materializeChannelStatusRefresh(db: AppDb, taskId: string): Promise<void> {
  const byTask = eq(integrationStatusRefreshes.taskId, taskId);
  const outcome = await db.transaction<"busy" | "done">(async (tx) => {
    const task = tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, integrationStatusRefreshes.taskId))
      .for(TASK_ROW_LOCK, { skipLocked: true });
    const taskExists = tx
      .select({ one: sql`1` })
      .from(tasks)
      .where(eq(tasks.id, integrationStatusRefreshes.taskId));
    // An absent leaf never reaches the task lock. Keep task → leaf → channel order:
    // skip a busy task before taking the leaf lock; only an orphan needs no task lock.
    const [candidate] = await tx
      .select({
        taskId: sql<string | null>`(${task})`,
        taskExists: sql<boolean>`exists (${taskExists})`,
      })
      .from(integrationStatusRefreshes)
      .where(byTask);
    if (!candidate) return "done";
    if (candidate.taskId === null && candidate.taskExists) return "busy";

    const [demand] = await tx
      .select({ taskId: integrationStatusRefreshes.taskId })
      .from(integrationStatusRefreshes)
      .where(byTask)
      .for("update", { skipLocked: true });
    if (!demand) return "done";
    if (candidate.taskId !== null) {
      // Binding-policy demand also converges exact-message receipts on unchecked channels.
      await refreshChannelStatusSnapshots(tx, taskId, { refreshReceipts: true });
    }
    // A producer racing the delete writes fresh demand after this leaf lock releases.
    await tx.delete(integrationStatusRefreshes).where(byTask);
    return "done";
  });
  if (outcome !== "busy") return;

  // Rotate after the transaction without taking the task lock or waiting on a producer's leaf.
  const rotatable = db
    .select({ taskId: integrationStatusRefreshes.taskId })
    .from(integrationStatusRefreshes)
    .where(byTask)
    .for("update", { skipLocked: true });
  await db
    .update(integrationStatusRefreshes)
    .set({ updatedAt: dbNow() })
    .where(inArray(integrationStatusRefreshes.taskId, rotatable));
}
