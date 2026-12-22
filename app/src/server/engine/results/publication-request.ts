import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  events,
  resultAttempts,
  resultItems,
  taskResults,
  taskStates,
  tasks,
  validationRounds,
} from "@/server/db/schema";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import {
  appendAndProjectTaskLifecycle,
  loadTaskLifecycleDedupeWinner,
  type TaskLifecycleOwnerSnapshot,
} from "@/server/lifecycle/projector";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import type { Tx } from "@/server/task-state/tx";
import { deferredResultRoundOwed } from "./deferred-round-state";
import { loadResultPublishIntent } from "./publication-intent";

export const resultPublicationRequestedDedupeKey = (attemptId: string) =>
  `result-publication-requested:${attemptId}`;

/**
 * Append `ResultPublicationRequested` and arm `result_publish` for a Result
 * attempt whose validation released it: a PASS, a round that went terminal
 * without one, or a target-level `ValidationUnavailable`. A no-op when the
 * attempt owes no publication (`loadResultPublishIntent` is null) or one was
 * already requested for it. Returns whether this call requested it.
 */
export async function armResultPublicationRequested(
  tx: Tx,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    cycle: number;
    previousLifecycleEventId: string;
    ownerSnapshot: TaskLifecycleOwnerSnapshot;
  },
): Promise<boolean> {
  const publishIntent = await loadResultPublishIntent(tx, {
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
  });
  if (!publishIntent) return false;
  const dedupeKey = resultPublicationRequestedDedupeKey(input.attemptId);
  const payload = {
    type: "ResultPublicationRequested" as const,
    cycle: input.cycle,
    resultId: input.resultId,
    attemptId: input.attemptId,
    itemId: publishIntent.payload.primaryItemId,
  };
  const [existing] = await tx
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, dedupeKey)))
    .limit(1);
  if (existing) {
    await loadTaskLifecycleDedupeWinner(tx, {
      taskId: input.taskId,
      dedupeKey,
      source: "system",
      payload,
    });
    return false;
  }
  const publication = await appendAndProjectTaskLifecycle(tx, {
    taskId: input.taskId,
    dedupeKey,
    previousLifecycleEventId: input.previousLifecycleEventId,
    source: "system",
    payload,
    lockOwners: () => Promise.resolve(input.ownerSnapshot),
    onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
  });
  if (!publication.applied) throw new McpToolError("Result publication owner is stale");
  await armLifecycleEffects(
    tx,
    { taskId: input.taskId, lifecycleEventId: publication.event.id, originCycle: input.cycle },
    preallocateEffectIntents([publishIntent]),
  );
  return true;
}

/**
 * Attempts released by validation without a verdict (`validation_standing =
 * 'unavailable'`) whose deliverable owes a pull request and never had
 * publication requested: rows released before release arming existed. The
 * intent loader still has the final word per row.
 */
export const releasedResultPublicationSql = sql`
  ${resultAttempts.state} = 'submitted'
  AND ${resultAttempts.validationStanding} = 'unavailable'
  AND (
    SELECT true FROM ${taskResults} r
    WHERE r.id = ${resultAttempts.resultId}
      AND r.project_id = ${resultAttempts.projectId}
      AND (SELECT r.state = 'open' AND r.current_attempt_id = ${resultAttempts.id}) IS TRUE
    LIMIT 1
  ) IS TRUE
  AND (
    SELECT true FROM ${tasks} t
    WHERE t.id = ${resultAttempts.taskId}
      AND t.goal_task_id IS NULL
      AND t.kind <> 'goal'
      AND EXISTS (SELECT 1 FROM ${taskStates} s WHERE s.task_id = t.id AND s.phase <> 'closed')
      AND t.delivery_code = 'required'
    LIMIT 1
  ) IS TRUE
  AND (
    SELECT true FROM ${resultItems} i
    WHERE i.attempt_id = ${resultAttempts.id}
      AND i.role = 'primary'
      AND i.registered_type = 'repository_snapshot'
      AND i.snapshot_branch IS NOT NULL
      AND i.snapshot_head_sha IS NOT NULL
    LIMIT 1
  ) IS TRUE
  AND (
    SELECT true FROM ${events} e
    WHERE e.task_id = ${resultAttempts.taskId}
      AND e.dedupe_key = 'result-publication-requested:' || ${resultAttempts.id}
    LIMIT 1
  ) IS NOT TRUE`;

export function releasedPublicationCandidatesQuery(db: AppDb, limit: number, after: string | null) {
  return db
    .select({
      id: resultAttempts.id,
      taskId: resultAttempts.taskId,
      resultId: resultAttempts.resultId,
    })
    .from(resultAttempts)
    .where(
      after === null
        ? releasedResultPublicationSql
        : and(releasedResultPublicationSql, gt(resultAttempts.id, after)),
    )
    .orderBy(asc(resultAttempts.id))
    .limit(limit);
}

/** Per-replica keyset position; wraps after the last page. */
let releasedPublicationCursor: string | null = null;

/**
 * Request publication for released attempts that predate release arming, one
 * attempt per transaction. Rows the intent loader refuses stay candidates, so
 * the cursor walks past them instead of rescanning them first every tick.
 */
export async function repairReleasedResultPublications(
  db: AppDb,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<number> {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit <= 0)
    throw new RangeError("invalid publication repair limit");
  const page = await releasedPublicationCandidatesQuery(db, limit, releasedPublicationCursor);
  let armed = 0;
  for (const candidate of page) {
    options.signal?.throwIfAborted();
    const boundary = productionTaskEntityMutationBoundary(db);
    try {
      const requested = await boundary.settle(
        db.transaction((tx) =>
          boundary.mutateInTransaction(tx, candidate.taskId, async (ownerTx) => {
            const value = await armReleasedPublication(ownerTx, candidate);
            return { value, sources: value ? ["result_attempts" as const] : [] };
          }),
        ),
        [candidate.taskId],
      );
      if (requested) armed += 1;
    } finally {
      releasedPublicationCursor = candidate.id;
    }
  }
  options.signal?.throwIfAborted();
  if (page.length < limit) releasedPublicationCursor = null;
  return armed;
}

async function armReleasedPublication(
  tx: Tx,
  candidate: { id: string; taskId: string; resultId: string },
): Promise<boolean> {
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, candidate.taskId))
    .for(TASK_ROW_LOCK);
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, candidate.taskId))
    .for("update");
  if (!state || state.phase === "closed") return false;
  const [attempt] = await tx
    .select({ id: resultAttempts.id })
    .from(resultAttempts)
    .where(and(eq(resultAttempts.id, candidate.id), releasedResultPublicationSql))
    .for("update");
  if (!attempt) return false;
  const [liveRound] = await tx
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, candidate.taskId),
        eq(validationRounds.attemptId, candidate.id),
        eq(validationRounds.status, "running"),
      ),
    )
    .limit(1);
  if (liveRound) return false;
  if (await deferredResultRoundOwed(tx, { taskId: candidate.taskId, attemptId: candidate.id }))
    return false;
  const owners = await readLifecycleOwnerIds(tx, candidate.taskId, state.cycle);
  if (
    owners.currentResultAttemptId !== candidate.id ||
    owners.activeResultValidationRoundId !== null
  )
    return false;
  return armResultPublicationRequested(tx, {
    taskId: candidate.taskId,
    resultId: candidate.resultId,
    attemptId: candidate.id,
    cycle: state.cycle,
    previousLifecycleEventId: state.lastLifecycleEventId,
    ownerSnapshot: {
      currentPlanId: owners.currentPlanId,
      activePlanValidationRoundId: owners.activePlanValidationRoundId,
      currentResultId: candidate.resultId,
      currentResultAttemptId: candidate.id,
      activeResultValidationRoundId: null,
      currentRepositoryHead: null,
    },
  });
}
