import { childTransitionCompanion, insertChildTransitionCompanion } from "./child-transition";
import { taskChildRouting } from "./child-routing";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { withTerminalLeaseNotificationTransaction } from "@/server/notifications/notifications";
import { and, eq, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { formatResultAttemptRef, formatTaskRef } from "@/lib/unc-ref";
import { EmittedSystemInputs, insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  agents,
  projects,
  resultAttempts,
  pendingAgentInputs,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import {
  acquireGoalChildEntry,
  inheritedGoalChildEntry,
  type GoalChildEntry,
} from "./goal-child-entry";
import { markTaskOwnerAcquisition } from "@/server/task-state/entry-lock-order";
import type { lockGoalChildParentRows } from "@/server/engine/goal-child-locks";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { formatReplacementStartFailureNotice } from "@/server/engine/messages";
import type { Tx } from "@/server/task-state/tx";

const EXPECTED_PARENT_FAILURE_PREFIXES = [
  "ExpectedParentRefMoved:",
  "ExpectedParentRefAbsent:",
  "ExpectedParentRefResolveFailed:",
] as const;

export function replacementStartFailureReason(error: string): string | null {
  for (const prefix of EXPECTED_PARENT_FAILURE_PREFIXES) {
    const offset = error.indexOf(prefix);
    if (offset >= 0) return error.slice(offset);
  }
  if (/expectedParentSha/i.test(error)) return error;
  return null;
}

export type ReplacementStartFailureOutcome =
  | "closed"
  | "not_replacement"
  | "already_closed"
  | "assignment_consumed"
  | "owner_changed";

export interface ReplacementStartFailureParentLocks {
  taskId: string;
  discoveredGoalTaskId: string | null;
  discoveredSourceAttemptId: string | null;
  goalLocked: boolean;
  goalStateLocked: boolean;
  entry?: GoalChildEntry;
  goalParentPrefix?: NonNullable<Awaited<ReturnType<typeof lockGoalChildParentRows>>["prefix"]>;
  goalie: NonNullable<Awaited<ReturnType<typeof lockGoalChildParentRows>>["goalie"]> | null;
}

/**
 * Discover the replacement parent without a row lock, then acquire the goal
 * prefix before any caller reaches the child task. The closer revalidates the
 * discovery after it locks the child.
 */
export async function lockReplacementStartFailureParentRows(
  tx: AppDbOrTx,
  taskId: string,
  freshOwner?: {
    taskId: string;
    goalTaskId: string | null;
    parentTaskId: string | null;
    replacementSourceAttemptId: string | null;
  },
): Promise<ReplacementStartFailureParentLocks> {
  const discovered =
    freshOwner?.taskId === taskId
      ? freshOwner
      : (
          await tx
            .select({
              goalTaskId: tasks.goalTaskId,
              parentTaskId: tasks.parentTaskId,
              replacementSourceAttemptId: tasks.replacementSourceAttemptId,
            })
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .limit(1)
        )[0];
  if (
    discovered?.goalTaskId === null ||
    discovered?.goalTaskId === undefined ||
    discovered.replacementSourceAttemptId === null
  ) {
    return {
      taskId,
      discoveredGoalTaskId: discovered?.goalTaskId ?? null,
      discoveredSourceAttemptId: discovered?.replacementSourceAttemptId ?? null,
      goalLocked: false,
      goalStateLocked: false,
      goalie: null,
    };
  }

  const discoveredGoalie = await getCoordinatorAgentForTask(tx, discovered.goalTaskId);
  const entry = await acquireGoalChildEntry(
    tx as Tx,
    taskId,
    discovered.parentTaskId,
    discoveredGoalie?.id ?? null,
  );
  if (!entry) throw new Error("replacement requires a parent-first entry");
  const locked = entry.locked;
  const goalie =
    locked.goalie?.taskId === discovered.goalTaskId && locked.goalie.wireName === "coordinator"
      ? locked.goalie
      : null;
  return {
    taskId,
    discoveredGoalTaskId: discovered.goalTaskId,
    discoveredSourceAttemptId: discovered.replacementSourceAttemptId,
    entry,
    goalParentPrefix: locked.prefix ?? undefined,
    goalLocked: locked.goal !== undefined,
    goalStateLocked: locked.goalState !== undefined,
    goalie,
  };
}

export interface ReplacementStartFailureAssignment {
  id: string;
  taskId: string;
  targetAgentId: number;
  notificationId: string | null;
  deliveryAttemptId: string | null;
  sentSpawnIncarnationId: string | null;
}

/** Close an exact replacement coordinator generation that never began its first turn. */
export async function closeUnconsumedReplacementStartFailure(
  db: AppDb | Tx,
  input: {
    taskId: string;
    agentId: number;
    executionGeneration: number;
    spawnIncarnationId: string | null;
    error: string;
    commandId: string;
    assignment: ReplacementStartFailureAssignment;
    parentLocks?: ReplacementStartFailureParentLocks;
    /**
     * Required when `db` is someone else's transaction: the goalie's notice is
     * written inside it, and only the owner of that commit knows when the row
     * is durable enough to put on the wire. Publish this collector from the
     * caller's post-commit tail.
     */
    emitted?: EmittedSystemInputs;
  },
): Promise<ReplacementStartFailureOutcome> {
  const reason = replacementStartFailureReason(input.error) ?? input.error;
  let emitted = input.emitted ?? new EmittedSystemInputs();

  const run = async (tx: Tx): Promise<ReplacementStartFailureOutcome> => {
    const parentLocks =
      input.parentLocks ?? (await lockReplacementStartFailureParentRows(tx, input.taskId));
    if (parentLocks.taskId !== input.taskId) return "owner_changed" as const;
    const entry = parentLocks.entry ? inheritedGoalChildEntry(tx, parentLocks.entry) : undefined;
    markTaskOwnerAcquisition(tx, input.taskId);
    const [task] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!task || task.replacementSourceAttemptId === null || task.goalTaskId === null) {
      return "not_replacement" as const;
    }
    if (
      parentLocks.discoveredGoalTaskId !== task.goalTaskId ||
      parentLocks.discoveredSourceAttemptId !== task.replacementSourceAttemptId ||
      !entry ||
      !parentLocks.goalLocked ||
      !parentLocks.goalStateLocked
    ) {
      return "owner_changed" as const;
    }
    const sourceAttemptId = task.replacementSourceAttemptId;
    const [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, task.id))
      .for("update")
      .limit(1);
    if (!state) return "owner_changed" as const;
    if (state.phase === "closed") return "already_closed" as const;
    if (state.phase !== "plan" && state.phase !== "execute") return "owner_changed" as const;

    const [coordinator] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.id, input.agentId),
          eq(agents.taskId, task.id),
          eq(agents.executionGeneration, input.executionGeneration),
          input.spawnIncarnationId === null
            ? isNull(agents.turnIncarnationId)
            : eq(agents.turnIncarnationId, input.spawnIncarnationId),
        ),
      )
      .for("update")
      .limit(1);
    if (!coordinator) return "owner_changed" as const;

    if (task.initialAssignmentHandedOffAt !== null) return "assignment_consumed" as const;
    const assignment = input.assignment;
    if (
      assignment.taskId !== task.id ||
      assignment.targetAgentId !== input.agentId ||
      assignment.notificationId?.startsWith("first-start-assignment:") !== true ||
      (assignment.sentSpawnIncarnationId !== null &&
        assignment.sentSpawnIncarnationId !== input.spawnIncarnationId)
    ) {
      return "owner_changed" as const;
    }
    const [lockedAssignment] = await tx
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.id, assignment.id),
          eq(pendingAgentInputs.taskId, assignment.taskId),
          eq(pendingAgentInputs.targetAgentId, assignment.targetAgentId),
          eq(pendingAgentInputs.notificationId, assignment.notificationId),
          assignment.deliveryAttemptId === null
            ? sql`${pendingAgentInputs.deliveryAttemptId} IS NULL`
            : eq(pendingAgentInputs.deliveryAttemptId, assignment.deliveryAttemptId),
          assignment.sentSpawnIncarnationId === null
            ? sql`${pendingAgentInputs.sentSpawnIncarnationId} IS NULL`
            : eq(pendingAgentInputs.sentSpawnIncarnationId, assignment.sentSpawnIncarnationId),
        ),
      )
      .for("update")
      .limit(1);
    if (!lockedAssignment) return "owner_changed" as const;

    const [source] = await tx
      .select({
        projectSlug: projects.slug,
        sourceTaskNumber: tasks.number,
        sourceTaskId: tasks.id,
        resultNumber: taskResults.number,
        attemptNumber: resultAttempts.attemptNumber,
      })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
      .innerJoin(projects, eq(projects.id, resultAttempts.projectId))
      .where(
        and(eq(resultAttempts.id, sourceAttemptId), eq(resultAttempts.projectId, task.projectId)),
      )
      .limit(1);
    if (!source) return "owner_changed" as const;

    const transition = await claimTaskCloseTransition(tx, task.id, {
      status: "failed",
      goalParentPrefix: entry.locked.prefix ?? undefined,
      cause: "runtime",
      commandId: `${input.commandId}:archive-replacement-start-failure`,
      ingress: "scheduler",
      reclaimWorktreesOnFailure: true,
      failureReason: `${reason} Source ${formatResultAttemptRef(source.projectSlug, source.resultNumber, source.attemptNumber)} remains available for another replacement.`,
    });
    if (!transition) return "owner_changed" as const;

    const goalie = parentLocks.goalie;
    if (goalie !== null && taskChildRouting(task).contentRecipient === "parent") {
      const replacementRef = formatTaskRef(source.projectSlug, task.number);
      const sourceRef = formatResultAttemptRef(
        source.projectSlug,
        source.resultNumber,
        source.attemptNumber,
      );
      const sourceTaskRef = formatTaskRef(source.projectSlug, source.sourceTaskNumber);
      const payload = formatReplacementStartFailureNotice({
        replacementRef,
        sourceTaskRef,
        sourceResultRef: sourceRef,
        reason,
      });
      const queued = await insertPendingAgentInput(
        tx,
        {
          id: ulid(),
          taskId: task.goalTaskId,
          targetAgentId: goalie.id,
          payload,
          kind: "goal_replacement_notice" as const,
          refId: `replacement-start-failure:${task.id}`,
          notificationId: `replacement-start-failure:${task.id}`,
        },
        { emit: { kind: "goal_replacement_notice" } },
        { ignoreConflict: true },
      );
      emitted.add(queued.event);
      if (queued.row)
        emitted.add(
          await insertChildTransitionCompanion(
            tx,
            task.goalTaskId,
            childTransitionCompanion(task.id, `replacement-start-failure:${task.id}`, {
              transition: "replacement_failed",
              relatedTaskId: source.sourceTaskId,
            }),
          ),
        );
    }
    return "closed" as const;
  };
  if (!("$client" in db)) {
    const outcome = await run(db);
    if (input.emitted === undefined && emitted.size > 0) {
      throw new Error("replacement start-failure notice emitted inside a caller's transaction");
    }
    return outcome;
  }
  const outcome = await withTerminalLeaseNotificationTransaction(db, (tx) => {
    emitted = new EmittedSystemInputs();
    return run(tx);
  });
  if (input.emitted) input.emitted.addCommitted(emitted);
  else await emitted.publish(db);
  return outcome;
}
