import {
  AccountDeletionStartedError,
  assertAccountNotDeleting,
  lockAccountDeletionAuthority,
} from "@/server/db/account-deletion-authority";
import {
  ResultReviewPreparationStaleError,
  ValidationCancellationConflictError,
} from "@/server/engine/validation-cancellation-errors";
import { requestPendingInputDrain, deliverOrQueueToAgent } from "@/server/engine/delivery";
import { armMergeabilityProbe } from "@/server/engine/mergeability-probe";
import {
  hasPriorMergeabilityChecking,
  mergeabilityEpisode,
  newMergeabilityEpisode,
  sameHead,
  sameMergeabilityEpisode,
  withTaskMergeabilityHead,
} from "@/server/engine/mergeability-state";
import {
  canonicalCiRunUpdate,
  ciJobTransition,
  ciCheckKey,
  readCiRun,
  withCiRunUpdate,
  type CiJobUpdate,
  type CiRunUpdate,
} from "@/lib/ci-status";
import { isJsonObject } from "@/lib/json-value";
import { getDb, type AppDb } from "@/server/db/client";
import type { ArtifactRefData } from "@/server/db/json-types";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { agents, artifacts, events, tasks } from "@/server/db/schema";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import {
  insertTaskEventRow,
  insertTaskEventRowIfAbsent,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import { formatMergeConflictMessage } from "@/server/engine/messages";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  authorizesPrArtifactRepository,
  withPrArtifactRepository,
  type VerifiedPrIdentity,
} from "@/server/engine/pr-artifact-repository";
import { type RepoProject } from "@/server/engine/repo";
import { executionGitRepository } from "@/server/git/verified-repository-owner";
import { sendPinnedTaskFetchRepo } from "@/server/engine/repo-fetch";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { prepareExecutionFetchCredential } from "@/server/git/remote-credentials";
import { lockProjectCoverage, lockRemoteFenceTarget } from "@/server/git/remote-connection";
import { RepoRuntimeTargetError, resolveRepoRuntimeTarget } from "@/server/engine/repo-runtime";
import {
  requestChangesForProviderSignal,
  resolveProviderSignalAttempt,
} from "@/server/engine/results/provider-signal-review";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import {
  frozenForgeSource,
  projectForgeSource,
  sameForgeSource,
  type ForgeSource,
} from "@/server/git/source-authority";
import {
  emptyWebhookCoreResult,
  type WebhookCoreResult,
} from "@/server/integrations/forge/state-result";
import {
  armCiReconcile,
  armMergeabilityRecheck,
  clearMergeabilityRecheck,
} from "@/server/scheduler/due-work-producers";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import type { Tx } from "@/server/task-state/tx";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";

type ProjectRow = RepoProject;

type ArtifactRow = typeof artifacts.$inferSelect;

/** The project's PR artifact for `prNumber`, if the PR is known. */
async function findProjectPrArtifact(
  db: AppDb | Tx,
  project: ProjectRow,
  prNumber: number | undefined,
): Promise<ArtifactRow | undefined> {
  if (prNumber == null) return undefined;
  const projectTaskIds = db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.projectId, project.id));
  const candidates = await db
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, prNumber),
        inArray(artifacts.taskId, projectTaskIds),
      ),
    );
  const source = await projectForgeSource(db, project);
  return source
    ? candidates.find((artifact) => authorizesPrArtifactRepository(artifact, source))
    : undefined;
}

/**
 * The sha supersede guard: a PR artifact takes a check event when either side
 * has no head sha or both name the same head.
 */
function prArtifactRecordsHead(refData: ArtifactRefData, headSha: string | undefined): boolean {
  const currentHead = refData.headSha;
  return headSha === undefined || currentHead === undefined || currentHead === headSha;
}

/**
 * The `branch-pushed` artifact of a check event's exact head. Check events
 * land there when no PR artifact records that head: the PR does not exist yet,
 * or its artifact still names an older head. Result publication moves these
 * `ci_*` keys onto the PR artifact when it designates that head, so a push
 * pipeline that starts before the PR exists still gates review readiness.
 */
async function findBranchHeadArtifact(
  db: AppDb | Tx,
  project: ProjectRow,
  payload: { branchRef?: string; headSha?: string },
): Promise<ArtifactRow | undefined> {
  if (!payload.branchRef || !payload.headSha) return undefined;
  const rows = await db
    .select({ artifact: artifacts })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .where(
      and(
        eq(tasks.projectId, project.id),
        eq(artifacts.type, "branch-pushed"),
        eq(artifacts.title, payload.branchRef),
        sql`lower(${artifacts.refData}->>'sha') = ${payload.headSha.toLowerCase()}`,
      ),
    )
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id));
  const source = await projectForgeSource(db, project);
  return source
    ? rows.find(({ artifact }) => authorizesPrArtifactRepository(artifact, source))?.artifact
    : undefined;
}

/**
 * The PR number of a pushed branch, for push-triggered pipelines that carry no
 * merge request: branch-pushed artifact → its task → the task's PR, preferring
 * the PR whose `headBranch` matches (stored in refData by push.ts) and falling
 * back to the most recently created PR for artifacts without that field.
 */
async function prNumberForBranch(
  db: AppDb | Tx,
  project: ProjectRow,
  branchRef: string,
): Promise<number | undefined> {
  const branchArt = await db
    .select({ artifact: artifacts })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .where(
      and(
        eq(tasks.projectId, project.id),
        eq(artifacts.type, "branch-pushed"),
        eq(artifacts.title, branchRef),
      ),
    );
  const source = await projectForgeSource(db, project);
  const branch = source
    ? branchArt.find(({ artifact }) => authorizesPrArtifactRepository(artifact, source))?.artifact
    : undefined;
  if (!branch) return undefined;
  const prArt = await db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.taskId, branch.taskId), eq(artifacts.type, "pr")))
    .orderBy(
      sql`CASE WHEN ${artifacts.refData}->>'headBranch' = ${branchRef} THEN 0 ELSE 1 END`,
      desc(artifacts.createdAt),
    );
  return source
    ? (prArt.find((artifact) => authorizesPrArtifactRepository(artifact, source))?.prNumber ??
        undefined)
    : undefined;
}

/**
 * The artifact a check event writes: the PR artifact when it records the
 * event's head, else the head's `branch-pushed` artifact.
 */
async function resolveCheckTarget(
  db: AppDb | Tx,
  project: ProjectRow,
  prNumber: number | undefined,
  payload: { branchRef?: string; headSha?: string },
): Promise<{ artifact: ArtifactRow; isPr: boolean } | undefined> {
  const pr = await findProjectPrArtifact(db, project, prNumber);
  if (pr && prArtifactRecordsHead(pr.refData, payload.headSha)) {
    return { artifact: pr, isPr: true };
  }
  const branch = await findBranchHeadArtifact(db, project, payload);
  return branch ? { artifact: branch, isPr: false } : undefined;
}

export interface CheckStartedPayload {
  statusRevision?: number;
  prNumber?: number;
  branchRef?: string;
  /** Build/check names that are running (or pending) in this webhook delivery. */
  running: readonly string[];
  /** Per-job progress for `refData.ciRun`, written in the same CAS. */
  progress?: CiRunUpdate;
  /**
   * Head commit sha this check belongs to. When set, the write is gated so a
   * check from a superseded (older) commit cannot clobber the current head's keys.
   */
  headSha?: string;
}

export interface CiFailedJobRef {
  name: string;
  id: string;
}

export interface CheckCompletedPayload {
  statusRevision?: number;
  prNumber?: number;
  branchRef?: string;
  /** Build/check names that passed in this webhook delivery. */
  succeeded: readonly string[];
  /** Build/check names that failed in this webhook delivery. */
  failed: readonly string[];
  /** Per-failed-check error title (e.g. GitHub `output.title`). Keyed by check name. */
  errorByCheck?: Readonly<Record<string, string>>;
  /**
   * Every failed job with its provider id (GitHub check_run id, GitLab job id).
   * Each one's details are fetched and its log stored as its own upload.
   */
  failedJobs?: readonly CiFailedJobRef[];
  /**
   * Builds of a terminal pipeline that neither succeeded nor failed (skipped,
   * canceled, manual, created). Their `ci_<name>` / `_err` keys are stripped in
   * the same write, so a `running` key recorded by an earlier non-terminal hook
   * cannot outlive the pipeline.
   */
  cleared?: readonly string[];
  /** Optional summary detail for the failure nudge (GitHub `output.summary`). */
  outputSummary?: string;
  /** Per-job progress for `refData.ciRun`, written in the same CAS. */
  progress?: CiRunUpdate;
  /**
   * Head commit sha this check belongs to. When set, the write (and its
   * nudge/event) is gated so a check from a superseded (older) commit is ignored.
   */
  headSha?: string;
}

export interface CheckClearedPayload {
  statusRevision?: number;
  prNumber?: number;
  branchRef?: string;
  /** Build/check names whose state should be wiped from refData. */
  cleared: readonly string[];
  /** Per-job progress for `refData.ciRun`, written in the same CAS. */
  progress?: CiRunUpdate;
  /**
   * Head commit sha this check belongs to. When set, the strip is gated so a
   * check from a superseded (older) commit cannot wipe the current head's keys.
   */
  headSha?: string;
}

/**
 * The `pr` or `branch-pushed` artifact whose `ciRun` belongs to this GitLab
 * pipeline. The Pipeline Hook that stored it passed the head guard, so a Job
 * Hook needs no head of its own: a merged-results job's `sha` is the merge
 * commit, never the source head.
 */
async function findCiRunArtifactByPipelineId(
  db: AppDb | Tx,
  project: ProjectRow,
  pipelineId: number,
): Promise<ArtifactRow | undefined> {
  const rows = await db
    .select({ artifact: artifacts })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .where(
      and(
        eq(tasks.projectId, project.id),
        inArray(artifacts.type, ["pr", "branch-pushed"]),
        sql`${artifacts.refData}->'ciRun'->>'pipelineId' = ${String(pipelineId)}`,
      ),
    )
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id));
  const source = await projectForgeSource(db, project);
  return source
    ? rows.find(({ artifact }) => authorizesPrArtifactRepository(artifact, source))?.artifact
    : undefined;
}

export interface MergeConflictEventPayload {
  headSha?: string | null;
  evidence?: "provider" | "refusal" | "git";
  mergeabilityState?: "checking" | "settled" | "unknown";
  repository?: import("@/server/engine/results/provider-signal-review").CiReviewRepository;
  verifiedPr?: VerifiedPrIdentity;
  prNumber: number;
  targetBranch: string;
  /**
   * GitLab pipeline id for a conflict reported via a Pipeline Hook.
   * Used to dedupe across the pending → running → success hooks GitLab fires
   * for the same pipeline run (each carries the same MR snapshot).
   */
  pipelineId?: number;
}

export interface MergeabilityClaim {
  token: string;
  now?: Date;
}

interface MergeConflictNotice {
  task: typeof tasks.$inferSelect;
  coordinator: typeof agents.$inferSelect;
  artifact: ArtifactRow;
  event: typeof events.$inferSelect;
}

interface MergeabilityCoreResult extends WebhookCoreResult {
  outcome: "applied" | "skipped" | "fence_rejected";
}

async function applyMergeConflictInTransaction(
  tx: Tx,
  artifact: ArtifactRow,
  payload: MergeConflictEventPayload,
): Promise<MergeConflictNotice | null> {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, artifact.taskId));
  const state = await readTaskLifecycleState(tx, artifact.taskId);
  if (!task || state?.phase === "closed") return null;
  const coordinator = await getCoordinatorAgentForTask(tx, task.id);
  if (!coordinator) return null;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`merge-conflict|${task.id}`}))`);
  const headSha =
    typeof artifact.refData.headSha === "string" ? artifact.refData.headSha : undefined;
  const [last] = await tx
    .select({ payload: events.payload, createdAt: events.createdAt })
    .from(events)
    .where(
      and(
        eq(events.taskId, task.id),
        eq(events.eventType, "WebhookMergeConflict"),
        sql`${events.payload}->>'prNumber' = ${String(payload.prNumber)}`,
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(1);
  if (last?.payload.type === "WebhookMergeConflict") {
    if (!headSha || !last.payload.headSha || sameHead(headSha, last.payload.headSha)) return null;
    const [push] = await tx
      .select({ refData: artifacts.refData })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.taskId, task.id),
          eq(artifacts.agentId, coordinator.id),
          eq(artifacts.type, "branch-pushed"),
          gt(artifacts.createdAt, last.createdAt),
          typeof artifact.refData.headBranch === "string"
            ? sql`${artifacts.refData}->>'branch' = ${artifact.refData.headBranch}`
            : undefined,
        ),
      )
      .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
      .limit(1);
    if (!push || !sameHead(push.refData.sha, headSha)) return null;
  }
  const event = await insertTaskEventRow(tx, {
    taskId: task.id,
    agentId: coordinator.id,
    eventType: "WebhookMergeConflict",
    source: "system",
    payload: {
      type: "WebhookMergeConflict",
      ...(headSha ? { headSha } : {}),
      prNumber: payload.prNumber,
      targetBranch: payload.targetBranch,
      ...(payload.pipelineId == null ? {} : { pipelineId: payload.pipelineId }),
    },
  });
  if (!event) throw new Error("merge conflict event missing");
  return { task, coordinator, artifact, event };
}

/** Task locks precede the artifact claim fence and every presentation write. */
export async function publishMergeConflictNotice(
  db: AppDb,
  project: Pick<ProjectRow, "id" | "accountId" | "nudgeOnMergeConflict">,
  payload: MergeConflictEventPayload,
  notice: MergeConflictNotice,
  options: { retryErrors?: boolean; checkpoint?: (tx: Tx) => Promise<void> } = {},
): Promise<void> {
  const { prNumber, targetBranch } = payload;
  const { task, coordinator, artifact, event: insertedEvent } = notice;
  const selected = await readTaskExecutionRepository(db, task);
  if (selected.kind !== "pinned") return;
  const source = {
    provider: selected.verifiedOwner.provider,
    forgeRepoId: selected.verifiedOwner.repositoryId,
    host: new URL(selected.repoUrl).host,
    repoUrl: selected.repoUrl,
  };
  if (
    !payload.repository ||
    !sameForgeSource(payload.repository, source) ||
    !authorizesPrArtifactRepository(artifact, payload.repository)
  )
    return;
  // A missing repository host leaves the durable coordinator nudge intact.
  try {
    const resolution = await resolveRepoRuntimeTarget(db, task, coordinator);
    if (resolution.outcome === "available") {
      const repository = executionGitRepository(coordinator.executionRepo);
      if (
        !repository ||
        repository.verifiedOwner.provider !== payload.repository.provider ||
        repository.verifiedOwner.repositoryId !== payload.repository.forgeRepoId
      )
        throw new RepoRuntimeTargetError(
          "unavailable",
          "Repository execution identity unavailable",
        );
      const credential = await prepareExecutionFetchCredential(db, selected);
      await sendPinnedTaskFetchRepo(
        db,
        resolution.target,
        { agentId: String(coordinator.id), selected, repository, credential },
        // The durable notice handler propagates a certified refusal to the dispatcher.
        options.retryErrors ? { nonWaiting: true } : {},
      );
    } else {
      console.warn(
        `[webhook] FetchRepo unavailable for coordinator ${String(coordinator.id)}:`,
        resolution.reason,
      );
    }
  } catch (err) {
    if (err instanceof AccountDeletionStartedError) return;
    if (options.retryErrors && !(err instanceof RepoRuntimeTargetError)) throw err;
    if (err instanceof RepoRuntimeTargetError) {
      console.warn(
        `[webhook] FetchRepo unavailable for coordinator ${String(coordinator.id)}:`,
        err.message,
      );
    } else {
      console.warn(
        `[webhook] FetchRepo for coordinator ${String(coordinator.id)} failed; skipping nudge:`,
        err,
      );
      return;
    }
  }

  const ref = source.provider === "gitlab" ? `MR !${String(prNumber)}` : `PR #${String(prNumber)}`;
  const msg = formatMergeConflictMessage(ref, targetBranch, { goal: task.kind === "goal" });

  // A conflict on the reviewed head is the system's change request; any
  // other conflict is plain coordinator input.
  const artifactHead = (artifact.refData as Record<string, string | undefined>).headSha;
  const review = {
    taskId: task.id,
    prNumber,
    repository: payload.repository,
    headSha: artifactHead,
    beforeReview: options.checkpoint,
    feedback: msg,
    commandId: `merge-conflict:${insertedEvent.id}`,
    onQueued: options.checkpoint,
  };
  for (let round = 0; ; round++) {
    try {
      if (await requestChangesForProviderSignal(db, review)) return;
    } catch (err) {
      if (err instanceof AccountDeletionStartedError) return;
      if (options.retryErrors || err instanceof ValidationCancellationConflictError) throw err;
      console.warn(`[webhook] request changes for merge conflict on task ${task.id}:`, err);
    }
    const checkpoint = options.checkpoint;
    if (!checkpoint) break;
    try {
      const queued = await db.transaction(async (tx) => {
        assertAccountNotDeleting(await lockAccountDeletionAuthority(tx, project.accountId));
        await lockProjectCoverage(tx, project.accountId, [project.id]);
        await lockRemoteFenceTarget(tx, selected.ref);
        const [owner] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, task.id), eq(tasks.projectId, project.id)))
          .for(TASK_ROW_LOCK);
        if (!owner) return null;
        const current = await readTaskExecutionRepository(tx, owner);
        if (
          current.kind !== "pinned" ||
          current.ref.remoteId !== selected.ref.remoteId ||
          current.repoUrl !== selected.repoUrl ||
          current.verifiedOwner.repositoryId !== selected.verifiedOwner.repositoryId ||
          current.verifiedOwner.provider !== selected.verifiedOwner.provider
        )
          return null;
        if (await resolveProviderSignalAttempt(tx, review))
          throw new ResultReviewPreparationStaleError("Merge conflict now owns a review; retry");
        const notice = await insertPendingAgentInput(
          tx,
          {
            id: review.commandId,
            notificationId: review.commandId,
            taskId: task.id,
            targetAgentId: coordinator.id,
            payload: msg,
            kind: "merge_conflict_notice",
            triggeringEventId: insertedEvent.id,
          },
          { emit: { kind: "merge_conflict_notice" } },
          { ignoreConflict: true },
        );
        await checkpoint(tx);
        return notice.event;
      });
      if (queued) await publishInsertedTaskEvent(db, queued);
      await requestPendingInputDrain(db, coordinator.id, { kind: "dispatch" });
      return;
    } catch (err) {
      if (err instanceof AccountDeletionStartedError) return;
      if (!(err instanceof ResultReviewPreparationStaleError) || round >= 2) throw err;
    }
  }

  try {
    await deliverOrQueueToAgent(db, {
      kind: "merge_conflict_notice",
      taskId: task.id,
      targetAgentId: coordinator.id,
      payload: msg,
      interruptAfterInput: false,
      notificationId: `merge-conflict:${insertedEvent.id}`,
    });
  } catch (err) {
    if (options.retryErrors) throw err;
    console.warn(
      `[webhook] deliver merge-conflict nudge to coordinator ${String(coordinator.id)}:`,
      err,
    );
  }
}

/** Exact owner mutation under the caller's receipt/reconcile transaction. */
export async function updateWebhookArtifactInTransaction(
  tx: Tx,
  artifact: ArtifactRow & { adoptedFromHost?: string },
  identity: string,
  derive: (current: ArtifactRefData) => ArtifactRefData | null,
  onApplied?: (tx: Tx) => Promise<void>,
  source?: ForgeSource,
  boundary = productionTaskEntityMutationBoundary(getDb()),
): Promise<boolean> {
  const committed = await boundary.mutateInTransaction(tx, artifact.taskId, async (ownerTx) => {
    const [current] = await ownerTx
      .select()
      .from(artifacts)
      .where(and(eq(artifacts.id, artifact.id), eq(artifacts.taskId, artifact.taskId)))
      .for("update")
      .limit(1);
    if (
      !current ||
      (source && !authorizesPrArtifactRepository(current, { ...source, repoUrl: "" }))
    )
      return { value: false, sources: [] };
    const derived = derive(current.refData);
    const next =
      derived && current.type === "pr"
        ? await withTaskMergeabilityHead(ownerTx, current.taskId, current.refData, derived)
        : derived;
    if (!next || hashTaskStatePayload(next) === hashTaskStatePayload(current.refData))
      return { value: false, sources: [] };
    const hash = hashTaskStatePayload({
      identity,
      artifactId: artifact.id,
      base: current.refData,
      next,
    });
    await mutateTaskPresentationInTransaction(
      ownerTx,
      {
        taskId: artifact.taskId,
        commandId: `webhook:${hash}`,
        kind: "recompute_projections",
        ingress: "git_webhook",
        payloadHash: hash,
        onApplied: async (tx) => {
          if (!sameMergeabilityEpisode(current.refData, next)) {
            // The exact successor request owns the adopted head's new episode.
            if (artifact.adoptedFromHost) await clearMergeabilityRecheck(tx, current.id);
            else await armMergeabilityRecheck(tx, current.id);
          }
          await onApplied?.(tx);
        },
      },
      serializeProjectionMutationInput({
        ownerMutations: [
          {
            ownerKind: "artifact",
            ownerId: artifact.id,
            expected: { refData: current.refData },
            changes: { refData: next },
          },
        ],
      }),
      { recordCardCursor: false },
    );
    return { value: true, sources: ["artifacts"] as const };
  });
  return committed.value;
}

/** Gate-key writes share the progress record's per-run and per-job monotonicity. */
export function acceptsCiProgress(
  current: ArtifactRefData,
  update: CiRunUpdate | undefined,
  exactMr = false,
): boolean {
  if (!update) return true;
  const run = readCiRun(current);
  if (
    update.pipelineId !== undefined &&
    run?.pipelineId !== undefined &&
    update.pipelineId < run.pipelineId
  )
    return false;
  // `ciClearedJobs` refuses older attempts of any cleared job; `ciFinalJobs`
  // also refuses a same-id resume of an attempt that can never resume.
  const cleared = current.ciClearedJobs ?? null;
  const final = current.ciFinalJobs ?? null;
  for (const job of update.jobs) {
    const tombstone = `${String(update.pipelineId ?? "github")}/${job.key}`;
    const clearedId = isJsonObject(cleared) ? cleared[tombstone] : undefined;
    const finalId = isJsonObject(final) ? final[tombstone] : undefined;
    if (job.id !== undefined && typeof clearedId === "number" && job.id < clearedId) return false;
    if (
      job.id !== undefined &&
      job.id === finalId &&
      (job.status === "queued" || job.status === "running")
    )
      return false;
    // A retry on an older pipeline can have a higher job ID than the new head.
    if (exactMr && update.pipelineId !== undefined && update.pipelineId !== run?.pipelineId)
      continue;
    const stored = run?.jobs[job.key];
    if (!stored) continue;
    if (exactMr) {
      if (ciJobTransition(stored, job) === "stale") return false;
      continue;
    }
    if (job.id !== undefined && stored.id !== undefined && job.id < stored.id) return false;
    if (
      job.id === stored.id &&
      (stored.status === "success" || stored.status === "failure") &&
      (job.status === "queued" || job.status === "running")
    )
      return false;
  }
  return true;
}

export function withWebhookCiRunUpdate(
  refData: ArtifactRefData,
  update: CiRunUpdate | undefined,
): ArtifactRefData {
  const next = withCiRunUpdate(refData, update);
  if (!update) return next;
  const existingCleared = refData.ciClearedJobs ?? null;
  const existingFinal = refData.ciFinalJobs ?? null;
  const cleared = isJsonObject(existingCleared) ? { ...existingCleared } : {};
  const final = isJsonObject(existingFinal) ? { ...existingFinal } : {};
  for (const job of update.jobs) {
    if (job.status !== "cleared" || job.id === undefined) continue;
    const tombstone = `${String(update.pipelineId ?? "github")}/${job.key}`;
    cleared[tombstone] = job.id;
    if (job.final) final[tombstone] = job.id;
  }
  if (!Object.keys(cleared).length) return next;
  return {
    ...next,
    ciClearedJobs: cleared,
    ...(Object.keys(final).length ? { ciFinalJobs: final } : {}),
  };
}

export interface ExactCheckTarget {
  exactArtifact: ArtifactRow;
  source: ForgeSource & { repoUrl: string };
}

async function checkTarget(
  tx: Tx,
  project: ProjectRow | ExactCheckTarget,
  payload: CheckStartedPayload | CheckClearedPayload | CheckCompletedPayload,
) {
  if ("exactArtifact" in project) {
    const { exactArtifact: artifact, source } = project;
    if (
      !authorizesPrArtifactRepository(artifact, source) ||
      artifact.prNumber !== payload.prNumber ||
      !prArtifactRecordsHead(artifact.refData, payload.headSha)
    )
      return null;
    return { artifact, source, isPr: true, prNumber: payload.prNumber };
  }
  const source = await projectForgeSource(tx, project);
  if (!source) return null;
  const prNumber =
    payload.prNumber ??
    (payload.branchRef ? await prNumberForBranch(tx, project, payload.branchRef) : undefined);
  const target = await resolveCheckTarget(tx, project, prNumber, payload);
  return target ? { ...target, prNumber, source } : null;
}

/** Retire only gates attributable to the outgoing MR run, before writing the new keys. */
function nextCheckGates(
  current: ArtifactRefData,
  project: ProjectRow | ExactCheckTarget,
  progress: CiRunUpdate | undefined,
) {
  const next = { ...current };
  if (
    "exactArtifact" in project &&
    project.source.provider === "gitlab" &&
    progress?.pipelineId !== undefined
  ) {
    const run = readCiRun(current);
    if (run?.pipelineId !== undefined && progress.pipelineId > run.pipelineId) {
      for (const job of Object.values(run.jobs)) {
        const key = ciCheckKey(job.name);
        Reflect.deleteProperty(next, key);
        Reflect.deleteProperty(next, `${key}_err`);
      }
    }
  }
  return next;
}

export async function handleCheckStartedInTransaction(
  tx: Tx,
  project: ProjectRow | ExactCheckTarget,
  payload: CheckStartedPayload,
): Promise<WebhookCoreResult> {
  const result = emptyWebhookCoreResult();
  const target = await checkTarget(tx, project, payload);
  if (!target || !payload.running.length) return result;
  const applied = await updateWebhookArtifactInTransaction(
    tx,
    target.artifact,
    `ci-start:${hashTaskStatePayload(payload)}`,
    (current) => {
      if (
        !prArtifactRecordsHead(current, payload.headSha) ||
        !acceptsCiProgress(
          current,
          payload.progress,
          "exactArtifact" in project && target.source.provider === "gitlab",
        )
      )
        return null;
      const next = nextCheckGates(current, project, payload.progress);
      for (const name of payload.running) {
        next[ciCheckKey(name)] = "running";
        Reflect.deleteProperty(next, `${ciCheckKey(name)}_err`);
      }
      return withWebhookCiRunUpdate(next, payload.progress);
    },
    undefined,
    target.source,
  );
  if (applied) result.publications.taskIds.push(target.artifact.taskId);
  return result;
}

export async function handleCheckClearedInTransaction(
  tx: Tx,
  project: ProjectRow | ExactCheckTarget,
  payload: CheckClearedPayload,
): Promise<WebhookCoreResult> {
  const result = emptyWebhookCoreResult();
  const target = await checkTarget(tx, project, payload);
  if (!target) return result;
  const applied = await updateWebhookArtifactInTransaction(
    tx,
    target.artifact,
    `ci-clear:${hashTaskStatePayload(payload)}`,
    (current) => {
      if (
        !prArtifactRecordsHead(current, payload.headSha) ||
        !acceptsCiProgress(
          current,
          payload.progress,
          "exactArtifact" in project && target.source.provider === "gitlab",
        )
      )
        return null;
      const next = nextCheckGates(current, project, payload.progress);
      for (const name of payload.cleared) {
        Reflect.deleteProperty(next, ciCheckKey(name));
        Reflect.deleteProperty(next, `${ciCheckKey(name)}_err`);
      }
      return withWebhookCiRunUpdate(next, payload.progress);
    },
    undefined,
    target.source,
  );
  if (applied) result.publications.taskIds.push(target.artifact.taskId);
  return result;
}

/** Progress discrepancies request a provider read; check handlers own gate writes. */
async function updateJobProgressInTransaction(
  tx: Tx,
  artifact: ArtifactRow,
  update: CiRunUpdate,
  accepts: (current: ArtifactRefData) => boolean,
  source: ForgeSource,
): Promise<void> {
  let reconcileHead: string | null = null;
  await updateWebhookArtifactInTransaction(
    tx,
    artifact,
    `ci-progress:${hashTaskStatePayload(canonicalCiRunUpdate(update))}`,
    (current) => {
      if (!accepts(current) || !acceptsCiProgress(current, update)) return null;
      const disagrees = update.jobs.some((job) => {
        const gate = current[ciCheckKey(job.name)];
        const status = job.status === "queued" ? "running" : job.status;
        return (gate === "running" || gate === "success" || gate === "failure") && gate !== status;
      });
      if (disagrees && artifact.type === "pr" && typeof current.headSha === "string")
        reconcileHead = current.headSha;
      return withWebhookCiRunUpdate(current, update);
    },
    async (ownerTx) => {
      if (reconcileHead) await armCiReconcile(ownerTx, artifact.id, reconcileHead);
    },
    source,
  );
}

export async function handleGithubProgressInTransaction(
  tx: Tx,
  project: ProjectRow,
  payload: { branchRef?: string; headSha?: string; progress: CiRunUpdate },
): Promise<WebhookCoreResult> {
  const source = await projectForgeSource(tx, project);
  if (!source) return emptyWebhookCoreResult();
  const prNumber = payload.branchRef
    ? await prNumberForBranch(tx, project, payload.branchRef)
    : undefined;
  const target = payload.headSha
    ? await resolveCheckTarget(tx, project, prNumber, payload)
    : undefined;
  if (target)
    await updateJobProgressInTransaction(
      tx,
      target.artifact,
      payload.progress,
      (current) => prArtifactRecordsHead(current, payload.headSha),
      source,
    );
  return emptyWebhookCoreResult();
}

export async function handleGitlabProgressInTransaction(
  tx: Tx,
  project: ProjectRow,
  payload: { pipelineId: number; job: CiJobUpdate },
): Promise<WebhookCoreResult> {
  const source = await projectForgeSource(tx, project);
  if (!source) return emptyWebhookCoreResult();
  const artifact = await findCiRunArtifactByPipelineId(tx, project, payload.pipelineId);
  if (artifact)
    await updateJobProgressInTransaction(
      tx,
      artifact,
      { pipelineId: payload.pipelineId, jobs: [payload.job] },
      (current) => readCiRun(current)?.pipelineId === payload.pipelineId,
      source,
    );
  return emptyWebhookCoreResult();
}

export async function applyMergeabilityStatusInTransaction(
  tx: Tx,
  project: Pick<
    ProjectRow,
    "id" | "accountId" | "nudgeOnMergeConflict" | "repoUrl" | "gitProvider" | "forgeRepoId"
  >,
  initial: ArtifactRow & { adoptedFromHost?: string },
  status: "checking" | "mergeable" | "conflict",
  payload: MergeConflictEventPayload,
  claim?: MergeabilityClaim,
  boundary = productionTaskEntityMutationBoundary(getDb()),
): Promise<MergeabilityCoreResult> {
  if (!project.repoUrl || !project.gitProvider)
    return { ...emptyWebhookCoreResult(), outcome: "skipped" };
  const identity = frozenForgeSource({
    repoUrl: project.repoUrl,
    provider: project.gitProvider,
    forgeRepoId: project.forgeRepoId,
  });
  const source = identity && { ...identity, repoUrl: project.repoUrl };
  if (!source || (payload.repository && !sameForgeSource(payload.repository, source)))
    return { ...emptyWebhookCoreResult(), outcome: "skipped" };
  // Only the pinned request fence supplies a corroborated retained stamp.
  const adopted = initial.adoptedFromHost;
  const stamp = adopted ? { ...source, host: adopted } : source;
  const committed = await boundary.mutateInTransaction(tx, initial.taskId, async (ownerTx) => {
    const result: MergeabilityCoreResult = { ...emptyWebhookCoreResult(), outcome: "skipped" };
    const [artifact] = await ownerTx
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, initial.id))
      .for("update")
      .limit(1);
    if (
      !artifact ||
      (!project.nudgeOnMergeConflict && !(adopted && status === "mergeable")) ||
      !authorizesPrArtifactRepository(artifact, stamp, payload.verifiedPr)
    )
      return { value: result, sources: [] };
    if (claim) {
      const now = await dueWorkTime(ownerTx, claim.now);
      if (
        artifact.mergeabilityClaimToken !== claim.token ||
        !artifact.mergeabilityClaimUntil ||
        artifact.mergeabilityClaimUntil <= now ||
        artifact.mergeabilityNextCheckAt !== null ||
        artifact.refData.merge_conflict !== "checking"
      ) {
        result.outcome = "fence_rejected";
        return { value: result, sources: [] };
      }
    }
    if (
      status === "conflict" &&
      ((await readTaskLifecycleState(ownerTx, artifact.taskId))?.phase === "closed" ||
        !(await getCoordinatorAgentForTask(ownerTx, artifact.taskId)))
    )
      return { value: result, sources: [] };
    const episode = mergeabilityEpisode(artifact.refData);
    if (
      (payload.evidence || claim) &&
      (!sameMergeabilityEpisode(initial.refData, artifact.refData) ||
        initial.refData.headSha !== artifact.refData.headSha)
    ) {
      result.outcome = "fence_rejected";
      return { value: result, sources: [] };
    }
    if (payload.headSha && !sameHead(payload.headSha, artifact.refData.headSha)) {
      // A live reconcile owns adoption of a different remote head.
      return { value: result, sources: [] };
    }
    let nextEpisode = episode;
    let roundStarted = false;
    let base = artifact.refData;
    if (
      !episode ||
      (status === "checking" && !payload.evidence) ||
      (episode.targetBranch !== null && episode.targetBranch !== payload.targetBranch)
    ) {
      base = newMergeabilityEpisode(artifact.refData, payload.targetBranch);
      nextEpisode = mergeabilityEpisode(base);
      roundStarted = true;
    }
    if (nextEpisode?.targetBranch === null) {
      nextEpisode = { ...nextEpisode, targetBranch: payload.targetBranch };
    }
    if (
      payload.evidence === "provider" &&
      payload.mergeabilityState === "checking" &&
      !roundStarted &&
      nextEpisode
    ) {
      nextEpisode = { ...nextEpisode, checkingObserved: true };
    }
    const confirmed =
      payload.evidence === "refusal" ||
      payload.evidence === "git" ||
      (payload.evidence === "provider" &&
        payload.mergeabilityState === "settled" &&
        hasPriorMergeabilityChecking(initial.refData, artifact.refData) &&
        !roundStarted);
    if (status === "conflict" && !confirmed) {
      status = "checking";
      if (
        !adopted &&
        payload.evidence === "provider" &&
        nextEpisode &&
        typeof artifact.refData.headSha === "string"
      ) {
        const probe = await armMergeabilityProbe(
          ownerTx,
          project,
          artifact,
          nextEpisode,
          payload.targetBranch,
        );
        nextEpisode = { ...nextEpisode, probeId: probe };
        result.effectIds.push(probe);
      }
    }
    if (status !== "checking" && nextEpisode) {
      nextEpisode = {
        ...nextEpisode,
        // Either settled outcome fences in-flight readers, including reconcile's reload.
        generation: ulid(),
        observation: ulid(),
        verifiedConflict: status === "conflict",
        checkingObserved: status === "conflict" && nextEpisode.checkingObserved,
      };
      delete nextEpisode.probeId;
    }
    if (
      status === "mergeable" &&
      !payload.evidence &&
      !claim &&
      artifact.refData.merge_conflict !== "checking" &&
      artifact.refData.merge_conflict !== "true" &&
      !episode?.checkingObserved &&
      !episode?.probeId
    )
      return { value: result, sources: [] };

    const notice =
      status === "conflict"
        ? await applyMergeConflictInTransaction(ownerTx, artifact, payload)
        : null;
    const next: Record<string, ArtifactRefData[string]> = {
      ...withPrArtifactRepository(base, stamp),
      ...(nextEpisode ? { mergeabilityEpisode: { ...nextEpisode } } : {}),
      merge_conflict:
        status === "conflict" ? "true" : status === "mergeable" ? "false" : "checking",
    };
    if (status === "conflict") next.merge_conflict_err = `Conflict with '${payload.targetBranch}'`;
    else delete next.merge_conflict_err;
    const changed = hashTaskStatePayload(next) !== hashTaskStatePayload(artifact.refData);
    if (changed) {
      result.outcome = "applied";
      const identity = hashTaskStatePayload({
        artifactId: artifact.id,
        occurrence: notice?.event.id ?? ulid(),
        next,
        base: artifact.refData,
      });
      await mutateTaskPresentationInTransaction(
        ownerTx,
        {
          taskId: artifact.taskId,
          commandId: `mergeability:${identity}`,
          kind: "recompute_projections",
          ingress: "git_webhook",
        },
        serializeProjectionMutationInput({
          ownerMutations: [
            {
              ownerKind: "artifact",
              ownerId: artifact.id,
              expected: { refData: artifact.refData },
              changes: { refData: next },
            },
          ],
        }),
        { recordCardCursor: false },
      );
      const event =
        notice?.event ??
        (status === "conflict"
          ? undefined
          : await insertTaskEventRow(ownerTx, {
              taskId: artifact.taskId,
              agentId: null,
              eventType: "WebhookMergeabilityChanged",
              source: "system",
              payload: {
                type: "WebhookMergeabilityChanged",
                prNumber: payload.prNumber,
                status: status === "checking" ? "checking" : "mergeable",
              },
            }));
      if (event) result.publications.events.push(event);
    } else if (notice) result.publications.events.push(notice.event);
    if (notice) {
      const state = await readTaskLifecycleState(ownerTx, artifact.taskId);
      if (!state) throw new Error("Merge conflict task state missing");
      const effects = await armOriginKeyEffects(
        ownerTx,
        {
          taskId: artifact.taskId,
          originKey: stableTaskEffectOriginKey("webhook_merge_conflict", notice.event.id),
          originCycle: state.cycle,
        },
        preallocateEffectIntents([
          {
            kind: "webhook_merge_conflict_notice",
            target: artifact.id,
            payload: {
              projectId: project.id,
              artifactId: artifact.id,
              eventId: notice.event.id,
              repository: {
                ...source,
                ...(typeof artifact.refData.providerId === "string"
                  ? { pullRequestId: artifact.refData.providerId }
                  : {}),
              },
              headSha:
                typeof artifact.refData.headSha === "string" ? artifact.refData.headSha : null,
              prNumber: payload.prNumber,
              targetBranch: payload.targetBranch,
            },
          },
        ]),
      );
      result.effectIds.push(...effects.map((effect) => effect.id));
    }
    return { value: result, sources: changed ? (["artifacts", "task_effects"] as const) : [] };
  });
  return committed.value;
}

export async function handleCheckCompletedInTransaction(
  tx: Tx,
  project: ProjectRow | ExactCheckTarget,
  payload: CheckCompletedPayload,
): Promise<WebhookCoreResult> {
  const result = emptyWebhookCoreResult();
  if (
    payload.succeeded.length === 0 &&
    payload.failed.length === 0 &&
    (payload.cleared ?? []).length === 0
  ) {
    return result;
  }

  // Build a single refData mutation: per-build status keys for every
  // succeeded + failed name, plus `_err` titles for failed names. Strip any
  // stale `_err` for succeeded names so red→green transitions visibly clear.
  const mergeObj: Record<string, string> = {};
  for (const name of payload.succeeded) {
    mergeObj[ciCheckKey(name)] = "success";
  }
  for (const name of payload.failed) {
    const ck = ciCheckKey(name);
    mergeObj[ck] = "failure";
    mergeObj[`${ck}_err`] = payload.errorByCheck?.[name] ?? name;
  }
  const clearedKeys = new Set<string>();
  for (const name of payload.cleared ?? []) {
    const key = ciCheckKey(name);
    if (key in mergeObj) continue;
    clearedKeys.add(key);
    clearedKeys.add(`${key}_err`);
  }
  const errorKeys = new Set(payload.succeeded.map((name) => `${ciCheckKey(name)}_err`));
  const nextCi = (current: ArtifactRefData): ArtifactRefData => {
    const next = nextCheckGates(current, project, payload.progress);
    for (const key of clearedKeys) Reflect.deleteProperty(next, key);
    for (const key of errorKeys) Reflect.deleteProperty(next, key);
    if (current.headSha === undefined && payload.headSha) next.headSha = payload.headSha;
    return withWebhookCiRunUpdate({ ...next, ...mergeObj }, payload.progress);
  };
  const target = await checkTarget(tx, project, payload);
  if (!target) return result;
  const { prNumber, source } = target;
  const { artifact } = target;
  const commandIdentity = hashTaskStatePayload({
    artifactId: artifact.id,
    headSha: payload.headSha ?? null,
    succeeded: [...payload.succeeded].sort(),
    failed: [...payload.failed].sort(),
    errorByCheck: payload.errorByCheck ?? null,
    ...(clearedKeys.size > 0 ? { cleared: [...clearedKeys].sort() } : {}),
    progress: payload.progress ? canonicalCiRunUpdate(payload.progress) : null,
    statusRevision: payload.statusRevision ?? null,
  });
  const projection = await updateWebhookArtifactInTransaction(
    tx,
    artifact,
    `ci-complete:${commandIdentity}`,
    (current) =>
      prArtifactRecordsHead(current, payload.headSha) &&
      acceptsCiProgress(
        current,
        payload.progress,
        "exactArtifact" in project && target.source.provider === "gitlab",
      )
        ? nextCi(current)
        : null,
    undefined,
    source,
  );
  const [fresh] = await tx.select().from(artifacts).where(eq(artifacts.id, artifact.id)).limit(1);
  if (
    !fresh ||
    !authorizesPrArtifactRepository(fresh, source) ||
    !prArtifactRecordsHead(fresh.refData, payload.headSha) ||
    !acceptsCiProgress(
      artifact.refData,
      payload.progress,
      "exactArtifact" in project && source.provider === "gitlab",
    )
  )
    return result;
  // A completion recorded on the head's branch-pushed artifact waits for
  // Result publication; the settle event, nudges and review notifier run for
  // a PR artifact only.
  if (!target.isPr || prNumber == null) return result;
  // GitHub reports one check run per delivery. The head's single settle event
  // comes from the settled commit-check inventory instead (`ci-apply.ts`).
  if (source.provider === "github") {
    if (projection) result.publications.taskIds.push(artifact.taskId);
    return result;
  }
  // Two failed jobs can leave identical refData: a re-run that fails the same
  // way. Each provider job id is still reported once, deduped on the settle event.
  const failedJobIds = [...new Set((payload.failedJobs ?? []).map((job) => job.id))].sort();
  if (!projection && failedJobIds.length === 0) return result;

  const checkIdentity = hashTaskStatePayload({
    artifactId: artifact.id,
    headSha: payload.headSha ?? null,
    succeeded: [...payload.succeeded].sort(),
    failed: [...payload.failed].sort(),
    failedJobIds,
    progress: payload.progress ? canonicalCiRunUpdate(payload.progress) : null,
    statusRevision: payload.statusRevision ?? null,
  });
  const row = await insertSettledCheckEvent(tx, {
    taskId: artifact.taskId,
    prNumber,
    headSha: payload.headSha,
    succeeded: payload.succeeded,
    failed: payload.failed,
    dedupeKey: `ci-settle:${checkIdentity}`,
  });
  if (row) result.publications.events.push(row);
  return result;
}

/**
 * The chat's CI settle row: one `WebhookCheckCompleted` per GitLab pipeline
 * completion, or per settled GitHub commit-check inventory. Returns the row
 * when this call inserted it.
 */
export async function insertSettledCheckEvent(
  tx: Tx,
  input: {
    taskId: string;
    prNumber: number;
    headSha: string | undefined;
    succeeded: readonly string[];
    failed: readonly string[];
    dedupeKey: string;
  },
) {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
  if (!task) return null;
  const coordinator = await getCoordinatorAgentForTask(tx, task.id);
  const receipt = await insertTaskEventRowIfAbsent(tx, {
    taskId: task.id,
    agentId: coordinator?.id ?? null,
    eventType: "WebhookCheckCompleted",
    source: "system" as const,
    payload: {
      type: "WebhookCheckCompleted" as const,
      prNumber: input.prNumber,
      succeeded: [...input.succeeded],
      failed: [...input.failed],
      ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
    },
    dedupeKey: input.dedupeKey,
  });
  return receipt.inserted ? receipt.row : null;
}
