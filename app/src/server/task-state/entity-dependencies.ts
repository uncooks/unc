import type {
  AssessMode,
  PlanGate,
  TaskClosure,
  TaskOutcome,
  TaskPhase,
} from "@/lib/task-state/axes";
import type { agents, TaskKind, TaskSource } from "@/server/db/schema";
import type { TaskStateDeliverableReviewOwner } from "@/lib/task-state/state";
import type { CiOutcomeHandoff } from "@/lib/task-state/entity";
import type { TaskEntityActionTarget, TaskEntityLazySlice } from "@/lib/task-entity-frame";
export { type TaskEntityActionTarget, type TaskEntityLazySlice } from "@/lib/task-entity-frame";

/** Journal facts that drive slices without making every event-table write an owner mutation. */
export const TASK_ENTITY_JOURNAL_SOURCES = [
  "journal.uncover",
] as const satisfies readonly `journal.${string}`[];

/** Sources a task-scoped mutation can declare to the entity boundary. */
export const taskEntityDependencySourceEnum = [
  "agents",
  "agents.live",
  "agents.detail",
  "agents.status",
  "agents.roster",
  "agents.usage",
  "agents.goal_execution",
  "artifacts",
  "artifacts.ci",
  "forge_ci_head_states",
  "integration_inbox_deliveries",
  "artifacts.detail",
  "document_observations",
  "documents",
  "document_changelog",
  "document_proposals",
  "document_revisions",
  "plans",
  "plans.current",
  "plans.detail",
  "projects.quota_policy",
  "task_agent_resume_owners",
  "task_agent_pause_scopes",
  "reducer",
  "result_attempt_publications",
  "result_attempts",
  "result_attempts.validation_standing",
  "result_items",
  "result_reviews",
  "result_member_merge_commands",
  "result_validation_links",
  "provider_event_receipts",
  "slack_result_card_projections.provider_warnings",
  "pending_agent_inputs",
  "account_integration_entities.channel_name",
  "project_webhook_destinations.name",
  "task_attachments",
  "task_participants",
  "task_effects",
  "task_effects.rollover",
  "task_effects.runtime_input",
  "task_effects.start_owner",
  "fork_spawn_attempts",
  "task_followup_cycle_owners",
  "task_channels",
  "task_results",
  "tasks",
  "tasks.identity",
  "tasks.title",
  "tasks.brief",
  "tasks.delivery_code",
  "tasks.created_by",
  "tasks.related_task",
  "tasks.label",
  "tasks.text",
  "tasks.goal_task",
  "tasks.goal_policy",
  "tasks.error_archive",
  "tasks.backlog_promotion",
  "tasks.schedule",
  "tasks.repeat",
  "tasks.progress",
  "tasks.version",
  "tasks.updated_at",
  "todos",
  "todos.questions",
  "todos.detail",
  "validations",
  "validations.active",
  "validations.detail",
  ...TASK_ENTITY_JOURNAL_SOURCES,
] as const;
export type TaskEntityDependencySource = (typeof taskEntityDependencySourceEnum)[number];

/**
 * Sources whose tables are written outside the entity boundary. Their writers
 * call `declareTaskEntitySources` after each write instead, so the
 * owner-write lint does not treat these tables as boundary-only.
 */
export const TASK_ENTITY_DECLARED_SOURCES = [
  "pending_agent_inputs",
  "integration_inbox_deliveries",
  "task_channels",
  "task_participants",
  "slack_result_card_projections.provider_warnings",
  "project_webhook_destinations.name",
] as const satisfies readonly TaskEntityDependencySource[];

/** Owner-derived fields whose values disappear when the reducer closes. */
export interface TaskEntityLiveRecomputeFields {
  agentWorking: boolean;
  agentDreaming: boolean;
  agentSlotWaiting: boolean;
  degraded: boolean;
  codeTargetPushRefused: boolean;
  openUserQuestion: boolean;
  findingDecisionNeeded: boolean;
  ciRunning: boolean;
  hasAmbiguousRuntimeInputEffect: boolean;
  planValidationRunning: boolean;
  codeValidationRunning: boolean;
  quotaPausedUntil: Date | null;
  followup: boolean;
  reviewTargetId: string | null;
  agentInputPending: boolean;
  resultValidationOwed: boolean;
  reviewChecksPending: boolean;
  ciReportDueBy: Date | null;
  ciOutcomeHandoff: CiOutcomeHandoff | null;
}

/** Fields that C1 may expose on the canonical task entity. */
export interface TaskEntityRecomputeFields extends TaskEntityLiveRecomputeFields {
  id: string;
  projectId: string;
  number: number;
  slug: string;
  kind: TaskKind;
  source: TaskSource;
  loopId: string | null;
  title: string;
  briefExcerpt: string | null;
  deliveryCode: "required" | "not_required";
  createdBy: string;
  participantUserIds: string[];
  relatedTaskId: string | null;
  labelId: string | null;
  textSeq: number;
  goalTaskId: string | null;
  parentTaskId: string | null;
  userManaged: boolean;
  errorArchived: boolean;
  promotedToBacklogAt: Date | null;
  progressPct: number | null;
  progressNote: string | null;
  cycle: number;
  phase: TaskPhase;
  outcome: TaskOutcome | null;
  closure: TaskClosure | null;
  planGate: PlanGate;
  assessMode: AssessMode;
  phaseChangedAt: Date;
  finishedAt: Date | null;
  pausedAt: Date | null;
  pausedBy: string | null;
  version: number | null;
  updatedAt: Date;
}

/** Exact owner ids for server-side action derivation. Never serialize this group. */
export interface TaskEntityInternalRecomputeFields {
  currentPlanId: string | null;
  activePlanValidationRoundId: string | null;
  activeResultValidationRoundId: string | null;
  pendingUserQuestionIds: readonly string[];
  pendingRuntimeInputEffectIds: readonly string[];
  deliverableReviewOwner: TaskStateDeliverableReviewOwner | null;
}

export type TaskEntityField = keyof TaskEntityRecomputeFields;
export type TaskEntityInternalField = keyof TaskEntityInternalRecomputeFields;

type DependencySet = readonly TaskEntityDependencySource[];

/**
 * `readReviewReadiness`'s CI hold: the live result round, the open attempt and
 * its designation, the designated PR artifact's head and CI keys, and the
 * attempt's `result_publish` effect.
 */
const REVIEW_CHECK_DEPENDENCIES = [
  "reducer",
  "validations",
  "validations.active",
  "task_results",
  "result_attempts",
  "result_attempt_publications",
  "artifacts",
  "artifacts.ci",
  "forge_ci_head_states",
  "task_effects",
] as const satisfies DependencySet;

/**
 * Every wire field declares the complete set of rows that can change it.
 * Reducer-backed live fields include `reducer`, so a close recomputes all of
 * them even if the closing command leaves every owner table untouched.
 */
export const TASK_ENTITY_FIELD_DEPENDENCIES = {
  id: ["tasks", "tasks.identity"],
  projectId: ["tasks", "tasks.identity"],
  number: ["tasks", "tasks.identity"],
  slug: ["tasks", "tasks.identity"],
  kind: ["tasks", "tasks.identity"],
  source: ["tasks", "tasks.identity"],
  loopId: ["tasks", "tasks.identity"],
  title: ["tasks", "tasks.title"],
  briefExcerpt: ["tasks", "tasks.brief"],
  deliveryCode: ["tasks", "tasks.delivery_code"],
  createdBy: ["tasks", "tasks.created_by"],
  participantUserIds: ["tasks", "task_participants"],
  relatedTaskId: ["tasks", "tasks.related_task"],
  labelId: ["tasks", "tasks.label"],
  textSeq: ["tasks", "tasks.text"],
  goalTaskId: ["tasks", "tasks.goal_task"],
  parentTaskId: ["tasks", "tasks.goal_task"],
  userManaged: ["tasks"],
  errorArchived: ["tasks", "tasks.error_archive"],
  promotedToBacklogAt: ["tasks", "tasks.backlog_promotion"],
  progressPct: ["tasks", "tasks.progress"],
  progressNote: ["tasks", "tasks.progress"],
  cycle: ["reducer"],
  phase: ["reducer"],
  outcome: ["reducer"],
  closure: ["reducer"],
  planGate: ["reducer"],
  assessMode: ["reducer"],
  phaseChangedAt: ["reducer"],
  finishedAt: ["reducer"],
  pausedAt: ["reducer"],
  pausedBy: ["reducer"],
  agentWorking: [
    "task_agent_pause_scopes",
    "task_agent_resume_owners",
    "validations",
    "agents",
    "agents.live",
    "reducer",
    "task_effects",
    "task_effects.start_owner",
    "fork_spawn_attempts",
  ],
  agentDreaming: [
    "task_agent_pause_scopes",
    "task_agent_resume_owners",
    "validations",
    "agents",
    "agents.live",
    "reducer",
    "task_effects",
    "task_effects.start_owner",
    "fork_spawn_attempts",
  ],
  agentSlotWaiting: [
    "task_agent_pause_scopes",
    "task_agent_resume_owners",
    "validations",
    "agents",
    "agents.live",
    "task_effects",
    "task_effects.start_owner",
    "fork_spawn_attempts",
    "reducer",
  ],
  codeTargetPushRefused: ["tasks", "reducer"],
  degraded: ["agents", "agents.live", "projects.quota_policy", "reducer"],
  openUserQuestion: ["todos", "todos.questions", "reducer"],
  findingDecisionNeeded: ["validations", "validations.detail", "reducer"],
  ciRunning: ["artifacts", "artifacts.ci", "reducer"],
  hasAmbiguousRuntimeInputEffect: ["task_effects", "task_effects.runtime_input", "reducer"],
  planValidationRunning: ["agents", "agents.live", "validations", "validations.active", "reducer"],
  codeValidationRunning: ["agents", "agents.live", "validations", "validations.active", "reducer"],
  quotaPausedUntil: ["agents", "agents.live", "reducer"],
  followup: ["task_followup_cycle_owners", "reducer"],
  reviewTargetId: ["task_results", "result_attempts", "reducer"],
  agentInputPending: [
    "pending_agent_inputs",
    "agents",
    "agents.live",
    "reducer",
    "task_effects",
    "task_effects.start_owner",
    "fork_spawn_attempts",
  ],
  resultValidationOwed: [
    "task_results",
    "result_attempts",
    "result_attempts.validation_standing",
    "result_validation_links",
    "reducer",
  ],
  reviewChecksPending: REVIEW_CHECK_DEPENDENCIES,
  ciReportDueBy: REVIEW_CHECK_DEPENDENCIES,
  ciOutcomeHandoff: [
    "artifacts",
    "artifacts.ci",
    "forge_ci_head_states",
    "integration_inbox_deliveries",
    "reducer",
  ],
  version: ["tasks", "tasks.version"],
  updatedAt: ["tasks", "tasks.updated_at"],
} as const satisfies Record<TaskEntityField, DependencySet>;

/** Internal ids share the SELECT but remain out of the entity wire contract. */
export const TASK_ENTITY_INTERNAL_FIELD_DEPENDENCIES = {
  currentPlanId: ["plans", "plans.current", "reducer"],
  activePlanValidationRoundId: ["validations", "validations.active", "reducer"],
  activeResultValidationRoundId: ["validations", "validations.active", "reducer"],
  pendingUserQuestionIds: ["todos", "todos.questions", "reducer"],
  pendingRuntimeInputEffectIds: ["task_effects", "task_effects.runtime_input", "reducer"],
  deliverableReviewOwner: ["task_results", "result_attempts", "reducer"],
} as const satisfies Record<TaskEntityInternalField, DependencySet>;

/** A slice lists every table read by its lazy procedure. */
export const TASK_ENTITY_LAZY_SLICE_DEPENDENCIES = {
  plans: [
    "plans",
    "plans.current",
    "plans.detail",
    "validations",
    "validations.active",
    "validations.detail",
    "reducer",
  ],
  todos: ["todos", "todos.questions", "todos.detail"],
  results: [
    "document_observations",
    "document_revisions",
    "result_attempt_publications",
    "result_attempts",
    "result_attempts.validation_standing",
    "result_items",
    "result_reviews",
    "result_member_merge_commands",
    "result_validation_links",
    "slack_result_card_projections.provider_warnings",
    "task_effects",
    "task_channels",
    "task_results",
    "validations",
    "validations.active",
    "validations.detail",
    "reducer",
  ],
  artifacts: ["artifacts", "artifacts.detail", "provider_event_receipts"],
  // Identity rows only: status, usage and goal execution travel as frame
  // patches (`TASK_ENTITY_AGENT_PART_DEPENDENCIES`) and name this slice only
  // for a subscriber that cannot apply them.
  agents: ["agents", "agents.detail", "projects.quota_policy", "tasks"],
  usage: ["agents", "agents.usage"],
  // Deliberately narrower than the `findingDecisionNeeded` field above, which
  // carries `reducer` because it is a live field zeroed when the reducer
  // closes. `task.findingDecisionCards` has no such gate: it runs
  // `findingsForTask`, which joins `validation_findings` to `validations` and
  // the lineage root finding and never reads `tasks` or the phase. Adding
  // `reducer` here would name this slice on every phase transition.
  findings: ["validations", "validations.detail"],
  // The validation read touches `agents` only for the roster: validator agent
  // existence, validator topology (`roleId` by `id`), finding decision actor
  // `wireName`, and each pass's validator identity (`taskId`, `wireName`,
  // `roleId`, `instanceIndex`) for transcript attribution. `agents.detail` would name this slice on every agent state change.
  validation: [
    "validations",
    "validations.active",
    "validations.detail",
    "plans.current",
    "plans.detail",
    "reducer",
    "artifacts.detail",
    "agents",
    "agents.roster",
    "task_results",
    "result_attempts",
    "result_attempts.validation_standing",
    "result_validation_links",
    "result_items",
    "tasks",
  ],
  validationTargets: [
    "validations",
    "validations.active",
    "validations.detail",
    "plans.current",
    "plans.detail",
    "result_attempts",
    "task_results",
    "reducer",
  ],
  taskMeta: [
    "tasks",
    "tasks.goal_policy",
    "task_channels",
    "account_integration_entities.channel_name",
    "project_webhook_destinations.name",
  ],
  // Only a dead rollover in the current execution/review cycle can show the refusal.
  rollover: ["task_effects.rollover", "reducer"],
  runtime: ["tasks"],
  goal: [],
  documents: [
    "documents",
    "document_revisions",
    "document_changelog",
    "document_proposals",
    "task_attachments",
    "reducer",
  ],
  uncover: ["journal.uncover", "tasks.created_by"],
  projectSetup: [],
  // `listJoinableRoles`: workflow (`tasks`), phase (`reducer`), the coordinator
  // row and the roles already on the task (`agents.roster`).
  joinableRoles: ["agents", "agents.roster", "reducer", "tasks"],
  // `task.childrenSlice` reads OTHER tasks' rows (children, their admissions
  // and link authority). Writers that change a parent's child membership name
  // the parent with `tasks.goal_task`; a child's own state reaches the list
  // through the child's frame.
  children: ["tasks.goal_task"],
} as const satisfies Record<TaskEntityLazySlice, DependencySet>;

/** `task.actions` has exact-id and claim inputs that the entity omits. */
export const TASK_ENTITY_ACTION_DEPENDENCIES = {
  "task.actions": [
    "plans",
    "plans.current",
    "plans.detail",
    "reducer",
    "result_attempt_publications",
    "result_attempts",
    "result_attempts.validation_standing",
    "result_items",
    "result_validation_links",
    "task_effects",
    "task_effects.runtime_input",
    "task_results",
    "tasks",
    "tasks.identity",
    "tasks.delivery_code",
    "tasks.goal_task",
    "tasks.error_archive",
    "tasks.schedule",
    "tasks.repeat",
    "todos",
    "todos.questions",
    "validations",
    "validations.active",
    "validations.detail",
  ],
} as const satisfies Record<TaskEntityActionTarget, DependencySet>;

/**
 * The parts of `task.agentSlice` a frame patches in place. `goalExecution` is
 * read for goal tasks only.
 */
export const TASK_ENTITY_AGENT_PART_DEPENDENCIES = {
  status: [
    "reducer",
    "task_agent_pause_scopes",
    "task_agent_resume_owners",
    "validations",
    "agents",
    "agents.status",
    "task_effects",
    "task_effects.start_owner",
    "fork_spawn_attempts",
    "pending_agent_inputs",
  ],
  usage: ["agents", "agents.usage"],
  goalExecution: ["agents", "agents.goal_execution"],
} as const satisfies Record<string, DependencySet>;

export type TaskEntityAgentPart = keyof typeof TASK_ENTITY_AGENT_PART_DEPENDENCIES;
export const TASK_ENTITY_AGENT_PARTS = Object.keys(
  TASK_ENTITY_AGENT_PART_DEPENDENCIES,
) as readonly TaskEntityAgentPart[];

export interface TaskEntityDependencyImpact {
  entityFields: readonly TaskEntityField[];
  internalFields: readonly TaskEntityInternalField[];
  lazySlices: readonly TaskEntityLazySlice[];
  agentParts: readonly TaskEntityAgentPart[];
  actionsChanged: boolean;
}

function keysOf<T extends object>(value: T): (keyof T)[] {
  return Object.keys(value) as (keyof T)[];
}

function intersects(dependencies: DependencySet, changed: ReadonlySet<TaskEntityDependencySource>) {
  return dependencies.some((dependency) => changed.has(dependency));
}

/** Invert the member registries for one outer mutation. */
export function taskEntityImpactForSources(
  sources: Iterable<TaskEntityDependencySource>,
): TaskEntityDependencyImpact {
  const changed = new Set(sources);
  const entityFields = keysOf(TASK_ENTITY_FIELD_DEPENDENCIES).filter((field) =>
    intersects(TASK_ENTITY_FIELD_DEPENDENCIES[field], changed),
  );
  const internalFields = keysOf(TASK_ENTITY_INTERNAL_FIELD_DEPENDENCIES).filter((field) =>
    intersects(TASK_ENTITY_INTERNAL_FIELD_DEPENDENCIES[field], changed),
  );
  const lazySlices = keysOf(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES).filter((slice) =>
    intersects(TASK_ENTITY_LAZY_SLICE_DEPENDENCIES[slice], changed),
  );
  const agentParts = TASK_ENTITY_AGENT_PARTS.filter((part) =>
    intersects(TASK_ENTITY_AGENT_PART_DEPENDENCIES[part], changed),
  );
  const actionsChanged = keysOf(TASK_ENTITY_ACTION_DEPENDENCIES).some((target) =>
    intersects(TASK_ENTITY_ACTION_DEPENDENCIES[target], changed),
  );

  return { entityFields, internalFields, lazySlices, agentParts, actionsChanged };
}

const TASK_ENTITY_LIVE_FIELD_COVERAGE = {
  agentWorking: true,
  agentDreaming: true,
  agentSlotWaiting: true,
  degraded: true,
  codeTargetPushRefused: true,
  openUserQuestion: true,
  findingDecisionNeeded: true,
  ciRunning: true,
  hasAmbiguousRuntimeInputEffect: true,
  planValidationRunning: true,
  codeValidationRunning: true,
  quotaPausedUntil: true,
  followup: true,
  reviewTargetId: true,
  agentInputPending: true,
  resultValidationOwed: true,
  reviewChecksPending: true,
  ciReportDueBy: true,
  ciOutcomeHandoff: true,
} as const satisfies Record<keyof TaskEntityLiveRecomputeFields, true>;

export const TASK_ENTITY_LIVE_FIELDS = keysOf(TASK_ENTITY_LIVE_FIELD_COVERAGE);

/** Complete selections for cold fills and stale-resident refreshes. */
export const TASK_ENTITY_FIELDS = keysOf(TASK_ENTITY_FIELD_DEPENDENCIES);
export const TASK_ENTITY_INTERNAL_FIELDS = keysOf(TASK_ENTITY_INTERNAL_FIELD_DEPENDENCIES);

/** Every column of the `agents` table. */
export type AgentColumn = keyof typeof agents.$inferSelect;

/**
 * What each agent column can invalidate, and nothing more.
 *
 * `agents.live` covers the columns the entity's live fields are derived from in
 * `entity-recompute.ts`: `state` and `pid` for `agentWorking`/`agentDreaming`/
 * `degraded`, `retryNotBefore`/`retryReason` for `quotaPausedUntil`,
 * `intentionalStopAt`/`stopReason` for `agentInputPending`, and
 * `executionGeneration` because `validationRunning` joins the validator agent on
 * it. `agents.detail` covers the identity fields of the rows returned by
 * `task.agentSlice`, and `agents.status` its per-agent status fields, which a
 * frame patches in place (`AGENT_SLICE_STATUS_FIELDS`); `turnIncarnationId` and
 * `runtimeSpawnTerminalIncarnationId` feed its `startPending`. `agents.roster` covers the identity columns that say which
 * agents and roles are on the task, read by the validation and joinable-role
 * slices (the validation slice also names each pass's validator, goal-owned
 * reviewers included). `agents.goal_execution` carries the five columns used to
 * fold child-agent running time onto a parent goal.
 *
 * A column mapped to `[]` is one no task view reads. The `runtimeObserved*`
 * group is the load-bearing case: `reduceAgentLifecycleEvent` refreshes
 * `runtimeObservedAt` on EVERY `AgentLifecycleStateChanged`, so an applied
 * fact that restates the agent's working tuple, such as a same-turn delivery
 * start, moves that column and nothing else. Give it a source and each such
 * fact republishes the whole task detail.
 *
 * The coarse `agents` source is deliberately absent from every entry: it sits
 * under both the `agents` and `usage` lazy slices, so naming it would put
 * `usage` on a frame that carries no usage change.
 */
export const AGENT_COLUMN_SOURCES = {
  id: ["agents.live", "agents.detail", "agents.goal_execution", "agents.roster"],
  taskId: ["agents.live", "agents.detail", "agents.goal_execution", "agents.roster"],
  runtimeId: ["agents.status"],
  roleId: ["agents.detail", "agents.roster"],
  processUnconfirmedAt: [],
  processUnconfirmedIncarnationId: [],
  executionRepo: [],
  executionProjectId: [],
  executionGeneration: ["agents.live", "agents.status"],
  validatorRecycleToken: [],
  validatorRecycleStopConfirmedAt: [],
  recycleCompletedTodoAnchor: [],
  goalAcceptanceFreezeToken: [],
  goalAcceptanceFreezeStopConfirmedAt: [],
  state: ["agents.live", "agents.status", "agents.goal_execution"],
  lastLifecycleEventId: [],
  projectionUpdatedAt: [],
  agentConfig: ["agents.detail"],
  worktreePath: [],
  branchName: ["agents.status"],
  wireName: ["agents.detail", "agents.roster"],
  instanceIndex: ["agents.detail", "agents.roster"],
  pid: ["agents.live", "agents.status"],
  sessionId: ["agents.status"],
  sessionProvisional: [],
  turnIncarnationId: ["agents.status"],
  runtimeSpawnAcceptedIncarnationId: [],
  runtimeSpawnAcceptedConnectionSeq: [],
  runtimeSpawnTerminalIncarnationId: ["agents.status"],
  turnEpoch: [],
  runtimeObservedState: [],
  runtimeObservedAt: [],
  runtimeStreamEpoch: [],
  runtimeStreamSequence: [],
  runtimeIdleSince: [],
  idleRestInputGraceUntil: [],
  runtimeObservedSpawnIncarnationId: [],
  runtimeObservedTurnEpoch: [],
  promptSnapshot: [],
  promptSnapshotFingerprint: [],
  shutdownRequestedAt: [],
  forkCleanupAttemptId: [],
  dreamingRequestedAt: [],
  intentionalStopAt: ["agents.live"],
  stopReason: ["agents.live", "agents.status"],
  dreamingQueuedAt: [],
  lastDreamCompletedAt: [],
  restartAttempts: [],
  autoStartCount: [],
  createdAt: ["agents.detail"],
  source: ["agents.detail"],
  systemInputCount: [],
  errorType: ["agents.status"],
  errorCoordinatorNotifiedAt: [],
  retryNotBefore: ["agents.live", "agents.status"],
  retryReason: ["agents.live"],
  lastErrorKind: ["agents.status"],
  lastErrorProviderCode: [],
  lastErrorMessage: ["agents.status"],
  lastErrorAt: [],
  tokenUsage: ["agents.usage"],
  resourceUsage: ["agents.status"],
  stoppedAt: [],
  lastSpawnAt: [],
  sessionStartedAt: [],
  workspaceCleanedAt: [],
  workspaceCleanClaimId: [],
  workspaceCleanClaimedAt: [],
  devServerId: [],
  devServerUrl: ["agents.status"],
  memorySaveReflectedAt: [],
  playwrightSessions: ["agents.status"],
  runningMs: ["agents.status", "agents.goal_execution"],
  runningSince: ["agents.status", "agents.goal_execution"],
  branchStatus: ["agents.status"],
  resumeNudgePending: [],
  commitClaimNudgeSha: [],
  idleTodosNudgeKey: [],
  strandedRepairRetryAttempts: [],
  strandedRepairRetryFirstFailedAt: [],
  strandedRepairRetryNotBefore: [],
  strandedRepairRetryGaveUpAt: [],
  strandedRepairRetryLastError: [],
  strandedRepairAt: [],
  strandedRepairClaimToken: [],
  strandedRepairClaimUntil: [],
} as const satisfies Record<AgentColumn, DependencySet>;

/** The union of what a set of changed agent columns can invalidate. */
export function agentColumnSources(changed: Iterable<AgentColumn>): TaskEntityDependencySource[] {
  const sources = new Set<TaskEntityDependencySource>();
  for (const column of changed) {
    for (const source of AGENT_COLUMN_SOURCES[column]) sources.add(source);
  }
  return [...sources];
}
