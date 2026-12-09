import { markTaskOwnerAcquisition } from "./entry-lock-order";
import { markOutboxBearingTx } from "@/server/integrations/outbound/errors";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { TaskActionOwnerKind } from "@/lib/task-state/dto";
import { type agents, taskStates, tasks } from "@/server/db/schema";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  type UserSignalTemplate,
} from "@/server/engine/user-signals";
import {
  armReservedOriginKeyEffects,
  preallocateEffectIntents,
  reserveOriginKeyHeader,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import {
  applyTaskOwnerMutations,
  taskOwnerMutationDependencySources,
} from "@/server/task-state/owner-mutations";
import { TaskStateReplayConflictError } from "@/server/task-state/errors";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import {
  collectPrecommitPreparation,
  takeTaskEntitySources,
} from "@/server/scheduler/dispatch-collection";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { taskEntityDependencySourceEnum } from "@/server/task-state/entity-dependencies";
import {
  decodeProjectionMutationInputText,
  type CanonicalProjectionMutationInput,
} from "@/server/task-state/transition-input";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";

export interface TaskPresentationCommand {
  taskId: string;
  commandId: string;
  kind: "recompute_projections";
  ingress: string;
  expectedRevision?: number | null;
  expectedCycle?: number;
  payloadHash?: string;
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  onApplied?: (tx: Tx) => Promise<void>;
  /** Opt-in before payload-bearing owner writes for commands that also arm outbound delivery. */
  outboxBearing?: boolean;
  actionOwner?: { ownerKind: TaskActionOwnerKind; ownerId: string | null };
}

export interface TaskPresentationMutationResult {
  id: string;
  taskId: string;
  eventId: null;
  revision: number;
  previousRevision: number;
  cycle: number;
  replayed: boolean;
  originKey: string;
  /** The effects this mutation armed; empty on a replay. */
  armed: TaskEffectRow[];
}

/**
 * The task row (locked `TASK_ROW_LOCK`) and its state row (locked for update)
 * the caller already holds in this transaction and has not changed since.
 */
interface LockedPresentationRows {
  task: typeof tasks.$inferSelect;
  state: typeof taskStates.$inferSelect;
  /** Agent rows of this task the transaction holds locked. */
  agents?: readonly (typeof agents.$inferSelect)[];
}

async function runTaskPresentationMutation(
  tx: Tx,
  command: TaskPresentationCommand,
  mutationText: CanonicalProjectionMutationInput,
  recordLegacyCursor: boolean,
  locked?: LockedPresentationRows,
): Promise<TaskPresentationMutationResult> {
  await command.beforeTaskLock?.(tx);
  markTaskOwnerAcquisition(tx, command.taskId);
  if (command.outboxBearing) markOutboxBearingTx(tx);
  const [task] = locked
    ? [locked.task]
    : await tx.select().from(tasks).where(eq(tasks.id, command.taskId)).for(TASK_ROW_LOCK).limit(1);
  if (!task) throw new Error(`task ${command.taskId} not found`);
  const [stateRow] = locked
    ? [locked.state]
    : await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, command.taskId))
        .for("update")
        .limit(1);
  if (!stateRow) throw new Error(`task ${command.taskId} has no lifecycle projection`);

  const decoded = decodeProjectionMutationInputText(mutationText);
  const effects = preallocateEffectIntents(decoded.effects);
  const originKey = stableTaskEffectOriginKey("projection", command.commandId);
  const payloadHash =
    command.payloadHash ??
    hashTaskStatePayload({
      kind: command.kind,
      ingress: command.ingress,
      actionOwner: command.actionOwner,
      mutationText,
    });
  const origin = { taskId: task.id, originKey, originCycle: stateRow.cycle };
  const reservation = await reserveOriginKeyHeader(
    tx,
    origin,
    effects,
    payloadHash,
    locked ? { task, agents: locked.agents ?? [] } : undefined,
  );
  if (!reservation.inserted) {
    if (reservation.mutationHash !== payloadHash) {
      throw new TaskStateReplayConflictError(task.id, command.commandId);
    }
    return {
      id: originKey,
      taskId: task.id,
      eventId: null,
      revision: stateRow.lifecycleVersion,
      previousRevision: stateRow.lifecycleVersion,
      cycle: stateRow.cycle,
      replayed: true,
      originKey,
      armed: [],
    };
  }
  await applyTaskOwnerMutations(tx, task, decoded.ownerMutations);
  await command.onApplied?.(tx);
  const armed = await armReservedOriginKeyEffects(tx, origin, reservation);
  if (recordLegacyCursor) {
    await recordTaskCardUpsert(tx, {
      projectId: task.projectId,
      taskId: task.id,
      writerKind: "task",
    });
    await collectPresentationCapture(tx, task.id, decoded, armed.length > 0);
  }
  return {
    id: originKey,
    taskId: task.id,
    eventId: null,
    revision: stateRow.lifecycleVersion,
    previousRevision: stateRow.lifecycleVersion,
    cycle: stateRow.cycle,
    replayed: false,
    originKey,
    armed,
  };
}

/**
 * Publish the legacy owner cursor as a task-entity frame in this commit's
 * publication group. Every invocation declares its sources; the one keyed
 * preparation runs after the root body and captures their union, so the frame
 * carries each same-task mutation's lazy slices and `toVersion` is the cursor.
 */
async function collectPresentationCapture(
  tx: Tx,
  taskId: string,
  decoded: ReturnType<typeof decodeProjectionMutationInputText>,
  armedEffects: boolean,
): Promise<void> {
  const registered = collectPrecommitPreparation(
    tx,
    `presentation-capture:${taskId}`,
    async (ownerTx, root) => {
      const boundary = productionTaskEntityMutationBoundary(root);
      const declared = takeTaskEntitySources(ownerTx, taskId);
      // The capture registers its frame in this commit's publication group.
      const publication = await boundary.captureCommittedBatchInTransaction(ownerTx as Tx, [
        {
          taskId,
          sources: [
            "tasks",
            ...taskEntityDependencySourceEnum.filter((source) => declared.includes(source)),
          ],
        },
      ]);
      // Notification rows the capture raised or resolved publish their
      // committed snapshot after the frame.
      if (publication.installs.some((install) => install.notificationKeys?.length))
        boundary.publishAfterCommit(
          ownerTx as Tx,
          publication,
          [taskId],
          `presentation-capture:${taskId}`,
          () => Promise.resolve(),
        );
    },
  );
  if (!registered) return;
  const sources = new Set(taskOwnerMutationDependencySources(decoded.ownerMutations));
  if (decoded.effects.length > 0 || armedEffects) sources.add("task_effects");
  await declareTaskEntitySources(tx, taskId, [...sources]);
}

/** Apply exact relational owner changes without creating a lifecycle event. */
export async function mutateTaskPresentationInTransaction(
  db: AppDb | Tx,
  command: TaskPresentationCommand,
  mutationText: CanonicalProjectionMutationInput,
  options: { recordCardCursor?: boolean; locked?: LockedPresentationRows } = {},
): Promise<TaskPresentationMutationResult> {
  const run = (tx: Tx) =>
    runTaskPresentationMutation(
      tx,
      command,
      mutationText,
      options.recordCardCursor !== false,
      options.locked,
    );
  return "$client" in db ? withNotificationPublicationTransaction(db, run) : run(db);
}

/**
 * Root form with postcommit task-entity and compatibility publication.
 *
 * `extraSignals` joins the one settled publication. A caller whose change also
 * moves todos or questions names those tags here instead of firing a second,
 * pre-image-less publish after this returns.
 */
export async function mutateTaskPresentation(
  db: AppDb,
  command: TaskPresentationCommand,
  mutationText: CanonicalProjectionMutationInput,
  extraSignals: readonly UserSignalTemplate[] = [],
): Promise<TaskPresentationMutationResult> {
  const decoded = decodeProjectionMutationInputText(mutationText);
  const sources = new Set(taskOwnerMutationDependencySources(decoded.ownerMutations));
  if (decoded.effects.length > 0) sources.add("task_effects");
  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    withNotificationPublicationTransaction(db, async (tx) => {
      await command.beforeTaskLock?.(tx);
      return boundary.mutateInTransaction(tx, command.taskId, async (ownerTx) => {
        const value = await runTaskPresentationMutation(
          ownerTx,
          { ...command, beforeTaskLock: undefined },
          mutationText,
          false,
        );
        return { value, sources: value.replayed ? [] : sources };
      });
    }),
    [command.taskId],
  );
  if (!settlement.value.replayed) {
    const [task] = await db
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(and(eq(tasks.id, command.taskId)))
      .limit(1);
    await publishCommittedTaskMutation(db, {
      taskId: command.taskId,
      projectId: task?.projectId,
      signals: [{ tag: "taskChanged" }, ...extraSignals],
      settlement,
    });
  }
  return settlement.value;
}
