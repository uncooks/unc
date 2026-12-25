import { asc, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  pendingInputCancellations,
  projectIntegrations,
  runtimes,
  tasks,
} from "@/server/db/schema";
import { publishTaskEntitySources } from "@/server/engine/user-signals";
import type { ValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import {
  readRuntimeDeletionTaskIds,
  terminalizeValidationReservationsForRuntimesInTransaction,
} from "@/server/engine/validation-rounds";
import { deleteSecrets } from "@/server/kbs/secrets-store";
import { armStrandedRepairForRuntimes } from "@/server/scheduler/due-work-producers";
import type { Tx } from "@/server/task-state/tx";
import { lockRuntimeAuthorityGates } from "./authority-gate";
import { invalidateRuntimeSocketAuthority } from "./connection";

interface RuntimeDeletionRow {
  id: string;
  accountId: string | null;
  activeConnectionId: string | null;
  activeConnectionSeq: number | null;
}

export interface LockedRuntimeDeletion {
  runtimes: readonly RuntimeDeletionRow[];
  /** Include these in the parent-first lock set if the caller also owns task writes. */
  taskIds: readonly string[];
}

class RuntimeDeletionBindingsChanged extends Error {
  readonly code = "40001";
}

/** Acquire deletion locks before the caller's member and task owner locks. */
export async function lockRuntimeDeletion(
  tx: Tx,
  runtimeIds: readonly string[],
): Promise<LockedRuntimeDeletion> {
  const ids = [...new Set(runtimeIds)].sort();
  if (ids.length === 0) return { runtimes: [], taskIds: [] };

  await lockRuntimeAuthorityGates(tx, ids, "update");
  // Directory binding writes acquire the binding before checking runtime reachability.
  const bindingQuery = () =>
    tx
      .select({ id: projectIntegrations.id })
      .from(projectIntegrations)
      .where(inArray(projectIntegrations.runtimeId, ids))
      .orderBy(asc(projectIntegrations.id));
  const bindings = new Set((await bindingQuery().for("update")).map(({ id }) => id));
  const locked = await tx
    .select({
      id: runtimes.id,
      accountId: runtimes.accountId,
      activeConnectionId: runtimes.activeConnectionId,
      activeConnectionSeq: runtimes.activeConnectionSeq,
    })
    .from(runtimes)
    .where(inArray(runtimes.id, ids))
    .orderBy(asc(runtimes.id))
    .for("update");
  if ((await bindingQuery()).some(({ id }) => !bindings.has(id)))
    throw new RuntimeDeletionBindingsChanged("A binding arrived during runtime deletion");
  return {
    runtimes: locked,
    taskIds: await readRuntimeDeletionTaskIds(
      tx,
      locked.map(({ id }) => id),
    ),
  };
}

interface RuntimeDeletionResult {
  runtimes: readonly RuntimeDeletionRow[];
  pinnedTaskIds: readonly string[];
}

/** Retire exactly the runtime rows locked by the caller in this transaction. */
export async function deleteLockedRuntimes(
  tx: Tx,
  locked: LockedRuntimeDeletion,
  publication: ValidationEntityPublication,
): Promise<RuntimeDeletionResult> {
  const ids = locked.runtimes.map(({ id }) => id);
  if (ids.length === 0) return { runtimes: [], pinnedTaskIds: [] };
  const pinned = await tx.select({ id: tasks.id }).from(tasks).where(inArray(tasks.runtimeId, ids));
  await terminalizeValidationReservationsForRuntimesInTransaction(tx, ids, publication);
  await armStrandedRepairForRuntimes(tx, ids);
  for (const id of ids) await deleteSecrets(tx, "runtime", id);
  await tx
    .delete(pendingInputCancellations)
    .where(inArray(pendingInputCancellations.runtimeId, ids));
  await tx.delete(runtimes).where(inArray(runtimes.id, ids));
  return { runtimes: locked.runtimes, pinnedTaskIds: pinned.map(({ id }) => id) };
}

/** Publish only after the transaction that deleted the runtime commits. */
export function closeDeletedRuntimeSockets(
  runtimes: readonly Omit<RuntimeDeletionRow, "accountId">[],
): void {
  for (const runtime of runtimes) {
    if (runtime.activeConnectionId !== null && runtime.activeConnectionSeq !== null)
      invalidateRuntimeSocketAuthority(
        runtime.id,
        runtime.activeConnectionId,
        runtime.activeConnectionSeq,
        "runtime removed",
      );
  }
}

export async function publishRuntimeDeletion(
  db: AppDb,
  result: RuntimeDeletionResult,
): Promise<void> {
  closeDeletedRuntimeSockets(result.runtimes);
  await publishTaskEntitySources(
    db,
    result.pinnedTaskIds.map((taskId) => ({ taskId, sources: ["tasks"] })),
  );
}
