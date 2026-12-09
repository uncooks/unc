import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { dispatchValidationCancellationNotices } from "@/server/engine/validation-cancellation-notice";
import { and, asc, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  plans,
  resultAttempts,
  taskResults,
  taskStates,
  validationRounds,
} from "@/server/db/schema";
import {
  applyLockedValidationCancellation,
  discoverAndLockValidationCancellation,
  prelockValidationCancellationOwners,
  ValidationCancellationConflictError,
  type LockedValidationCancellation,
  type ValidationCancellationRequest,
} from "@/server/engine/validation-rounds";
import { publishValidationCancellationOwnerTasks } from "@/server/engine/validation-cancellation-publication";
import type { Tx } from "@/server/task-state/tx";

const DEFAULT_REPAIR_LIMIT = 20;
const OBSOLETE_TARGET_REASON = "Validation cancelled because its target is no longer current.";

export interface ObsoleteValidationRepairResult {
  repairedRoundIds: string[];
}

function cancellationRequest(
  round: Pick<
    typeof validationRounds.$inferSelect,
    "id" | "taskId" | "targetKind" | "planId" | "resultId" | "attemptId"
  >,
): ValidationCancellationRequest | null {
  if (round.targetKind === "plan" && round.planId !== null) {
    return {
      roundId: round.id,
      target: { kind: "plan", taskId: round.taskId, planId: round.planId },
      policy: "obsolete_target_wide",
      reason: OBSOLETE_TARGET_REASON,
    };
  }
  if (round.targetKind === "result" && round.resultId !== null && round.attemptId !== null) {
    return {
      roundId: round.id,
      target: {
        kind: "result",
        taskId: round.taskId,
        resultId: round.resultId,
        attemptId: round.attemptId,
      },
      policy: "obsolete_target_wide",
      reason: OBSOLETE_TARGET_REASON,
    };
  }
  return null;
}

async function targetIsObsolete(tx: Tx, locked: LockedValidationCancellation): Promise<boolean> {
  const target = locked.request.target;
  const [state] = await tx
    .select({ phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, target.taskId))
    .limit(1);
  if (target.kind === "plan") {
    if (state?.phase !== "plan") return true;
    const [current] = await tx
      .select({ id: plans.id })
      .from(plans)
      .where(
        and(
          eq(plans.id, target.planId),
          eq(plans.taskId, target.taskId),
          eq(plans.isCurrent, true),
          eq(plans.approvalStatus, "pending"),
        ),
      )
      .limit(1);
    return current === undefined;
  }
  if (state?.phase !== "assess") return true;
  const [current] = await tx
    .select({ id: resultAttempts.id })
    .from(taskResults)
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.id, taskResults.currentAttemptId),
        eq(resultAttempts.resultId, taskResults.id),
        eq(resultAttempts.taskId, taskResults.taskId),
      ),
    )
    .where(
      and(
        eq(taskResults.id, target.resultId),
        eq(taskResults.taskId, target.taskId),
        eq(taskResults.state, "open"),
        eq(taskResults.currentAttemptId, target.attemptId),
        eq(resultAttempts.state, "submitted"),
      ),
    )
    .limit(1);
  return current === undefined;
}

/** Repair running validation rounds whose immutable target already lost authority. */
export async function sweepObsoleteValidationRounds(
  db: AppDb,
  options: {
    limit?: number;
    roundId?: string;
    claimToken?: string;
    log?: (message: string) => void;
  } = {},
): Promise<ObsoleteValidationRepairResult> {
  const candidates = await db
    .select({
      id: validationRounds.id,
      taskId: validationRounds.taskId,
      targetKind: validationRounds.targetKind,
      planId: validationRounds.planId,
      resultId: validationRounds.resultId,
      attemptId: validationRounds.attemptId,
    })
    .from(validationRounds)
    .leftJoin(taskStates, eq(taskStates.taskId, validationRounds.taskId))
    .leftJoin(
      plans,
      and(eq(validationRounds.targetKind, "plan"), eq(plans.id, validationRounds.planId)),
    )
    .leftJoin(
      taskResults,
      and(
        eq(validationRounds.targetKind, "result"),
        eq(taskResults.id, validationRounds.resultId),
        eq(taskResults.taskId, validationRounds.taskId),
      ),
    )
    .leftJoin(
      resultAttempts,
      and(
        eq(validationRounds.targetKind, "result"),
        eq(resultAttempts.id, validationRounds.attemptId),
        eq(resultAttempts.resultId, validationRounds.resultId),
      ),
    )
    .where(
      and(
        eq(validationRounds.status, "running"),
        options.roundId ? eq(validationRounds.id, options.roundId) : undefined,
        options.claimToken ? eq(validationRounds.repairClaimToken, options.claimToken) : undefined,
        or(
          and(
            eq(validationRounds.targetKind, "plan"),
            or(
              isNull(plans.id),
              eq(plans.isCurrent, false),
              ne(plans.approvalStatus, "pending"),
              isNull(taskStates.taskId),
              ne(taskStates.phase, "plan"),
            ),
          ),
          and(
            eq(validationRounds.targetKind, "result"),
            or(
              isNull(taskResults.id),
              ne(taskResults.state, "open"),
              sql`${taskResults.currentAttemptId} IS DISTINCT FROM ${validationRounds.attemptId}`,
              isNull(resultAttempts.id),
              ne(resultAttempts.state, "submitted"),
              isNull(taskStates.taskId),
              ne(taskStates.phase, "assess"),
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(validationRounds.openedAt), asc(validationRounds.id))
    .limit(options.limit ?? DEFAULT_REPAIR_LIMIT);

  const repairedRoundIds: string[] = [];
  for (const candidate of candidates) {
    const request = cancellationRequest(candidate);
    if (!request) continue;
    let repaired: {
      roundId: string;
      taskIds: string[];
    } | null;
    try {
      repaired = await withNotificationPublicationTransaction(db, async (tx) => {
        const prelock = await prelockValidationCancellationOwners(tx, request);
        const locked = await discoverAndLockValidationCancellation(tx, request, prelock);
        if (options.claimToken && locked.round.repairClaimToken !== options.claimToken) return null;
        if (locked.round.status !== "running" || !(await targetIsObsolete(tx, locked))) return null;
        await applyLockedValidationCancellation(tx, locked);
        return {
          roundId: locked.round.id,
          taskIds: [
            ...new Set([
              locked.request.target.taskId,
              ...locked.validatorAgents.map((agent) => agent.taskId),
            ]),
          ],
        };
      });
    } catch (error) {
      if (options.claimToken || !(error instanceof ValidationCancellationConflictError))
        throw error;
      options.log?.(`obsolete validation round ${candidate.id} changed during repair`);
      continue;
    }
    if (!repaired) continue;
    repairedRoundIds.push(repaired.roundId);
    await publishValidationCancellationOwnerTasks(db, repaired.taskIds);
    await dispatchValidationCancellationNotices(db, candidate.taskId);
  }
  return { repairedRoundIds };
}
