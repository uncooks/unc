import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import {
  ProjectDeletionStartedError,
  lockNormalTaskCreation,
} from "@/server/db/normal-work-authority";
import { armTerminalMemoryRepair } from "./terminal-repair";
import { and, eq, gt, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { tasks, taskStates, taskEffects } from "@/server/db/schema";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { memoryVisibleOwnerTaskIds } from "./stage-context";
import {
  analyzeTaskMemoryHeads,
  discardTaskMemoryHeads,
  publishTaskMemoryHeads,
  recordMemoryConflicts,
  memoryClosureMatches,
  LeaseLostError,
  MemoryApplicationBusyError,
  memoryApplicationLeaseInterval,
} from "./stage-apply";
import type { MemoryClosureStamp } from "./stage-apply";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";

/** The caller stamps the task and arms this effect in the same transaction. */
export async function armMemoryStageDiscard(
  tx: Tx,
  input: { taskId: string; stamp: Exclude<MemoryClosureStamp, { kind: "success" }> },
): Promise<void> {
  const [state] = await tx
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId));
  if (!state) return;
  await armOriginKeyEffects(
    tx,
    {
      taskId: input.taskId,
      originCycle: state.cycle,
      originKey: stableTaskEffectOriginKey(
        "memory_discard",
        `${input.taskId}:${String(state.cycle)}:${input.stamp.kind}:${input.stamp.stamp}`,
      ),
    },
    preallocateEffectIntents([
      {
        kind: "memory_stage_discard",
        target: input.taskId,
        payload: { closureStamp: input.stamp },
      },
    ]),
  );
}
export async function armMemoryStagePublishDirect(
  tx: Tx,
  input: { taskId: string; stamp: Extract<MemoryClosureStamp, { kind: "success" }> },
): Promise<void> {
  const [state] = await tx
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId));
  if (!state) return;
  await armOriginKeyEffects(
    tx,
    {
      taskId: input.taskId,
      originCycle: state.cycle,
      originKey: stableTaskEffectOriginKey(
        "memory_publish_direct",
        `${input.taskId}:${String(state.cycle)}:${input.stamp.stamp}`,
      ),
    },
    preallocateEffectIntents([
      {
        kind: "memory_stage_publish_direct",
        target: input.taskId,
        payload: { closureStamp: input.stamp },
      },
    ]),
  );
}
async function currentEffectCycle(db: AppDb | Tx, effect: TaskEffectRow): Promise<boolean> {
  const [state] = await db
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, effect.taskId));
  return state?.cycle === effect.originCycle;
}
function ownedLease(db: AppDb, effect: TaskEffectRow) {
  const leaseToken = effect.leaseToken;
  if (!leaseToken) throw new LeaseLostError();
  const ref = { id: effect.id, leaseToken };
  return {
    renew: async (tx?: Tx) => {
      const [renewed] = await (tx ?? db)
        .update(taskEffects)
        .set({
          leaseExpiresAt: sql`date_trunc('milliseconds', clock_timestamp() + ${memoryApplicationLeaseInterval()})`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(taskEffects.id, ref.id),
            eq(taskEffects.state, "leased"),
            eq(taskEffects.leaseToken, ref.leaseToken),
            gt(taskEffects.leaseExpiresAt, sql`clock_timestamp()`),
          ),
        )
        .returning({ id: taskEffects.id });
      if (!renewed) throw new LeaseLostError();
    },
    assert: async (tx: Tx) => {
      if (!(await currentEffectCycle(tx, effect))) throw new LeaseLostError();
      if ((await lockActiveEffectLeaseForCommit(tx, ref)).outcome !== "applied")
        throw new LeaseLostError();
    },
  };
}
export async function handleMemoryStageDiscard(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const payload = EFFECT_INTENT_SPECS.memory_stage_discard.payloadSchema.parse(effect.payload);
  if (!(await currentEffectCycle(db, effect))) return { outcome: "succeeded" };
  try {
    const lease = ownedLease(db, effect);
    await lease.renew();
    await discardTaskMemoryHeads(db, {
      taskId: effect.taskId,
      closureStamp: payload.closureStamp,
      lease,
      assertOwner: lease.assert,
    });
    return { outcome: "succeeded" };
  } catch (error) {
    if (error instanceof LeaseLostError) return { outcome: "lost_lease" };
    throw error;
  }
}
export async function handleMemoryStagePublishDirect(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const payload = EFFECT_INTENT_SPECS.memory_stage_publish_direct.payloadSchema.parse(
    effect.payload,
  );
  if (!(await currentEffectCycle(db, effect))) return { outcome: "succeeded" };
  try {
    const lease = ownedLease(db, effect);
    if (!(await memoryClosureMatches(db, effect.taskId, payload.closureStamp)))
      return { outcome: "succeeded" };
    const [task] = await db
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId));
    if (!task) return { outcome: "succeeded" };
    const owners = await memoryVisibleOwnerTaskIds(db, task.projectId, effect.taskId);
    const destination = owners[1] ? { goalTaskId: owners[1] } : ("shared" as const);
    const assertOwner = async (tx: Tx) => {
      await lease.assert(tx);
      if (!(await memoryClosureMatches(tx, effect.taskId, payload.closureStamp)))
        throw new LeaseLostError();
    };
    const analysis = await analyzeTaskMemoryHeads(db, {
      ownerTaskId: effect.taskId,
      destination,
      lease,
      mode: "direct",
    });
    const published = analysis.conflicts.length
      ? { status: "conflict" as const, conflicts: analysis.conflicts }
      : await publishTaskMemoryHeads(db, {
          ownerTaskId: effect.taskId,
          destination,
          accepted: analysis.accepted,
          noops: analysis.noops,
          lease,
          assertOwner,
        });
    if (published.status === "conflict")
      await db.transaction(async (tx) => {
        await lockNormalTaskCreation(tx, task.projectId);
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, effect.taskId))
          .for(TASK_ROW_LOCK);
        await tx
          .select({ id: taskStates.taskId })
          .from(taskStates)
          .where(eq(taskStates.taskId, effect.taskId))
          .for("update");
        await assertOwner(tx);
        const recorded = await recordMemoryConflicts(tx, {
          ownerTaskId: effect.taskId,
          conflicts: published.conflicts,
        });
        await armTerminalMemoryRepair(tx, {
          taskId: effect.taskId,
          projectId: task.projectId,
          closureStamp: payload.closureStamp,
          heads: recorded.heads,
        });
        await assertOwner(tx);
      });
    return { outcome: "succeeded" };
  } catch (error) {
    if (error instanceof LeaseLostError) return { outcome: "lost_lease" };
    if (
      error instanceof ProjectDeletionStartedError ||
      error instanceof AccountDeletionStartedError
    )
      return { outcome: "compensated", error: error.code };
    if (error instanceof MemoryApplicationBusyError)
      return { outcome: "retryable", error: error.message };
    throw error;
  }
}
