import { dbNow } from "@/server/db/sql-clock";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import type { LockedLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { and, asc, eq, inArray, lt } from "drizzle-orm";
import { integrationInboxDeliveries, tasks, agents, pendingAgentInputs } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  decisionProgress,
  liveDecisionMembers,
  decisionMembersWhere,
  contiguousDecisionFrontier,
} from "./decision-group-state";

type OrderedInput = Pick<
  typeof pendingAgentInputs.$inferSelect,
  "taskId" | "integrationDeliveryId" | "notificationId"
> & { id?: string };
async function sourceDelivery(
  db: AppDbOrTx,
  row: OrderedInput,
  firstStartInbox?: { id: string | null },
) {
  let id = row.integrationDeliveryId;
  if (!id && row.notificationId?.startsWith("first-start-assignment:")) {
    const task =
      firstStartInbox ??
      (
        await db.select({ id: tasks.inboxDeliveryId }).from(tasks).where(eq(tasks.id, row.taskId))
      )[0];
    id = task?.id ?? null;
  }
  if (!id) return null;
  const [delivery] = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, id));
  if (delivery?.decisionSequence) return delivery;
  if (!delivery?.canonicalDeliveryId) return null;
  const [canonical] = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, delivery.canonicalDeliveryId));
  // Only the exact replacement owns the sequence; appended corrections do not.
  return canonical?.decisionSequence &&
    row.id !== undefined &&
    canonical.taskId === row.taskId &&
    canonical.pendingInputId === row.id
    ? canonical
    : null;
}

/** Claimed/ambiguous predecessors remain barriers until correlated acceptance or a visible skip. */
export async function decisionRuntimeInputReady(
  db: AppDbOrTx,
  row: OrderedInput,
  owner?: {
    prefix: LockedLifecycleTaskPrefix;
    task: Pick<typeof tasks.$inferSelect, "id" | "inboxDeliveryId">;
  },
  advisoryInbox?: { id: string | null },
): Promise<boolean> {
  if (
    owner &&
    (owner.prefix.transaction !== db ||
      owner.prefix.taskId !== row.taskId ||
      owner.task.id !== row.taskId)
  )
    throw new Error("Decision input owner does not match this transaction and task");
  const delivery = await sourceDelivery(
    db,
    row,
    owner ? { id: owner.task.inboxDeliveryId } : advisoryInbox,
  );
  if (!delivery?.decisionSequence) return true;
  const [root] = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, delivery.decisionGroupId ?? delivery.id));
  if (!root?.decisionState) return false;
  const sequence = delivery.decisionSequence;
  if (root.decisionState.phase === "failed") {
    if (root.decisionGeneration !== delivery.decisionGeneration) return false;
    const [reopened] = await db
      .select({ id: integrationInboxDeliveries.id })
      .from(integrationInboxDeliveries)
      .where(
        and(
          liveDecisionMembers(root.id),
          lt(integrationInboxDeliveries.decisionSequence, sequence),
        ),
      )
      .limit(1);
    if (reopened) return false;
    const progress = await decisionProgress(db, root, root.decisionState, "runtime", sequence);
    return progress.through >= sequence - 1;
  }
  const earlier = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(decisionMembersWhere(root.id));
  return earlier.every(
    (member) =>
      !member.decisionSequence ||
      member.decisionSequence >= sequence ||
      member.decisionRuntimeSettledAt !== null ||
      (member.status === "settled" && !["created", "followup"].includes(member.decision ?? "")),
  );
}

/** Lock before pending-input deletion; no gate is acquired from a task holder. */
export async function lockDecisionRuntimeOwner(tx: Tx, row: OrderedInput): Promise<void> {
  if (await sourceDelivery(tx, row))
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, row.taskId))
      .for(TASK_ROW_LOCK);
}

/** Caller holds the owner task. This path never acquires a decision gate. */
export async function settleDecisionRuntimeInput(tx: Tx, row: OrderedInput): Promise<void> {
  const delivery = await sourceDelivery(tx, row);
  if (!delivery) return;
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, row.taskId)).for(TASK_ROW_LOCK);
  const rootId = delivery.decisionGroupId ?? delivery.id;
  const [snapshot] = await tx
    .select({ state: integrationInboxDeliveries.decisionState })
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, rootId));
  const members = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(
      snapshot?.state?.phase === "failed"
        ? inArray(integrationInboxDeliveries.id, [rootId, delivery.id])
        : decisionMembersWhere(rootId),
    )
    .orderBy(asc(integrationInboxDeliveries.id))
    .for("update");
  const root = members.find((member) => member.id === rootId);
  if (!root?.decisionState) return;
  const now = await dueWorkTime(tx);
  await tx
    .update(integrationInboxDeliveries)
    .set({ decisionRuntimeSettledAt: now })
    .where(
      and(
        eq(integrationInboxDeliveries.id, delivery.id),
        eq(integrationInboxDeliveries.taskId, row.taskId),
      ),
    );
  const progress =
    root.decisionState.phase === "failed"
      ? await decisionProgress(tx, root, root.decisionState, "runtime")
      : null;
  const through =
    progress?.through ??
    contiguousDecisionFrontier(
      members.map((member) =>
        member.id === delivery.id ? { ...member, decisionRuntimeSettledAt: now } : member,
      ),
      root.decisionState.runtimeThrough,
      "runtime",
      root.decisionState.drainedThrough,
    );
  await tx
    .update(integrationInboxDeliveries)
    .set({
      decisionState: { ...root.decisionState, runtimeThrough: through },
      ...(progress?.more ? { decisionDueAt: dbNow() } : {}),
    })
    .where(eq(integrationInboxDeliveries.id, rootId));
  if (root.decisionState.phase === "failed") wakeDueWorkJobs(["integration-decision-group"]);
}

/** Only an ACK for the current durable claim/incarnation releases a successor. */
/** Only channel deliveries and first-start assignments settle a runtime acceptance. */
export function decisionRuntimeInputNeedsAcceptance(
  row: Pick<typeof pendingAgentInputs.$inferSelect, "integrationDeliveryId" | "notificationId">,
): boolean {
  return (
    Boolean(row.integrationDeliveryId) ||
    row.notificationId?.startsWith("first-start-assignment:") === true
  );
}

export async function acceptDecisionRuntimeInput(
  tx: Tx,
  row: typeof pendingAgentInputs.$inferSelect,
): Promise<void> {
  if (!decisionRuntimeInputNeedsAcceptance(row)) return;
  const readLive = async () =>
    (
      await tx
        .select({
          input: pendingAgentInputs,
          agent: agents,
          inboxDeliveryId: tasks.inboxDeliveryId,
        })
        .from(pendingAgentInputs)
        .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
        .innerJoin(tasks, eq(tasks.id, pendingAgentInputs.taskId))
        .where(eq(pendingAgentInputs.id, row.id))
    )[0];
  let live;
  if (!row.integrationDeliveryId && row.notificationId?.startsWith("first-start-assignment:")) {
    // This is a fresh advisory read, not acceptance authority. A task with no
    // inbox reference has no decision frontier to settle. A non-null reference
    // retains task locking and a second claim/incarnation read after any wait.
    const discovered = await readLive();
    if (!discovered?.inboxDeliveryId) return;
    if (await sourceDelivery(tx, row, { id: discovered.inboxDeliveryId }))
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, row.taskId))
        .for(TASK_ROW_LOCK);
    live = await readLive();
  } else {
    await lockDecisionRuntimeOwner(tx, row);
    live = await readLive();
  }
  if (
    !live ||
    !row.deliveryAttemptId ||
    !row.sentSpawnIncarnationId ||
    live.input.deliveryAttemptId !== row.deliveryAttemptId ||
    live.input.sentSpawnIncarnationId !== row.sentSpawnIncarnationId ||
    live.agent.turnIncarnationId !== row.sentSpawnIncarnationId
  )
    return;
  await settleDecisionRuntimeInput(tx, row);
}

/** Replaced runtime queues have no ordering evidence for their rearmed copies. */
export async function resetDecisionRuntimeInput(tx: Tx, row: OrderedInput): Promise<void> {
  const delivery = await sourceDelivery(tx, row);
  if (!delivery?.decisionSequence) return;
  const rootId = delivery.decisionGroupId ?? delivery.id;
  const [snapshot] = await tx
    .select({ state: integrationInboxDeliveries.decisionState })
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, rootId));
  const members = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(
      snapshot?.state?.phase === "failed"
        ? inArray(integrationInboxDeliveries.id, [rootId, delivery.id])
        : decisionMembersWhere(rootId),
    )
    .orderBy(asc(integrationInboxDeliveries.id))
    .for("update");
  const root = members.find((member) => member.id === rootId);
  if (!root?.decisionState) return;
  await tx
    .update(integrationInboxDeliveries)
    .set({ decisionRuntimeSettledAt: null })
    .where(eq(integrationInboxDeliveries.id, delivery.id));
  await tx
    .update(integrationInboxDeliveries)
    .set({
      ...(root.decisionState.phase === "failed" ? { decisionDueAt: dbNow() } : {}),
      decisionState: {
        ...root.decisionState,
        runtimeThrough: Math.min(root.decisionState.runtimeThrough, delivery.decisionSequence - 1),
      },
    })
    .where(eq(integrationInboxDeliveries.id, rootId));
  if (root.decisionState.phase === "failed") wakeDueWorkJobs(["integration-decision-group"]);
}

/** A terminal, never-started owner has no initial assignment that can reach a runtime. */
export async function settleAbsentDecisionAssignment(
  tx: Tx,
  task: typeof tasks.$inferSelect,
): Promise<void> {
  if (!task.inboxDeliveryId || task.initialAssignmentHandedOffAt) return;
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.taskId, task.id))
    .limit(1);
  const [pending] = await tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, task.id))
    .limit(1);
  if (agent || pending) return;
  const [delivery] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, task.inboxDeliveryId));
  if (!delivery?.decisionSequence || delivery.decisionRuntimeSettledAt) return;
  await settleDecisionRuntimeInput(tx, {
    taskId: task.id,
    integrationDeliveryId: null,
    notificationId: "first-start-assignment:absent",
  });
  await tx
    .update(integrationInboxDeliveries)
    .set({
      routingTrace: [
        ...delivery.routingTrace.slice(-63),
        { step: "runtime_sequence", reason: "task_cancelled_before_assignment" },
      ],
    })
    .where(eq(integrationInboxDeliveries.id, delivery.id));
}
