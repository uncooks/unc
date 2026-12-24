import { childTransitionCompanion } from "./child-transition";
import { goalReplacementInputIsCurrent } from "./goal-replacement-inputs";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { reportPublicFailure } from "@/server/public-error";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, ne } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, resultAttempts, taskStates, tasks } from "@/server/db/schema";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { formatReplacementRetirementNotice } from "@/server/engine/messages";
import { deliverOrQueueToAgent, McpToolError } from "@/server/engine/delivery";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import type { TaskOwnerMutation } from "@/server/task-state/owner-mutations";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { Tx } from "@/server/task-state/tx";

const RETIREMENT_STOP_REASON = "goal_child_replacement_retire";

type RetirementUnrecoverableCode =
  | "source_retirement_state_changed"
  | "replacement_retirement_assignment_unconsumed";

async function notifyGoalie(
  db: AppDb,
  input: {
    effectId: string;
    sourceTaskId: string;
    replacementTaskId: string;
    goalTaskId: string | null;
    code: string;
  },
): Promise<void> {
  if (input.goalTaskId === null) return;
  const goalie = await getCoordinatorAgentForTask(db, input.goalTaskId);
  if (!goalie) return;
  const notificationId = `replacement-retirement-unrecoverable:${input.effectId}`;
  if (
    !(await goalReplacementInputIsCurrent(db, { taskId: input.goalTaskId, refId: notificationId }))
  )
    return;
  await deliverOrQueueToAgent(db, {
    taskId: input.goalTaskId,
    targetAgentId: goalie.id,
    payload: formatReplacementRetirementNotice(input.code, input.sourceTaskId),
    interruptAfterInput: false,
    kind: "goal_replacement_notice",
    refId: notificationId,
    companionTranscriptEvent: childTransitionCompanion(input.sourceTaskId, notificationId, {
      transition: "retirement_failed",
      relatedTaskId: input.replacementTaskId,
    }),
    notificationId,
  });
}

async function unrecoverable(
  db: AppDb,
  input: {
    effectId: string;
    sourceTaskId: string;
    replacementTaskId: string;
    goalTaskId: string | null;
    code: RetirementUnrecoverableCode;
  },
) {
  await notifyGoalie(db, input);
  return { outcome: "compensated" as const, error: input.code };
}

function retirementOwnerMutations(
  source: typeof tasks.$inferSelect,
  owners: readonly (typeof agents.$inferSelect)[],
  now: Date,
): TaskOwnerMutation[] {
  return [
    {
      ownerKind: "task",
      ownerId: null,
      expected: { errorArchivedAt: source.errorArchivedAt },
      changes: { errorArchivedAt: now },
    },
    ...owners.map((owner): TaskOwnerMutation => ({
      ownerKind: "agent",
      ownerId: owner.id,
      expected: {
        intentionalStopAt: owner.intentionalStopAt,
        stopReason: owner.stopReason,
      },
      changes: {
        intentionalStopAt: now,
        stopReason: RETIREMENT_STOP_REASON,
      },
    })),
  ];
}

async function initiateRetirement(
  db: AppDb,
  effect: TaskEffectRow,
  source: typeof tasks.$inferSelect,
): Promise<void> {
  if (!effect.leaseToken) throw new Error("replacement retirement effect is not leased");
  const owners = await db.select().from(agents).where(eq(agents.taskId, source.id));
  const now = new Date();
  await claimTaskCloseTransition(db, source.id, {
    status: "failed",
    cause: "code_validation",
    commandId: `goal-child-replacement-retire:${effect.id}`,
    ingress: "effect_callback",
    // The leased replacement effect and consumed assignment authorize this
    // close against the source's current locked cycle. The Result attempt is
    // provenance from an earlier cycle, not the current terminal action owner.
    actionOwner: { ownerKind: "task", ownerId: null },
    terminalEvidence: {
      kind: "effect_callback",
      effectId: effect.id,
      leaseToken: effect.leaseToken,
    },
    ownerMutations: retirementOwnerMutations(source, owners, now),
    effects: [
      {
        kind: "memory_stage_discard",
        target: source.id,
        payload: { closureStamp: { kind: "error_archived", stamp: now.toISOString() } },
      },
    ],
    reclaimWorktreesOnFailure: true,
    failureReason: "Result attempt cap reached; work continued in a replacement child.",
  });
}

async function hasRetirementAuthority(
  db: AppDb,
  effect: TaskEffectRow,
  sourceTaskId: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [replacement] = await tx
      .select({
        id: tasks.id,
        initialAssignmentHandedOffAt: tasks.initialAssignmentHandedOffAt,
      })
      .from(tasks)
      .innerJoin(
        resultAttempts,
        and(
          eq(resultAttempts.id, tasks.replacementSourceAttemptId),
          eq(resultAttempts.taskId, sourceTaskId),
        ),
      )
      .where(and(eq(tasks.id, effect.taskId), eq(tasks.replacementSourceAttemptId, effect.target)))
      .for(TASK_ROW_LOCK, { of: tasks })
      .limit(1);
    if (!replacement) return false;
    return replacement.initialAssignmentHandedOffAt !== null;
  });
}

export async function handleGoalChildReplacementRetire(
  effect: TaskEffectRow,
  context?: { db: AppDb },
) {
  if (!context) return { outcome: "not_implemented_in_wave_1" as const };
  const [source] = await context.db
    .select({ task: tasks })
    .from(resultAttempts)
    .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
    .where(eq(resultAttempts.id, effect.target))
    .limit(1);
  if (!source) {
    return { outcome: "compensated" as const, error: "source_result_attempt_missing" };
  }
  if (!(await hasRetirementAuthority(context.db, effect, source.task.id))) {
    return unrecoverable(context.db, {
      effectId: effect.id,
      replacementTaskId: effect.taskId,
      sourceTaskId: source.task.id,
      goalTaskId: source.task.goalTaskId,
      code: "replacement_retirement_assignment_unconsumed",
    });
  }

  try {
    await initiateRetirement(context.db, effect, source.task);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "replacement retirement lacks consumed assignment authority"
    ) {
      return unrecoverable(context.db, {
        effectId: effect.id,
        replacementTaskId: effect.taskId,
        sourceTaskId: source.task.id,
        goalTaskId: source.task.goalTaskId,
        code: "replacement_retirement_assignment_unconsumed",
      });
    }
    return {
      outcome: "retryable" as const,
      error: reportPublicFailure(error, "goal-child-replacement-retirement"),
    };
  }

  const archived = await context.db.transaction(async (tx) => {
    const [lockedSource] = await tx
      .select({ errorArchivedAt: tasks.errorArchivedAt })
      .from(tasks)
      .where(eq(tasks.id, source.task.id))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [closed] = await tx
      .select({ phase: taskStates.phase, outcome: taskStates.outcome })
      .from(taskStates)
      .where(eq(taskStates.taskId, source.task.id))
      .for("update")
      .limit(1);
    return (
      lockedSource !== undefined &&
      closed?.phase === "closed" &&
      closed.outcome === "error" &&
      lockedSource.errorArchivedAt !== null
    );
  });
  if (!archived) {
    return unrecoverable(context.db, {
      effectId: effect.id,
      replacementTaskId: effect.taskId,
      sourceTaskId: source.task.id,
      goalTaskId: source.task.goalTaskId,
      code: "source_retirement_state_changed",
    });
  }
  return { outcome: "succeeded" as const };
}

export async function assertReplacementConsumptionBeforeSourceRetirement(
  tx: Tx,
  sourceTaskId: string,
): Promise<void> {
  const [replacement] = await tx
    .select({
      id: tasks.id,
      initialAssignmentHandedOffAt: tasks.initialAssignmentHandedOffAt,
    })
    .from(tasks)
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.id, tasks.replacementSourceAttemptId),
        eq(resultAttempts.taskId, sourceTaskId),
      ),
    )
    .where(ne(tasks.id, sourceTaskId))
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK, { of: tasks })
    .limit(1);
  if (!replacement) return;
  if (replacement.initialAssignmentHandedOffAt === null) {
    throw new McpToolError("replacement_retirement_assignment_unconsumed");
  }
}
