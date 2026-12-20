import {
  firstStartRetryDispatchOriginSql,
  readFirstStartRecovery,
} from "./first-start-provision-recovery";
import { RESULT_ACCEPT_OUTCOME_ORIGIN_PREFIX } from "@/lib/result-accept-outcome";
import { isTaskPauseStopPayload } from "@/server/runtime/task-pause";
import { readTaskInputExecutionBlocked } from "@/server/task-state/input-readiness";
import {
  readTaskExecutionPaused,
  taskExecutionUnpausedSql,
} from "@/server/task-state/pause-policy";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import {
  agentLifecycleEventPayloadSchema,
  taskLifecycleEventPayloadSchema,
} from "@/lib/lifecycle-events";
import { EFFECT_SEMANTICS, type TaskEffectKind } from "@/lib/task-state/effects";
import type { AppDb } from "@/server/db/client";
import { withReadConnection } from "@/server/db/read-connection";
import {
  agents,
  events,
  roles,
  taskAgentResumeOwners,
  taskEffects,
  tasks,
  taskStates,
  validations,
} from "@/server/db/schema";
import {
  readCurrentPlanOwnerId,
  readDeliverableReviewOwnerId,
} from "@/server/engine/task-owner-state";
import {
  reduceAgentLifecycleEvent,
  type AgentLifecycleProjection,
} from "@/server/lifecycle/reducer";
import type { Tx } from "@/server/task-state/tx";
import { and, eq, sql } from "drizzle-orm";
import { stableTaskEffectOriginKeySchema } from "./arm";
import type { TaskEffectRow } from "./claim";
import { dbRepairPayloadSchema, EFFECT_INTENT_SPECS } from "./intents";

/** Indexed exact-owner read used by hot-path and concurrency contract tests. */
export function buildRuntimeEffectOwnerReadQuery(
  db: AppDb | Tx,
  input: { taskId: string; agentId: number },
) {
  return db
    .select({
      id: agents.id,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      validatorRecycleToken: agents.validatorRecycleToken,
      validatorRecycleStopConfirmedAt: agents.validatorRecycleStopConfirmedAt,
      goalAcceptanceFreezeToken: agents.goalAcceptanceFreezeToken,
      goalAcceptanceFreezeStopConfirmedAt: agents.goalAcceptanceFreezeStopConfirmedAt,
      errorType: agents.errorType,
      worktreePath: agents.worktreePath,
      turnIncarnationId: agents.turnIncarnationId,
      turnEpoch: agents.turnEpoch,
      lastLifecycleEventId: agents.lastLifecycleEventId,
      taskRuntimeId: tasks.runtimeId,
      taskProjectId: tasks.projectId,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(roles, and(eq(roles.id, agents.roleId), eq(roles.projectId, tasks.projectId)))
    .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
    .limit(1);
}

export type EffectExecutionFenceField =
  | "origin_key"
  | "transition_id"
  | "revision"
  | "cycle"
  | "target_agent"
  | "task_runtime"
  | "agent_runtime"
  | "execution_generation"
  | "spawn_incarnation"
  | "turn_epoch"
  | "worktree_path"
  | "current_plan"
  | "deliverable_review_owner"
  | "task_phase"
  | "task_outcome"
  | "origin_closure"
  | "terminal_winner"
  | "validation_pass";

export interface EffectExecutionFenceFailure {
  outcome: "rejected";
  field: EffectExecutionFenceField;
  expected: string;
  observed: string | null;
}

export type EffectExecutionFenceResult = { outcome: "approved" } | EffectExecutionFenceFailure;

function rejected(
  field: EffectExecutionFenceField,
  expected: string,
  observed: string | null,
): EffectExecutionFenceFailure {
  return {
    outcome: "rejected",
    field,
    expected,
    observed,
  };
}

function payloadWorktreePath(payload: TaskEffectRow["payload"]): string | null {
  if (typeof payload !== "object" || payload === null || !("worktreePath" in payload)) return null;
  return typeof payload.worktreePath === "string" ? payload.worktreePath : null;
}

function payloadRetentionWorktreePath(payload: TaskEffectRow["payload"]): string | null {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("workspaceRetention" in payload) ||
    typeof payload.workspaceRetention !== "object" ||
    payload.workspaceRetention === null ||
    !("worktreePath" in payload.workspaceRetention)
  ) {
    return null;
  }
  return typeof payload.workspaceRetention.worktreePath === "string"
    ? payload.workspaceRetention.worktreePath
    : null;
}

function payloadString(payload: TaskEffectRow["payload"], key: string): string | null {
  if (typeof payload !== "object" || payload === null || !(key in payload)) return null;
  const value = payload[key as keyof typeof payload];
  return typeof value === "string" ? value : null;
}

function payloadNumber(payload: TaskEffectRow["payload"], key: string): number | null {
  if (typeof payload !== "object" || payload === null || !(key in payload)) return null;
  const value = payload[key as keyof typeof payload];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function payloadBoolean(payload: TaskEffectRow["payload"], key: string): boolean | null {
  if (typeof payload !== "object" || payload === null || !(key in payload)) return null;
  const value = payload[key as keyof typeof payload];
  return typeof value === "boolean" ? value : null;
}

export function isTerminalTeardownBackfillProjectionOrigin(
  effect: Pick<TaskEffectRow, "effectKind" | "taskId" | "originCycle" | "originKey" | "target">,
): boolean {
  if (effect.effectKind !== "worktree_cleanup") return false;
  const prefix = `projection:terminal-teardown:${effect.taskId}:${String(effect.originCycle)}:`;
  if (!effect.originKey.startsWith(prefix)) return false;
  const ownerIds = effect.originKey.slice(prefix.length).split(",");
  return (
    ownerIds.length > 0 &&
    ownerIds.every((ownerId) => /^[1-9]\d*$/.test(ownerId)) &&
    new Set(ownerIds).size === ownerIds.length &&
    ownerIds.includes(effect.target)
  );
}

async function hasTerminalTeardownBackfillClosureOrigin(
  db: AppDb | Tx,
  effect: TaskEffectRow,
): Promise<boolean> {
  if (!isTerminalTeardownBackfillProjectionOrigin(effect)) return false;
  const [continuation] = await db
    .select({ eventType: events.eventType, payload: events.payload })
    .from(taskEffects)
    .innerJoin(
      events,
      and(
        eq(events.taskId, taskEffects.taskId),
        sql`${taskEffects.originKey} = 'lifecycle:' || ${events.id}`,
      ),
    )
    .where(
      and(
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.originCycle, effect.originCycle),
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.target, effect.taskId),
        sql`${taskEffects.payload}->>'repairKey' = ${`terminal_teardown_backfill:${effect.taskId}`}`,
        eq(events.lifecycleSubjectKind, "task"),
      ),
    )
    .limit(1);
  const parsed = taskLifecycleEventPayloadSchema.safeParse(continuation?.payload);
  return (
    continuation !== undefined &&
    ["TaskCompleted", "TaskCancelled", "TaskFailed"].includes(continuation.eventType) &&
    parsed.success &&
    ["TaskCompleted", "TaskCancelled", "TaskFailed"].includes(parsed.data.type) &&
    parsed.data.cycle === effect.originCycle
  );
}

/** Certify the explicit retirement command that owns this child's cleanup. */
async function hasArchiveRetirementOrigin(db: AppDb | Tx, effect: TaskEffectRow): Promise<boolean> {
  if (effect.effectKind !== "worktree_cleanup") return false;
  const parsed = EFFECT_INTENT_SPECS.worktree_cleanup.payloadSchema.safeParse(effect.payload);
  if (!parsed.success) return false;
  const payload = parsed.data;
  const retirement = payload.archiveRetirement;
  if (retirement === undefined) return false;
  const agentId = Number(effect.target);
  if (!Number.isSafeInteger(agentId) || agentId <= 0 || String(agentId) !== effect.target)
    return false;
  if (effect.originKey !== `archive_retirement:${retirement.commandId}:${effect.target}`)
    return false;

  const [child] = await db
    .select({
      archivedAt: tasks.errorArchivedAt,
      phase: taskStates.phase,
      outcome: taskStates.outcome,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(and(eq(tasks.id, effect.taskId), eq(taskStates.cycle, effect.originCycle)))
    .limit(1);
  if (
    child?.phase !== "closed" ||
    child.outcome !== "error" ||
    child.archivedAt?.toISOString() !== retirement.retiredAt
  ) {
    return false;
  }
  const [recorded] = await db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.lifecycleTaskId, retirement.goalTaskId),
        eq(events.lifecycleSubjectKind, "task"),
        eq(events.eventType, "GoalChildCancellationRecorded"),
        eq(events.dedupeKey, `goal-child-cancel:${retirement.commandId}`),
      ),
    )
    .limit(1);
  const fact = taskLifecycleEventPayloadSchema.safeParse(recorded?.payload);
  if (
    !fact.success ||
    fact.data.type !== "GoalChildCancellationRecorded" ||
    fact.data.commandId !== retirement.commandId ||
    fact.data.childTaskId !== effect.taskId ||
    fact.data.disposition !== "failed_child_retired"
  ) {
    return false;
  }
  if (!retirement.mustStop) return true;
  const [owner] = await db
    .select({
      runtimeId: agents.runtimeId,
      generation: agents.executionGeneration,
      incarnation: agents.turnIncarnationId,
      path: agents.worktreePath,
      stopReason: agents.stopReason,
      intentionalStopAt: agents.intentionalStopAt,
    })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.taskId, effect.taskId)))
    .limit(1);
  // Changed owners and removal receipts are classified by the cleanup handler.
  if (
    owner === undefined ||
    owner.runtimeId !== payload.runtimeId ||
    owner.generation !== payload.executionGeneration ||
    owner.incarnation !== payload.spawnIncarnationId ||
    owner.path !== payload.worktreePath
  ) {
    return true;
  }
  return (
    owner.stopReason === "archive_failure" &&
    owner.intentionalStopAt?.toISOString() === retirement.retiredAt
  );
}

function payloadNullableString(
  payload: TaskEffectRow["payload"],
  key: string,
): { present: true; value: string | null } | { present: false } {
  if (typeof payload !== "object" || payload === null || !(key in payload)) {
    return { present: false };
  }
  const value: JsonValue | undefined = (payload as JsonObject)[key];
  if (Object.is(value, null)) return { present: true, value: null };
  return typeof value === "string" ? { present: true, value } : { present: false };
}

function invalidationSupersedingGeneration(payload: TaskEffectRow["payload"]): number | null {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("executionInvalidationCleanup" in payload) ||
    typeof payload.executionInvalidationCleanup !== "object" ||
    payload.executionInvalidationCleanup === null ||
    !("supersedingExecutionGeneration" in payload.executionInvalidationCleanup)
  ) {
    return null;
  }
  const value = payload.executionInvalidationCleanup.supersedingExecutionGeneration;
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

/** Bound on the facts a retry-resume effect may find after its origin. */
const RETRY_RESUME_CHAIN_LIMIT = 32;

/**
 * Replay from the replacement's SpawnRequested. Obsolete journal facts do not
 * change authority. For a wake, any applied fact ends the undispatched
 * spawn's authority. The input can follow applied observations of the same
 * replacement until its turn advances or the replacement is superseded.
 */
async function retryResumeChainIntact(
  db: AppDb | Tx,
  effect: TaskEffectRow,
  agentId: number,
  originId: string,
  headId: string | null,
): Promise<boolean> {
  if (effect.executionGeneration === null) return false;
  const replacementTurnEpoch = 0;
  let projection: AgentLifecycleProjection = {
    state: "unknown",
    runtimeId: effect.runtimeId,
    executionGeneration: effect.executionGeneration,
    pid: null,
    processUnconfirmedAt: null,
    processUnconfirmedIncarnationId: null,
    turnIncarnationId: effect.spawnIncarnationId,
    turnEpoch: replacementTurnEpoch,
    runtimeObservedState: null,
    runtimeObservedAt: null,
    runtimeIdleSince: null,
    runtimeObservedSpawnIncarnationId: null,
    runtimeObservedTurnEpoch: null,
    stoppedAt: null,
    lastSpawnAt: null,
    runningMs: 0,
    runningSince: null,
  };
  let cursor = originId;
  for (let step = 0; step < RETRY_RESUME_CHAIN_LIMIT; step += 1) {
    if (cursor === headId) return true;
    const [next] = await db
      .select({ id: events.id, payload: events.payload, createdAt: events.createdAt })
      .from(events)
      .where(
        and(
          eq(events.lifecycleTaskId, effect.taskId),
          eq(events.lifecycleSubjectKind, "agent"),
          eq(events.lifecycleAgentId, agentId),
          eq(events.previousLifecycleEventId, cursor),
        ),
      )
      .limit(1);
    if (next === undefined) return false;
    const parsed = agentLifecycleEventPayloadSchema.safeParse(next.payload);
    if (!parsed.success) return false;
    const fact = parsed.data;
    const reduction = reduceAgentLifecycleEvent(projection, fact, next.createdAt);
    if (reduction.applied) {
      if (effect.effectKind === "runtime_wake") return false;
      const supersedesReplacement =
        fact.executionGeneration !== effect.executionGeneration ||
        !("spawnIncarnationId" in fact) ||
        fact.spawnIncarnationId !== effect.spawnIncarnationId ||
        reduction.state.turnEpoch > replacementTurnEpoch ||
        fact.type === "AgentLifecycleSpawnRequested" ||
        fact.type === "AgentLifecycleStopRequested" ||
        fact.type === "AgentLifecycleExited" ||
        fact.type === "AgentLifecycleSpawnFailed" ||
        fact.type === "AgentLifecycleUserReset" ||
        (fact.type === "AgentLifecycleReconciled" && fact.processAbsent === true) ||
        ((fact.type === "AgentLifecycleReconciled" || fact.type === "AgentLifecycleStateChanged") &&
          (fact.state === "errored" || fact.state === "unknown"));
      if (supersedesReplacement) return false;
      projection = reduction.state;
    }
    cursor = next.id;
  }
  return cursor === headId;
}

interface FirstStartRuntimeSpawnOwnerSnapshot {
  task:
    | {
        projectId: string;
        errorArchivedAt: Date | null;
      }
    | undefined;
  state:
    | {
        cycle: number;
        phase: string;
        outcome: string | null;
        lastLifecycleEventId: string | null;
        lastLifecycleSubjectKind: string | null;
      }
    | undefined;
  origin:
    | {
        id: string;
        eventType: string;
        payload: typeof events.$inferSelect.payload;
      }
    | undefined;
}

type FirstStartRuntimeSpawnOwnerFailure = Pick<
  EffectExecutionFenceFailure,
  "field" | "expected" | "observed"
>;

/** Pure exact-owner check shared by the pre-execution read and both locked
 * first-start dispatch boundaries. */
export function validateFirstStartRuntimeSpawnOwner(
  effect: TaskEffectRow,
  snapshot: FirstStartRuntimeSpawnOwnerSnapshot,
): FirstStartRuntimeSpawnOwnerFailure | null {
  const fail = (
    field: EffectExecutionFenceField,
    expected: string,
    observed: string | null,
  ): FirstStartRuntimeSpawnOwnerFailure => ({ field, expected, observed });
  const lifecycleOriginId = effect.originKey.startsWith("lifecycle:")
    ? effect.originKey.slice("lifecycle:".length)
    : null;
  if (lifecycleOriginId === null) {
    return fail("origin_key", "first-start lifecycle origin", effect.originKey);
  }
  const parsedOrigin = taskLifecycleEventPayloadSchema.safeParse(snapshot.origin?.payload);
  const expectedPhase =
    parsedOrigin.success && parsedOrigin.data.type === "TaskPlanningStarted"
      ? "plan"
      : parsedOrigin.success && parsedOrigin.data.type === "TaskExecutionStarted"
        ? "execute"
        : null;
  if (
    snapshot.origin?.id !== lifecycleOriginId ||
    snapshot.origin.eventType !== parsedOrigin.data?.type ||
    expectedPhase === null ||
    parsedOrigin.data.cycle !== effect.originCycle
  ) {
    return fail(
      "origin_key",
      `TaskPlanningStarted or TaskExecutionStarted in cycle ${String(effect.originCycle)}`,
      snapshot.origin?.eventType ?? null,
    );
  }
  if (
    snapshot.state?.lastLifecycleSubjectKind !== "task" ||
    snapshot.state.lastLifecycleEventId !== lifecycleOriginId
  ) {
    return fail("transition_id", lifecycleOriginId, snapshot.state?.lastLifecycleEventId ?? null);
  }
  if (snapshot.state.cycle !== effect.originCycle) {
    return fail("cycle", String(effect.originCycle), String(snapshot.state.cycle));
  }
  if (snapshot.state.outcome !== null) {
    return fail("task_outcome", "open", snapshot.state.outcome);
  }
  if (snapshot.state.phase !== expectedPhase) {
    return fail("task_phase", expectedPhase, snapshot.state.phase);
  }
  if (snapshot.task === undefined || snapshot.task.errorArchivedAt !== null) {
    return fail("task_outcome", "open task owner", snapshot.task === undefined ? null : "archived");
  }

  return null;
}

export type EffectApplicabilityPolicy =
  | "always"
  | "exact_origin_revision"
  | "same_cycle"
  | "originating_closure_same_cycle";

/** A new effect kind cannot compile until its stale-work policy is explicit.
 * Closure work survives harmless same-cycle projection revisions; a reopen
 * increments cycle and fences it. Runtime-input remains exact-revision because
 * it is the only genuinely non-idempotent transport. A runtime wake is fenced
 * by cycle, task outcome, dormancy and its exact process owner, never by the
 * lifecycle cursor: the task facts that follow its arming transition do not
 * change whether the agent still needs a process. */
export const EFFECT_APPLICABILITY = {
  memory_repair_coordinator: "always",
  terminal_memory_repair: "always",
  memory_conflict_materialize: "always",
  memory_stage_discard: "always",
  memory_stage_publish_direct: "always",
  webhook_merge_conflict_notice: "same_cycle",
  webhook_ci_completion: "same_cycle",

  worktree_cleanup: "originating_closure_same_cycle",
  task_data_purge: "originating_closure_same_cycle",
  pr_close: "same_cycle",
  agent_session_purge: "originating_closure_same_cycle",
  repository_lineage_probe: "always",
  repository_mergeability_probe: "same_cycle",
  goal_cascade: "originating_closure_same_cycle",
  goal_reached_publish: "same_cycle",
  validation_runtime_deleted_notice: "always",
  queue_hint: "exact_origin_revision",
  db_repair: "same_cycle",
  provider_merge_reconcile: "always",
  result_member_merge: "always",
  commit_artifact_reconcile: "always",
  git_push: "always",
  result_publish: "same_cycle",
  result_document_apply: "same_cycle",
  agent_spawn_request: "same_cycle",
  runtime_spawn: "same_cycle",
  runtime_stop: "same_cycle",
  input_interrupt: "same_cycle",
  replanning_interrupt: "same_cycle",
  runtime_wake: "same_cycle",
  runtime_input: "exact_origin_revision",
  automatic_validation_kick: "same_cycle",
  automatic_plan_approval: "same_cycle",
  approved_plan_release: "same_cycle",
  chat_mention_route: "same_cycle",
  conversation_branch_rollover: "same_cycle",
  base_branch_provision: "same_cycle",
  web_push: "same_cycle",
  goal_child_replacement_retire: "same_cycle",
  validation_budget_failure: "same_cycle",
  coordinator_exhaustion_failure: "same_cycle",
  runtime_processing_failure: "same_cycle",
} satisfies Record<TaskEffectKind, EffectApplicabilityPolicy>;

/** Pause and input evidence waits are transient, never obsolete-effect classifications. */
export async function runtimeEffectExecutionPaused(
  db: AppDb | Tx,
  effect: TaskEffectRow,
): Promise<boolean> {
  if (
    !["runtime_spawn", "runtime_wake", "runtime_input", "agent_spawn_request"].includes(
      effect.effectKind,
    )
  )
    return false;
  const agentId = Number(effect.agentId ?? effect.target.split(":")[0]);
  if (effect.effectKind === "runtime_input" && Number.isSafeInteger(agentId) && agentId > 0)
    return readTaskInputExecutionBlocked(db, { taskId: effect.taskId, agentId });
  return readTaskExecutionPaused(db, {
    taskId: effect.taskId,
    ...(Number.isSafeInteger(agentId) && agentId > 0 ? { agentId } : {}),
  });
}

/**
 * The exact `launching` resume owner bound to this launch. The launching Resume
 * owner fences the first-start successor.
 */
export async function readTaskResumeBoundLaunch(
  db: AppDb | Tx,
  effect: Pick<TaskEffectRow, "id" | "agentId">,
): Promise<{ id: string; acceptedLaunch: JsonObject | null } | null> {
  const agentId = Number(effect.agentId);
  if (!Number.isSafeInteger(agentId) || String(agentId) !== effect.agentId) return null;
  const [owner] = await db
    .select({ id: taskAgentResumeOwners.id, acceptedLaunch: taskAgentResumeOwners.acceptedLaunch })
    .from(taskAgentResumeOwners)
    .where(
      and(
        eq(taskAgentResumeOwners.agentId, agentId),
        eq(taskAgentResumeOwners.launchEffectId, effect.id),
        eq(taskAgentResumeOwners.state, "launching"),
      ),
    )
    .limit(1);
  return owner ?? null;
}

/** Re-read the durable origin and owner facts before dispatch. */
export async function recheckEffectExecution(
  db: AppDb | Tx,
  effect: TaskEffectRow,
  lockedState?: typeof taskStates.$inferSelect,
  /** Whether the caller already read this launch's resume owner under the task lock. */
  resumeBound?: boolean,
): Promise<EffectExecutionFenceResult> {
  if (
    effect.effectKind === "runtime_spawn" &&
    effect.payload !== null &&
    typeof effect.payload === "object" &&
    "firstStart" in effect.payload &&
    effect.payload.firstStart === true
  )
    return withReadConnection(db, (reader) =>
      recheckEffectExecutionOnConnection(reader, effect, lockedState, resumeBound),
    );
  return recheckEffectExecutionOnConnection(db, effect, lockedState, resumeBound);
}

/** Advisory Start cut: pause takes priority over an obsolete dispatch origin. */
export function recheckRuntimeSpawnBeforeDispatch(db: AppDb, effect: TaskEffectRow) {
  return withReadConnection(db, (reader) =>
    recheckEffectExecutionOnConnection(reader, effect, undefined, undefined, true),
  );
}

async function recheckEffectExecutionOnConnection(
  db: AppDb | Tx,
  effect: TaskEffectRow,
  /** The task's state row this transaction already read under its update lock. */
  lockedState?: typeof taskStates.$inferSelect,
  resumeBound?: boolean,
): Promise<EffectExecutionFenceResult>;
async function recheckEffectExecutionOnConnection(
  db: AppDb | Tx,
  effect: TaskEffectRow,
  lockedState: undefined,
  resumeBound: undefined,
  checkPause: true,
): Promise<EffectExecutionFenceResult | { outcome: "paused" }>;
async function recheckEffectExecutionOnConnection(
  db: AppDb | Tx,
  effect: TaskEffectRow,
  lockedState?: typeof taskStates.$inferSelect,
  resumeBound?: boolean,
  checkPause?: true,
): Promise<EffectExecutionFenceResult | { outcome: "paused" }> {
  if (effect.effectKind === "runtime_stop" && isTaskPauseStopPayload(effect.payload)) {
    // Retained old-process obligations can outlive task pins, cycles and the agent's successor.
    // Their socket command remains fenced to the frozen predecessor generation/incarnation.
    if (
      effect.runtimeId === null ||
      effect.executionGeneration === null ||
      effect.spawnIncarnationId === null ||
      effect.agentId !== effect.target
    )
      return rejected(
        "spawn_incarnation",
        "exact retained pause stop identity",
        effect.spawnIncarnationId,
      );
    return { outcome: "approved" };
  }
  const lifecycleOriginId = effect.originKey.startsWith("lifecycle:")
    ? effect.originKey.slice("lifecycle:".length)
    : null;
  const firstStartPayload =
    effect.effectKind === "runtime_spawn" && payloadBoolean(effect.payload, "firstStart");
  if (checkPause && !firstStartPayload && (await runtimeEffectExecutionPaused(db, effect)))
    return { outcome: "paused" };
  const agentId = Number(effect.agentId ?? effect.target.split(":")[0]);
  const stateSelection = {
    lastLifecycleEventId: taskStates.lastLifecycleEventId,
    revision: taskStates.lifecycleVersion,
    cycle: taskStates.cycle,
    phase: taskStates.phase,
    assessMode: taskStates.assessMode,
    outcome: taskStates.outcome,
    lastLifecycleSubjectKind: taskStates.lastLifecycleSubjectKind,
  };
  // Read-only preflight is one snapshot, not authority for the socket write.
  // The dispatch owner transaction independently rechecks all mutable owners.
  const preparation = firstStartPayload
    ? (
        await db
          .select({
            state: stateSelection,
            task: {
              projectId: tasks.projectId,
              errorArchivedAt: tasks.errorArchivedAt,
            },
            origin: { id: events.id, eventType: events.eventType, payload: events.payload },
            ...(checkPause
              ? {
                  unpaused: taskExecutionUnpausedSql({
                    taskId: sql`${effect.taskId}`,
                    ...(Number.isSafeInteger(agentId) && agentId > 0
                      ? { agentId: sql`${agentId}` }
                      : {}),
                  }),
                }
              : {}),
          })
          .from(tasks)
          .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .leftJoin(
            events,
            and(
              eq(events.id, lifecycleOriginId ?? ""),
              eq(events.taskId, tasks.id),
              eq(events.lifecycleSubjectKind, "task"),
            ),
          )
          .where(eq(tasks.id, effect.taskId))
          .limit(1)
      )[0]
    : undefined;
  if (
    checkPause &&
    firstStartPayload &&
    (preparation?.unpaused === false ||
      (!preparation && (await runtimeEffectExecutionPaused(db, effect))))
  )
    return { outcome: "paused" };
  const recovery = firstStartPayload ? readFirstStartRecovery(effect.payload) : null;
  const boundFirstStart =
    firstStartPayload && preparation?.origin == null
      ? (resumeBound ?? (await readTaskResumeBoundLaunch(db, effect)) !== null)
      : false;
  // Manual prerequisite recovery is agent-lifecycle owned, as is its Resume successor.
  const firstStart = firstStartPayload && !boundFirstStart && !recovery;
  if (recovery && !boundFirstStart) {
    const [origin] = await db
      .select({
        authorized: firstStartRetryDispatchOriginSql(effect).mapWith(Boolean),
      })
      .from(sql`(SELECT 1) AS first_start_retry_origin`);
    if (!origin?.authorized)
      return rejected("origin_key", "manual first-start retry lifecycle origin", effect.originKey);
  }
  const state =
    lockedState?.taskId === effect.taskId
      ? { ...lockedState, revision: lockedState.lifecycleVersion }
      : firstStartPayload
        ? (preparation?.state ?? undefined)
        : (
            await db
              .select(stateSelection)
              .from(taskStates)
              .where(eq(taskStates.taskId, effect.taskId))
              .limit(1)
          )[0];

  const recycleStop =
    effect.effectKind === "runtime_stop" &&
    payloadString(effect.payload, "validatorRecycleToken") !== null;
  const goalFreezeStop =
    effect.effectKind === "runtime_stop" &&
    payloadString(effect.payload, "goalAcceptanceFreezeToken") !== null;
  const automaticValidationKick = effect.effectKind === "automatic_validation_kick";
  const applicability = EFFECT_APPLICABILITY[effect.effectKind];
  const stableOriginKey = stableTaskEffectOriginKeySchema.safeParse(effect.originKey);
  if (!stableOriginKey.success) {
    return rejected("origin_key", "valid stable origin key", effect.originKey);
  }
  const genericOriginKey = lifecycleOriginId === null ? stableOriginKey.data : null;

  if (applicability === "exact_origin_revision") {
    if (lifecycleOriginId !== null) {
      if (state?.lastLifecycleEventId !== lifecycleOriginId) {
        return rejected("transition_id", lifecycleOriginId, state?.lastLifecycleEventId ?? null);
      }
    } else if (genericOriginKey === null) {
      return rejected("origin_key", "lifecycle origin", effect.originKey);
    }
  }
  const historicalAcceptanceOutcome =
    effect.effectKind === "db_repair" &&
    effect.originKey.startsWith(RESULT_ACCEPT_OUTCOME_ORIGIN_PREFIX);
  const historicalValidatorLoss = (() => {
    const prefix = "validator_restart_loss:";
    if (effect.effectKind !== "db_repair" || !effect.originKey.startsWith(prefix)) return false;
    const payload = dbRepairPayloadSchema.safeParse(effect.payload);
    if (!payload.success || !payload.data.validatorRestartLoss) return false;
    const [agent, generation, ...ownerParts] = payload.data.repairKey
      .slice(prefix.length)
      .split(":");
    return (
      payload.data.repairKey.startsWith(prefix) &&
      agent === effect.target &&
      generation !== undefined &&
      /^\d+$/.test(generation) &&
      effect.originKey === prefix + ownerParts.join(":")
    );
  })();
  if (
    applicability !== "always" &&
    !recycleStop &&
    !historicalAcceptanceOutcome &&
    !historicalValidatorLoss &&
    state?.cycle !== effect.originCycle
  ) {
    return rejected("cycle", String(effect.originCycle), String(state?.cycle));
  }
  // Provisioning serves an open task only; a closed task's leftover is settled app-side.
  if (effect.effectKind === "base_branch_provision" && state?.phase === "closed") {
    return rejected("task_phase", "open", "closed");
  }

  const archiveOrigin = effect.originKey.startsWith("archive_retirement:");
  const archivePayload =
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    "archiveRetirement" in effect.payload;
  const archiveCertified =
    archiveOrigin && archivePayload && (await hasArchiveRetirementOrigin(db, effect));
  if ((archiveOrigin || archivePayload) && !archiveCertified) {
    return rejected("origin_closure", "certified archive retirement", null);
  }

  if (
    recovery &&
    (!state ||
      state.phase === "closed" ||
      state.outcome !== null ||
      preparation?.task.errorArchivedAt !== null)
  )
    return rejected("task_outcome", "open", state?.outcome ?? state?.phase ?? null);

  if (firstStart) {
    const task = preparation?.task;
    const origin = preparation?.origin ?? undefined;
    const firstStartFailure = validateFirstStartRuntimeSpawnOwner(effect, {
      task,
      state,
      origin,
    });
    if (firstStartFailure !== null) {
      return rejected(
        firstStartFailure.field,
        firstStartFailure.expected,
        firstStartFailure.observed,
      );
    }
  }

  if (effect.effectKind === "agent_session_purge") {
    const parentEffectId = payloadString(effect.payload, "parentEffectId");
    const cycle =
      typeof effect.payload === "object" && effect.payload !== null && "cycle" in effect.payload
        ? effect.payload.cycle
        : null;
    const [parent] = await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.id, parentEffectId ?? ""),
          eq(taskEffects.taskId, effect.taskId),
          eq(taskEffects.effectKind, "task_data_purge"),
        ),
      )
      .limit(1);
    if (
      !parent ||
      parent.originCycle !== effect.originCycle ||
      cycle !== state?.cycle ||
      effect.originKey !==
        `task_data_purge:${parent.id}:${payloadString(effect.payload, "runtimeId") ?? ""}`
    ) {
      return rejected("origin_closure", "same-cycle task data purge parent", null);
    }
    return recheckEffectExecution(db, parent);
  }

  if (applicability === "originating_closure_same_cycle") {
    const phase = await (async () => {
      if (lifecycleOriginId !== null) {
        const [origin] = await db
          .select({ eventType: events.eventType })
          .from(events)
          .where(
            and(
              eq(events.id, lifecycleOriginId),
              eq(events.taskId, effect.taskId),
              eq(events.lifecycleSubjectKind, "task"),
            ),
          )
          .limit(1);
        return origin && ["TaskCompleted", "TaskCancelled", "TaskFailed"].includes(origin.eventType)
          ? "closed"
          : null;
      }
      return null;
    })();
    // The terminal teardown db_repair is the closure's bounded continuation.
    // Its projection origin names this exact task and closure cycle, and the
    // lifecycle-owned continuation row below proves that the tail still comes
    // from that closure rather than an unrelated later projection.
    const teardownBackfill =
      phase !== "closed" && (await hasTerminalTeardownBackfillClosureOrigin(db, effect));
    if (phase !== "closed" && !teardownBackfill && !archiveCertified) {
      return rejected("origin_closure", "closed", typeof phase === "string" ? phase : null);
    }
  }

  if (automaticValidationKick) {
    // Two owners share this effect kind, and each fences on its own durable
    // fact. A result-owned kick names a Result attempt: `commitResultSubmission`
    // writes that attempt as the deliverable review owner in the same
    // transaction that arms the kick, so the owner ref is what says the attempt
    // is still the one under review. A plan-owned kick fences on the plan id.
    if (payloadString(effect.payload, "ownerKind") === "result") {
      const attemptId = payloadString(effect.payload, "attemptId");
      if (attemptId !== null) {
        const reviewOwnerId =
          state === undefined
            ? null
            : await readDeliverableReviewOwnerId(db, effect.taskId, state.cycle);
        if (reviewOwnerId !== attemptId) {
          return rejected("deliverable_review_owner", attemptId, reviewOwnerId);
        }
        return { outcome: "approved" };
      }
    }
    const planId = payloadString(effect.payload, "planId");
    const currentPlanId = await readCurrentPlanOwnerId(db, effect.taskId);
    if (planId === null || currentPlanId !== planId) {
      return rejected("current_plan", planId ?? "persisted plan id", currentPlanId);
    }
    return { outcome: "approved" };
  }

  if (effect.effectKind === "worktree_cleanup") {
    const expectedPath = payloadWorktreePath(effect.payload);
    const expectedGeneration = payloadNumber(effect.payload, "executionGeneration");
    const expectedRuntimeId = payloadNullableString(effect.payload, "runtimeId");
    const expectedIncarnation = payloadNullableString(effect.payload, "spawnIncarnationId");
    if (
      expectedPath === null ||
      expectedGeneration === null ||
      !expectedRuntimeId.present ||
      !expectedIncarnation.present
    ) {
      return rejected("worktree_path", "complete frozen owner tuple", null);
    }
    // The handler performs the exact-owner read and classifies a miss against
    // its durable removal receipt. Rejecting a changed row here would bypass
    // that classification and could turn a lost runtime into generic success.
    return { outcome: "approved" };
  }

  if (!EFFECT_SEMANTICS[effect.effectKind].requiresRuntimeOwnerFences) {
    return { outcome: "approved" };
  }

  if (effect.agentId === null || effect.target !== effect.agentId) {
    return rejected("target_agent", effect.agentId ?? "persisted agent id", effect.target);
  }

  const persistedAgentId = Number(effect.agentId);
  if (
    !Number.isSafeInteger(persistedAgentId) ||
    persistedAgentId <= 0 ||
    String(persistedAgentId) !== effect.agentId
  ) {
    return rejected("target_agent", effect.agentId, null);
  }
  const [owner] = await buildRuntimeEffectOwnerReadQuery(db, {
    taskId: effect.taskId,
    agentId: persistedAgentId,
  });
  if (owner === undefined) return rejected("target_agent", effect.agentId, null);
  if (
    (effect.effectKind === "runtime_wake" || effect.effectKind === "runtime_input") &&
    (state?.outcome !== null || state.phase === "closed")
  ) {
    return rejected("task_outcome", "open", state?.outcome ?? state?.phase ?? null);
  }
  // A wake never compares the lifecycle cursor: `same_cycle` work survives the
  // unrelated task facts that land while the sweep is still on its way (a
  // validation request, a publication, another agent's completion). The one
  // same-cycle fact that voids a wake's premise is a re-park — a dormant task
  // is revived by its own `conversation_wake` repair, never by a stale wake.
  if (effect.effectKind === "runtime_wake" && state?.assessMode === "dormant") {
    return rejected("task_phase", "not dormant", "dormant");
  }
  if (
    (effect.effectKind === "runtime_wake" || effect.effectKind === "runtime_input") &&
    genericOriginKey?.startsWith("retry_resume:")
  ) {
    const occurrenceId = genericOriginKey.slice("retry_resume:".length);
    const [resumeOrigin] = await db
      .select({ id: events.id, payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.taskId, effect.taskId),
          eq(events.dedupeKey, `retry-resume:${occurrenceId}:agent`),
          eq(events.lifecycleSubjectKind, "agent"),
          eq(events.lifecycleAgentId, persistedAgentId),
        ),
      )
      .limit(1);
    const parsedResume = agentLifecycleEventPayloadSchema.safeParse(resumeOrigin?.payload);
    if (
      resumeOrigin === undefined ||
      !parsedResume.success ||
      parsedResume.data.type !== "AgentLifecycleSpawnRequested" ||
      parsedResume.data.runtimeId !== effect.runtimeId ||
      parsedResume.data.executionGeneration !== effect.executionGeneration ||
      parsedResume.data.spawnIncarnationId !== effect.spawnIncarnationId ||
      !(await retryResumeChainIntact(
        db,
        effect,
        persistedAgentId,
        resumeOrigin.id,
        owner.lastLifecycleEventId,
      ))
    ) {
      return rejected(
        "transition_id",
        `retry-resume:${occurrenceId}:agent`,
        owner.lastLifecycleEventId,
      );
    }
    // A validator's retry input continues one exact pass. The send boundary
    // holds the agent row lock that pass completion also takes, so a pass
    // that is no longer running for this generation voids the input.
    const validationId = payloadString(effect.payload, "validationId");
    if (effect.effectKind === "runtime_input" && validationId !== null) {
      const [pass] = await db
        .select({
          status: validations.status,
          validatorAgentId: validations.validatorAgentId,
          generation: validations.validatorExecutionGeneration,
        })
        .from(validations)
        .where(eq(validations.id, validationId))
        .limit(1);
      if (
        pass?.status !== "running" ||
        pass.validatorAgentId !== persistedAgentId ||
        pass.generation !== effect.executionGeneration
      ) {
        return rejected("validation_pass", `running ${validationId}`, pass?.status ?? null);
      }
    }
  }
  // Repo-less tasks deliberately remain unpinned; their exact agent owner is
  // the runtime affinity fence. A non-null task pin must still agree.
  if (!recycleStop && owner.taskRuntimeId !== null && owner.taskRuntimeId !== effect.runtimeId) {
    return rejected(
      "task_runtime",
      effect.runtimeId ?? "persisted runtime id",
      owner.taskRuntimeId,
    );
  }
  if (owner.runtimeId !== effect.runtimeId) {
    return rejected("agent_runtime", effect.runtimeId ?? "persisted runtime id", owner.runtimeId);
  }
  const recycleToken = payloadString(effect.payload, "validatorRecycleToken");
  const recycleAlreadyConfirmed =
    recycleStop &&
    recycleToken !== null &&
    owner.validatorRecycleToken === recycleToken &&
    owner.validatorRecycleStopConfirmedAt !== null &&
    owner.executionGeneration === (effect.executionGeneration ?? -1) + 1 &&
    owner.turnIncarnationId === effect.spawnIncarnationId;
  const goalFreezeToken = payloadString(effect.payload, "goalAcceptanceFreezeToken");
  const goalFreezeAlreadyConfirmed =
    goalFreezeStop &&
    goalFreezeToken !== null &&
    owner.goalAcceptanceFreezeToken === goalFreezeToken &&
    owner.goalAcceptanceFreezeStopConfirmedAt !== null &&
    owner.executionGeneration === effect.executionGeneration &&
    owner.turnIncarnationId === effect.spawnIncarnationId;
  const invalidationGeneration = invalidationSupersedingGeneration(effect.payload);
  const invalidationOwner =
    effect.effectKind === "runtime_stop" &&
    invalidationGeneration !== null &&
    owner.executionGeneration === invalidationGeneration &&
    owner.errorType === "execution_repo_invalidated" &&
    owner.turnIncarnationId === effect.spawnIncarnationId;
  if (
    owner.executionGeneration !== effect.executionGeneration &&
    !recycleAlreadyConfirmed &&
    !goalFreezeAlreadyConfirmed &&
    !invalidationOwner
  ) {
    return rejected(
      "execution_generation",
      String(effect.executionGeneration),
      String(owner.executionGeneration),
    );
  }
  if (
    effect.effectKind === "runtime_stop" &&
    owner.turnIncarnationId !== effect.spawnIncarnationId
  ) {
    return rejected(
      "spawn_incarnation",
      effect.spawnIncarnationId ?? "null",
      owner.turnIncarnationId,
    );
  }
  const retainedWorktreePath = payloadRetentionWorktreePath(effect.payload);
  if (
    effect.effectKind === "runtime_stop" &&
    retainedWorktreePath !== null &&
    owner.worktreePath !== retainedWorktreePath
  ) {
    return rejected("worktree_path", retainedWorktreePath, owner.worktreePath);
  }
  if (
    effect.effectKind !== "runtime_stop" &&
    effect.spawnIncarnationId !== null &&
    owner.turnIncarnationId !== effect.spawnIncarnationId
  ) {
    return rejected("spawn_incarnation", effect.spawnIncarnationId, owner.turnIncarnationId);
  }
  if (effect.turnEpoch !== null && owner.turnEpoch !== effect.turnEpoch) {
    return rejected("turn_epoch", String(effect.turnEpoch), String(owner.turnEpoch));
  }
  return { outcome: "approved" };
}
