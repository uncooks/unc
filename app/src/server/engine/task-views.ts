import {
  readTaskBinding,
  taskPinColumns,
  taskLinkMetadata,
} from "@/server/git/task-repository-metadata";
import { legacyGitlabHost, PINNED_PR_PREFIX, pinnedKey } from "./results/pinned-pr-key";
import { forgeSourceSchema } from "@/server/git/source-authority-schema";
import { pullRequestBelongsToRepository } from "@/server/git/repo-url";
import {
  mountedMetadataMode,
  projectRepositoryMetadata,
} from "@/server/git/project-repository-metadata";
import {
  FIRST_START_PROVISION_FAILURE,
  FIRST_START_PROVISION_UNVERIFIED,
} from "@/lib/agent-error-copy";
import { readRefusedFirstStartRecovery } from "@/server/task-state/effects/first-start-provision-recovery";
import {
  runtimeToolchainsView,
  runtimeToolchainsViewProjection,
} from "@/server/runtime/toolchains-install-status";
import { isSidebarActiveTask } from "@/lib/task-status";
import { projectLinkedChildTodos } from "./linked-child-content";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { taskParticipantUserIdsSql } from "@/server/task-state/entity-recompute";
import {
  agentSliceStatusSelect,
  agentStatusUsageRowsQuery,
  latestContextLengthsSql,
  contextLengthsFromRows,
} from "@/server/task-state/entity-agent-read";
import {
  projectHandoffArtifact,
  prelockSourceHandoffAuthorities,
} from "@/server/engine/handoff-authority";
import {
  aliasedTable,
  and,
  asc,
  count,
  desc,
  eq,
  getColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { verbosityWhere } from "@/server/ui/verbosity-sql";
import { excludeInternalTaskEventsWhere } from "@/server/ui/event-wire";
import { resolveChatVerbosity } from "@/server/ui/verbosity";
import type { ChatVerbosity } from "@/lib/transcript-verbosity";
import type { TaskEntity } from "@/lib/task-state/entity";
import {
  agents,
  artifacts,
  events,
  forgeSelfOperations,
  plans,
  projects,
  providerEventReceipts,
  roles,
  runtimes,
  taskResults,
  taskPlanCycleClaims,
  taskStates,
  tasks,
  taskHandoffs,
  todos,
  validationFindings,
  validationRounds,
  validations,
  workflowRoles,
  workflows,
  members,
  taskChildAdmissions,
} from "@/server/db/schema";
import type {
  TodoKind,
  TodoTargetType,
  TaskKind,
  ValidationEffort,
  ValidationFindingClosedReason,
  ValidationFindingDecision,
  ValidationFindingDecisionStatus,
  ValidationItem,
  ValidationPurpose,
  ValidationRoundStatus,
  ValidationStatus,
} from "@/server/db/schema";
import { findingViews, type FindingNote } from "@/server/engine/findings";
import { validationEffortBudget } from "@/lib/validation-effort";
import {
  consecutiveReverifications,
  userLineageSql,
  validationBudgetState,
} from "@/server/engine/validation-budget";
import type { UserQuestionItemsJson, ArtifactRefData } from "@/server/db/json-types";
import { isRuntimeReachableByProject } from "@/server/engine/runtime-pinning";
import {
  validatorTopologyForWorkflow,
  workflowsWithDefaultValidator,
} from "@/server/engine/validator-selection";
import { readEntityName } from "@/server/integrations/entity-names";
import { loadSlackTaskContext } from "@/server/integrations/slack/participants";
import {
  compositeTaskEntitySelect,
  materializeSelectedTaskEntity,
} from "@/server/task-state/card-projection";
import { storedTaskPresentationSelect } from "@/server/task-state/presentation-read";
import {
  clientTaskProjectionSchema,
  type ClientTaskProjection,
} from "@/lib/task-client-projection";
import { replayTaskLifecycleChain } from "@/server/lifecycle/reducer";
import {
  LIFECYCLE_EVENT_TYPES,
  isMemberValidationCancellation,
  taskLifecycleEventPayloadSchema,
} from "@/lib/lifecycle-events";
import { taskPresentationStateFromEntity } from "@/lib/task-state/presentation-dto";

// ---------------------------------------------------------------------------
// Per-slice resolvers for the task-detail dashboard.
//
// These are the single source of truth for the data the task page renders.
// The tRPC procedures use these resolvers for lazy entity slices.
// ---------------------------------------------------------------------------

export type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

/** The explicit task row allowed across the snapshot and TaskViews boundary. */
export type ClientTaskRow = Pick<
  TaskRow,
  Exclude<keyof ClientTaskProjection, "participantUserIds"> | "executionPolicy"
>;

/**
 * Select only the fields in `clientTaskProjectionSchema`. Keeping this map
 * explicit makes a new database column server-only until the client contract
 * opts into it.
 */
export const taskClientColumns = {
  executionPolicy: tasks.executionPolicy,
  id: tasks.id,
  slug: tasks.slug,
  projectId: tasks.projectId,
  number: tasks.number,
  kind: tasks.kind,
  deliveryCode: sql<NonNullable<TaskRow["deliveryCode"]>>`${tasks.deliveryCode}`.as(
    "delivery_code",
  ),
  resultRequirement: sql<NonNullable<TaskRow["resultRequirement"]>>`${tasks.resultRequirement}`.as(
    "result_requirement",
  ),
  origin: tasks.origin,
  workflowId: tasks.workflowId,
  runtimeId: tasks.runtimeId,
  relatedTaskId: tasks.relatedTaskId,
  goalTaskId: tasks.goalTaskId,
  parentTaskId: tasks.parentTaskId,
  userManaged: tasks.userManaged,
  progressPct: tasks.progressPct,
  progressNote: tasks.progressNote,
  promotedToBacklogAt: tasks.promotedToBacklogAt,
  dormancyStartedAt: tasks.dormancyStartedAt,
  dormancyBlockedReason: tasks.dormancyBlockedReason,
  ciGreenNotifiedAt: tasks.ciGreenNotifiedAt,
  goalMilestoneNotifiedAt: tasks.goalMilestoneNotifiedAt,
  title: tasks.title,
  content: tasks.content,
  brief: tasks.brief,
  requirePlanApproval: tasks.requirePlanApproval,
  runDevServer: tasks.runDevServer,
  validationEffort: tasks.validationEffort,
  goalChildValidationEffort: tasks.goalChildValidationEffort,
  baseBranch: tasks.baseBranch,
  workerAgentOverrides: tasks.workerAgentOverrides,
  dirty: tasks.dirty,
  integrationOriginChannelKey: tasks.integrationOriginChannelKey,
  createdBy: tasks.createdBy,
  participantUserIds: taskParticipantUserIdsSql,
  eventsVisibleAfterId: tasks.eventsVisibleAfterId,
  createdAt: tasks.createdAt,
  updatedAt: tasks.updatedAt,
  cardChangeSeq: tasks.cardChangeSeq,
  errorArchivedAt: tasks.errorArchivedAt,
} as const;

/** Immutable task-row fields that accompany the live entity seed in a snapshot. */
const taskSnapshotStaticColumns = {
  origin: tasks.origin,
  integrationOriginChannelKey: tasks.integrationOriginChannelKey,
  createdAt: tasks.createdAt,
} as const;

/** Fail closed if the select map and the date-bearing client codec drift. */
export function projectClientTask(
  row: ClientTaskRow & Pick<ClientTaskProjection, "participantUserIds">,
): ClientTaskProjection {
  return clientTaskProjectionSchema.parse({
    id: row.id,
    slug: row.slug,
    projectId: row.projectId,
    number: row.number,
    kind: row.kind,
    deliveryCode: row.deliveryCode,
    resultRequirement: row.resultRequirement,
    origin: row.origin,
    workflowId: row.workflowId,
    runtimeId: row.runtimeId,
    relatedTaskId: row.relatedTaskId,
    goalTaskId: row.goalTaskId,
    parentTaskId: row.parentTaskId,
    userManaged: row.userManaged,
    progressPct: row.progressPct,
    progressNote: row.progressNote,
    promotedToBacklogAt: row.promotedToBacklogAt,
    dormancyStartedAt: row.dormancyStartedAt,
    dormancyBlockedReason: row.dormancyBlockedReason,
    ciGreenNotifiedAt: row.ciGreenNotifiedAt,
    goalMilestoneNotifiedAt: row.goalMilestoneNotifiedAt,
    title: row.title,
    content: row.content,
    brief: row.brief,
    requirePlanApproval: row.requirePlanApproval,
    runDevServer: row.runDevServer,
    validationEffort: row.validationEffort,
    goalChildValidationEffort: row.goalChildValidationEffort,
    baseBranch: row.baseBranch,
    workerAgentOverrides: row.workerAgentOverrides,
    dirty: row.dirty,
    integrationOriginChannelKey: row.integrationOriginChannelKey,
    createdBy: row.createdBy,
    participantUserIds: row.participantUserIds,
    eventsVisibleAfterId: row.eventsVisibleAfterId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    cardChangeSeq: row.cardChangeSeq,
    errorArchivedAt: row.errorArchivedAt,
  });
}

// --- task meta (subset surfaced in the sidebar/snapshot) -------------------

export function taskMetaFromRow(trow: ClientTaskRow) {
  const task = trow;
  return {
    id: task.id,
    number: task.number,
    workflowId: task.workflowId,
    requirePlanApproval: task.requirePlanApproval,
    runDevServer: task.runDevServer,
    dirty: task.dirty,
    slug: task.slug,
    title: task.title,
    brief: task.brief,
    content: task.content,
  };
}

// --- agents ----------------------------------------------------------------

/** Project the same exact refusal for HTTP slices and every live agent frame. */
export async function withFirstStartGuidance<
  T extends {
    id: number;
    state: typeof agents.$inferSelect.state;
    spawnIncarnationId: string | null;
    errorType: string | null;
    lastErrorMessage: string | null;
  },
>(db: AppDb | Tx, taskId: string, rows: T[]): Promise<T[]> {
  const candidates = rows.filter(
    (row) => row.state === "errored" && row.errorType === "spawn_failed",
  );
  if (candidates.length === 0) return rows;
  const owners = await db
    .select({
      id: agents.id,
      taskId: agents.taskId,
      state: agents.state,
      errorType: agents.errorType,
      pid: agents.pid,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
      processUnconfirmedAt: agents.processUnconfirmedAt,
      runtimeSpawnAcceptedIncarnationId: agents.runtimeSpawnAcceptedIncarnationId,
    })
    .from(agents)
    .where(
      and(
        eq(agents.taskId, taskId),
        inArray(
          agents.id,
          candidates.map((row) => row.id),
        ),
      ),
    );
  const messages = new Map<number, string>();
  for (const owner of owners) {
    if (
      !candidates.some(
        (row) => row.id === owner.id && row.spawnIncarnationId === owner.turnIncarnationId,
      )
    )
      continue;
    const refusal = await readRefusedFirstStartRecovery(db, owner);
    if (refusal)
      messages.set(
        owner.id,
        refusal.proof.provision === "unverified"
          ? FIRST_START_PROVISION_UNVERIFIED
          : FIRST_START_PROVISION_FAILURE,
      );
  }
  return rows.map((row) => {
    const message = messages.get(row.id);
    return message ? { ...row, lastErrorMessage: message } : row;
  });
}

export async function resolveAgents(db: AppDb, taskId: string) {
  const rows = await db
    .select({
      id: agents.id,
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      roleId: agents.roleId,
      state: agents.state,
      agentConfig: agents.agentConfig,
      worktreePath: agents.worktreePath,
      branchName: agents.branchName,
      wireName: agents.wireName,
      instanceIndex: agents.instanceIndex,
      pid: agents.pid,
      // With `state` and `pid`, tells an idle-rested agent from a stopped one.
      stopReason: agents.stopReason,
      // A requested spawn incarnation that has neither a process nor a
      // terminal outcome: the agent is starting, though its state is `unknown`.
      startPending: agentSliceStatusSelect.startPending,
      slotWait: agentSliceStatusSelect.slotWait,
      hasStartOwner: agentSliceStatusSelect.hasStartOwner,
      startRequestedAt: agentSliceStatusSelect.startRequestedAt,
      spawnIncarnationId: agentSliceStatusSelect.spawnIncarnationId,
      spawnTerminal: agentSliceStatusSelect.spawnTerminal,
      sessionId: agents.sessionId,
      dreamingRequestedAt: agents.dreamingRequestedAt,
      dreamingQueuedAt: agents.dreamingQueuedAt,
      createdAt: agents.createdAt,
      source: agents.source,
      errorType: agents.errorType,
      // The classified provider failure and its (already truncated) provider
      // message. `errorType` is control-plane-only by contract — a runtime
      // signal never writes it — so the sidebar has to read these to say
      // anything at all about a provider error.
      lastErrorKind: agents.lastErrorKind,
      lastErrorMessage: agents.lastErrorMessage,
      // The committed recovery decision. Without it the tooltip cannot tell an
      // armed retry from a spent budget, and it is the only surface that could:
      // the transcript and the status line render from immutable event
      // payloads, which carry no retry columns.
      retryNotBefore: agents.retryNotBefore,
      autoResumeOnQuota: projects.autoResumeOnQuota,
      devServerUrl: agents.devServerUrl,
      playwrightSessions: agents.playwrightSessions,
      runningMs: agents.runningMs,
      runningSince: agents.runningSince,
      branchStatus: agents.branchStatus,
      executionGeneration: agents.executionGeneration,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(agents.taskId, taskId))
    // Stable order: an unordered heap scan reshuffles after every row update,
    // and a reshuffled array defeats React Query's structural sharing.
    .orderBy(asc(agents.id));
  return withFirstStartGuidance(db, taskId, rows);
}

/** Field names of {@link agentSliceStatusSelect}, in wire order. */
export const AGENT_SLICE_STATUS_FIELDS = Object.keys(
  agentSliceStatusSelect,
) as readonly (keyof typeof agentSliceStatusSelect)[];

/** Status fields of every agent on the task, keyed by agent id order. */
export async function resolveAgentStatusRows(db: AppDb | Tx, taskId: string) {
  const rows = await db
    .select({ id: agents.id, ...agentSliceStatusSelect })
    .from(agents)
    .where(eq(agents.taskId, taskId))
    .orderBy(asc(agents.id));
  return withFirstStartGuidance(db, taskId, rows);
}

export type AgentSliceStatusRow = Awaited<ReturnType<typeof resolveAgentStatusRows>>[number];

/** {@link resolveAgentStatusRows} with each agent's cumulative token usage, in one read. */
export async function resolveAgentStatusUsageRows(db: AppDb | Tx, taskId: string) {
  return withFirstStartGuidance(db, taskId, await agentStatusUsageRowsQuery(db, taskId));
}

/**
 * Agent rows of `task.agentSlice`: what the task page renders, and nothing it
 * does not. Frames keep the status fields current; the identity fields never
 * change after creation.
 */
export async function resolveAgentSliceRows(db: AppDb | Tx, taskId: string) {
  const rows = await db
    .select({
      id: agents.id,
      roleId: agents.roleId,
      wireName: agents.wireName,
      instanceIndex: agents.instanceIndex,
      agentConfig: agents.agentConfig,
      createdAt: agents.createdAt,
      // Runtime-owned or client-MCP-owned; manager chat drives the runtime row.
      source: agents.source,
      autoResumeOnQuota: projects.autoResumeOnQuota,
      ...agentSliceStatusSelect,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(agents.taskId, taskId))
    // Stable order: a reshuffled array defeats React Query's structural sharing.
    .orderBy(asc(agents.id));
  return withFirstStartGuidance(db, taskId, rows);
}

// --- artifacts -------------------------------------------------------------

export async function resolveArtifacts(db: AppDb | Tx, taskId: string, viewerUserId?: string) {
  // Drop the heavy `changedFiles` diff out of each commit artifact's `refData`
  // AT THE DB (jsonb `-` operator) so Postgres never ships it — full diffs are
  // hundreds of KB per commit and are only rendered by the commit drawer, which
  // lazy-loads the whole artifact (diffs included) via `task.getArtifact` on
  // open. The sidebar/list needs only sha/branch/message/CI metadata. On rows
  // whose refData has no `changedFiles`, `- 'changedFiles'` is a no-op.
  const rows = await db
    .select({
      ...getColumns(artifacts),
      refData: sql<ArtifactRefData>`${artifacts.refData} - 'changedFiles'`,
    })
    .from(artifacts)
    .where(eq(artifacts.taskId, taskId))
    .orderBy(desc(artifacts.createdAt));
  const incoming = await db
    .select({ artifact: artifacts, projectId: taskHandoffs.targetProjectId })
    .from(taskHandoffs)
    .innerJoin(artifacts, eq(artifacts.id, taskHandoffs.id))
    .where(eq(taskHandoffs.targetTaskId, taskId));
  rows.push(
    ...incoming.map(({ artifact, projectId }) => ({
      ...artifact,
      id: `${artifact.id}:source`,
      taskId,
      projectId,
      seq: null,
      title: "Source conversation",
      agentId: null,
      refData: { handoff_id: artifact.id, handoff_direction: "source" },
    })),
  );
  if (!("$client" in db)) await prelockSourceHandoffAuthorities(db, taskId);
  const projected: typeof rows = [];
  for (const row of rows) {
    const value = await projectHandoffArtifact(db, row, viewerUserId);
    if (row.refData.handoff_direction === "source" && !value.refData.target_task_id) continue;
    projected.push(value);
  }
  return projectAdoptedMergeRequests(db, taskId, projected);
}

/** A verified adoption can reuse a scalar artifact. Project its effective host only
 * for the exact request corroborated by both completed journals. */
async function projectAdoptedMergeRequests(
  db: AppDb | Tx,
  taskId: string,
  rows: (typeof artifacts.$inferSelect)[],
): Promise<typeof rows> {
  if (!rows.some((row) => row.type === "pr" && row.prUrl?.includes(":80/"))) return rows;
  const [task] = await db.select(taskPinColumns).from(tasks).where(eq(tasks.id, taskId));
  if (!task?.remoteId || task.codeTarget) return rows;
  const pin = await readTaskBinding(db, task);
  if (pin.kind !== "pinned") return rows;
  const { provider, forgeOrigin, repositoryId } = pin.verifiedOwner;
  const host = new URL(forgeOrigin).host;
  const logical = legacyGitlabHost(provider, pin.savedUrl, host);
  if (!logical) return rows;
  const op = forgeSelfOperations;
  const journal = await db
    .select()
    .from(op)
    .where(
      and(
        eq(op.taskId, taskId),
        eq(op.accountId, pin.ref.accountId),
        eq(op.provider, provider),
        eq(op.repoId, repositoryId),
        inArray(op.host, [logical, host]),
        inArray(op.kind, ["pr_open", "pr_adopt"]),
      ),
    );
  return rows.map((row) => {
    if (
      row.type !== "pr" ||
      row.projectId !== task.projectId ||
      row.taskId !== taskId ||
      !pullRequestBelongsToRepository(row.prUrl, pin.repoUrl, provider)
    )
      return row;
    const source = forgeSourceSchema.safeParse(row.refData.repository);
    if (
      !source.success ||
      source.data.provider !== provider ||
      source.data.host !== logical ||
      source.data.forgeRepoId !== repositoryId
    )
      return row;
    const matches = journal.filter(({ target, prEvidence: ev }) => {
      const request = ev?.request;
      return (
        ev?.completedAt &&
        !ev.knownUnsent &&
        ev.projectId === task.projectId &&
        ev.repoUrl === pin.savedUrl &&
        ev.baseBranch === pin.baseBranch &&
        target === ev.headBranch &&
        target === row.refData.headBranch &&
        request?.id &&
        request.id === row.refData.providerId &&
        request.number === row.prNumber &&
        request.url === row.prUrl &&
        request.sourceRepositoryId === repositoryId &&
        request.targetRepositoryId === repositoryId
      );
    });
    const legacy = matches.some(
      (m) => m.host === logical && !m.ownerKey?.startsWith(PINNED_PR_PREFIX),
    );
    const adopted = matches.some(
      (m) => m.host === host && m.kind === "pr_adopt" && m.ownerKey === pinnedKey("adopt", m.id),
    );
    return legacy && adopted
      ? { ...row, refData: { ...row.refData, repository: { ...source.data, host } } }
      : row;
  });
}

// --- plans -----------------------------------------------------------------

/** Plan rows returned by the sidebar context and `task.planSlice`. */
export async function resolvePlanSummaries(db: AppDb | Tx, taskId: string) {
  return db
    .select({
      id: plans.id,
      approvalStatus: plans.approvalStatus,
      content: plans.content,
      number: taskPlanCycleClaims.number,
      revision: plans.revision,
      createdAt: plans.createdAt,
    })
    .from(plans)
    .innerJoin(
      taskPlanCycleClaims,
      and(eq(taskPlanCycleClaims.taskId, plans.taskId), eq(taskPlanCycleClaims.cycle, plans.cycle)),
    )
    .where(eq(plans.taskId, taskId))
    .orderBy(desc(plans.createdAt));
}

export async function resolvePendingPlan(db: AppDb | Tx, taskId: string) {
  const rows = await db
    .select({ ...getColumns(plans), number: taskPlanCycleClaims.number })
    .from(plans)
    .innerJoin(
      taskPlanCycleClaims,
      and(eq(taskPlanCycleClaims.taskId, plans.taskId), eq(taskPlanCycleClaims.cycle, plans.cycle)),
    )
    .where(and(eq(plans.taskId, taskId), eq(plans.approvalStatus, "pending")))
    .orderBy(desc(plans.updatedAt))
    .limit(1);
  return rows[0] ?? null;
}

export async function resolvePreviousPlan(db: AppDb | Tx, taskId: string) {
  const [current] = await db
    .select({ ...getColumns(plans), number: taskPlanCycleClaims.number })
    .from(plans)
    .innerJoin(
      taskPlanCycleClaims,
      and(eq(taskPlanCycleClaims.taskId, plans.taskId), eq(taskPlanCycleClaims.cycle, plans.cycle)),
    )
    .where(and(eq(plans.taskId, taskId), eq(plans.isCurrent, true)))
    .limit(1);
  if (current?.approvalStatus !== "pending") return current ?? null;
  if (current.revision === 1) return null;
  const [previous] = await db
    .select({ ...getColumns(plans), number: taskPlanCycleClaims.number })
    .from(plans)
    .innerJoin(
      taskPlanCycleClaims,
      and(eq(taskPlanCycleClaims.taskId, plans.taskId), eq(taskPlanCycleClaims.cycle, plans.cycle)),
    )
    .where(
      and(
        eq(plans.taskId, taskId),
        eq(plans.cycle, current.cycle),
        eq(plans.revision, current.revision - 1),
      ),
    )
    .limit(1);
  return previous ?? null;
}

// --- validations -----------------------------------------------------------

/**
 * One finding's live state on a pass. `decision` and `decisionStatus` are the
 * LINEAGE ROOT's, the rows the engine's gates and re-verification planner read
 * (`findingsForTask`, `planPassesForTarget`); `status`/`closedReason` are the
 * row's own. The validator's text lives on the `ValidationCompleted` event,
 * not here; `note` is the lineage's latest decision comment, which the event
 * cannot carry because it is written after the pass.
 */
export interface ValidationFindingRow {
  ref: string;
  severity: ValidationItem["severity"];
  status: "open" | "closed";
  closedReason: ValidationFindingClosedReason | null;
  decision: ValidationFindingDecision | null;
  decisionStatus: ValidationFindingDecisionStatus | null;
  note: FindingNote | null;
}

export interface ValidationRowValidator {
  taskId: string;
  wireName: string;
  roleId: string;
  instanceIndex: number;
}

export interface ValidationRow {
  id: string;
  planId: string | null;
  attemptId: string | null;
  kind: "plan" | "result";
  purpose: ValidationPurpose | null;
  status: ValidationStatus;
  roundStatus: ValidationRoundStatus | null;
  /**
   * A project member ended this pass's round (cancel, or automatic validation
   * turned off). A round that cancelled itself because no pass completed is
   * not one: its passes failed.
   */
  roundCancelledByMember: boolean;
  openFindingCount: number;
  highestOpenSeverity: ValidationItem["severity"] | null;
  findings: ValidationFindingRow[];
  /** The owner may comment on or reject this pass's open findings: the task is not closed. */
  canActOnFindings: boolean;
  attempt: number;
  automatic: boolean;
  validatorAgentId: number | null;
  /** The validator agent's identity. A goal-requested reviewer belongs to the
   *  GOAL (`taskId` differs from this task), so the child's own agent list
   *  cannot name the rows it writes into the child's transcript. */
  validator: ValidationRowValidator | null;
  commitSha: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

const SEVERITY_RANK: Record<ValidationItem["severity"], number> = {
  BLOCKER: 3,
  MAJOR: 2,
  MINOR: 1,
};

/** The highest severity among the given findings, or null for none. */
export function highestSeverity(
  findings: readonly { severity: ValidationItem["severity"] }[],
): ValidationItem["severity"] | null {
  return findings.reduce<ValidationItem["severity"] | null>(
    (highest, finding) =>
      highest === null || SEVERITY_RANK[finding.severity] > SEVERITY_RANK[highest]
        ? finding.severity
        : highest,
    null,
  );
}

/** An owner may comment on or reject open findings of any task that is not closed. */
export async function taskAcceptsFindingOwnerActions(
  db: AppDb | Tx,
  taskId: string,
): Promise<boolean> {
  const [state] = await db
    .select({ phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  return state !== undefined && state.phase !== "closed";
}

/** All validation passes for a task (newest first). Excludes the `result`
 *  markdown body — that is fetched lazily via `task.getValidationTarget`. */
export async function resolveValidations(db: AppDb | Tx, taskId: string): Promise<ValidationRow[]> {
  const rows = await db
    .select({
      id: validations.id,
      number: validations.number,
      projectSlug: projects.slug,
      planId: validations.planId,
      attemptId: validations.attemptId,
      kind: validations.kind,
      purpose: validations.purpose,
      status: validations.status,
      roundStatus: validationRounds.status,
      roundSettlementReason: validationRounds.settlementReason,
      attempt: validations.attempt,
      automatic: validations.automatic,
      validatorAgentId: validations.validatorAgentId,
      validator: {
        taskId: agents.taskId,
        wireName: agents.wireName,
        roleId: agents.roleId,
        instanceIndex: agents.instanceIndex,
      },
      commitSha: validations.commitSha,
      createdAt: validations.createdAt,
      completedAt: validations.completedAt,
    })
    .from(validations)
    .innerJoin(projects, eq(projects.id, validations.projectId))
    .leftJoin(validationRounds, eq(validationRounds.id, validations.roundId))
    .leftJoin(agents, eq(agents.id, validations.validatorAgentId))
    .where(eq(validations.taskId, taskId))
    .orderBy(desc(validations.createdAt));
  const views = await findingViews(db, { validationIds: rows.map((row) => row.id) });
  const canActOnFindings = await taskAcceptsFindingOwnerActions(db, taskId);
  return rows.map((row) => {
    const findings = views
      .filter((finding) => finding.validationId === row.id)
      .map<ValidationFindingRow>((finding) => ({
        ref: finding.ref,
        severity: finding.severity,
        status: finding.status,
        closedReason: finding.closedReason,
        decision: finding.decision,
        decisionStatus: finding.decisionStatus,
        note: finding.note,
      }));
    const open = findings.filter((finding) => finding.status === "open");
    const { roundSettlementReason, ...rest } = row;
    return {
      ...rest,
      roundCancelledByMember:
        row.roundStatus === "cancelled" &&
        roundSettlementReason !== null &&
        isMemberValidationCancellation({ reason: roundSettlementReason }),
      openFindingCount: open.length,
      highestOpenSeverity: highestSeverity(open),
      findings,
      canActOnFindings,
    };
  });
}

/** The validator role that automatic passes and the Validate button use: the
 *  task's default validator (`validatorTopologyForWorkflow`). Reads the
 *  supplied `workflowId`, so it works before the task row exists and while a
 *  workflow switch is pending. Always null for a goal task: a goal has no
 *  control-plane validation path, the goalie requests reviews per child. */
export async function resolveTaskDefaultValidatorRoleId(
  db: AppDb | Tx,
  task: { id: string; workflowId: string | null; kind: TaskKind },
): Promise<string | null> {
  if (task.kind === "goal") return null;
  if (!task.workflowId) return null;
  const topology = await validatorTopologyForWorkflow(db, {
    taskId: task.id,
    workflowId: task.workflowId,
  });
  return topology.defaultRole?.id ?? null;
}

/** Does the task have a default validator to dispatch to? Drives button
 *  visibility and the validation-effort gate. */
export async function resolveHasValidator(
  db: AppDb | Tx,
  task: { id: string; workflowId: string | null; kind: TaskKind },
): Promise<boolean> {
  return (await resolveTaskDefaultValidatorRoleId(db, task)) !== null;
}

/** Validation-derived snapshot fields. `validationRows` may be passed in to
 *  avoid a duplicate query when the caller already loaded them. */
/**
 * What is still going to run on a target, by the rules `planPassesForTarget`
 * schedules with: a re-verification while `fix`-decided findings are open and
 * the repair chain is under its bound, otherwise a fresh pass while the effort
 * budget has any left. A projection for the reader — the dispatch gates the
 * callers add (a released plan gate, an undispatchable result) are not modelled.
 */
export interface ValidationOutlook {
  target: { kind: "plan"; planId: string } | { kind: "result"; attemptId: string | null };
  /** Open findings whose lineage root is decided `fix`: a re-verification is owed on resubmission. */
  reverifyDue: number;
  next: "reverify" | "fresh" | null;
  /** Budgeted fresh passes not yet spent. */
  freshRemaining: number;
  /** Passes still expected: one re-verification when that is next, plus the fresh remainder. */
  toGo: number;
  effort: ValidationEffort;
}

async function resolveValidationOutlook(
  db: AppDb | Tx,
  input: {
    taskId: string;
    kind: "plan" | "result";
    target: ValidationOutlook["target"];
    effort: ValidationEffort;
    offset: number | null;
  },
): Promise<ValidationOutlook> {
  // The same population `planPassesForTarget` re-verifies: this kind, on this
  // task or carried to it, open, root decided `fix`, `fixed`, `answer` or
  // `wont_fix`, and BLOCKER/MAJOR or answered by the owner. The severity bound
  // is load-bearing: an open MINOR advice finding schedules no pass, so
  // counting one here promises a pass that never comes.
  const rootFinding = aliasedTable(validationFindings, "outlook_root_finding");
  const rootValidation = aliasedTable(validations, "outlook_root_validation");
  const userLineage = (state: "protected" | "capped") =>
    userLineageSql(state, {
      severity: validationFindings.severity,
      rootId: rootFinding.id,
      rootDecision: rootFinding.decision,
      rootRequesterKind: rootValidation.requesterKind,
    });
  const [due] = await db
    .select({
      value: count(),
      answered: sql<number>`count(*) filter (where ${rootFinding.decision} = 'answer')`.mapWith(
        Number,
      ),
      protectedUser: sql<number>`count(*) filter (where ${userLineage("protected")})`.mapWith(
        Number,
      ),
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(tasks, eq(tasks.id, input.taskId))
    .innerJoin(rootFinding, eq(rootFinding.id, validationFindings.lineageRootFindingId))
    .innerJoin(rootValidation, eq(rootValidation.id, rootFinding.validationId))
    .where(
      and(
        or(
          eq(validations.taskId, input.taskId),
          eq(validationFindings.carriedToTaskId, input.taskId),
        ),
        eq(validations.kind, input.kind),
        eq(validationFindings.status, "open"),
        inArray(rootFinding.decision, ["fix", "fixed", "answer", "wont_fix"]),
        or(
          inArray(validationFindings.severity, ["BLOCKER", "MAJOR"]),
          eq(rootFinding.decision, "answer"),
        ),
        or(
          isNull(tasks.automaticReverificationCutoffValidationNumber),
          gt(validations.number, tasks.automaticReverificationCutoffValidationNumber),
        ),
        // A capped user lineage closes at the next submission instead.
        not(userLineage("capped")),
      ),
    );
  const reverifyDue = due?.value ?? 0;
  // An owner-answered lineage, and a user lineage under its cap, are
  // re-verified past the chain bound too.
  const answeredDue = (due?.answered ?? 0) + (due?.protectedUser ?? 0);
  const bound = validationEffortBudget(input.effort);
  const chain =
    reverifyDue > 0 && bound > 0 && answeredDue === 0
      ? await consecutiveReverifications(db, input.taskId, input.kind)
      : 0;
  const budget = await validationBudgetState(db, {
    taskId: input.taskId,
    kind: input.kind,
    effort: input.effort,
    offset: input.offset,
  });
  const next =
    reverifyDue > 0 && (bound === 0 || answeredDue > 0 || chain < bound)
      ? "reverify"
      : budget.remaining > 0
        ? "fresh"
        : null;
  return {
    target: input.target,
    reverifyDue,
    next,
    freshRemaining: budget.remaining,
    toGo: (next === "reverify" ? 1 : 0) + budget.remaining,
    effort: input.effort,
  };
}

export async function resolveValidationState(
  db: AppDb | Tx,
  trow: ClientTaskRow,
  validationRows?: ValidationRow[],
): Promise<{
  hasValidator: boolean;
  /** Role whose agent a manual Validate request targets; null without one. */
  defaultValidatorRoleId: string | null;
  goalPlanValidatorRoleId: string | null;
  validations: ValidationRow[];
  codeReviewing: boolean;
  codeReviewStale: boolean;
  planValidationUnavailable: {
    planId: string;
    validationId: string | null;
    reason: string;
    eventId: string;
    createdAt: Date;
  } | null;
  /** Highest allocated per-kind attempt, across every status. */
  planAttempts: number;
  codeAttempts: number;
  validationOutlook: { plan: ValidationOutlook | null; result: ValidationOutlook | null };
}> {
  // Sequential, not Promise.all: `db` is a transaction handle on the snapshot
  // path, and a transaction is one connection, which node-postgres serializes
  // anyway (and pg@9 refuses).
  const defaultValidatorRoleId = await resolveTaskDefaultValidatorRoleId(db, trow);
  const goalPlanValidatorRoleId =
    trow.kind === "goal" && trow.workflowId
      ? ((await validatorTopologyForWorkflow(db, { taskId: trow.id, workflowId: trow.workflowId }))
          .defaultRole?.id ?? null)
      : null;
  const hasValidator = defaultValidatorRoleId !== null;
  const vals = validationRows ?? (await resolveValidations(db, trow.id));
  // A queued pass is admitted and live, so it reviews as much as a running one.
  const codeReviewing = vals.some(
    (v) => v.kind === "result" && (v.status === "queued" || v.status === "running"),
  );
  const planAttempts = vals.reduce(
    (highest, v) => (v.kind === "plan" ? Math.max(highest, v.attempt) : highest),
    0,
  );
  const codeAttempts = vals.reduce(
    (highest, v) => (v.kind === "result" ? Math.max(highest, v.attempt) : highest),
    0,
  );
  let latestCompletedCode: Date | null = null;
  for (const v of vals) {
    if (v.kind === "result" && v.status === "completed" && v.completedAt) {
      if (!latestCompletedCode || v.completedAt > latestCompletedCode) {
        latestCompletedCode = v.completedAt;
      }
    }
  }
  let codeReviewStale = false;
  if (latestCompletedCode) {
    const commitRows = await db
      .select({ createdAt: artifacts.createdAt })
      .from(artifacts)
      .where(
        and(eq(artifacts.taskId, trow.id), inArray(artifacts.type, ["commit", "branch-pushed"])),
      )
      .orderBy(desc(artifacts.createdAt))
      .limit(1);
    const latestCommit = commitRows[0]?.createdAt ?? null;
    codeReviewStale = latestCommit != null && latestCommit > latestCompletedCode;
  }
  let planValidationUnavailable: {
    planId: string;
    validationId: string | null;
    reason: string;
    eventId: string;
    createdAt: Date;
  } | null = null;
  const [lifecycleState] = await db
    .select({
      cycle: taskStates.cycle,
      phase: taskStates.phase,
      lastLifecycleEventId: taskStates.lastLifecycleEventId,
    })
    .from(taskStates)
    .where(eq(taskStates.taskId, trow.id))
    .limit(1);
  const [currentPlan] =
    lifecycleState?.phase === "plan"
      ? await db
          .select({ id: plans.id, approvalStatus: plans.approvalStatus })
          .from(plans)
          .where(and(eq(plans.taskId, trow.id), eq(plans.cycle, lifecycleState.cycle)))
          .orderBy(desc(plans.createdAt), desc(plans.id))
          .limit(1)
      : [];
  // Only a task that HAS a validator agent can lose a Plan validation. When
  // validator selection resolves none, the `ValidationUnavailable` it records is
  // the plan gate releasing the held Plan to its user (`planGate: authoring →
  // awaiting_user`) — a normal transition, not a failure. Projecting it would
  // put an error banner and a Retry that can never dispatch on a task that was
  // never going to be validated. The two events that DO mean a failure — a
  // crashed (`errored`) validator refusing a request, and an in-flight pass lost
  // with its agent — both name an existing validator agent, so this keeps them.
  // A member ending the round (cancel, or automatic validation turned off) is
  // no loss either: nothing failed, so it clears rather than projects.
  const validatorAgentRows = hasValidator
    ? await db
        .select({ id: agents.id })
        .from(agents)
        .innerJoin(roles, eq(roles.id, agents.roleId))
        .where(and(eq(agents.taskId, trow.id), eq(roles.isValidator, true)))
        .limit(1)
    : [];
  if (
    validatorAgentRows.length > 0 &&
    lifecycleState?.phase === "plan" &&
    currentPlan !== undefined
  ) {
    const lifecycleRows = await db
      .select()
      .from(events)
      .where(and(eq(events.lifecycleSubjectKind, "task"), eq(events.lifecycleTaskId, trow.id)))
      .orderBy(asc(events.id));
    const replay = replayTaskLifecycleChain(
      lifecycleRows,
      trow.id,
      lifecycleState.lastLifecycleEventId,
    );
    for (const event of replay.orderedEvents) {
      const parsed = taskLifecycleEventPayloadSchema.safeParse(event.payload);
      if (!parsed.success) continue;
      const payload = parsed.data;
      if (
        payload.type === "ValidationUnavailable" &&
        payload.owner.kind === "plan" &&
        payload.owner.planId === currentPlan.id
      ) {
        planValidationUnavailable = isMemberValidationCancellation(payload)
          ? null
          : {
              planId: payload.owner.planId,
              validationId: payload.roundId,
              reason: payload.reason,
              eventId: event.id,
              createdAt: event.createdAt,
            };
        continue;
      }
      if (
        (payload.type === "PlanValidationStarted" ||
          payload.type === "PlanValidationCompleted" ||
          payload.type === "PlanValidationErrored" ||
          payload.type === "PlanValidationCancelled" ||
          payload.type === "PlanApproved" ||
          payload.type === "PlanRejected") &&
        payload.planId === currentPlan.id
      ) {
        planValidationUnavailable = null;
      }
    }
  }
  // Outlook per kind. Plan: the current revision while the task is still in
  // its plan phase (an approved plan has nothing more to run). Result: the open
  // Result's current attempt, else the newest reviewed attempt so a settled
  // task keeps its row. Nothing can run without a validator or on a goal.
  let validationOutlook: { plan: ValidationOutlook | null; result: ValidationOutlook | null } = {
    plan: null,
    result: null,
  };
  if (hasValidator && trow.kind !== "goal") {
    const [offsets] = await db
      .select({
        plan: tasks.planValidationPassOffset,
        result: tasks.resultValidationPassOffset,
      })
      .from(tasks)
      .where(eq(tasks.id, trow.id))
      .limit(1);
    const [openResult] = await db
      .select({ currentAttemptId: taskResults.currentAttemptId })
      .from(taskResults)
      .where(and(eq(taskResults.taskId, trow.id), eq(taskResults.state, "open")))
      .limit(1);
    // Only an open Result has passes ahead of it. Falling back to the newest
    // pass's attempt kept advertising work on a Result the user already
    // accepted.
    const resultTarget: ValidationOutlook["target"] | null = openResult
      ? { kind: "result", attemptId: openResult.currentAttemptId }
      : null;
    validationOutlook = {
      // A decided Plan is nobody's next pass either.
      plan:
        currentPlan?.approvalStatus === "pending"
          ? await resolveValidationOutlook(db, {
              taskId: trow.id,
              kind: "plan",
              target: { kind: "plan", planId: currentPlan.id },
              effort: trow.validationEffort,
              offset: offsets?.plan ?? null,
            })
          : null,
      result: resultTarget
        ? await resolveValidationOutlook(db, {
            taskId: trow.id,
            kind: "result",
            target: resultTarget,
            effort: trow.validationEffort,
            offset: offsets?.result ?? null,
          })
        : null,
    };
  }
  return {
    hasValidator,
    defaultValidatorRoleId,
    goalPlanValidatorRoleId,
    validations: vals,
    codeReviewing,
    codeReviewStale,
    planValidationUnavailable,
    planAttempts,
    codeAttempts,
    validationOutlook,
  };
}

// --- todos -----------------------------------------------------------------

export interface TodoRow {
  seq: number;
  kind: TodoKind;
  content: string;
  completed: boolean;
  completedAt: Date | null;
  resolution: string | null;
  parentSeq: number | null;
  createdByAgentId: number | null;
  targetAgentId: number | null;
  targetType: TodoTargetType;
  targetUser: string | null;
  createdAt: Date;
  questions: UserQuestionItemsJson | null;
}

export async function resolveTodos(db: AppDb | Tx, taskId: string): Promise<TodoRow[]> {
  const parentAlias = aliasedTable(todos, "parent_t");
  const rows = await db
    .select({
      taskId: todos.taskId,
      childAdmissionId: todos.childAdmissionId,
      seq: todos.seq,
      kind: todos.kind,
      content: todos.content,
      completed: todos.completed,
      completedAt: todos.completedAt,
      resolution: todos.resolution,
      parentSeq: sql<number | null>`${parentAlias}.seq`,
      createdByAgentId: todos.createdByAgentId,
      targetAgentId: todos.targetAgentId,
      targetType: todos.targetType,
      targetUser: todos.targetUser,
      createdAt: todos.createdAt,
      questions: todos.questions,
    })
    .from(todos)
    .leftJoin(parentAlias, eq(parentAlias.id, todos.parentTodoId))
    .where(eq(todos.taskId, taskId))
    .orderBy(asc(todos.seq));
  // `taskId` decides the child project's exemption from redaction.
  return projectLinkedChildTodos(db, rows);
}

// --- pending user question -------------------------------------------------

export async function resolvePendingUserQuestion(db: AppDb | Tx, taskId: string) {
  const rows = await db
    .select({
      id: todos.id,
      seq: todos.seq,
      content: todos.content,
      choices: todos.choices,
      questions: todos.questions,
      targetUser: todos.targetUser,
      documentAccess: todos.documentAccess,
      channelAttachment: todos.channelAttachment,
    })
    .from(todos)
    .where(
      and(
        eq(todos.taskId, taskId),
        eq(todos.kind, "question"),
        eq(todos.targetType, "user"),
        eq(todos.completed, false),
      ),
    )
    .orderBy(desc(todos.createdAt))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const questions = (row.questions as { content: string; choices?: string[] }[] | null) ?? [
    { content: row.content, choices: (row.choices as string[] | null) ?? undefined },
  ];
  return {
    id: row.id,
    seq: row.seq,
    content: row.content,
    questions,
    targetUser: row.targetUser,
    documentAccess: row.documentAccess,
    channelAttachment: row.channelAttachment,
  };
}

// --- roles / workflows -----------------------------------------------------

export async function resolveRoles(db: AppDb, projectId: string) {
  return db
    .select({
      id: roles.id,
      name: roles.name,
      avatarVariant: roles.avatarVariant,
      avatarImage: roles.avatarImage,
      isValidator: roles.isValidator,
    })
    .from(roles)
    .where(eq(roles.projectId, projectId));
}

/** Also resolves each workflow's coordinator role name and worker role names
 *  (batched via `inArray`, not per-row) — feeds the coordinator-facing
 *  `list_workflows` MCP tool, which needs role names to let a coordinator
 *  pick a fitting workflow for `create_task`/`create_child`. */
export async function resolveWorkflowList(
  db: AppDb,
  projectId: string,
  forGoal: boolean | undefined,
  includeDeleted = false,
) {
  const rows = await db
    .select({
      id: workflows.id,
      name: workflows.name,
      description: workflows.description,
      isGoalWorkflow: workflows.isGoalWorkflow,
      isCollabWorkflow: workflows.isCollabWorkflow,
      delegationStyle: workflows.delegationStyle,
      coordinatorRoleId: workflows.coordinatorRoleId,
      defaultValidatorRoleId: workflows.defaultValidatorRoleId,
      deletedAt: workflows.deletedAt,
    })
    .from(workflows)
    .where(
      and(
        eq(workflows.projectId, projectId),
        eq(workflows.isManagerWorkflow, false),
        includeDeleted ? undefined : isNull(workflows.deletedAt),
        forGoal === undefined ? undefined : eq(workflows.isGoalWorkflow, forGoal),
      ),
    )
    .orderBy(asc(workflows.position), asc(workflows.createdAt));
  if (rows.length === 0) return [];

  const workflowIds = rows.map((r) => r.id);
  const coordinatorRoleIds = rows.map((r) => r.coordinatorRoleId);

  const coordRoleRows = await db
    .select({ id: roles.id, name: roles.name })
    .from(roles)
    .where(inArray(roles.id, coordinatorRoleIds));
  const coordinatorNameById = new Map(coordRoleRows.map((r) => [r.id, r.name]));

  const workerRoleRows = await db
    .select({
      workflowId: workflowRoles.workflowId,
      name: roles.name,
      roleId: roles.id,
      isValidator: roles.isValidator,
    })
    .from(workflowRoles)
    .innerJoin(roles, eq(roles.id, workflowRoles.roleId))
    .where(inArray(workflowRoles.workflowId, workflowIds));
  const workersByWorkflow = new Map<string, typeof workerRoleRows>();
  for (const worker of workerRoleRows) {
    const workers = workersByWorkflow.get(worker.workflowId);
    if (workers) workers.push(worker);
    else workersByWorkflow.set(worker.workflowId, [worker]);
  }

  return rows.map((workflow) => {
    const workers = workersByWorkflow.get(workflow.id) ?? [];
    const workerMemberships = workers.map((role) => ({
      name: role.name,
      isValidator: role.isValidator,
      isDefaultValidator: role.roleId === workflow.defaultValidatorRoleId,
    }));
    return {
      ...workflow,
      coordinatorRole: coordinatorNameById.get(workflow.coordinatorRoleId) ?? "",
      workerRoles: workerMemberships.map((role) => role.name),
      workerMemberships,
      defaultValidatorRole: workerMemberships.find((role) => role.isDefaultValidator)?.name ?? null,
    };
  });
}

/** Every active workflow in the project (BOTH kinds), each carrying its
 *  `isGoalWorkflow` flag + `description`. Feeds the task-setup snapshot's
 *  `workflowList` so the client can render a regular|goal type toggle and
 *  filter the picker itself, rather than the server pre-filtering by kind. The
 *  by-kind filtered {@link resolveWorkflowList} is kept for its other callers. */
export async function resolveAllWorkflows(db: AppDb, projectId: string) {
  return db
    .select({
      id: workflows.id,
      name: workflows.name,
      description: workflows.description,
      isGoalWorkflow: workflows.isGoalWorkflow,
      isCollabWorkflow: workflows.isCollabWorkflow,
    })
    .from(workflows)
    .where(
      and(
        eq(workflows.projectId, projectId),
        eq(workflows.isManagerWorkflow, false),
        isNull(workflows.deletedAt),
      ),
    )
    .orderBy(asc(workflows.position), asc(workflows.createdAt));
}

/**
 * Every ACTIVE child-eligible workflow with its full agent-config surface —
 * coordinator role + worker roles, each carrying its default `AgentConfig`.
 * Feeds the goal and collab Subtasks controls, which pin a per-role model for
 * each allowed child workflow. A goal reads standard workflows only; a collab
 * passes `includeGoal` to also list goal workflows when the project has a
 * repository. Loaded lazily, so the always-present task snapshot stays lean.
 */
export async function resolveChildWorkflowConfigs(
  db: AppDb,
  projectId: string,
  options: { includeGoal?: boolean } = {},
) {
  // A collab's children may also use goal workflows, but a goal child is Code,
  // so they are offered only where the project has a repository.
  const includeGoal =
    options.includeGoal &&
    (await projectRepositoryMetadata(db, [projectId], mountedMetadataMode)).get(projectId)
      ?.hasRepository;
  const wfs = await db
    .select({
      id: workflows.id,
      name: workflows.name,
      coordinatorRoleId: workflows.coordinatorRoleId,
      agentOverrides: workflows.agentOverrides,
      isGoalWorkflow: workflows.isGoalWorkflow,
    })
    .from(workflows)
    .where(
      and(
        eq(workflows.projectId, projectId),
        isNull(workflows.deletedAt),
        eq(workflows.isManagerWorkflow, false),
        ...(includeGoal ? [] : [eq(workflows.isGoalWorkflow, false)]),
        eq(workflows.isCollabWorkflow, false),
      ),
    )
    .orderBy(asc(workflows.position), asc(workflows.createdAt));
  if (wfs.length === 0) return [];

  const coordinatorRoleIds = [...new Set(wfs.map((w) => w.coordinatorRoleId))];
  // `avatarVariant` rides along: the goal setup view's child-workflow control
  // renders each role's face, seeded `${role.id}:${avatarVariant}`.
  const coordRoleRows = await db
    .select({
      id: roles.id,
      name: roles.name,
      avatarVariant: roles.avatarVariant,
      avatarImage: roles.avatarImage,
      agent: roles.agent,
    })
    .from(roles)
    .where(inArray(roles.id, coordinatorRoleIds));
  const coordRoleById = new Map(coordRoleRows.map((r) => [r.id, r]));

  // Worker roles per workflow (workflow_roles join, coordinator excluded, active
  // roles only), preserving each role's default agent config.
  const memberRows = await db
    .select({
      workflowId: workflowRoles.workflowId,
      roleId: roles.id,
      name: roles.name,
      avatarVariant: roles.avatarVariant,
      avatarImage: roles.avatarImage,
      agent: roles.agent,
    })
    .from(workflowRoles)
    .innerJoin(roles, eq(roles.id, workflowRoles.roleId))
    .where(
      and(
        inArray(
          workflowRoles.workflowId,
          wfs.map((w) => w.id),
        ),
        isNull(roles.deletedAt),
      ),
    );
  const workerRolesByWorkflow = new Map<
    string,
    {
      id: string;
      name: string;
      avatarVariant: number;
      avatarImage: string | null;
      agent: (typeof memberRows)[number]["agent"];
    }[]
  >();
  for (const m of memberRows) {
    const wf = wfs.find((w) => w.id === m.workflowId);
    if (!wf || m.roleId === wf.coordinatorRoleId) continue; // skip the coordinator role
    const arr = workerRolesByWorkflow.get(m.workflowId) ?? [];
    if (!arr.some((r) => r.id === m.roleId)) {
      arr.push({
        id: m.roleId,
        name: m.name,
        avatarVariant: m.avatarVariant,
        avatarImage: m.avatarImage,
        agent: m.agent,
      });
    }
    workerRolesByWorkflow.set(m.workflowId, arr);
  }

  // Only the collab control hides its effort picker on workflows without a
  // validator; goal setup always shows it.
  const validated = options.includeGoal
    ? await workflowsWithDefaultValidator(
        db,
        wfs.filter((w) => !w.isGoalWorkflow).map((w) => w.id),
      )
    : new Set<string>();
  return wfs.map((w) => {
    const coord = coordRoleById.get(w.coordinatorRoleId);
    return {
      id: w.id,
      name: w.name,
      isGoalWorkflow: w.isGoalWorkflow,
      hasValidator: validated.has(w.id),
      coordinatorRoleId: w.coordinatorRoleId,
      coordinatorAgent: w.agentOverrides?.[w.coordinatorRoleId] ?? coord?.agent ?? null,
      coordinatorName: coord?.name ?? null,
      coordinatorAvatarVariant: coord?.avatarVariant ?? 0,
      coordinatorAvatarImage: coord?.avatarImage ?? null,
      workerRoles: (workerRolesByWorkflow.get(w.id) ?? []).map((role) => ({
        ...role,
        agent: w.agentOverrides?.[role.id] ?? role.agent,
      })),
    };
  });
}

export async function resolveWorkflow(db: AppDb, workflowId: string | null) {
  if (!workflowId) return null;
  const rows = await db.select().from(workflows).where(eq(workflows.id, workflowId)).limit(1);
  const wf = rows[0];
  return wf
    ? { name: wf.name, deletedAt: wf.deletedAt, coordinatorRoleId: wf.coordinatorRoleId }
    : null;
}

// --- runtime ---------------------------------------------------------------

export async function resolveRuntime(db: AppDb, runtimeId: string | null, projectId: string) {
  if (!runtimeId) return null;
  if (!(await isRuntimeReachableByProject(db, runtimeId, projectId))) return null;
  const rows = await db
    .select({
      id: runtimes.id,
      name: runtimes.name,
      status: runtimes.status,
      ...runtimeToolchainsViewProjection,
      lastUsage: runtimes.lastUsage,
    })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId))
    .limit(1);
  const rt = rows[0];
  return rt
    ? {
        id: rt.id,
        name: rt.name,
        connected: rt.socketConnected,
        status: rt.status,
        ...runtimeToolchainsView(rt),
        lastUsage: rt.lastUsage,
      }
    : null;
}

// --- token usage / context length bundle -----------------------------------

/**
 * Latest `ContextLength` (main-session context-window occupancy and compaction
 * count) per agent on a task. Agents that never emitted one (e.g. never-spawned
 * worker rows) are simply absent.
 *
 * The two gauges come from DIFFERENT rows on purpose. An adapter emits a frame
 * for a compaction that lands between token updates, and it carries whatever
 * occupancy it has cached — zeros when it has none, which is what a restart
 * followed by a resume produces. Reading tokens off the newest row would let
 * that frame stand in for a perfectly good earlier sample and blank the context
 * readout. So the count comes from the newest row and the tokens from the
 * newest row that actually has a window. An agent whose frames are all
 * windowless still appears, carrying its count and no context.
 *
 * Both arms stop at the conversation boundary. A reset starts a session whose
 * adapter knows no window yet, and pairing its first frame with the PREVIOUS
 * conversation's occupancy would report a context percentage for a context that
 * no longer exists; the count of the discarded conversation is no more its own
 * than that. So both are floored at the newest `ConversationReset`, the same
 * floor the transcript uses (`task.ts::eventsBefore`), and an agent that has
 * not spoken since a reset is simply absent until it does.
 */
export async function loadLatestContextLengths(
  db: AppDb | Tx,
  taskId: string,
): Promise<{ agentId: number; tokensUsed: number; tokensMax: number; compactions: number }[]> {
  const result = await db.execute(
    sql`SELECT * FROM (${latestContextLengthsSql(taskId)}) current_contexts`,
  );
  return contextLengthsFromRows(result.rows as Record<string, number | string | null>[]);
}

export async function resolveUsageBundle(db: AppDb | Tx, taskId: string) {
  // Sequential: `task.agentSlice` passes its repeatable-read transaction here,
  // and a transaction is one connection (pg@9 refuses overlapping queries).
  // Query A: main + subagent token usage from the agents JSONB column.
  const tokenUsageAgentRows = await db
    .select({ agentId: agents.id, tokenUsage: agents.tokenUsage })
    .from(agents)
    .where(and(eq(agents.taskId, taskId), isNotNull(agents.tokenUsage)));
  // Query B: old per-message SUM, the fallback for agents without cumulative events.
  const oldSumRows = await db
    .select({
      agentId: events.agentId,
      inputTokens: sql`coalesce(sum((${events.payload}->'usage'->>'inputTokens')::bigint), 0)`
        .mapWith(Number)
        .as("input_tokens"),
      outputTokens: sql`coalesce(sum((${events.payload}->'usage'->>'outputTokens')::bigint), 0)`
        .mapWith(Number)
        .as("output_tokens"),
      cacheReadTokens:
        sql`coalesce(sum((${events.payload}->'usage'->>'cacheReadInputTokens')::bigint), 0)`
          .mapWith(Number)
          .as("cache_read_tokens"),
      cacheWriteTokens:
        sql`coalesce(sum((${events.payload}->'usage'->>'cacheCreationInputTokens')::bigint), 0)`
          .mapWith(Number)
          .as("cache_write_tokens"),
    })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        inArray(events.eventType, ["AgentMessage", "SubagentMessage"]),
        sql`${events.payload}->'usage'->>'inputTokens' is not null`,
      ),
    )
    .groupBy(events.agentId);
  // Query C: latest ContextLength per agent.
  const contextLength = await loadLatestContextLengths(db, taskId);

  const agentsWithMain = new Set<number>();
  const subagentUsage: {
    agentId: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    runs: number;
  }[] = [];
  const tokenUsageFromColumn: {
    agentId: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  }[] = [];
  for (const row of tokenUsageAgentRows) {
    if (row.tokenUsage?.main) {
      agentsWithMain.add(row.agentId);
      tokenUsageFromColumn.push({
        agentId: row.agentId,
        inputTokens: row.tokenUsage.main.inputTokens,
        outputTokens: row.tokenUsage.main.outputTokens,
        cacheReadTokens: row.tokenUsage.main.cacheReadInputTokens,
        cacheWriteTokens: row.tokenUsage.main.cacheCreationInputTokens,
      });
    }
    if (row.tokenUsage?.subagent) {
      subagentUsage.push({
        agentId: row.agentId,
        inputTokens: row.tokenUsage.subagent.inputTokens,
        outputTokens: row.tokenUsage.subagent.outputTokens,
        cacheReadTokens: row.tokenUsage.subagent.cacheReadInputTokens,
        cacheWriteTokens: row.tokenUsage.subagent.cacheCreationInputTokens,
        runs: row.tokenUsage.subagent.runs,
      });
    }
  }
  const tokenUsage = [
    ...tokenUsageFromColumn,
    ...oldSumRows.filter((r) => r.agentId != null && !agentsWithMain.has(r.agentId)),
  ];

  return { tokenUsage, subagentUsage, contextLength };
}

// --- PR statuses -----------------------------------------------------------

/**
 * Terminal pull request state per number, from the provider event receipts
 * the task matched (webhook deliveries and provider-status reads alike). The
 * newest receipt per number wins; ignored receipts carry no state.
 */
export async function resolvePrStatuses(db: AppDb, taskId: string) {
  const receiptRows = await db
    .select({
      eventKind: providerEventReceipts.eventKind,
      prNumber: providerEventReceipts.providerSubjectNumber,
    })
    .from(providerEventReceipts)
    .where(
      and(
        eq(providerEventReceipts.taskId, taskId),
        inArray(providerEventReceipts.eventKind, ["pull_request_merged", "pull_request_closed"]),
        ne(providerEventReceipts.resolution, "ignored"),
      ),
    )
    .orderBy(desc(providerEventReceipts.receivedAt), desc(providerEventReceipts.id));

  const prEventStatuses: Record<number, "merged" | "closed"> = {};
  for (const row of receiptRows) {
    if (row.prNumber == null) continue;
    if (row.prNumber in prEventStatuses) continue;
    prEventStatuses[row.prNumber] = row.eventKind === "pull_request_merged" ? "merged" : "closed";
  }
  return prEventStatuses;
}

// --- task card (left-nav list entry) ---------------------------------------

export type TaskCard = TaskEntity;

/** The single left-nav card for one task. Mirrors the per-row shape of
 *  `task.list` (see `taskCardSelect`). Returns null if the task is gone. */
export async function resolveTaskCard(db: AppDb, taskId: string): Promise<TaskCard | null> {
  const rows = await db
    .select(taskCardSelect)
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, taskId))
    .limit(1);
  const row = rows[0];
  return row === undefined ? null : materializeSelectedTaskEntity(row);
}

/** Child tasks of a goal (`tasks.goalTaskId = :goalTaskId`), as `taskCardSelect`
 *  rows so the goal page renders them with the same card shape/status logic the
 *  left-nav uses. Ordered by task number ascending. Status counts are derived
 *  client-side from this list — no extra aggregate query. Empty for non-goal
 *  tasks (they own no children). */
export async function resolveGoalChildren(
  db: AppDb | Tx,
  goalTaskId: string,
  viewerUserId?: string,
): Promise<TaskCard[]> {
  const [goal] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(and(eq(tasks.id, goalTaskId), eq(tasks.kind, "goal")))
    .limit(1);
  if (goal === undefined) return [];
  const rows = await db
    .select(taskCardSelect)
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(tasks.goalTaskId, goalTaskId),
        eq(tasks.projectId, goal.projectId),
        viewerUserId === undefined ? undefined : taskVisibleToUserSql(viewerUserId),
      ),
    )
    .orderBy(asc(tasks.number));
  return rows.map(materializeSelectedTaskEntity);
}

/** Identity of a linked project a listed child lives in, for its row link and tooltip. */
export interface ChildProject {
  id: string;
  slug: string;
}

export interface TaskChildren {
  taskEntities: TaskCard[];
  /** Projects of the listed children outside the parent's project. */
  childProjects: ChildProject[];
}

const NO_TASK_CHILDREN: TaskChildren = { taskEntities: [], childProjects: [] };

/**
 * The Children section of an orchestration parent, as seen by `viewerUserId`.
 *
 * A goal lists its same-project `goalTaskId` children (`resolveGoalChildren`).
 * A collab task lists the tasks it owns through `parent_task_id`: same-project
 * children, and linked-project children backed by their child admission. A
 * linked child requires a live admission. The viewer must be a member of an
 * accessible project account and able to see the child task; parent visibility
 * alone never discloses it. Other kinds own no children.
 */
export async function resolveTaskChildren(
  db: AppDb | Tx,
  parent: { id: string; projectId: string; kind: TaskKind },
  viewerUserId: string,
): Promise<TaskChildren> {
  if (parent.kind === "goal") {
    return {
      taskEntities: await resolveGoalChildren(db, parent.id, viewerUserId),
      childProjects: [],
    };
  }
  if (parent.kind !== "collab") return NO_TASK_CHILDREN;
  const rows = await db
    .select(taskCardSelect)
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .leftJoin(
      taskChildAdmissions,
      and(
        eq(taskChildAdmissions.parentTaskIdentity, parent.id),
        eq(taskChildAdmissions.childTaskIdentity, tasks.id),
        eq(taskChildAdmissions.sourceProjectIdentity, parent.projectId),
        eq(taskChildAdmissions.targetProjectIdentity, tasks.projectId),
        isNull(taskChildAdmissions.tombstoneState),
      ),
    )
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, viewerUserId)),
    )
    .where(
      and(
        eq(tasks.parentTaskId, parent.id),
        or(eq(tasks.projectId, parent.projectId), isNotNull(taskChildAdmissions.id)),
        projectAccessSql(tasks.projectId),
        taskVisibleToUserSql(viewerUserId),
      ),
    )
    .orderBy(asc(tasks.number));
  const linkedProjectIds = [
    ...new Set(rows.flatMap((row) => (row.projectId === parent.projectId ? [] : [row.projectId]))),
  ];
  const childProjects = linkedProjectIds.length
    ? await db
        .select({ id: projects.id, slug: projects.slug })
        .from(projects)
        .where(inArray(projects.id, linkedProjectIds))
        .orderBy(asc(projects.id))
    : [];
  return {
    taskEntities: rows.map(materializeSelectedTaskEntity),
    childProjects,
  };
}

/** The local tasks whose authorized collab tree is drawn in another project.
 * Closed descendants are included for Done; only active rows can own a subtree. */
export async function collabNestedElsewhereIds(
  tx: Tx,
  projectId: string,
  viewerUserId: string,
): Promise<string[]> {
  const incoming = await tx
    .select({
      parentTaskIdentity: taskChildAdmissions.parentTaskIdentity,
      sourceProjectIdentity: taskChildAdmissions.sourceProjectIdentity,
      childTaskIdentity: taskChildAdmissions.childTaskIdentity,
    })
    .from(taskChildAdmissions)
    .innerJoin(projects, eq(projects.id, projectId))
    .where(
      and(
        eq(taskChildAdmissions.accountId, projects.accountId),
        eq(taskChildAdmissions.targetProjectIdentity, projectId),
        isNull(taskChildAdmissions.tombstoneState),
      ),
    );
  if (incoming.length === 0) return [];
  const parents = await tx
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      errorArchived: sql<boolean>`${tasks.errorArchivedAt} IS NOT NULL`,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        inArray(tasks.id, [...new Set(incoming.map((a) => a.parentTaskIdentity))]),
        ne(tasks.projectId, projectId),
        eq(tasks.kind, "collab"),
        projectAccessSql(tasks.projectId),
        taskVisibleToUserSql(viewerUserId),
      ),
    );
  if (parents.length === 0) return [];
  const parentById = new Map(parents.map((parent) => [parent.id, parent]));
  const local = await tx
    .select({
      id: tasks.id,
      kind: tasks.kind,
      parentTaskId: tasks.parentTaskId,
      goalTaskId: tasks.goalTaskId,
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      errorArchived: sql<boolean>`${tasks.errorArchivedAt} IS NOT NULL`,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(and(eq(tasks.projectId, projectId), taskVisibleToUserSql(viewerUserId)));
  type InverseChild = (typeof local)[number];
  const byId = new Map(local.map((task) => [task.id, task]));
  const byGoal = new Map<string, InverseChild[]>();
  const byParent = new Map<string, InverseChild[]>();
  for (const task of local) {
    for (const [map, id] of [
      [byGoal, task.goalTaskId],
      [byParent, task.parentTaskId],
    ] as const) {
      if (id === null) continue;
      const children = map.get(id) ?? [];
      children.push(task);
      map.set(id, children);
    }
  }
  const nested = new Set<string>();
  const pending = incoming.flatMap((admission) => {
    const parent = parentById.get(admission.parentTaskIdentity);
    const child = byId.get(admission.childTaskIdentity);
    return parent?.projectId === admission.sourceProjectIdentity &&
      isSidebarActiveTask(parent) &&
      child?.parentTaskId === parent.id
      ? [child]
      : [];
  });
  for (const child of pending) {
    if (nested.has(child.id)) continue;
    nested.add(child.id);
    if (!isSidebarActiveTask(child)) continue;
    if (child.kind === "goal") pending.push(...(byGoal.get(child.id) ?? []));
    if (child.kind === "collab") pending.push(...(byParent.get(child.id) ?? []));
  }
  return [...nested].sort();
}

/** Running time of every agent on a goal's CHILD tasks, folded to one row.
 *
 *  A goal's own agents are just the goalie and whatever it spawns to steer;
 *  the work itself happens on the children, so a task-level execution figure
 *  that stops at `agents.taskId = goal` reports a small fraction of the real
 *  total. `resolveAgents` stays child-free (the Agents list shows only the
 *  goal's own agents) — this is the aggregate the execution readout adds on.
 *
 *  Shaped for the same live math the per-agent rows use: `runningMs` is the
 *  settled total and `openSince` carries one timestamp per child agent still
 *  in `working`, so the client adds `now - since` itself and the number ticks
 *  without a refetch. Both are empty/zero for a non-goal task. */
export async function resolveGoalChildExecution(
  db: AppDb | Tx,
  goalTaskId: string,
): Promise<{ runningMs: number; openSince: Date[] }> {
  const rows = await db
    .select({ runningMs: agents.runningMs, runningSince: agents.runningSince })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(eq(tasks.goalTaskId, goalTaskId));
  let runningMs = 0;
  const openSince: Date[] = [];
  for (const row of rows) {
    runningMs += row.runningMs;
    if (row.runningSince) openSince.push(row.runningSince);
  }
  return { runningMs, openSince };
}

const NO_GOAL_CHILD_EXECUTION: { runningMs: number; openSince: Date[] } = {
  runningMs: 0,
  openSince: [],
};
/** Shared select map so `task.list` and `resolveTaskCard` return identical rows. */
export const taskCardSelect = compositeTaskEntitySelect;

/** Full client task row plus the canonical card projection. Used by detail
 * surfaces that need task content and the same live attention flags as the
 * sidebar, without reimplementing the composite projection. */
export const taskDetailSelect = {
  ...taskClientColumns,
  ...taskCardSelect,
  ...storedTaskPresentationSelect,
} as const;

// ---------------------------------------------------------------------------
// Composite resolvers
// ---------------------------------------------------------------------------

/** The sidebar kitchen-sink. `project`/`task` are passed in by callers that
 *  already loaded them (tRPC procedure does the member check; push path uses
 *  `loadProjectById`/`loadTaskById`). */
/** Resolve the origin Slack channel label under its installation-scoped core binding. */
async function resolveSlackChannelName(db: AppDb, trow: ClientTaskRow): Promise<string | null> {
  try {
    const ctx = await loadSlackTaskContext(db, trow.id);
    if (!ctx) return null;
    return await readEntityName(db, {
      accountIntegrationId: ctx.context.integration.id,
      kind: "channel",
      externalId: ctx.channel,
    });
  } catch (error) {
    // A label is never worth failing a task snapshot for.
    console.warn(
      `[task-views] could not resolve a Slack channel name (${
        error instanceof Error ? error.name : "unknown error"
      })`,
    );
    return null;
  }
}

export async function resolveSidebarContext(
  db: AppDb | Tx,
  project: ProjectRow,
  trow: ClientTaskRow,
  viewerUserId?: string,
) {
  const readDb = db as AppDb;
  const agentRows = await resolveAgents(readDb, trow.id);
  const artifactRows = await resolveArtifacts(db, trow.id, viewerUserId);
  const planRows = await resolvePlanSummaries(db, trow.id);
  const workflowRow = await resolveWorkflow(readDb, trow.workflowId);
  const [pin] = await db
    .select(taskPinColumns)
    .from(tasks)
    .where(and(eq(tasks.id, trow.id), eq(tasks.projectId, project.id)));
  const repo = pin && (await taskLinkMetadata(db, pin));
  const roleRows = await resolveRoles(readDb, project.id);
  const workflowListRows = await resolveAllWorkflows(readDb, project.id);
  const usage = await resolveUsageBundle(readDb, trow.id);
  const prEventStatuses = await resolvePrStatuses(readDb, trow.id);
  const runtimeRow = await resolveRuntime(readDb, trow.runtimeId, trow.projectId);
  const goalChildren = trow.kind === "goal" ? await resolveGoalChildren(readDb, trow.id) : [];
  const goalChildExecution =
    trow.kind === "goal"
      ? await resolveGoalChildExecution(readDb, trow.id)
      : NO_GOAL_CHILD_EXECUTION;
  const slackChannelName = await resolveSlackChannelName(readDb, trow);

  return {
    task: taskMetaFromRow(trow),
    workflow: workflowRow,
    workflowList: workflowListRows,
    runtime: runtimeRow,
    agents: agentRows,
    artifacts: artifactRows,
    plans: planRows,
    roles: roleRows,
    goalChildren,
    goalChildExecution,
    tokenUsage: usage.tokenUsage,
    subagentUsage: usage.subagentUsage,
    contextLength: usage.contextLength,
    project: { gitProvider: repo?.gitProvider ?? null, repoUrl: repo?.repoUrl ?? null },
    prEventStatuses,
    // Read at render time so a `channel_rename` reaches rows already written.
    slackChannelName,
  };
}

/**
 * The id of the most recent event the task chat will receive over `/ws/ui`,
 * i.e. the catch-up target the browser streams toward. Uses the same
 * `eventsVisibleAfterId` session floor `/ws/ui` applies (see
 * `wireUiSocket` in `server/ui/connection.ts`).
 *
 * Every filter the sender applies has to be applied here too, or this names a
 * target that never arrives and the chat sits on "Syncing"
 * forever:
 *  - lifecycle rows are journaled but never put on the wire
 *    (`uiEventWireFromRowOrNull`), so they are excluded by type. Two of those
 *    type names — `WorktreeChanged`, `CommitDetected` — also cover a legacy
 *    non-lifecycle payload shape that IS still delivered; excluding those as
 *    well only settles catch-up on a slightly older delivered id, which is the
 *    safe direction.
 *  - journal-only task and document facts are never put on the wire either, and
 *    are excluded by `excludeInternalTaskEventsWhere`, the same predicate
 *    the replay queries use.
 *  - `AgentResponseDelta` rows superseded by a finalized `AgentMessage` need no
 *    handling: the finalizing message is written *after* (higher id than) the
 *    deltas it supersedes, so it is what this finds anyway.
 *
 * Returns null for a task with no visible events (immediately "caught up").
 */
async function resolveLatestEventId(
  db: AppDb | Tx,
  trow: Pick<ClientTaskRow, "id" | "eventsVisibleAfterId">,
  verbosity: ChatVerbosity,
): Promise<string | null> {
  const floor = trow.eventsVisibleAfterId;
  const visible = verbosityWhere(verbosity);
  const where = and(
    eq(events.taskId, trow.id),
    ...(floor ? [gt(events.id, floor)] : []),
    ...(visible ? [visible] : []),
    notInArray(events.eventType, [...LIFECYCLE_EVENT_TYPES]),
    excludeInternalTaskEventsWhere(),
  );
  // `ORDER BY id DESC LIMIT 1` rather than `max(id)`: with the verbosity
  // predicate attached, the planner walks the (task_id, id) index backwards and
  // stops at the first surviving row, instead of aggregating over every row in
  // the task to find one the client is allowed to see.
  const rows = await db
    .select({ id: events.id })
    .from(events)
    .where(where)
    .orderBy(desc(events.id))
    .limit(1);
  return rows[0]?.id ?? null;
}

/**
 * `viewerUserId` exists solely so `latestEventId` can be resolved under the
 * VIEWER's verbosity — it is the target the chat's catch-up check waits on, and
 * an unfiltered max never arrives for a concise client whose newest event is
 * one the server is filtering out ("Syncing" forever).
 *
 * Resolved from the session here rather than taken as a `task.snapshot` INPUT.
 * That input is the query key, and `use-apply-task-views.ts` — the only
 * consumer of live `TaskViews` slice pushes — does `cancel`/`getData`/`setData`
 * on `{projectId, taskId}` exactly. Adding a third field would leave that cache
 * entry orphaned and every sidebar slice permanently stale, and would give a
 * dozen unrelated readers a second full snapshot query per task.
 */
export async function resolveTaskSnapshot(
  db: AppDb,
  project: ProjectRow,
  trow: Pick<ClientTaskRow, "id" | "projectId">,
  viewerUserId: string,
) {
  return db.transaction(
    async (tx) => {
      const verbosity = await resolveChatVerbosity(tx, viewerUserId);
      return resolveTaskSnapshotInTransaction(tx, project, trow, verbosity);
    },
    { isolationLevel: "repeatable read" },
  );
}

async function resolveTaskSnapshotInTransaction(
  db: Tx,
  project: ProjectRow,
  trow: Pick<ClientTaskRow, "id" | "projectId">,
  verbosity: ChatVerbosity | null,
) {
  const readDb = db as AppDb & Tx;
  const [row] = await db
    .select({
      ...taskSnapshotStaticColumns,
      eventsVisibleAfterId: tasks.eventsVisibleAfterId,
      entity: compositeTaskEntitySelect,
    })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(and(eq(tasks.id, trow.id), eq(tasks.projectId, project.id)))
    .limit(1);
  if (row === undefined) {
    throw new Error(`task ${trow.id} disappeared during snapshot projection`);
  }
  const entity = materializeSelectedTaskEntity(row.entity);
  if (entity.version === null) {
    throw new Error(`task ${trow.id} has no committed view version`);
  }
  const latestEventId = verbosity
    ? await resolveLatestEventId(
        readDb,
        { id: entity.id, eventsVisibleAfterId: row.eventsVisibleAfterId },
        verbosity,
      )
    : null;
  return {
    task: {
      ...entity,
      origin: row.origin,
      integrationOriginChannelKey: row.integrationOriginChannelKey,
      createdAt: row.createdAt,
    },
    taskState: taskPresentationStateFromEntity(entity),
    latestEventId,
    viewVersion: entity.version,
  };
}

// ---------------------------------------------------------------------------
// Compatibility names for entity lazy-slice invalidation sources.
// ---------------------------------------------------------------------------

/** A legacy caller hint mapped to an entity dependency source at publication. */
export type TaskSlice =
  | "task"
  | "taskState"
  | "agents"
  | "artifacts"
  | "plans"
  | "todos"
  | "usage"
  | "runtime"
  | "prStatuses"
  | "validations"
  | "results"
  | "uncover"
  // Child membership affects the child and its orchestration parent.
  | "children";
