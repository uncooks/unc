import { armTaskQuiescence } from "@/server/scheduler/due-work-producers";
import { agentMayDream } from "../dream-eligibility";
import { publicAgentState } from "../idle-agent-rest";
import { isReviewedRestedWorker } from "../idle-agent-park";
import { DREAM_WAKE_ACTIVE_STATES } from "../dream-wake";
import { needsReviewDreamSql } from "@/server/engine/dream-eligibility";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  isErroredWithoutEnabledRetrySql,
  quotaAutoResumeForProjectSql,
} from "@/server/db/agent-retry";
import { alias, QueryBuilder, type AnyPgColumn } from "drizzle-orm/pg-core";
import {
  agents,
  artifacts,
  events,
  projects,
  resultAttempts,
  resultItems,
  roles,
  taskEffects,
  taskFollowupCycleOwners,
  taskStates,
  tasks,
  validationRounds,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { notReconcileRecordedArtifact } from "@/server/artifacts/reconcile-recorded";
import { latestCoordinatorCommitObservation } from "./coordinator-commit-evidence";

/** Builds subqueries for SQL embedded in other statements; it never executes. */
const qb = new QueryBuilder();

export interface WorkerIntegrationGap {
  count: number;
  oldestSha: string;
  /** Agents that authored the unintegrated commits — who the gap is actually about. */
  workerAgentIds: number[];
}

/**
 * When the task's current follow-up cycle began: the `created_at` of the
 * `TaskReopened` its cycle owner names, or NULL in the initial cycle.
 *
 * A reopen cuts the coordinator a fresh branch from the origin base, so no
 * earlier cycle's integration is visible on it. Worker commits from before the
 * reopen were settled when that cycle closed and are not this cycle's to
 * integrate.
 */
function currentCycleReopenedAt(taskId: string | SQL) {
  return sql<Date | null>`(${qb
    .select({ at: events.createdAt })
    .from(taskStates)
    .innerJoin(
      taskFollowupCycleOwners,
      and(
        eq(taskFollowupCycleOwners.taskId, taskStates.taskId),
        eq(taskFollowupCycleOwners.cycle, taskStates.cycle),
      ),
    )
    .innerJoin(
      events,
      and(
        eq(events.lifecycleTaskId, taskFollowupCycleOwners.taskId),
        eq(events.id, taskFollowupCycleOwners.reopenedEventId),
      ),
    )
    .where(eq(taskStates.taskId, taskId))})`;
}

function inCurrentCycle(taskId: string | SQL) {
  const reopenedAt = currentCycleReopenedAt(taskId);
  return sql`(${reopenedAt} IS NULL OR ${artifacts.createdAt} > ${reopenedAt})`;
}

export async function loadWorkerIntegrationGap(
  db: AppDb | Tx,
  taskId: string,
  coordinatorAgentId: number,
): Promise<WorkerIntegrationGap | null> {
  // Sequential, not `Promise.all`: this also runs on a transaction handle,
  // which is pinned to one connection and queues rather than pipelines.
  const [coordinator] = await db
    .select({ branchName: agents.branchName })
    .from(agents)
    .where(eq(agents.id, coordinatorAgentId))
    .limit(1);
  // Only the assigned branch carries integrated work. A newer commit on a
  // detour branch moves nothing the Result freezes, so it cannot stand in for
  // integrating a worker's commit.
  const coordinatorCommits = await db
    .select({ createdAt: artifacts.createdAt })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, taskId),
        eq(artifacts.type, "commit"),
        eq(artifacts.agentId, coordinatorAgentId),
        coordinator?.branchName
          ? sql`${artifacts.refData}->>'branch' = ${coordinator.branchName}`
          : undefined,
        // A reconcile-recorded row's `createdAt` is when the reconcile wrote
        // it, which can be long after the coordinator's branch took the
        // commit. Counting it would call worker work integrated that landed
        // in between.
        notReconcileRecordedArtifact(),
      ),
    )
    .orderBy(desc(artifacts.createdAt))
    .limit(1);
  const workerCommits = await db
    .select({
      createdAt: artifacts.createdAt,
      refData: artifacts.refData,
      agentId: artifacts.agentId,
    })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, taskId),
        eq(artifacts.type, "commit"),
        ne(artifacts.agentId, coordinatorAgentId),
        // Carried work, mostly the coordinator's own or the base's, recorded
        // on the worker's branch by the reconcile. Not the worker's to
        // integrate.
        notReconcileRecordedArtifact(),
        inCurrentCycle(taskId),
      ),
    )
    .orderBy(desc(artifacts.createdAt));
  // A fast-forward onto a worker's head records no coordinator artifact (the
  // insert dedupes per task and sha), only the coordinator's `CommitDetected`
  // fact. One naming the assigned branch integrates what it carries; one on a
  // detour branch moved the assigned ref not at all.
  const observation = coordinator?.branchName
    ? await latestCoordinatorCommitObservation(db, {
        taskId,
        agentId: coordinatorAgentId,
        branch: coordinator.branchName,
      })
    : null;
  const artifactAt = coordinatorCommits[0]?.createdAt;
  const observedAt = observation?.createdAt;
  const latestCoordinatorCommitAt =
    artifactAt && observedAt
      ? artifactAt > observedAt
        ? artifactAt
        : observedAt
      : (artifactAt ?? observedAt);
  const unintegrated = latestCoordinatorCommitAt
    ? workerCommits.filter((commit) => commit.createdAt > latestCoordinatorCommitAt)
    : workerCommits;
  const oldest = unintegrated.at(-1);
  if (!oldest) return null;
  const sha = oldest.refData.sha;
  return {
    count: unintegrated.length,
    oldestSha: typeof sha === "string" ? sha : "",
    workerAgentIds: [
      ...new Set(
        unintegrated.flatMap((commit) => (commit.agentId === null ? [] : [commit.agentId])),
      ),
    ],
  };
}

export interface ResultAssessmentSafetyFacts {
  taskKind?: string;
  hasCommits: boolean;
  memoryEnabled: boolean;
  coordinator: {
    dreamingRequestedAt: Date | null;
    /** No completed review yet, or another agent's memory changes postdate the last one. */
    reviewDreamNeeded: boolean;
  } | null;
  pendingWorkerDream: boolean;
  /** Non-validator workers that still require explicit shutdown. A worker
   *  rested by idle TTL with proven process death and a spent review is not
   *  one of them. */
  liveUnstoppedWorkerCount: number;
  /** The idle subset with no shutdown request and no dream marker: the only
   *  workers a stop_agent reminder can be about. */
  idleUnstoppedWorkerCount: number;
}

export type ResultAssessmentSafetyBlocker =
  | "result_snapshot_stale"
  | "worker_work_unintegrated"
  | "worker_dream_pending"
  | "worker_not_stopped"
  | "coordinator_dream_pending";

/**
 * Work landed after the attempt froze. A `repository_snapshot` primary answers
 * no: its deliverable is the frozen branch ref, and the `CommitDetected`
 * handler records each commit artifact in the same transaction as
 * `invalidateCurrentRepositoryResult`, which invalidates the attempt when the
 * ref leaves the frozen sha. A commit that names the frozen sha, a detour
 * commit, or a worker's commit on its own branch leaves that attempt valid;
 * the worker case is the integration gap's to report.
 */
export async function hasCommitAfterResultSnapshot(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
): Promise<boolean> {
  const [lateCommit] = await lateCommitAfterResultSnapshot(db, input).limit(1);
  return lateCommit !== undefined;
}

/**
 * One statement: the PostgreSQL timestamps compare at microsecond precision,
 * which a JavaScript Date round trip truncates to milliseconds.
 */
function lateCommitAfterResultSnapshot(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
) {
  return db
    .select({ id: artifacts.id })
    .from(artifacts)
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.taskId, input.taskId),
        eq(resultAttempts.id, input.attemptId),
        gt(artifacts.createdAt, resultAttempts.submittedAt),
      ),
    )
    .where(
      and(
        eq(artifacts.taskId, input.taskId),
        eq(artifacts.type, "commit"),
        notReconcileRecordedArtifact(),
        notExists(
          db
            .select({ id: resultItems.id })
            .from(resultItems)
            .where(
              and(
                eq(resultItems.attemptId, input.attemptId),
                eq(resultItems.role, "primary"),
                eq(resultItems.registeredType, "repository_snapshot"),
              ),
            ),
        ),
      ),
    );
}

type ReviewDreamFacts = Pick<
  ResultAssessmentSafetyFacts,
  "hasCommits" | "memoryEnabled" | "coordinator" | "taskKind"
>;

async function loadReviewDreamFacts(
  db: AppDb | Tx,
  taskId: string,
  coordinatorAgentId: number,
): Promise<ReviewDreamFacts> {
  // Sequential: Result acceptance runs this inside its transaction, which is one connection.
  const commitRows = await db
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "commit")))
    .limit(1);
  const projectRows = await db
    .select({ memoryEnabled: projects.memoryEnabled, taskKind: tasks.kind })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .limit(1);
  const coordinatorRows = await db
    .select({
      dreamingRequestedAt: agents.dreamingRequestedAt,
      reviewDreamNeeded: sql<boolean>`(${needsReviewDreamSql()})`,
    })
    .from(agents)
    .where(and(eq(agents.id, coordinatorAgentId), eq(agents.taskId, taskId)))
    .limit(1);
  return {
    taskKind: projectRows[0]?.taskKind,
    hasCommits: commitRows.length > 0,
    memoryEnabled: projectRows[0]?.memoryEnabled ?? true,
    coordinator: coordinatorRows[0] ?? null,
  };
}

/** A task and its coordinator: literal ids, or SQL naming an enclosing query's columns. */
interface GateOwner {
  taskId: string | SQL;
  coordinatorAgentId: number | SQL;
  coordinatorBranch?: SQL;
}

/**
 * Whether any worker commit of the current cycle is unintegrated: the same
 * comparison as {@link loadWorkerIntegrationGap}, at its millisecond precision.
 */
function workerGapSql(owner: GateOwner): SQL<boolean> {
  const coordinatorBranch = alias(agents, "gate_coordinator_branch");
  const branch =
    owner.coordinatorBranch ??
    sql`(${qb
      .select({ branch: coordinatorBranch.branchName })
      .from(coordinatorBranch)
      .where(eq(coordinatorBranch.id, owner.coordinatorAgentId))})`;
  const latestArtifact = sql`(${qb
    .select({ at: sql`max(${artifacts.createdAt})` })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, owner.taskId),
        eq(artifacts.type, "commit"),
        eq(artifacts.agentId, owner.coordinatorAgentId),
        sql`(coalesce(${branch}, '') = '' OR ${artifacts.refData}->>'branch' = ${branch})`,
        notReconcileRecordedArtifact(),
      ),
    )})`;
  const latestObservation = sql`(${qb
    .select({
      at: sql`CASE WHEN coalesce(${events.payload}->>'sha', '') <> '' THEN ${events.createdAt} END`,
    })
    .from(events)
    .where(
      and(
        eq(events.taskId, owner.taskId),
        eq(events.agentId, owner.coordinatorAgentId),
        eq(events.eventType, "CommitDetected"),
        sql`coalesce(${branch}, '') <> ''`,
        sql`${events.payload}->>'branch' = ${branch}`,
        sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(1)})`;
  const latestCoordinatorCommitAt = sql`greatest(${latestArtifact}, ${latestObservation})`;
  const workerGap = qb
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, owner.taskId),
        eq(artifacts.type, "commit"),
        ne(artifacts.agentId, owner.coordinatorAgentId),
        notReconcileRecordedArtifact(),
        inCurrentCycle(owner.taskId),
        sql`(${latestCoordinatorCommitAt} IS NULL OR date_trunc('milliseconds', ${artifacts.createdAt}) > date_trunc('milliseconds', ${latestCoordinatorCommitAt}))`,
      ),
    );
  return sql<boolean>`exists (${workerGap})`;
}

/**
 * A worker state Result assessment still counts. A disconnected worker counts
 * only while it owes a review or a queued stop: its process may still be alive,
 * and accepting now would skip that review.
 */
function countedWorkerState(
  worker: Record<
    "state" | "stopReason" | "processUnconfirmedAt" | "dreamingRequestedAt" | "dreamingQueuedAt",
    AnyPgColumn
  >,
): SQL | undefined {
  return or(
    notInArray(worker.state, ["unknown", "errored"]),
    eq(worker.stopReason, "idle_ttl"),
    and(
      isNotNull(worker.processUnconfirmedAt),
      or(isNotNull(worker.dreamingRequestedAt), isNotNull(worker.dreamingQueuedAt)),
    ),
  );
}

/** The task's non-validator workers that Result assessment still counts. */
function assessedWorkerFilter(
  worker: ReturnType<typeof alias<typeof agents, string>>,
  owner: GateOwner,
): SQL | undefined {
  return and(
    eq(worker.taskId, owner.taskId),
    ne(worker.id, owner.coordinatorAgentId),
    eq(roles.isValidator, false),
    countedWorkerState(worker),
  );
}

/**
 * `worker_dream_pending`: a counted worker carries a queue or dream marker, or
 * an active dream wake belongs to an agent other than the coordinator and is
 * not a fork source's. A wake whose live process is errored with no automatic
 * retry keeps the agent's place for its recovery but is not waited for: only a
 * user can end that error.
 */
function workerDreamPendingSql(owner: GateOwner): SQL<boolean> {
  const worker = alias(agents, "gate_worker");
  const marked = qb
    .select({ id: worker.id })
    .from(worker)
    .innerJoin(roles, eq(roles.id, worker.roleId))
    .where(
      and(
        assessedWorkerFilter(worker, owner),
        or(isNotNull(worker.dreamingQueuedAt), isNotNull(worker.dreamingRequestedAt)),
      ),
    );
  // The payload names the agent only on dream wakes, so the cast is safe, and it
  // is a primary-key probe. OFFSET 0 keeps it out of the wake scan's join plan.
  const awaitingUser = sql`(SELECT 1 FROM ${agents} gate_wake_agent
    WHERE gate_wake_agent.id = (${taskEffects.payload}->'dreamWake'->>'agentId')::int
      AND gate_wake_agent.pid IS NOT NULL
      AND ${isErroredWithoutEnabledRetrySql(
        "gate_wake_agent",
        quotaAutoResumeForProjectSql(
          sql`(SELECT wt.project_id FROM ${tasks} wt WHERE wt.id = gate_wake_agent.task_id)`,
        ),
      )}
    OFFSET 0)`;
  const wake = qb
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, owner.taskId),
        eq(taskEffects.effectKind, "db_repair"),
        sql`${taskEffects.payload}->>'repairKey' LIKE 'dream_wake:%'`,
        inArray(taskEffects.state, [...DREAM_WAKE_ACTIVE_STATES]),
        sql`${taskEffects.target} IS DISTINCT FROM (${owner.coordinatorAgentId})::text`,
        sql`${taskEffects.payload}->'dreamWake'->>'mode' IS DISTINCT FROM 'fork_source'`,
        sql`NOT EXISTS ${awaitingUser}`,
      ),
    );
  return sql<boolean>`(exists (${marked}) OR exists (${wake}))`;
}

/**
 * The gate's single-row facts in one statement: snapshot staleness, the worker
 * integration gap, the review dream facts, and whether a worker review is
 * pending.
 */
async function loadResultAssessmentGateFacts(
  db: AppDb | Tx,
  input: { taskId: string; coordinatorAgentId: number; attemptId?: string },
): Promise<{
  snapshotStale: boolean;
  workerGap: boolean;
  dream: ReviewDreamFacts;
  workerDreamPending: boolean;
}> {
  const commits = db
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, input.taskId), eq(artifacts.type, "commit")));
  const [row] = await db
    .select({
      snapshotStale:
        input.attemptId === undefined
          ? sql<boolean>`false`
          : sql<boolean>`exists (${lateCommitAfterResultSnapshot(db, {
              taskId: input.taskId,
              attemptId: input.attemptId,
            })})`,
      workerGap: workerGapSql(input),
      hasCommits: sql<boolean>`exists (${commits})`,
      memoryEnabled: projects.memoryEnabled,
      coordinatorId: agents.id,
      dreamingRequestedAt: agents.dreamingRequestedAt,
      reviewDreamNeeded: sql<boolean>`(${needsReviewDreamSql()})`,
      workerDreamPending: workerDreamPendingSql(input),
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(agents, and(eq(agents.id, input.coordinatorAgentId), eq(agents.taskId, input.taskId)))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  return {
    snapshotStale: row?.snapshotStale ?? false,
    workerGap: row?.workerGap ?? false,
    dream: {
      hasCommits: row?.hasCommits ?? false,
      memoryEnabled: row?.memoryEnabled ?? true,
      coordinator:
        row?.coordinatorId != null
          ? {
              dreamingRequestedAt: row.dreamingRequestedAt,
              reviewDreamNeeded: row.reviewDreamNeeded,
            }
          : null,
    },
    workerDreamPending: row?.workerDreamPending ?? false,
  };
}

/**
 * Whether the coordinator row of the enclosing query (`agents`) must not be
 * reminded of its open todos because Result assessment waits on a memory
 * review that only the system can finish. Shared by the live incomplete-todos
 * reminder and its stranded-idle scan so both decide alike.
 *
 * 1. A worker review is pending (`worker_dream_pending`), or a counted worker
 *    is still shutting down after its review: StopAgent is sent and only its
 *    exit, or the heartbeat force-stop, ends that. Any phase.
 * 2. In the deliverable review of a task without conversation retention
 *    (quiescence starts the review only there), the coordinator's own review
 *    dream is claimable: `coordinator_dream_pending` is the assessment blocker
 *    and no Result validation round holds the dream. A stale snapshot is left out:
 *    quiescence invalidates that attempt and the task leaves `assess`.
 */
export function coordinatorReminderWaitsOnReviewSql(): SQL<boolean> {
  const owner: GateOwner = {
    taskId: sql`${agents.taskId}`,
    coordinatorAgentId: sql`${agents.id}`,
    coordinatorBranch: sql`${agents.branchName}`,
  };
  const stopping = alias(agents, "reminder_stopping_worker");
  const shuttingDown = qb
    .select({ id: stopping.id })
    .from(stopping)
    .innerJoin(roles, eq(roles.id, stopping.roleId))
    .where(
      and(
        eq(stopping.taskId, owner.taskId),
        ne(stopping.id, owner.coordinatorAgentId),
        eq(roles.isValidator, false),
        notInArray(stopping.state, ["unknown", "errored"]),
        isNotNull(stopping.shutdownRequestedAt),
      ),
    );
  const workerReview = sql`(${workerDreamPendingSql(owner)} OR exists (${shuttingDown}))`;
  // A worker Result assessment still counts, other than a rested one whose
  // review is spent. The rest's exit proof is not read here: its settlement
  // re-arms quiescence, which claims the review.
  const unstopped = alias(agents, "reminder_unstopped_worker");
  const unstoppedWorker = qb
    .select({ id: unstopped.id })
    .from(unstopped)
    .innerJoin(roles, eq(roles.id, unstopped.roleId))
    .where(
      and(
        assessedWorkerFilter(unstopped, owner),
        sql`NOT (${unstopped.state} = 'unknown' AND ${unstopped.pid} IS NULL
          AND ${unstopped.stopReason} = 'idle_ttl'
          AND ${unstopped.lastDreamCompletedAt} IS NOT NULL
          AND ${unstopped.dreamingRequestedAt} IS NULL
          AND ${unstopped.dreamingQueuedAt} IS NULL)`,
      ),
    );
  const commits = qb
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, owner.taskId), eq(artifacts.type, "commit")))
    .limit(1)
    .offset(0);
  const runningRound = qb
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, owner.taskId),
        eq(validationRounds.targetKind, "result"),
        eq(validationRounds.status, "running"),
      ),
    )
    .limit(1)
    .offset(0);
  // Quiescence does not start this review on conversation-retained tasks.
  const reviewWindow = sql`SELECT 1 FROM ${taskStates}
    WHERE ${taskStates.taskId} = ${owner.taskId}
      AND ${taskStates.phase} = 'assess' AND ${taskStates.assessMode} = 'deliverable'
      AND (SELECT ${tasks.kind} <> 'goal'
        AND ${tasks.executionPolicy}->>'retention' IS DISTINCT FROM 'conversation'
        AND (SELECT ${projects.memoryEnabled} FROM ${projects} WHERE ${projects.id} = ${tasks.projectId}) IS TRUE
        FROM ${tasks} WHERE ${tasks.id} = ${taskStates.taskId}) IS TRUE
    OFFSET 0`;
  const coordinatorReview = sql`(exists (${reviewWindow})
    AND ${agents.dreamingRequestedAt} IS NULL
    AND (${needsReviewDreamSql()})
    AND exists (${commits})
    AND NOT exists (${runningRound})
    AND NOT ${workerGapSql(owner)}
    AND NOT exists (${unstoppedWorker}))`;
  return sql<boolean>`(${agents.wireName} = 'coordinator' AND (${workerReview} OR ${coordinatorReview}))`;
}

function reviewDreamOwed(facts: ReviewDreamFacts): boolean {
  return (
    agentMayDream({ taskKind: facts.taskKind ?? "regular", wireName: "coordinator" }) &&
    facts.hasCommits &&
    facts.memoryEnabled &&
    (facts.coordinator?.reviewDreamNeeded ?? true)
  );
}

/** The coordinator still owes the review dream that Result acceptance waits for. */
export async function coordinatorReviewDreamOwed(
  db: AppDb | Tx,
  taskId: string,
  coordinatorAgentId: number,
): Promise<boolean> {
  return reviewDreamOwed(await loadReviewDreamFacts(db, taskId, coordinatorAgentId));
}

/**
 * Non-validator workers that still hold the Result gate: every live row other
 * than the coordinator, plus idle-TTL rests that have not proved their review.
 */
async function loadLiveUnstoppedWorkerRows(
  db: AppDb | Tx,
  taskId: string,
  coordinatorAgentId: number,
) {
  const candidateWorkerRows = await db
    .select({
      wireName: agents.wireName,
      id: agents.id,
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
      state: agents.state,
      pid: agents.pid,
      stopReason: agents.stopReason,
      shutdownRequestedAt: agents.shutdownRequestedAt,
      lastDreamCompletedAt: agents.lastDreamCompletedAt,
      dreamingRequestedAt: agents.dreamingRequestedAt,
      dreamingQueuedAt: agents.dreamingQueuedAt,
    })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(
      and(
        eq(agents.taskId, taskId),
        ne(agents.id, coordinatorAgentId),
        eq(roles.isValidator, false),
        countedWorkerState(agents),
      ),
    );
  // Sequential: a transaction handle is pinned to one connection.
  const liveWorkerRows: typeof candidateWorkerRows = [];
  for (const worker of candidateWorkerRows) {
    if (!(await isReviewedRestedWorker(db, worker))) liveWorkerRows.push(worker);
  }
  return liveWorkerRows;
}

/**
 * The workers behind `worker_not_stopped`, named for a member-refusal nudge.
 * `shutting_down` workers were stopped and are finishing their review; another
 * `stop_agent` does not clear them.
 */
export async function listLiveUnstoppedTaskWorkers(
  db: AppDb | Tx,
  taskId: string,
  coordinatorAgentId: number,
): Promise<{ id: number; wireName: string; phase: "working" | "idle" | "shutting_down" }[]> {
  const rows = await loadLiveUnstoppedWorkerRows(db, taskId, coordinatorAgentId);
  return rows.map((worker) => ({
    id: worker.id,
    wireName: worker.wireName,
    phase:
      worker.shutdownRequestedAt !== null
        ? "shutting_down"
        : publicAgentState(worker) === "idle"
          ? "idle"
          : "working",
  }));
}

export async function loadResultAssessmentSafetyFacts(
  db: AppDb | Tx,
  taskId: string,
  coordinatorAgentId: number,
  gate?: { dream: ReviewDreamFacts; workerDreamPending: boolean },
): Promise<ResultAssessmentSafetyFacts> {
  const { dream: dreamFacts, workerDreamPending } =
    gate ?? (await loadResultAssessmentGateFacts(db, { taskId, coordinatorAgentId }));
  const liveWorkerRows = await loadLiveUnstoppedWorkerRows(db, taskId, coordinatorAgentId);
  return {
    ...dreamFacts,
    pendingWorkerDream: workerDreamPending,
    liveUnstoppedWorkerCount: liveWorkerRows.length,
    // A stopped worker stays live until its process exits, so it still blocks
    // the gate above. It is idle once its dream ends, but nobody's stop_agent
    // candidate.
    idleUnstoppedWorkerCount: liveWorkerRows.filter(
      (worker) =>
        publicAgentState(worker) === "idle" &&
        worker.shutdownRequestedAt === null &&
        worker.dreamingRequestedAt === null &&
        worker.dreamingQueuedAt === null,
    ).length,
  };
}

export async function resultAssessmentSafetyBlocker(
  db: AppDb | Tx,
  input: { taskId: string; coordinatorAgentId: number; attemptId?: string },
): Promise<ResultAssessmentSafetyBlocker | null> {
  const gate = await loadResultAssessmentGateFacts(db, input);
  if (gate.snapshotStale) return "result_snapshot_stale";
  if (gate.workerGap) return "worker_work_unintegrated";
  const facts = await loadResultAssessmentSafetyFacts(
    db,
    input.taskId,
    input.coordinatorAgentId,
    gate,
  );
  if (facts.pendingWorkerDream) return "worker_dream_pending";
  if (facts.liveUnstoppedWorkerCount > 0) return "worker_not_stopped";
  if (reviewDreamOwed(facts)) return "coordinator_dream_pending";
  return null;
}

/**
 * Re-run task quiescence once a reviewed worker's rest is proven. Idle-rest
 * settlement skips quiescence so a resting process stays invisible, but this
 * settlement is what clears the worker from Result assessment, and nothing
 * else may re-run the goalie notice or the coordinator review dream after it.
 * Runs from the `reviewed_worker_rest:` db_repair followup that
 * `settleIdleRestStopFromExit` reserves with the proof, whichever path proved
 * it: the exact exit, a covered exit replay, or an ActiveAgents absence.
 */
export async function reconcileReviewedWorkerRest(
  db: AppDb,
  taskId: string,
  agentId: number,
): Promise<void> {
  const [worker] = await db
    .select()
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.taskId, taskId),
        ne(agents.wireName, "coordinator"),
        eq(roles.isValidator, false),
      ),
    )
    .limit(1);
  if (!worker || !(await isReviewedRestedWorker(db, worker.agents))) return;

  await armTaskQuiescence(db, taskId);
}
