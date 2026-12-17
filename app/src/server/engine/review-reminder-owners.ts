import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { collabReviewRemindersApply } from "@/lib/task-policy";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  plans,
  resultAttempts,
  taskFollowupCycleOwners,
  taskResults,
  tasks,
  validationFindings,
  validationRounds,
  validations,
  type ReviewReminderOwner,
} from "@/server/db/schema";
import { coordinatorHasOpenAssignmentSince } from "@/server/engine/delegated-work";
import { owedOrdinaryFindings, partitionFindingsByOwnerWait } from "@/server/engine/findings";
import {
  hasCommitAfterResultSnapshot,
  loadWorkerIntegrationGap,
  type WorkerIntegrationGap,
} from "@/server/engine/results/assessment-safety";
import { loadSubmissionOutlook, resubmissionOwed } from "@/server/engine/submission-outlook";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { readDeliverableReviewOwnerId } from "@/server/engine/task-owner-state";

export async function readActionableRoundReminder(
  db: AppDbOrTx,
  input: { taskId: string; coordinatorId: number; roundId: string; kind: "plan" | "result" },
) {
  const passes = await db
    .select({ id: validations.id, requesterKind: validations.requesterKind })
    .from(validations)
    .where(eq(validations.roundId, input.roundId));
  if (passes.length === 0 || passes.some((pass) => pass.requesterKind === "goalie")) return null;
  const outlook = await loadSubmissionOutlook(db, { taskId: input.taskId, kind: input.kind });
  const open = await db
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .where(
      and(
        inArray(
          validationFindings.validationId,
          passes.map((pass) => pass.id),
        ),
        eq(validationFindings.status, "open"),
      ),
    );
  // A rejected target may be held by an earlier finding still owed a decision
  // (an owner comment reopened it), not by anything this round reported. The
  // round owns that reminder too; carried findings keep their own arm.
  const owed =
    outlook?.state === "rejected" || outlook?.state === "changes_requested"
      ? (await owedOrdinaryFindings(db, { taskId: input.taskId, kind: input.kind })).filter(
          (finding) => finding.carriedToTaskId !== input.taskId,
        )
      : [];
  const candidates = [...new Set([...open, ...owed].map((finding) => finding.id))];
  if (candidates.length === 0) return null;
  const { actionable } = await partitionFindingsByOwnerWait(db, candidates);
  const earliest = actionable[0]?.createdAt;
  if (!earliest) return null;
  if (actionable.every((finding) => finding.disputed) && !resubmissionOwed(outlook)) return null;
  if (await coordinatorHasOpenAssignmentSince(db, input.coordinatorId, earliest)) return null;
  return { outlook };
}

export async function readCyclePlanOwnerId(db: AppDbOrTx, taskId: string, cycle: number) {
  const [plan] = await db
    .select({ id: plans.id })
    .from(plans)
    .where(and(eq(plans.taskId, taskId), eq(plans.cycle, cycle), eq(plans.isCurrent, true)))
    .limit(1);
  return plan?.id ?? null;
}

type ReviewReminderOwnerVerdict =
  | {
      type: "findings";
      findings: NonNullable<Awaited<ReturnType<typeof readActionableRoundReminder>>>;
    }
  | { type: "worker_integration"; gap: WorkerIntegrationGap };

/** The admission and send checks call this with the recipient task locked. */
export async function readReviewReminderOwner(
  db: AppDbOrTx,
  taskId: string,
  coordinatorId: number,
  owner: ReviewReminderOwner,
): Promise<ReviewReminderOwnerVerdict | null> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!task || !collabReviewRemindersApply(task)) return null;
  const state = await readTaskLifecycleState(db, taskId);
  if (state?.cycle !== owner.cycle) return null;
  const liveResultPhase =
    state.phase === "execute" || (state.phase === "assess" && state.assessMode === "deliverable");

  if (owner.type === "worker_integration") {
    if (owner.subject.type === "plan") {
      if (
        state.phase !== "execute" ||
        (await readCyclePlanOwnerId(db, taskId, state.cycle)) !== owner.subject.planId
      )
        return null;
    } else if (owner.subject.type === "result") {
      if (
        !liveResultPhase ||
        (await readDeliverableReviewOwnerId(db, taskId, state.cycle)) !== owner.subject.attemptId
      )
        return null;
      // Snapshot staleness outranks the integration gap in Result assessment.
      // The detailed gap below establishes the integration blocker itself.
      if (await hasCommitAfterResultSnapshot(db, { taskId, attemptId: owner.subject.attemptId }))
        return null;
    } else {
      return null;
    }
    if (state.cycle === 1) {
      if (owner.reopenedEventId !== null) return null;
    } else {
      const [reopened] = await db
        .select()
        .from(taskFollowupCycleOwners)
        .where(
          and(
            eq(taskFollowupCycleOwners.taskId, taskId),
            eq(taskFollowupCycleOwners.cycle, state.cycle),
          ),
        )
        .limit(1);
      if (
        !reopened ||
        reopened.reopenedEventId !== owner.reopenedEventId ||
        reopened.agentId !== coordinatorId
      )
        return null;
    }
    const gap = await loadWorkerIntegrationGap(db, taskId, coordinatorId);
    return gap ? { type: "worker_integration", gap } : null;
  }

  const kind = owner.type === "plan_round" ? "plan" : "result";
  if (owner.type === "plan_round") {
    if (
      (state.phase !== "plan" && state.phase !== "execute") ||
      (await readCyclePlanOwnerId(db, taskId, state.cycle)) !== owner.planId
    )
      return null;
  } else {
    if (!liveResultPhase) return null;
    const [current] = await db
      .select({ id: taskResults.id })
      .from(taskResults)
      .innerJoin(
        resultAttempts,
        and(
          eq(resultAttempts.id, taskResults.currentAttemptId),
          eq(resultAttempts.resultId, taskResults.id),
          eq(resultAttempts.taskId, taskId),
          eq(resultAttempts.cycle, state.cycle),
        ),
      )
      .where(
        and(
          eq(taskResults.taskId, taskId),
          eq(taskResults.cycle, state.cycle),
          eq(taskResults.id, owner.resultId),
          eq(taskResults.currentAttemptId, owner.attemptId),
          eq(taskResults.state, "open"),
        ),
      )
      .limit(1);
    if (!current) return null;
  }
  const [round] = await db
    .select()
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, taskId),
        eq(validationRounds.targetKind, kind),
        ne(validationRounds.status, "cancelled"),
        owner.type === "plan_round"
          ? eq(validationRounds.planId, owner.planId)
          : and(
              eq(validationRounds.resultId, owner.resultId),
              eq(validationRounds.attemptId, owner.attemptId),
            ),
      ),
    )
    .orderBy(desc(validationRounds.openedAt), desc(validationRounds.id))
    .limit(1);
  if (
    round?.id !== owner.roundId ||
    round.status !== "settled" ||
    !round.settledAt ||
    !round.noticeSentAt
  )
    return null;
  const findings = await readActionableRoundReminder(db, {
    taskId,
    coordinatorId,
    roundId: owner.roundId,
    kind,
  });
  return findings ? { type: "findings", findings } : null;
}
