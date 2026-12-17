import { deriveCiState } from "@/lib/ci-status";
import { taskStateDbNow } from "./time";
import {
  isErroredWithoutEnabledRetrySql,
  isErroredWithoutEnabledRetry,
  isQuotaBlockingNow,
  isQuotaBlockingNowSql,
} from "@/server/db/agent-retry";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { TaskEffectStatus } from "@/lib/task-state/effects";
import type { TaskState, TaskStateDeliverableReviewOwner } from "@/lib/task-state/state";
import {
  agents,
  artifacts,
  plans,
  projects,
  taskEffects,
  tasks,
  todos,
  validations,
  resultAttempts,
  taskResults,
} from "@/server/db/schema";
import type { ArtifactRefData } from "@/server/db/json-types";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";

export type LockedTaskRow = Pick<typeof tasks.$inferSelect, "id" | "projectId">;
type DeliverableReviewOwner = NonNullable<TaskState["deliverableReviewOwner"]>;

/** Relational facts read together for scoped presentation recompute. */
export interface TaskPresentationFacts {
  plan: {
    id: string;
    approvalStatus: "pending" | "approved" | "rejected";
    isCurrent: boolean;
  } | null;
  planValidation: PresentationValidationFact | null;
  codeValidation: PresentationValidationFact | null;
  agents: readonly {
    id: string;
    isLive: boolean;
    activity: "working" | "idle" | "dreaming" | "errored" | "unknown";
    executionGeneration: number;
    quotaBlocked: boolean;
    erroredWithoutRetry: boolean;
    runtimeId: string | null;
    spawnIncarnationId: string | null;
  }[];
  openUserQuestionTodoIds: readonly string[];
  runningCiRefs: readonly string[];
  deliverableReviewOwner: TaskStateDeliverableReviewOwner | null;
  pendingInputEffects: readonly { effectId: string; status: TaskEffectStatus }[];
}

interface PresentationValidationFact {
  id: string;
  status: "running" | "completed" | "errored" | "cancelled";
  validatorAgentId: string;
  validatorExecutionGeneration: number;
}

export interface TaskStateOwnerReadContext {
  /**
   * The review owner established by the locked current state and command, not
   * by the next snapshot being checked. The row must still exist below.
   */
  deliverableReviewOwner: TaskState["deliverableReviewOwner"];
  /** Exact runtime-effect owners whose generation is part of this command's guard. */
  exactAgentIds?: readonly string[];
  /**
   * Validators named by the command's `validation_create` mutations. They own
   * this command's generation guard but are not yet reachable through the
   * state's active validation ref, so they need naming to be loaded — a
   * recycled validator is neither live nor the newest row. They do NOT stand in
   * for the newest-agent anchor: naming one must not suppress it.
   */
  validationCreateValidatorAgentIds?: readonly string[];
}

/** Exact immutable-wire lookup for the workflow coordinator owner. */
export function currentCoordinatorOwnerQuery(tx: AppDbOrTx, taskId: string) {
  return tx
    .select({
      id: agents.id,
      state: agents.state,
      pid: agents.pid,
      executionGeneration: agents.executionGeneration,
      executionRepo: agents.executionRepo,
    })
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")))
    .limit(1);
}

const liveAgentPredicate = sql`(${agents.pid} IS NOT NULL OR ${agents.state} NOT IN ('unknown', 'errored'))`;
const unresolvedRuntimeInputPredicate = sql`${taskEffects.state} IN ('pending', 'leased', 'ambiguous')`;
const openUserQuestionPredicate = and(
  eq(todos.kind, "question"),
  eq(todos.targetType, "user"),
  eq(todos.completed, false),
);
export const runningCiPredicate = sql`(
  ${artifacts.refData}->>'merge_conflict'='checking' OR
  CASE WHEN ${artifacts.refData}#>>'{repository,provider}'='gitlab'
    AND ${artifacts.refData}#>>'{gitlabCiScope,status}' IN ('success','running','failure')
    THEN ${artifacts.refData}#>>'{gitlabCiScope,status}'='running'
    ELSE jsonb_path_exists(${artifacts.refData},
      '$.keyvalue() ? (@.key like_regex "^ci_" && !(@.key like_regex "_err$") && @.value == "running")')
  END
)`;
const agentOwnerFactSelection = {
  id: agents.id,
  state: agents.state,
  pid: agents.pid,
  runtimeId: agents.runtimeId,
  executionGeneration: agents.executionGeneration,
  spawnIncarnationId: agents.turnIncarnationId,
  retryNotBefore: agents.retryNotBefore,
  retryReason: agents.retryReason,
};

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function databaseAgentIds(values: readonly string[]): number[] {
  const ids: number[] = [];
  for (const value of uniqueStrings(values)) {
    const id = Number(value);
    if (Number.isSafeInteger(id) && id > 0) ids.push(id);
  }
  return ids.sort((left, right) => left - right);
}

function validationRoundIds(state: TaskState): string[] {
  return uniqueStrings([
    ...(state.activePlanValidationRoundId === null ? [] : [state.activePlanValidationRoundId]),
    ...(state.activeResultValidationRoundId === null ? [] : [state.activeResultValidationRoundId]),
  ]);
}

function reviewValidationIds(reviewOwners: readonly DeliverableReviewOwner[]): string[] {
  return uniqueStrings([
    ...reviewOwners.flatMap((owner) => (owner.kind === "code_validation" ? [owner.id] : [])),
  ]);
}

function artifactIds(reviewOwners: readonly DeliverableReviewOwner[]): string[] {
  return uniqueStrings(
    reviewOwners.flatMap((owner) => (owner.kind === "pr_artifact" ? [owner.id] : [])),
  );
}

function resultAttemptIds(reviewOwners: readonly DeliverableReviewOwner[]): string[] {
  return uniqueStrings(
    reviewOwners.flatMap((owner) => (owner.kind === "result_attempt" ? [owner.id] : [])),
  );
}

function exactOrCurrentEffectPredicate(exactIds: readonly string[]) {
  return exactIds.length === 0
    ? unresolvedRuntimeInputPredicate
    : or(inArray(taskEffects.id, exactIds), unresolvedRuntimeInputPredicate);
}

function exactOrOpenQuestionPredicate(exactIds: readonly string[]) {
  return exactIds.length === 0
    ? openUserQuestionPredicate
    : or(inArray(todos.id, exactIds), openUserQuestionPredicate);
}

function exactOrRunningArtifactPredicate(exactIds: readonly string[]) {
  return exactIds.length === 0
    ? runningCiPredicate
    : or(inArray(artifacts.id, exactIds), runningCiPredicate);
}

function currentAgentPredicate(includeTerminalCleanupAgents = false) {
  return includeTerminalCleanupAgents
    ? or(liveAgentPredicate, isNotNull(agents.runtimeId), sql`${agents.worktreePath} <> ''`)
    : liveAgentPredicate;
}

export function buildTaskStateOwnerAgentLockQueries(
  tx: Tx,
  taskId: string,
  exactAgentIds: readonly number[],
  needsNewestAnchor = exactAgentIds.length === 0,
  includeTerminalCleanupAgents = false,
) {
  return {
    current: tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, taskId), currentAgentPredicate(includeTerminalCleanupAgents)))
      .orderBy(agents.id),
    lockByIds: (ids: readonly number[]) =>
      tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.taskId, taskId), inArray(agents.id, [...ids])))
        .orderBy(agents.id)
        .for("update"),
    newest: needsNewestAnchor
      ? tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.taskId, taskId))
          .orderBy(sql`${agents.id} DESC NULLS LAST`)
          .limit(1)
          .for("update")
      : null,
  };
}

export function buildTaskStateOwnerAgentReadQueries(
  tx: Tx,
  taskId: string,
  exactAgentIds: readonly number[],
  needsNewestAnchor = exactAgentIds.length === 0,
) {
  return {
    live: tx
      .select(agentOwnerFactSelection)
      .from(agents)
      .where(and(eq(agents.taskId, taskId), liveAgentPredicate))
      .orderBy(agents.id),
    exact:
      exactAgentIds.length === 0
        ? null
        : tx
            .select(agentOwnerFactSelection)
            .from(agents)
            .where(and(eq(agents.taskId, taskId), inArray(agents.id, [...exactAgentIds])))
            .orderBy(agents.id),
    newest: needsNewestAnchor
      ? tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.taskId, taskId))
          .orderBy(sql`${agents.id} DESC NULLS LAST`)
          .limit(1)
      : null,
  };
}

export function buildTaskStateOwnerAgentReadByIdQuery(tx: Tx, taskId: string, agentId: number) {
  return tx
    .select(agentOwnerFactSelection)
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.id, agentId)))
    .limit(1);
}

/** Ordered partial-index lookup for the newest code and PR deliverables. */
export function latestDeliverableArtifactOwnersQuery(tx: Tx, taskId: string) {
  return tx
    .select({
      id: artifacts.id,
      type: sql<string>`${artifacts.type}`.as("type"),
      createdAt: artifacts.createdAt,
      category: sql<"code" | "pr" | "result">`'code'`.as("category"),
    })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), sql`${artifacts.type} IN ('commit', 'branch-pushed')`))
    .orderBy(sql`${artifacts.createdAt} DESC NULLS LAST`, sql`${artifacts.id} DESC NULLS LAST`)
    .limit(1)
    .unionAll(
      tx
        .select({
          id: artifacts.id,
          type: sql<string>`${artifacts.type}`.as("type"),
          createdAt: artifacts.createdAt,
          category: sql<"code" | "pr" | "result">`'pr'`.as("category"),
        })
        .from(artifacts)
        .where(and(eq(artifacts.taskId, taskId), sql`${artifacts.type} = 'pr'`))
        .orderBy(sql`${artifacts.createdAt} DESC NULLS LAST`, sql`${artifacts.id} DESC NULLS LAST`)
        .limit(1),
    );
}

/** Ordered partial-index lookup for the bounded completed-Result history. */
export function completedResultValidationOwnersQuery(tx: Tx, taskId: string) {
  return tx
    .select({ id: validations.id, completedAt: validations.completedAt })
    .from(validations)
    .where(
      and(
        eq(validations.taskId, taskId),
        sql`${validations.kind} = 'result'`,
        sql`${validations.status} = 'completed'`,
        sql`${validations.completedAt} IS NOT NULL`,
      ),
    )
    .orderBy(
      sql`${validations.completedAt} DESC NULLS LAST`,
      sql`${validations.id} DESC NULLS LAST`,
    )
    .limit(4);
}

function artifactHasRunningCi(refData: ArtifactRefData): boolean {
  return deriveCiState(refData).hasRunning;
}

/** Read every owner fact used by invariants/actions on the same transaction. */
export async function readTaskPresentationFacts(
  tx: Tx,
  task: LockedTaskRow,
  state: TaskState,
  context: TaskStateOwnerReadContext,
): Promise<TaskPresentationFacts> {
  const reviewOwners =
    context.deliverableReviewOwner === null ? [] : [context.deliverableReviewOwner];
  const roundIds = validationRoundIds(state);
  const roundPassRows =
    roundIds.length === 0
      ? []
      : await tx
          .select({ id: validations.id })
          .from(validations)
          .where(inArray(validations.roundId, roundIds));
  const exactValidationIds = uniqueStrings([
    ...reviewValidationIds(reviewOwners),
    ...roundPassRows.map((row) => row.id),
  ]);
  const exactArtifactIds = artifactIds(reviewOwners);
  const exactResultAttemptIds = resultAttemptIds(reviewOwners);

  const namedPlanRows =
    state.currentPlanId === null
      ? []
      : await tx
          .select({ id: plans.id, approvalStatus: plans.approvalStatus, cycle: plans.cycle })
          .from(plans)
          .where(and(eq(plans.taskId, task.id), eq(plans.id, state.currentPlanId)))
          .limit(1);
  const validationRows =
    exactValidationIds.length === 0
      ? []
      : await tx
          .select({
            id: validations.id,
            kind: validations.kind,
            status: validations.status,
            validatorAgentId: validations.validatorAgentId,
            validatorExecutionGeneration: validations.validatorExecutionGeneration,
          })
          .from(validations)
          .where(and(eq(validations.taskId, task.id), inArray(validations.id, exactValidationIds)));
  const questionRows = await tx
    .select({
      id: todos.id,
      kind: todos.kind,
      targetType: todos.targetType,
      completed: todos.completed,
    })
    .from(todos)
    .where(
      and(eq(todos.taskId, task.id), exactOrOpenQuestionPredicate(state.pendingUserQuestionIds)),
    )
    .orderBy(todos.id);
  const artifactRows = await tx
    .select({ id: artifacts.id, refData: artifacts.refData })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, task.id),
        eq(artifacts.type, "pr"),
        exactOrRunningArtifactPredicate(exactArtifactIds),
      ),
    )
    .orderBy(artifacts.id);
  const resultAttemptRows =
    exactResultAttemptIds.length === 0
      ? []
      : await tx
          .select({ id: resultAttempts.id })
          .from(resultAttempts)
          .innerJoin(
            taskResults,
            and(
              eq(taskResults.id, resultAttempts.resultId),
              eq(taskResults.projectId, resultAttempts.projectId),
              eq(taskResults.taskId, resultAttempts.taskId),
            ),
          )
          .where(
            and(
              eq(resultAttempts.taskId, task.id),
              inArray(resultAttempts.id, exactResultAttemptIds),
              eq(resultAttempts.state, "submitted"),
              eq(taskResults.state, "open"),
              eq(taskResults.currentAttemptId, resultAttempts.id),
              eq(taskResults.cycle, state.cycle),
            ),
          )
          .orderBy(resultAttempts.id);
  const effectRows = await tx
    .select({ id: taskEffects.id, status: taskEffects.state })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, task.id),
        eq(taskEffects.effectKind, "runtime_input"),
        exactOrCurrentEffectPredicate(state.pendingRuntimeInputEffectIds),
      ),
    )
    .orderBy(taskEffects.id);

  const ownerExactAgentIds = databaseAgentIds([
    ...(context.exactAgentIds ?? []),
    ...validationRows.flatMap((row) =>
      row.validatorAgentId === null ? [] : [String(row.validatorAgentId)],
    ),
  ]);
  // A validator named by a `validation_create` is loaded but does not count as
  // an owner for the newest-agent anchor, mirroring `lockTaskStateOwnerRows`:
  // there the anchor keys off `ownerExactAgentIds` while the load/lock set is
  // widened by `mutationRefs.agentIds`. Every row named here is already locked
  // by that call, so this adds a read, never a lock.
  const exactAgentIds = databaseAgentIds([
    ...ownerExactAgentIds.map(String),
    ...(context.validationCreateValidatorAgentIds ?? []),
  ]);
  const agentQueries = buildTaskStateOwnerAgentReadQueries(
    tx,
    task.id,
    exactAgentIds,
    ownerExactAgentIds.length === 0,
  );
  const liveAgentRows = await agentQueries.live;
  const exactAgentRows = agentQueries.exact === null ? [] : await agentQueries.exact;
  const newestAgentIdRows = agentQueries.newest === null ? [] : await agentQueries.newest;
  // Canonical health and quota mode depend on exceptional non-live owners.
  // Read at most one witness for each fact instead of hydrating every stopped
  // or errored agent ever attached to the task.
  const [quotaPolicy] = await tx
    .select({ autoResumeOnQuota: projects.autoResumeOnQuota })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  const autoResumeOnQuota = quotaPolicy?.autoResumeOnQuota ?? false;
  const erroredWithoutRetryRows = await tx
    .select(agentOwnerFactSelection)
    .from(agents)
    .where(
      and(eq(agents.taskId, task.id), isErroredWithoutEnabledRetrySql("agents", autoResumeOnQuota)),
    )
    .orderBy(agents.id)
    .limit(1);
  const now = await taskStateDbNow(tx);
  const quotaBlockedRows = await tx
    .select(agentOwnerFactSelection)
    .from(agents)
    .where(and(eq(agents.taskId, task.id), isQuotaBlockingNowSql("agents", now)))
    .orderBy(agents.id)
    .limit(1);
  const agentRows = [
    ...new Map(
      [...liveAgentRows, ...exactAgentRows, ...erroredWithoutRetryRows, ...quotaBlockedRows].map(
        (row) => [row.id, row],
      ),
    ).values(),
  ].sort((left, right) => left.id - right.id);
  const newestAgentId = newestAgentIdRows[0]?.id;
  if (newestAgentId !== undefined && !agentRows.some((row) => row.id === newestAgentId)) {
    const newestAgentRows = await buildTaskStateOwnerAgentReadByIdQuery(tx, task.id, newestAgentId);
    const newestAgent = newestAgentRows[0];
    if (newestAgent !== undefined) {
      agentRows.push(newestAgent);
      agentRows.sort((left, right) => left.id - right.id);
    }
  }

  const nowMs = now.getTime();
  const namedPlan = namedPlanRows[0] ?? null;

  const validation = (id: string | null, kind: "plan" | "result") => {
    if (id === null) return null;
    const row = validationRows.find((candidate) => candidate.id === id && candidate.kind === kind);
    if (row?.validatorAgentId == null) return null;
    return {
      id: row.id,
      status: row.status as PresentationValidationFact["status"],
      validatorAgentId: String(row.validatorAgentId),
      validatorExecutionGeneration: row.validatorExecutionGeneration,
    };
  };

  let deliverableReviewOwner: TaskPresentationFacts["deliverableReviewOwner"] = null;
  if (context.deliverableReviewOwner?.kind === "code_validation") {
    const exists = validationRows.some(
      (row) => row.id === context.deliverableReviewOwner?.id && row.kind === "result",
    );
    if (exists) deliverableReviewOwner = context.deliverableReviewOwner;
  } else if (context.deliverableReviewOwner?.kind === "pr_artifact") {
    const exists = artifactRows.some((row) => row.id === context.deliverableReviewOwner?.id);
    if (exists) deliverableReviewOwner = context.deliverableReviewOwner;
  } else if (context.deliverableReviewOwner?.kind === "result_attempt") {
    const exists = resultAttemptRows.some((row) => row.id === context.deliverableReviewOwner?.id);
    if (exists) deliverableReviewOwner = context.deliverableReviewOwner;
  }

  return {
    plan:
      namedPlan === null
        ? null
        : {
            id: namedPlan.id,
            approvalStatus: namedPlan.approvalStatus,
            isCurrent: namedPlan.id === state.currentPlanId && namedPlan.cycle === state.cycle,
          },
    planValidation: validation(state.activePlanValidationRoundId, "plan"),
    codeValidation: validation(state.activeResultValidationRoundId, "result"),
    agents: agentRows.map((row) => ({
      id: String(row.id),
      // A process can remain live while reporting errored/unknown, while a
      // just-spawned live-state row may not have received its pid ack yet.
      isLive: row.pid !== null || (row.state !== "unknown" && row.state !== "errored"),
      activity: row.state,
      executionGeneration: row.executionGeneration,
      // `mode: quota_paused` and nothing wider: `retry_not_before` is armed by
      // every retryable provider failure now, so the reason filter is what stops
      // a thirty-second overload backoff from projecting a quota pause the
      // `quota_paused_without_quota_fact` invariant would then enforce.
      quotaBlocked: isQuotaBlockingNow(row, nowMs),
      erroredWithoutRetry: isErroredWithoutEnabledRetry(row, autoResumeOnQuota),
      runtimeId: row.runtimeId,
      spawnIncarnationId: row.spawnIncarnationId,
    })),
    openUserQuestionTodoIds: questionRows
      .filter((row) => row.kind === "question" && row.targetType === "user" && !row.completed)
      .map((row) => row.id),
    runningCiRefs: artifactRows
      .filter((row) => artifactHasRunningCi(row.refData))
      .map((row) => row.id),
    deliverableReviewOwner,
    pendingInputEffects: effectRows.map((row) => ({ effectId: row.id, status: row.status })),
  } satisfies TaskPresentationFacts;
}
