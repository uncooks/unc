import { and, eq, sql, type SQL } from "drizzle-orm";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import type { AppDb } from "@/server/db/client";
import {
  events,
  plans,
  resultAttempts,
  taskDormantEpisodeOwners,
  taskFollowupCycleOwners,
  taskResults,
  taskStates,
  tasks,
  validationRounds,
} from "@/server/db/schema";
import type { TaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import type { Tx } from "@/server/task-state/tx";

const deliverableAttemptJoin = and(
  eq(resultAttempts.id, taskResults.currentAttemptId),
  eq(resultAttempts.resultId, taskResults.id),
  eq(resultAttempts.taskId, taskResults.taskId),
  eq(resultAttempts.projectId, taskResults.projectId),
  eq(resultAttempts.cycle, taskResults.cycle),
);

function deliverableAttemptWhere(taskId: string | SQL, cycle: number | SQL) {
  return and(
    eq(taskResults.taskId, taskId),
    eq(taskResults.cycle, cycle),
    eq(taskResults.state, "open"),
    eq(resultAttempts.state, "submitted"),
  );
}

function followupOwnerWhere(taskId: string | SQL, cycle: number | SQL) {
  return and(
    eq(taskFollowupCycleOwners.taskId, taskId),
    eq(taskFollowupCycleOwners.cycle, cycle),
    eq(events.taskId, taskId),
    eq(events.lifecycleSubjectKind, "task"),
    eq(events.lifecycleTaskId, taskId),
    eq(events.eventType, "TaskReopened"),
    sql`(${events.payload}->>'cycle')::integer = ${cycle}`,
    sql`(${events.payload}->>'previousCycle')::integer = ${sql`${cycle} - 1`}`,
  );
}

export async function readCurrentPlanOwnerId(db: AppDb | Tx, taskId: string) {
  const [row] = await db
    .select({ id: plans.id })
    .from(plans)
    .where(and(eq(plans.taskId, taskId), eq(plans.isCurrent, true)))
    .limit(1);
  return row?.id ?? null;
}

export interface ActiveValidationOwnerIds {
  plan: string | null;
  result: string | null;
}

/** One statement: every lifecycle owner identity as a scalar subquery. */
function lifecycleOwnerIdsSelect(db: AppDb | Tx, taskId: string | SQL, cycle: number | SQL) {
  const plan = db
    .select({ id: plans.id })
    .from(plans)
    .where(and(eq(plans.taskId, taskId), eq(plans.isCurrent, true)))
    .limit(1);
  const validation = (kind: "plan" | "result") =>
    db
      .select({ id: validationRounds.id })
      .from(validationRounds)
      .where(
        and(
          eq(validationRounds.taskId, taskId),
          eq(validationRounds.status, "running"),
          eq(validationRounds.targetKind, kind),
        ),
      )
      .limit(1);
  const attempt = (column: typeof resultAttempts.id | typeof resultAttempts.resultId) =>
    db
      .select({ id: column })
      .from(taskResults)
      .innerJoin(resultAttempts, deliverableAttemptJoin)
      .where(deliverableAttemptWhere(taskId, cycle))
      .limit(1);
  const followup = db
    .select({ id: taskFollowupCycleOwners.reopenedEventId })
    .from(taskFollowupCycleOwners)
    .innerJoin(events, eq(events.id, taskFollowupCycleOwners.reopenedEventId))
    .where(followupOwnerWhere(taskId, cycle))
    .limit(1);
  return {
    followupReopenedEventId: sql<string | null>`(${followup})`.as("followupReopenedEventId"),
    currentPlanId: sql<string | null>`(${plan})`.as("currentPlanId"),
    activePlanValidationRoundId: sql<string | null>`(${validation("plan")})`.as(
      "activePlanValidationRoundId",
    ),
    currentResultId: sql<string | null>`(${attempt(resultAttempts.resultId)})`.as(
      "currentResultId",
    ),
    currentResultAttemptId: sql<string | null>`(${attempt(resultAttempts.id)})`.as(
      "currentResultAttemptId",
    ),
    activeResultValidationRoundId: sql<string | null>`(${validation("result")})`.as(
      "activeResultValidationRoundId",
    ),
  };
}

export async function readLifecycleOwnerIds(db: AppDb | Tx, taskId: string, cycle: number) {
  const [row] = await db
    .select(lifecycleOwnerIdsSelect(db, taskId, cycle))
    .from(tasks)
    .where(eq(tasks.id, taskId));
  return lifecycleOwnersFromRow(row);
}

function lifecycleOwnersFromRow(
  row:
    | {
        followupReopenedEventId: string | null;
        currentPlanId: string | null;
        activePlanValidationRoundId: string | null;
        currentResultId: string | null;
        currentResultAttemptId: string | null;
        activeResultValidationRoundId: string | null;
      }
    | undefined,
) {
  return {
    followupReopenedEventId: row?.followupReopenedEventId ?? null,
    currentPlanId: row?.currentPlanId ?? null,
    activePlanValidationRoundId: row?.activePlanValidationRoundId ?? null,
    currentResultId: row?.currentResultId ?? null,
    currentResultAttemptId: row?.currentResultAttemptId ?? null,
    activeResultValidationRoundId: row?.activeResultValidationRoundId ?? null,
    currentRepositoryHead: null,
  };
}

/** A terminal command that already owns the task/state can read its optional exact replay together. */
export async function readLifecycleOwnerIdsAndCommandEvent(
  tx: Tx,
  prefix: import("@/server/lifecycle/owner-locks").LockedLifecycleTaskPrefix,
  dedupeKey: string,
) {
  if (prefix.transaction !== tx || prefix.taskCycle === undefined)
    throw new Error("Terminal command replay requires its exact locked task prefix");
  const [row] = await tx
    .select({
      owners: lifecycleOwnerIdsSelect(tx, prefix.taskId, prefix.taskCycle),
      recorded: events,
    })
    .from(tasks)
    .leftJoin(events, and(eq(events.taskId, prefix.taskId), eq(events.dedupeKey, dedupeKey)))
    .where(eq(tasks.id, prefix.taskId))
    .limit(1);
  return { owners: lifecycleOwnersFromRow(row?.owners), recorded: row?.recorded ?? null };
}

/** One statement with the exact scalar owner predicates, after the complete task locks. */
export async function readLifecycleOwnerIdsBatch(
  tx: Tx,
  states: readonly { taskId: string; cycle: number }[],
) {
  if (!states.length) return new Map<string, Awaited<ReturnType<typeof readLifecycleOwnerIds>>>();
  const requested = sql`(VALUES ${sql.join(
    states.map(({ taskId, cycle }) => sql`(${taskId}::text, ${cycle}::integer)`),
    sql`, `,
  )}) AS requested(task_id, cycle)`;
  const rows = await tx
    .select({
      taskId: tasks.id,
      ...lifecycleOwnerIdsSelect(tx, sql`tasks.id`, sql`requested.cycle`),
      currentRepositoryHead: sql<null>`NULL::text`,
    })
    .from(tasks)
    .innerJoin(requested, sql`requested.task_id = ${tasks.id}`);
  return new Map(rows.map(({ taskId, ...owner }) => [taskId, owner]));
}

export async function readActiveValidationOwnerIds(
  db: AppDb | Tx,
  taskId: string,
): Promise<ActiveValidationOwnerIds> {
  const rows = await db
    .select({ id: validationRounds.id, kind: validationRounds.targetKind })
    .from(validationRounds)
    .where(and(eq(validationRounds.taskId, taskId), eq(validationRounds.status, "running")));
  let plan: string | null = null;
  let result: string | null = null;
  for (const row of rows) {
    if (row.kind === "plan") plan = row.id;
    if (row.kind === "result") result = row.id;
  }
  return { plan, result };
}

/** Exact current submitted Result attempt used by deliverable-review guards. */
export async function readDeliverableReviewOwnerId(
  db: AppDb | Tx,
  taskId: string,
  cycle: number,
): Promise<string | null> {
  const [row] = await db
    .select({ id: resultAttempts.id })
    .from(taskResults)
    .innerJoin(resultAttempts, deliverableAttemptJoin)
    .where(deliverableAttemptWhere(taskId, cycle))
    .limit(1);
  return row?.id ?? null;
}

/** An obsolete lifecycle event can advance the cursor past the unique successful close. */
export async function findSuccessfulFollowupClosedOwner(
  db: AppDb | Tx,
  taskId: string,
  state: { cycle: number; closureCause: string; phaseChangedAt: Date },
) {
  const candidates = await db
    .select({ id: events.id, createdAt: events.createdAt, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.lifecycleSubjectKind, "task"),
        eq(events.eventType, "TaskCompleted"),
        sql`${events.payload}->>'cycle' = ${String(state.cycle)}`,
      ),
    );
  const matches = candidates.flatMap((event) => {
    const payload = taskLifecycleEventPayloadSchema.safeParse(event.payload);
    return payload.success &&
      payload.data.type === "TaskCompleted" &&
      payload.data.cycle === state.cycle &&
      payload.data.cause === state.closureCause &&
      event.createdAt.getTime() === state.phaseChangedAt.getTime()
      ? [
          {
            closedEventId: event.id,
            closedAt: event.createdAt,
            cycle: payload.data.cycle,
            cause: payload.data.cause,
          },
        ]
      : [];
  });
  return matches.length === 1 ? matches[0] : null;
}

export async function hasValidFollowupCycleOwner(
  db: AppDb | Tx,
  taskId: string,
  state: TaskLifecycleState,
  cycle = state.cycle,
): Promise<boolean> {
  if (state.phase !== "execute" || state.cycle !== cycle) return false;
  const [row] = await db
    .select({
      id: taskFollowupCycleOwners.taskId,
      reopenedAt: events.createdAt,
    })
    .from(taskFollowupCycleOwners)
    .innerJoin(events, eq(events.id, taskFollowupCycleOwners.reopenedEventId))
    .where(
      and(
        eq(taskFollowupCycleOwners.taskId, taskId),
        eq(taskFollowupCycleOwners.cycle, cycle),
        eq(events.taskId, taskId),
        eq(events.lifecycleSubjectKind, "task"),
        eq(events.lifecycleTaskId, taskId),
        eq(events.eventType, "TaskReopened"),
        sql`(${events.payload}->>'cycle')::integer = ${cycle}`,
      ),
    )
    .limit(1);
  return row?.reopenedAt.getTime() === state.phaseChangedAt.getTime();
}

/** Exact successful-reopen owner, independent of the current phase boundary. */
export async function readFollowupCycleOwner(db: AppDb | Tx, taskId: string, cycle: number) {
  const [row] = await db
    .select({ reopenedEventId: taskFollowupCycleOwners.reopenedEventId })
    .from(taskFollowupCycleOwners)
    .innerJoin(events, eq(events.id, taskFollowupCycleOwners.reopenedEventId))
    .where(followupOwnerWhere(taskId, cycle))
    .limit(1);
  return row ?? null;
}

/**
 * A member or the goalie decides on the submitted attempt while the review is
 * live or while it is parked: a dormant task whose exact episode returns to `assess` keeps
 * its deliverable review owner, so the decision needs no wake first.
 */
export async function assessModeAdmitsResultDecision(
  tx: AppDb | Tx,
  taskId: string,
  assessMode: (typeof taskStates.$inferSelect)["assessMode"],
  options: { lock?: boolean } = {},
): Promise<boolean> {
  if (assessMode === "deliverable") return true;
  if (assessMode !== "dormant") return false;
  const query = tx
    .select({ returnPhase: taskDormantEpisodeOwners.returnPhase })
    .from(taskDormantEpisodeOwners)
    .where(eq(taskDormantEpisodeOwners.taskId, taskId))
    .limit(1);
  const [episode] = options.lock === false ? await query : await query.for("update");
  return episode?.returnPhase === "assess";
}

/**
 * SQL form of a Result review that admits its decision, live or parked on an
 * episode returning to `assess`, correlated to `task_states.task_id`.
 */
export function resultReviewAdmitsSql(): SQL {
  return sql`(${taskStates.phase} = 'assess' AND (${taskStates.assessMode} = 'deliverable'
    OR (${taskStates.assessMode} = 'dormant' AND EXISTS (
      SELECT 1 FROM ${taskDormantEpisodeOwners}
      WHERE ${taskDormantEpisodeOwners.taskId} = ${taskStates.taskId}
        AND ${taskDormantEpisodeOwners.returnPhase} = 'assess'))))`;
}

/**
 * `attemptId` still owns the task's Result decision in `cycle`: the review is
 * live, or parked on an episode returning to `assess`. Reads only; a caller
 * that needs the episode held uses `assessModeAdmitsResultDecision` under its
 * own locks.
 */
export async function resultDecisionOwnerHolds(
  db: AppDb | Tx,
  taskId: string,
  owner: { cycle: number; attemptId: string },
): Promise<boolean> {
  const [state] = await db
    .select({ phase: taskStates.phase, cycle: taskStates.cycle, assessMode: taskStates.assessMode })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  if (state?.phase !== "assess" || state.cycle !== owner.cycle) return false;
  if (state.assessMode !== "deliverable") {
    if (state.assessMode !== "dormant") return false;
    const [episode] = await db
      .select({ returnPhase: taskDormantEpisodeOwners.returnPhase })
      .from(taskDormantEpisodeOwners)
      .where(eq(taskDormantEpisodeOwners.taskId, taskId))
      .limit(1);
    if (episode?.returnPhase !== "assess") return false;
  }
  return (await readDeliverableReviewOwnerId(db, taskId, owner.cycle)) === owner.attemptId;
}
