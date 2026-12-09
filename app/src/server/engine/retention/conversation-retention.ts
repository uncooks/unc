import { loadGoalCompletionBlockers } from "../goal-blockers";
import { markTaskOwnerAcquisition } from "@/server/task-state/entry-lock-order";
import { acquireGoalChildEntry } from "../goal-child-entry";
import { reportPublicFailure } from "@/server/public-error";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import {
  assertRetentionLease,
  RetentionLeaseExpiredError,
} from "@/server/scheduler/retention-lease";
import {
  readCurrentResultValidationCancellationRequest,
  prelockValidationCancellationOwners,
  validationCancellationPrelockMatches,
} from "@/server/engine/validation-rounds";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  DEFAULT_CONVERSATION_RETENTION_DAYS,
  projects,
  taskDormantEpisodeOwners,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import {
  runGuardedTerminalCommand,
  finishCommittedTerminalCommand,
  StaleDormantTerminalAuthorityError,
} from "@/server/task-state/terminal-writers";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { dueWorkTime } from "@/server/scheduler/due-work-jobs";

class ConversationPrelockChanged extends Error {}

function isRetentionCandidate(task: typeof tasks.$inferSelect): boolean {
  return (
    task.dormantReleasedAt !== null &&
    task.kind !== "goal" &&
    task.executionPolicy.retention === "conversation"
  );
}

/** Close one parked conversation under its lease and exact dormant episode. */
export async function runConversationRetention(
  db: AppDb,
  row: Pick<typeof tasks.$inferSelect, "id" | "projectId" | "conversationRetentionClaimToken">,
  now?: Date,
): Promise<Date | null | DueWorkOutcome> {
  if (!row.conversationRetentionClaimToken) return null;
  const at = await dueWorkTime(db, now);
  try {
    const outcome = await withNotificationPublicationTransaction(db, async (tx) => {
      const [candidate] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, row.id), eq(tasks.projectId, row.projectId)))
        .limit(1);
      if (!candidate || !isRetentionCandidate(candidate)) return null;
      // The project precedes every task lock, the goal entry included.
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, row.projectId))
        .for("key share")
        .limit(1);
      if (!project) return null;
      if (candidate.parentTaskId !== null)
        await acquireGoalChildEntry(tx, candidate.id, candidate.parentTaskId);
      const cancellation = await readCurrentResultValidationCancellationRequest(tx, {
        taskId: row.id,
        reason: "Validation cancelled because the task closed.",
      });
      // Prefix owner tasks and validators precede the task lease proof.
      const prefix = cancellation
        ? await prelockValidationCancellationOwners(tx, cancellation)
        : null;
      markTaskOwnerAcquisition(tx, row.id);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.id, row.id),
            eq(tasks.projectId, row.projectId),
            eq(tasks.conversationRetentionClaimToken, row.conversationRetentionClaimToken ?? ""),
          ),
        )
        .for(TASK_ROW_LOCK)
        .limit(1);
      if (!task) return null;
      await assertRetentionLease(
        tx,
        "conversation-retention",
        task.conversationRetentionClaimUntil,
        now,
      );
      if (!isRetentionCandidate(task) || !task.dormantReleasedAt) return null;
      const currentCancellation = await readCurrentResultValidationCancellationRequest(tx, {
        taskId: row.id,
        reason: "Validation cancelled because the task closed.",
      });
      if (
        currentCancellation &&
        (!prefix || !(await validationCancellationPrelockMatches(tx, currentCancellation, prefix)))
      )
        throw new ConversationPrelockChanged("conversation validation owners changed");
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, row.id))
        .for("update")
        .limit(1);
      const [episode] = await tx
        .select()
        .from(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, row.id))
        .for("update")
        .limit(1);
      if (state?.phase !== "assess" || state.assessMode !== "dormant" || !episode) return null;
      // A policy change locks this dormant candidate, so the held task freezes it.
      const [policy] = await tx
        .select({ days: projects.conversationRetentionOverrideDays })
        .from(projects)
        .where(eq(projects.id, row.projectId))
        .limit(1);
      const deadline = new Date(
        task.dormantReleasedAt.getTime() +
          (policy?.days ?? DEFAULT_CONVERSATION_RETENTION_DAYS) * 86_400_000,
      );
      if (deadline > at) return { deadline };
      if (
        task.kind === "collab" &&
        (await loadGoalCompletionBlockers(tx, task.projectId, task.id)).length
      )
        return { deadline: new Date(at.getTime() + 60_000) };
      const result = await runGuardedTerminalCommand(tx, {
        taskId: row.id,
        commandId: `retention:${row.id}:${episode.dormantEventId}`,
        ingress: "scheduler",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "assess",
          closure: { outcome: "success", cause: "conversation" },
        },
        dormantEpisodeAuthority: {
          dormantEventId: episode.dormantEventId,
          dormantReleasedAt: task.dormantReleasedAt,
        },
        cleanup: { purgeSessions: true, deleteAllUploads: true },
      });
      return { result, goalTaskId: task.goalTaskId };
    });
    if (!outcome) return null;
    if (outcome.deadline !== undefined) return outcome.deadline;
    await finishCommittedTerminalCommand(db, row.id, outcome.result);
    if (!outcome.result.replayed && outcome.result.effectIds.length > 0)
      await runEffectSweep(db, {
        effectIds: [...outcome.result.effectIds],
        kinds: ["task_data_purge"],
        limit: outcome.result.effectIds.length,
      }).catch((error) => {
        console.warn(`[task-retention] eager lifecycle cleanup for ${row.id}:`, error);
      });
    return null;
  } catch (error) {
    if (error instanceof RetentionLeaseExpiredError) throw error;
    if (error instanceof StaleDormantTerminalAuthorityError) return null;
    if (error instanceof ConversationPrelockChanged) return { retryable: error.message };
    return { retryable: reportPublicFailure(error, "conversation-retention") };
  }
}
