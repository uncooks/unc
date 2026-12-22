import {
  registerTaskCardUpsert as registerUpsertIntent,
  cancelCardCursor,
} from "./card-cursor-intents";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  withNotificationPublicationTransaction,
  withTerminalLeaseNotificationTransaction,
} from "@/server/notifications/notifications";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks } from "@/server/db/schema";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  type TaskMutationPublicationArgs,
} from "@/server/engine/user-signals";
import {
  registerTaskCardUpsert,
  recordPendingCardCursor,
  type CardCursorRecordOptions,
  type PendingCardCursorReservation,
  type CursorRef,
} from "@/server/task-state/card-cursor";
import type { Tx } from "@/server/task-state/tx";
import { lockTaskOwner, type OwnerContext } from "@/server/task-state/owner-context";
import type {
  TaskEntityMutationCommit,
  TaskEntityMutationTaskLocks,
} from "@/server/task-state/entity-mutation";
import { demandCardSettlement } from "@/server/task-state/owner-settlement";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";

export const taskViewWriterKinds = [
  "task",
  "agent",
  "plan",
  "validation",
  "result",
  "publication",
  "provider",
  "todo",
  "question",
  "artifact",
  "pr_metadata",
] as const;

export type TaskViewWriterKind = (typeof taskViewWriterKinds)[number];

export interface LockedTaskCardMutation {
  projectId: string;
  taskId: string;
  writerKind: TaskViewWriterKind;
}

export type ReservedTaskCardMutation = LockedTaskCardMutation & PendingCardCursorReservation;
export type TaskCardMutation = LockedTaskCardMutation | ReservedTaskCardMutation;

function sourcesForWriter(writerKind: TaskViewWriterKind): readonly TaskEntityDependencySource[] {
  switch (writerKind) {
    case "task":
      return ["tasks"];
    case "agent":
      return ["agents"];
    case "plan":
      return ["plans"];
    case "validation":
      return ["validations"];
    case "result":
      return ["task_results"];
    case "publication":
      return ["result_attempt_publications"];
    case "provider":
      return ["result_attempts"];
    case "todo":
      return ["todos"];
    case "question":
      return ["todos.questions"];
    case "artifact":
      return ["artifacts"];
    case "pr_metadata":
      return ["artifacts.detail"];
  }
}

declare const taskRowLockBrand: unique symbol;

/**
 * Proof that the holder locked the task row before it asks for the project
 * card counter. Minted only in this module, by `lockTaskCardRow` or from a task row
 * held FOR NO KEY UPDATE in the caller's owner context, which is what
 * keeps the counter last: a caller has to write the row lock above the
 * reservation to get the value the reservation demands.
 */
export interface TaskRowLock {
  readonly projectId: string;
  readonly taskId: string;
  readonly [taskRowLockBrand]: true;
}

/**
 * Register a pending cursor for a task row this transaction already holds.
 *
 * The token orders the source; the re-lock orders the runtime. A token is a
 * value and could be carried into another transaction, so this re-runs the
 * task row lock on its own `tx`: a transaction that does not hold the row waits
 * for it here before registering the intent. Re-locking a held row costs one
 * indexed select.
 */
export async function reserveTaskCardMutation(
  tx: Tx,
  held: TaskRowLock,
  writerKind: TaskViewWriterKind,
): Promise<ReservedTaskCardMutation> {
  const target: LockedTaskCardMutation = {
    projectId: held.projectId,
    taskId: held.taskId,
    writerKind,
  };
  await lockTaskCardRow(tx, held);
  return {
    ...target,
    cursorRef: registerUpsertIntent(tx, target, {
      armDueWork: false,
      touchUpdatedAt: false,
      boundaryFrame: true,
    }),
  };
}

export async function lockTaskCardRow(
  tx: Tx,
  target: { projectId: string; taskId: string },
): Promise<TaskRowLock> {
  const rows = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, target.taskId), eq(tasks.projectId, target.projectId)))
    .limit(1)
    .for(TASK_ROW_LOCK);
  if (rows.length === 0) throw new Error(`task ${target.taskId} no longer belongs to project`);
  return { projectId: target.projectId, taskId: target.taskId } as TaskRowLock;
}

/**
 * Lock a task row named by id alone, for a holder that does not know its
 * project. A related task can live in another project. A missing row returns
 * null: the caller's own insert already enforces the foreign key.
 */
export async function lockTaskCardRowById(tx: Tx, taskId: string): Promise<TaskRowLock | null> {
  const [row] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)
    .for(TASK_ROW_LOCK);
  return row === undefined ? null : ({ projectId: row.projectId, taskId } as TaskRowLock);
}

export function cancelTaskCardMutation(
  tx: Tx,
  reservation: LockedTaskCardMutation | ReservedTaskCardMutation,
): Promise<void> {
  if ("cursorRef" in reservation) cancelCardCursor(tx, reservation.cursorRef);
  return Promise.resolve();
}

/**
 * Lock the exact task owner before a related-row card mutation. Cursor
 * allocation waits until the owner mutation succeeds.
 */
export async function lockTaskCardMutation(
  tx: Tx,
  target: LockedTaskCardMutation,
  options: { owners?: OwnerContext } = {},
): Promise<LockedTaskCardMutation & TaskRowLock> {
  // A task row held in the caller's owner context mints the proof with no SQL.
  const owners = options.owners;
  if (owners) {
    const held =
      owners.held(tx, "task", target.taskId, { lock: "no_key_update", fields: ["projectId"] }) ??
      (await lockTaskOwner(tx, owners, target.taskId, "no_key_update"));
    if (held?.projectId !== target.projectId)
      throw new Error(`task ${target.taskId} no longer belongs to project`);
    return { ...target } as LockedTaskCardMutation & TaskRowLock;
  }
  const locked = await lockTaskCardRow(tx, target);
  return { ...locked, ...target };
}

/** Record the durable reconnect intent in the caller's owner transaction. */
export function recordTaskCardUpsert(
  tx: Tx,
  target: LockedTaskCardMutation | ReservedTaskCardMutation,
  options: CardCursorRecordOptions = {},
): Promise<CursorRef> {
  return Promise.resolve(
    "cursorRef" in target
      ? recordPendingCardCursor(tx, target, options)
      : registerTaskCardUpsert(tx, target, options),
  );
}

/** Collect one owner-settlement demand; an uncollected transaction is rejected. */
export function demandTaskCardUpsert(
  tx: Tx,
  target: LockedTaskCardMutation,
  options: CardCursorRecordOptions = {},
): Promise<void> {
  if (!demandCardSettlement(tx, target, options)) registerTaskCardUpsert(tx, target, options);
  return Promise.resolve();
}

/** Canonical presentation and its final cursor remain in the same root commit. */
export function recordDerivedTaskCardUpsert(
  tx: Tx,
  target: LockedTaskCardMutation,
  options: CardCursorRecordOptions = {},
): Promise<CursorRef> {
  return Promise.resolve(registerTaskCardUpsert(tx, target, options));
}

/**
 * Owner-boundary helper for DB-only mutations. Runtime, network, and file I/O
 * belongs outside the callback. A thrown callback or cursor write rolls back
 * both the owner mutation and its reconnect journal row.
 */
export async function commitTaskCardMutation<T>(
  db: AppDb,
  args: TaskMutationPublicationArgs & { projectId?: string; writerKind: TaskViewWriterKind },
  mutate: (tx: Tx) => Promise<T>,
): Promise<T> {
  const resolvedProjectId =
    args.projectId ??
    (
      await db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, args.taskId))
        .limit(1)
    )[0]?.projectId;
  if (!resolvedProjectId) throw new Error(`task ${args.taskId} not found`);
  const boundary = productionTaskEntityMutationBoundary(db);
  const publication = cardPublication(args, resolvedProjectId);
  let collected = false as boolean;
  const settlement = await boundary.settleForPublication(
    withNotificationPublicationTransaction(db, async (tx) => {
      const commit = await boundary.mutateInTransaction(tx, args.taskId, async (ownerTx) => ({
        value: await mutate(ownerTx),
        sources: args.entitySources ?? sourcesForWriter(args.writerKind),
      }));
      collected = publishCardAfterCommit(boundary, tx, commit, publication);
      return commit;
    }),
    [args.taskId],
  );
  if (!collected) await publishCommittedTaskMutation(db, { ...publication, settlement });
  return settlement.value;
}

type CardPublication = TaskMutationPublicationArgs & { projectId: string };

function cardPublication(args: TaskMutationPublicationArgs, projectId: string): CardPublication {
  return {
    taskId: args.taskId,
    projectId,
    signals: args.signals,
    ...(args.slices === undefined ? {} : { slices: args.slices }),
  };
}

let cardPublicationSeq = 0;

/**
 * Register the card/list signals in the writer transaction, so they join that
 * commit's publication group after its entity frames. Each call keys its own
 * registration: two card mutations of one task inside one root commit both
 * publish. False without a collecting transaction; the caller then publishes
 * after settling.
 */
function publishCardAfterCommit<T>(
  boundary: ReturnType<typeof productionTaskEntityMutationBoundary>,
  tx: Tx,
  commit: TaskEntityMutationCommit<T>,
  publication: CardPublication,
): boolean {
  cardPublicationSeq += 1;
  return boundary.publishAfterCommit(
    tx,
    commit,
    [publication.taskId],
    `card:${String(cardPublicationSeq).padStart(12, "0")}`,
    (root, settlement) => publishCommittedTaskMutation(root, { ...publication, settlement }),
  );
}

/**
 * Same owner boundary for conditional exact-owner CAS writers. A related owner
 * chain can use `beforeTaskLock` inside this transaction before the boundary
 * locks the task row.
 */
export async function commitOptionalTaskCardMutation<T>(
  db: AppDb,
  args: TaskMutationPublicationArgs & {
    projectId?: string;
    writerKind: TaskViewWriterKind;
    beforeTaskLock?: (tx: Tx) => Promise<void>;
    /** Opt in only when the mutation and prelock callbacks contain DB work exclusively. */
    retryTerminalLease?: boolean;
  },
  mutate: (
    tx: Tx,
    taskLocks?: TaskEntityMutationTaskLocks,
  ) => Promise<{ changed: boolean; value: T; armDueWork?: boolean }>,
): Promise<{ changed: boolean; value: T }> {
  const resolvedProjectId =
    args.projectId ??
    (
      await db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, args.taskId))
        .limit(1)
    )[0]?.projectId;
  if (!resolvedProjectId) throw new Error(`task ${args.taskId} not found`);
  const boundary = productionTaskEntityMutationBoundary(db);
  const transact = args.retryTerminalLease
    ? withTerminalLeaseNotificationTransaction
    : withNotificationPublicationTransaction;
  const publication = cardPublication(args, resolvedProjectId);
  let collected = false as boolean;
  const commit = transact(db, async (tx) => {
    await args.beforeTaskLock?.(tx);
    const committed = await boundary.mutateInTransaction(
      tx,
      args.taskId,
      async (ownerTx, taskLocks) => {
        const mutation = await mutate(ownerTx, taskLocks);
        return {
          value: mutation,
          sources: mutation.changed
            ? (args.entitySources ?? sourcesForWriter(args.writerKind))
            : [],
          armDueWork: mutation.changed && mutation.armDueWork,
        };
      },
    );
    collected =
      committed.value.changed && publishCardAfterCommit(boundary, tx, committed, publication);
    return committed;
  });
  const settlement = await boundary.settleForPublication(commit, [args.taskId]);
  if (settlement.value.changed && !collected) {
    await publishCommittedTaskMutation(db, { ...publication, settlement });
  }
  return settlement.value;
}
