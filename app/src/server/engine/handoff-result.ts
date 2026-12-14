import { and, desc, eq, gt, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { resultAttempts, taskEffects, taskHandoffs, taskResults, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";

const MERGE_RECONCILE_WAIT_MS = 15 * 60 * 1000;
type Handoff = typeof taskHandoffs.$inferSelect;

/** Only an accepted Result of the exact terminal cycle can replace the deletion-safe snapshot. */
export async function loadHandoffResult(db: AppDb | Tx, row: Handoff) {
  if (row.terminalCycle === null) return { result: row.terminalResult, waiting: false };
  const [accepted] = await db
    .select({
      attemptId: resultAttempts.id,
      summary: resultAttempts.summary,
    })
    .from(taskResults)
    .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .where(
      and(
        eq(taskResults.taskId, row.targetTaskIdentity),
        eq(taskResults.cycle, row.terminalCycle),
        eq(taskResults.state, "accepted"),
      ),
    )
    .orderBy(desc(taskResults.acceptedAt), desc(taskResults.id))
    .limit(1);
  if (accepted) {
    return {
      result: {
        attemptId: accepted.attemptId,
        summary: accepted.summary.slice(0, 24_000).replace(/[\uD800-\uDBFF]$/u, ""),
      },
      waiting: false,
    };
  }
  const [pendingMerge] =
    row.terminalStatus === "completed"
      ? await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, row.targetTaskIdentity),
              eq(taskEffects.effectKind, "provider_merge_reconcile"),
              inArray(taskEffects.state, ["pending", "leased"]),
              gt(taskEffects.createdAt, new Date(Date.now() - MERGE_RECONCILE_WAIT_MS)),
            ),
          )
          .limit(1)
      : [];
  return { result: row.terminalResult, waiting: pendingMerge !== undefined };
}

/** Arm from the exact applied terminal fact inside its canonical owner transaction. */
export async function admitHandoffReturn(tx: Tx, targetTaskId: string) {
  const [row] = await tx
    .select()
    .from(taskHandoffs)
    .where(eq(taskHandoffs.targetTaskIdentity, targetTaskId));
  if (!row || row.terminalTransitionId) return;
  const [target] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, targetTaskId))
    .for(TASK_ROW_LOCK);
  if (!target) throw new Error("handoff target missing");
  const replay = await loadTaskLifecycleReplay(tx, targetTaskId);
  const terminal = replay.state.terminalOwner;
  if (!terminal?.eventId) throw new Error("handoff return requires an applied terminal fact");
  const status =
    terminal.type === "TaskCompleted"
      ? ("completed" as const)
      : terminal.type === "TaskFailed"
        ? ("failed" as const)
        : ("cancelled" as const);
  const candidate: Handoff = {
    ...row,
    terminalCycle: replay.state.cycle,
    terminalStatus: status,
    terminalResult: {
      attemptId: null,
      summary:
        status === "cancelled"
          ? "Task cancelled."
          : status === "failed"
            ? "Task failed."
            : "Task completed.",
    },
  };
  const { result } = await loadHandoffResult(tx, candidate);
  await tx
    .update(taskHandoffs)
    .set({
      terminalStatus: status,
      terminalCycle: candidate.terminalCycle,
      terminalTransitionId: terminal.eventId,
      terminalResult: result,
      returnState: "admitted",
      coordinatorNextAttemptAt: new Date(),
      noticeDueAt: new Date(),
    })
    .where(eq(taskHandoffs.id, row.id));
}
