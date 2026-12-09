import type { AppDb } from "@/server/db/client";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import type {
  TaskEntityMutationCommit,
  TaskEntitySingleMutation,
  TaskEntityMutationSettlement,
} from "@/server/task-state/entity-mutation";
import { deferredPublications } from "@/server/task-state/effects/deferred-dispatch";
import type { Tx } from "@/server/task-state/tx";

/** The outer transaction owns the captured frames or includes these sources in its boundary. */
export interface ValidationEntityPublication {
  mutate<T>(tx: Tx, taskId: string, run: () => Promise<TaskEntitySingleMutation<T>>): Promise<T>;
}

/** Collect frames across nested round writes, then publish after the owner transaction commits. */
export function captureValidationEntityPublication(db: AppDb | Tx) {
  // A fenced MCP handle is a transaction. Its publication drain supplies the root handle.
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the deferred boundary publishes with the committed root handle
  const boundary = productionTaskEntityMutationBoundary(db as AppDb);
  const installs: TaskEntityMutationCommit<never>["installs"][number][] = [];
  const taskIds = new Set<string>();
  return {
    async mutate<T>(tx: Tx, taskId: string, run: () => Promise<TaskEntitySingleMutation<T>>) {
      const commit = await boundary.mutateInTransaction(tx, taskId, run);
      installs.push(...commit.installs);
      taskIds.add(taskId);
      return commit.value;
    },
    async publish() {
      if (installs.length === 0) return null;
      if (!("$client" in db) && deferredPublications.getStore()?.open !== true) {
        throw new Error("validation entity publication requires the outer commit owner");
      }
      return boundary.settleForPublication(
        Promise.resolve({
          value: undefined,
          installs,
        }),
        taskIds,
      );
    },
  } satisfies ValidationEntityPublication & {
    publish(): Promise<TaskEntityMutationSettlement<undefined> | null>;
  };
}

/** A surrounding entity mutation captures the complete command's post-image once. */
export function enclosedValidationEntityPublication(
  sources: Set<TaskEntityDependencySource>,
): ValidationEntityPublication {
  return {
    async mutate<T>(_tx: Tx, _taskId: string, run: () => Promise<TaskEntitySingleMutation<T>>) {
      const mutation = await run();
      for (const source of mutation.sources) sources.add(source);
      return mutation.value;
    },
  };
}
