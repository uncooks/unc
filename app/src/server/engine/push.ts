import { beforeTagOwnerChange } from "@/server/integrations/forge/tag-owner";
import type { Tx } from "@/server/task-state/tx";
import type { ArtifactInsertReservation } from "./artifacts";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import {
  preparePinnedFence,
  PinnedGoalOwnerRefusal,
  pinnedGoalMode,
  lockPinnedPublication,
  type PublicationSource,
  type PinnedFence,
} from "./results/pinned-publication-fence";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { ensurePinnedRequest, type PinnedOutcome } from "./results/pinned-request";
import { onPinnedRequestReady } from "@/server/git/pr-hooks";
import { resolveProjectConnections } from "@/server/git/connection";
import { getUrlPolicy } from "@/server/routing/url-policy";
import { externalUrlFor } from "@/lib/tenant-host";
import { demandPushedResultCi } from "@/server/integrations/forge/ci-demand";
import { loadGoalPublicationOwner } from "@/server/task-state/effects/goal-publication-owner";
import {
  forgeFailureDetail,
  providerErrorCause,
  publicFailureReason,
  type PublicFailureCause,
} from "@/server/engine/chat-failure-copy";
import { insertChatFailureEvent } from "@/server/engine/chat-failure-events";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { latestCoordinatorCommitObservation } from "@/server/engine/results/coordinator-commit-evidence";
import { isLockContention } from "@/server/task-state/effects/lock-contention";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import { EffectLeaseLostError } from "@/server/task-state/effects/handler-fence";
import { RoutingRetry } from "@/server/integrations/routing/settlement-errors";
import {
  FrozenForgeAuthorityStaleError,
  ProjectRepositoryMismatchError,
} from "@/server/git/errors";
import {
  admitPrCreate,
  pinnedEvidence,
  isPrMutationKnownUnsent,
  markPrCreateUnsent,
  recordAdoptedPr,
  recordCreatedPr,
  taskRepositoryPullRequest,
  verifyCreatedPullRequest,
} from "./results/pr-operation-ledger";
import { flushFrozenResultInvalidationPostcommit } from "@/server/engine/results/invalidation";

import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import {
  preparePublicationFence,
  fencePublicationFence,
} from "@/server/engine/results/publication-fence";

import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  frozenForgeSource,
  projectForgeSource,
  sameForgeSource,
} from "@/server/git/source-authority";
import type { SourceRepositoryIdentity } from "@/server/db/json-types";
import { authorizesPrArtifactRepository, withPrArtifactRepository } from "./pr-artifact-repository";
import type { PreparedPublicationFence } from "@/server/engine/results/publication-fence";
import { withTaskMergeabilityHead } from "./mergeability-state";
import { armMergeabilityRecheck } from "@/server/scheduler/due-work-producers";
import type { GitActor } from "@/server/git/credentials";
import type { SealedEnvelope } from "@/lib/sealed-secret";
import { randomUUID } from "node:crypto";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { insertArtifact, reserveArtifactInsert } from "@/server/engine/artifacts";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  artifacts,
  gitPushRequests,
  plans,
  projects,
  providerEventReceipts,
  tasks,
} from "@/server/db/schema";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import { composePrBody } from "@/server/engine/pr-body";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import { buildTaskTarget } from "@/server/routing/task-url";
import { taskBaseBranch } from "@/server/engine/runtime-pinning";
import {
  projectRepoSelection,
  RepoNotReadyError,
  requireRepo,
  type RepoProject,
} from "@/server/engine/repo";
import { createGitProviderForProject } from "@/server/git/provider";
import { onPullRequestReady } from "@/server/git/pr-hooks";
import { insertTaskEventRow, publishInsertedTaskEvent } from "@/server/engine/events";
import { cancelTaskCardMutation } from "@/server/task-state/card-publication";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { FrozenResultInvalidationPostcommitCollector } from "@/server/engine/results/invalidation";
import type { PullRequestStatus } from "@/server/git/provider-types";
import {
  driveGitPush,
  runOwnerEffects,
  startCoordinatorPush,
  type StartCoordinatorPushResult,
} from "@/server/engine/git-push-requests";

export const ADVISORY_WRITE_REFUSAL =
  "Advisory read-only agents cannot modify or publish code; code changes need a separate development task created by a project member.";

export type PushResult = { started: true } | { started: false; reason: string };

/** Closed start-refusal codes; unexpected exceptions never become chat text. */
export function pushStartFailureCause(
  reason: string,
  includeInteractiveRefusals: boolean,
): PublicFailureCause | null {
  switch (reason) {
    case "read-only":
      // The advisory policy is expected for automatic pushes.
      return includeInteractiveRefusals ? "read_only" : null;
    case "code_target_repository_mismatch":
      return "target_mismatch";
    case "code_target_push_blocked":
      return "target_push_blocked";
    case "coordinator-no-runtime":
    case "runtime-disconnected":
    case "runtime-unreachable":
      return includeInteractiveRefusals ? "runtime_unavailable" : null;
    case "coordinator-no-branch":
      return includeInteractiveRefusals ? "no_branch" : null;
    case "coordinator-no-worktree":
      return includeInteractiveRefusals ? "no_worktree" : null;
    case "coordinator-worktree-pending":
      return includeInteractiveRefusals ? "worktree_pending" : null;
    case "project-missing-git-config":
      return includeInteractiveRefusals ? "no_git_config" : null;
    default:
      return null;
  }
}

async function recordPushStartRefusal(
  db: AppDb,
  taskId: string,
  requestId: string | null,
  cause: PublicFailureCause,
  code: string,
): Promise<void> {
  const inserted = await db.transaction(async (tx) => {
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for(TASK_ROW_LOCK);
    if (!task) return null;
    const coordinator = await getCoordinatorAgentForTask(tx, task.id);
    let key: string;
    if (requestId !== null) {
      key = `manual-push-start:${task.id}:${requestId}`;
    } else {
      const commit = coordinator?.branchName
        ? await latestCoordinatorCommitObservation(tx, {
            taskId: task.id,
            agentId: coordinator.id,
            branch: coordinator.branchName,
          })
        : null;
      const [push] = await tx
        .select({ id: gitPushRequests.id })
        .from(gitPushRequests)
        .where(eq(gitPushRequests.taskId, task.id))
        .orderBy(desc(gitPushRequests.createdAt), desc(gitPushRequests.id))
        .limit(1);
      key = `auto-push-start:${task.id}:${coordinator?.id ?? "none"}:${commit?.eventId ?? "none"}:${push?.id ?? "none"}:${code}`;
    }
    const event = await insertChatFailureEvent(tx, {
      taskId: task.id,
      agentId: coordinator?.id ?? null,
      payload: { type: "SystemPushFailed", reason: publicFailureReason(cause) },
      dedupeKey: key,
      publication: "caller",
    });
    return event.inserted ? event.row : null;
  });
  if (inserted) await publishInsertedTaskEvent(db, inserted);
}

async function startReportingPush(
  db: AppDb,
  input: Parameters<typeof startCoordinatorPush>[1] & {
    origin: "auto" | "manual" | "ssh";
    ownerEffectId?: never;
  },
  requestId: string | null,
): Promise<StartCoordinatorPushResult> {
  let started: StartCoordinatorPushResult;
  try {
    started = await startCoordinatorPush(db, input);
  } catch (error) {
    if (error instanceof RepoNotReadyError)
      await recordPushStartRefusal(db, input.taskId, requestId, "access_missing", "access_missing");
    throw error;
  }
  if (!started.started) {
    const cause = pushStartFailureCause(started.reason, input.origin !== "auto");
    if (cause) await recordPushStartRefusal(db, input.taskId, requestId, cause, started.reason);
  }
  return started;
}

export class PullRequestStageError extends Error {
  readonly publicCause: PublicFailureCause;
  readonly forgeDetail: ReturnType<typeof forgeFailureDetail>;

  constructor(error: Error) {
    super(error.message, { cause: error });
    this.name = "PullRequestStageError";
    this.forgeDetail = forgeFailureDetail(error);
    this.publicCause =
      error instanceof RepoNotReadyError ? "access_missing" : providerErrorCause(error);
  }
}

/**
 * Start a push of the coordinator branch when `tasks.dirty` is set. The push
 * runs on the runtime after its pre-push hook; the `git_push` effect records
 * the outcome (artifact and PR, or a `SystemPushFailed` chat row). Benign
 * start refusals append nothing; actionable ones report once per observed state.
 */
export async function pushCoordinatorIfDirty(db: AppDb, taskId: string): Promise<PushResult> {
  const started = await startReportingPush(db, { taskId, origin: "auto" }, null);
  if (!started.started) {
    if (started.reason === "read-only") throw new Error(ADVISORY_WRITE_REFUSAL);
    return { started: false, reason: started.reason };
  }
  await runOwnerEffects(db, [started.effectId]);
  return { started: true };
}

/**
 * Manual push with the project's token (right-sidebar "Push"). Does not need
 * `tasks.dirty`. Throws when the push cannot start, so the tRPC mutation can
 * toast it; the outcome itself lands in task chat.
 */
export async function pushCoordinator(
  db: AppDb,
  taskId: string,
  actorUserId?: string,
  requestId: string = randomUUID(),
): Promise<void> {
  const started = await startReportingPush(
    db,
    { taskId, origin: "manual", actorUserId },
    requestId,
  );
  if (!started.started) {
    throw new Error(started.reason === "read-only" ? ADVISORY_WRITE_REFUSAL : started.reason);
  }
  await runOwnerEffects(db, [started.effectId]);
}

/**
 * Manual push with a user-supplied SSH private key (right-sidebar "Push with
 * SSH key…"). The start command is sent inline because the key is never
 * stored; the `git_push` effect only waits for the outcome. Throws when the
 * push provably did not start.
 *
 * SECURITY: `sshPrivateKey` is forwarded once to the runtime command and is
 * NOT persisted anywhere on this side: no DB write, no event payload, no log
 * line. Callers must not log it.
 */
export async function pushCoordinatorWithSshKey(
  db: AppDb,
  taskId: string,
  sshPrivateKey: SealedEnvelope,
  actorUserId?: string,
  requestId: string = randomUUID(),
  expectedRoute?: { remoteId: string | null; repoUrl: string },
): Promise<void> {
  const started = await startReportingPush(
    db,
    {
      taskId,
      origin: "ssh",
      actorUserId,
      sshAdmission: { binding: sshPrivateKey.bind, expectedRoute },
    },
    requestId,
  );
  if (!started.started) {
    throw new Error(started.reason === "read-only" ? ADVISORY_WRITE_REFUSAL : started.reason);
  }
  const row = await driveGitPush(db, started.pushId, {
    credential: { kind: "ssh", privateKey: sshPrivateKey },
  });
  await runOwnerEffects(db, [started.effectId]);
  if (row?.state === "failed") throw new Error(row.error ?? "push-failed");
}

/**
 * Side-effects that follow a successful push to origin: insert the
 * `branch-pushed` artifact, append the matching ArtifactCreated event, and
 * (idempotently) create the project's PR if none exists yet. A PR failure
 * throws after the push and its artifact are recorded, so the caller retries
 * the whole call.
 *
 * Every settled successful push reaches this function through
 * `applyGitPushOutcome`. The reached effect owns PR creation for a goal.
 */
export async function recordSuccessfulPush(
  db: AppDb,
  taskId: string,
  task: typeof tasks.$inferSelect,
  project: RepoProject,
  coordinator: { id: number; branchName: string },
  headSha: string,
  opts: {
    repositoryHeadAdvance?: boolean;
    /** Landed SSH history is independently owned even when live PR coverage disappears. */
    ssh?: true;
    pullRequestOwnerEffectId?: string | null;
    pushRequestId?: string;
    /** Repository identity frozen by the succeeded push, never a refreshed project. */
    publicationRepository: SourceRepositoryIdentity;
    actor?: GitActor;
    /**
     * The push's owner check. It runs locked inside the artifact transaction,
     * and again before the PR is created and recorded.
     */
    stillOwned?: (tx: AppDbOrTx) => Promise<boolean>;
    stillOwnedForPublication?: (tx: AppDbOrTx) => Promise<boolean>;
  },
): Promise<"recorded" | "not-owned"> {
  const tokenRepo = opts.ssh || task.remoteId ? null : requireRepo(project);
  const artifact = await recordBranchPushArtifact(db, {
    taskId,
    project,
    repository: opts.publicationRepository,
    agentId: coordinator.id,
    branch: coordinator.branchName,
    headSha,
    repositoryHeadAdvance: opts.repositoryHeadAdvance,
    ssh: opts.ssh,
    pinned: !!task.remoteId,
    stillOwned: opts.stillOwned,
  });
  if (artifact === "not-owned") return "not-owned";
  // The pinned continuation needs its own live PR authority, independent of this durable landing.
  if (task.remoteId) return "recorded";
  let stillOwned = opts.stillOwned;
  if (opts.ssh) {
    // PR operations have a separate, live authority requirement; a stored SSH
    // source never authorizes forge publication.
    const expected = opts.publicationRepository;
    const mayPublish = async (tx: AppDbOrTx) => {
      const [current] = await tx
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, project.id))
        .limit(1);
      if (
        !current ||
        current.repoUrl !== expected.repoUrl ||
        current.gitProvider !== expected.provider ||
        !current.forgeRepoId ||
        current.forgeRepoId !== expected.forgeRepoId
      )
        return false;
      const [connection] = await resolveProjectConnections(tx, [current]);
      return (
        connection?.ready === true &&
        connection.kind !== null &&
        (await opts.stillOwnedForPublication?.(tx)) === true
      );
    };
    if (!(await mayPublish(db))) return "recorded" as const;
    stillOwned = mayPublish;
  }
  const repo = tokenRepo ?? requireRepo(project);
  if (
    opts.ssh &&
    (repo.repoUrl !== opts.publicationRepository.repoUrl ||
      project.forgeRepoId !== opts.publicationRepository.forgeRepoId)
  )
    return "recorded" as const;
  return autoCreatePullRequest(
    db,
    taskId,
    task,
    project,
    coordinator,
    repo.defaultBranch,
    headSha,
    stillOwned,
    opts.pullRequestOwnerEffectId,
    opts.actor === undefined ? { userId: task.createdBy } : opts.actor,
    opts.publicationRepository,
    opts.pushRequestId,
  )
    .then((result) => (opts.ssh && result === "not-owned" ? ("recorded" as const) : result))
    .catch(async (error: Error) => {
      if (
        opts.ssh &&
        (error instanceof RoutingRetry ||
          error instanceof FrozenForgeAuthorityStaleError ||
          error instanceof ProjectRepositoryMismatchError ||
          error instanceof RepoNotReadyError ||
          !(await stillOwned?.(db)))
      )
        return "recorded" as const;
      if (
        error instanceof UnsentDispatchContentionError ||
        error instanceof ExternalAdmissionSupersededError ||
        error instanceof EffectLeaseLostError ||
        error instanceof RoutingRetry ||
        error instanceof FrozenForgeAuthorityStaleError ||
        error instanceof ProjectRepositoryMismatchError ||
        isLockContention(error)
      )
        throw error;
      throw new PullRequestStageError(error);
    });
}

/**
 * Record that a branch reached origin at a given sha.
 *
 * Every push writes one of these, including the one inside Result publication,
 * because five branch-to-task lookups in `webhooks.ts` resolve a pipeline
 * through it and the merge-conflict dedup reads its timestamp. Without a row
 * from publication the dedup let the FIRST conflict on a task suppress every
 * later one for good.
 *
 * The artifact row and its `ArtifactCreated` transcript row are written in ONE
 * transaction, because the existence check below makes any gap permanent: a
 * retry after a crash between two transactions would see the artifact, dedupe,
 * and leave the push with no transcript row and no artifact-slice notification
 * for good. Publication happens after commit.
 *
 * The card row is the whole of the mutual exclusion:
 * `artifacts` has no unique constraint for (task, branch, sha), so a manual
 * push racing a publication both reach the existence check and the second to
 * hold the lock sees the first one's row. `reserveArtifactInsert` has already
 * registered a card intent by then, so a dedupe hit cancels it: keeping an unused
 * cursor advances the reconnect high-water with no mutation behind it.
 */
export async function recordBranchPushArtifact(
  db: AppDb,
  input: {
    taskId: string;
    project: RepoProject;
    repository: SourceRepositoryIdentity;
    ssh?: true;
    pinned?: boolean;
    agentId: number;
    branch: string;
    headSha: string;
    /**
     * Re-read under the insert's own lock; the row is written only while this
     * still holds. Publication passes its frozen-attempt check here, so a push
     * whose attempt was invalidated or replaced records nothing at all.
     */
    stillOwned?: (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => Promise<boolean>;
    /** See `insertArtifact`; publication's row never advances the head. */
    repositoryHeadAdvance?: boolean;
  },
): Promise<"recorded" | "exists" | "not-owned"> {
  const branchBase = input.repository.repoUrl.replace(/\.git$/i, "").replace(/\/$/, "");
  const branchSep = input.repository.provider === "gitlab" ? "/-" : "";
  const branchUrl = `${branchBase}${branchSep}/tree/${encodeURIComponent(input.branch)}`;
  const sha = input.headSha.toLowerCase();
  const source = frozenForgeSource(input.repository);
  const checkoutBound = input.ssh ?? input.pinned;
  if (!source || (checkoutBound && !input.stillOwned)) return "not-owned";

  // A new head can invalidate the task's submitted Result inside this
  // transaction; its follow-up work is flushed after commit.
  const postcommit: FrozenResultInvalidationPostcommitCollector = [];
  const boundary = productionTaskEntityMutationBoundary(db);
  const inserted = await db.transaction(async (tx) => {
    await lockProjectRow(tx, input.project.id, "share");
    const [currentProject] = await tx
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, input.project.id));
    if (
      !currentProject ||
      (!checkoutBound &&
        (currentProject.repoUrl !== input.repository.repoUrl ||
          !sameForgeSource(source, await projectForgeSource(tx, currentProject))))
    )
      return "not-owned" as const;
    const reservation = await reserveArtifactInsert(tx, {
      projectId: input.project.id,
      taskId: input.taskId,
    });
    if (input.stillOwned && !(await input.stillOwned(tx))) {
      await cancelTaskCardMutation(tx, reservation.card);
      return "not-owned" as const;
    }
    const [existing] = await tx
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.taskId, input.taskId),
          eq(artifacts.type, "branch-pushed"),
          sql`${artifacts.refData}->>'branch' = ${input.branch}`,
          sql`lower(${artifacts.refData}->>'sha') = ${sha}`,
          sql`${artifacts.refData}->'repository' = ${JSON.stringify({ provider: source.provider, host: source.host, forgeRepoId: source.forgeRepoId })}::jsonb`,
        ),
      )
      .limit(1);
    if (existing) {
      if (!checkoutBound) await demandPushedResultCi(tx, currentProject, input.taskId, sha, source);
      await cancelTaskCardMutation(tx, reservation.card);
      return "exists" as const;
    }
    const id = ulid();
    await insertArtifact(
      tx,
      {
        id,
        taskId: input.taskId,
        agentId: input.agentId,
        type: "branch-pushed",
        title: input.branch,
        refData: withPrArtifactRepository(
          {
            sha,
            branch: input.branch,
            message: `Pushed ${input.branch}`,
          },
          source,
        ),
      },
      {
        reservation,
        repositoryHeadAdvance: input.repositoryHeadAdvance,
        resultInvalidationPostcommit: postcommit,
      },
    );
    const event = await insertTaskEventRow(tx, {
      taskId: input.taskId,
      agentId: input.agentId,
      eventType: "ArtifactCreated",
      source: "system",
      payload: {
        type: "ArtifactCreated",
        artifactType: "branch-pushed",
        title: input.branch,
        ...(input.ssh ? {} : { url: branchUrl }),
        artifactId: id,
      },
    });
    if (!checkoutBound) await demandPushedResultCi(tx, currentProject, input.taskId, sha, source);
    // Invalidation and the artifact share one cursor, including any repair notice and validation stop.
    const publication =
      postcommit.length > 0
        ? await boundary.captureCommittedBatchInTransaction(tx, [
            {
              taskId: input.taskId,
              sources: [
                "artifacts",
                "artifacts.detail",
                "reducer",
                "result_attempts",
                "validations",
                "todos",
                "agents",
                "task_effects",
              ],
            },
          ])
        : null;
    return { event, publication };
  });
  if (typeof inserted === "string") return inserted;
  if (inserted.publication) {
    await boundary.settle(Promise.resolve(inserted.publication), [input.taskId]);
  }
  if (inserted.event) await publishInsertedTaskEvent(db, inserted.event);
  if (postcommit.length > 0) {
    await flushFrozenResultInvalidationPostcommit(db, postcommit);
  }
  return "recorded";
}

async function autoCreatePullRequest(
  db: AppDb,
  taskId: string,
  task: typeof tasks.$inferSelect,
  project: RepoProject,
  coordinator: { id: number; branchName: string },
  /** The project's default branch, already narrowed by `recordSuccessfulPush`. */
  defaultBranch: string,
  pushedHeadSha: string,
  /**
   * The push's owner check, run before the provider calls and locked inside
   * the PR artifact's transaction. A displaced owner opens and records no PR,
   * and the call returns `not-owned`.
   */
  stillOwned?: (tx: AppDbOrTx) => Promise<boolean>,
  ownerEffectId?: string | null,
  actor: GitActor = { userId: task.createdBy },
  publicationRepository?: SourceRepositoryIdentity,
  pushRequestId?: string,
): Promise<"recorded" | "not-owned"> {
  if (task.codeTarget !== null) return "recorded";
  const state = await readTaskLifecycleState(db, taskId);
  if (!state || state.phase === "closed") return "not-owned";
  // Goal branches reach origin between waves. At assessment, the current
  // reached effect owns PR creation, including when an earlier automatic
  // push finishes after progress reaches 100.
  if (task.kind === "goal") {
    if (state.phase !== "assess") return "recorded";
    const owner = await loadGoalPublicationOwner(db, taskId, state.cycle);
    if (owner && owner.id !== ownerEffectId) return "recorded";
  }

  if (!publicationRepository) throw new Error("Frozen repository identity required");

  const prepared = await preparePublicationFence(db, project.id, publicationRepository);
  const fenceProviderIo = () => db.transaction((tx) => fencePublicationFence(tx, prepared));
  if (
    prepared.repository.forgeRepoId !== project.forgeRepoId ||
    prepared.repository.provider !== project.gitProvider ||
    prepared.repository.repoUrl !== project.repoUrl
  )
    throw new RoutingRetry("connection_changed");
  const title = automaticPullRequestTitle(task);
  // Guard: skip if an *open* PR artifact already exists for this specific branch.
  // Matching by headBranch (stored in refData) lets a follow-up push on a
  // fresh branch (e.g. coordinator-followup-1) open its own PR even when an
  // earlier PR artifact (for the now-merged original branch) is still on the
  // task. Legacy artifacts without headBranch return NULL from the JSONB
  // extract so they never block a new PR.
  //
  // Exception (merge-while-running): if the branch's most-recent PR was already
  // MERGED — the user merged it while the coordinator kept working and folded in
  // extra work — pushing more commits to the (recreated) branch must open a NEW
  // PR, since the merged one won't reflect the follow-up work. We detect the
  // merge via the WebhookPrMerged event recorded by provider reconciliation and fall
  // through to create a fresh PR. Once created, the new (open) PR becomes the
  // latest artifact for the branch with no merge event, so subsequent pushes
  // skip again — no duplicate PRs.
  const existing = await db
    .select({
      id: artifacts.id,
      prNumber: artifacts.prNumber,
      prUrl: artifacts.prUrl,
      refData: artifacts.refData,
    })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, taskId),
        eq(artifacts.type, "pr"),
        sql`${artifacts.refData}->>'headBranch' = ${coordinator.branchName}`,
      ),
    )
    // ulid `id` as a monotonic tiebreak so "latest wins" holds even if two PR
    // artifacts on the same branch share a createdAt timestamp.
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
    .limit(1);
  const latestPr = existing[0];
  if (latestPr) {
    // No PR number to correlate a merge event against (legacy/hand-seeded rows
    // only — push-created artifacts always set it): keep the old skip behavior.
    if (latestPr.prNumber == null) return "recorded";
    const mergedReceipt = await db
      .select({ id: providerEventReceipts.id })
      .from(providerEventReceipts)
      .where(
        and(
          eq(providerEventReceipts.taskId, taskId),
          eq(providerEventReceipts.eventKind, "pull_request_merged"),
          eq(providerEventReceipts.providerSubjectNumber, latestPr.prNumber),
          ne(providerEventReceipts.resolution, "ignored"),
        ),
      )
      .limit(1);
    // Latest PR for this branch is still open (or closed-unmerged) — the push
    // updates it in place, so no new PR is needed.
    if (mergedReceipt.length === 0) {
      if (stillOwned && !(await stillOwned(db))) return "not-owned";
      if (!latestPr.prUrl) throw new Error("Pull request URL required");
      if (!authorizesPrArtifactRepository(latestPr, prepared.repository))
        throw new Error("PR artifact repository changed");
      const provider = await createGitProviderForProject(db, {
        projectId: project.id,
        taskId,
        actor,
        expectedRepository: prepared.repository,
      });
      await fenceProviderIo();
      const observed = await provider.getPullRequestStatus({ number: latestPr.prNumber });
      if (
        !authorizesPrArtifactRepository(latestPr, prepared.repository, observed) ||
        !taskRepositoryPullRequest(observed, prepared.repository.forgeRepoId)
      )
        throw new Error("PR artifact repository changed");
      await db.transaction(async (tx) => {
        await fencePublicationFence(tx, prepared);
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .for(TASK_ROW_LOCK);
        const [current] = await tx.select().from(artifacts).where(eq(artifacts.id, latestPr.id));
        if (!current || !authorizesPrArtifactRepository(current, prepared.repository, observed))
          throw new Error("PR artifact repository changed");
      });
      const attached = await recordPullRequestArtifact(db, {
        taskId,
        projectId: project.id,
        agentId: coordinator.id,
        branch: coordinator.branchName,
        title,
        prepared,
        task,
        pr: { ...observed, headSha: pushedHeadSha },
        stillOwned,
      });
      if (attached === "not-owned") return attached;
      await onPullRequestReady(db, {
        expectedRepository: prepared.repository,
        projectId: project.id,
        taskId,
        actor,
        pullRequest: { number: latestPr.prNumber },
        created: false,
      });
      return "recorded";
    }
  }

  if (stillOwned && !(await stillOwned(db))) return "not-owned";

  // Past this point a PR is needed. Errors propagate to the push's owner
  // effect (`git_push` or `goal_reached_publish`), which retries. The retry
  // finds the settled push row, pushes nothing, and lands here again.
  const gitProvider = await createGitProviderForProject(db, {
    projectId: project.id,
    taskId: task.id,
    actor,
    expectedRepository: prepared.repository,
  });
  const baseBranch = taskBaseBranch(task, { defaultBranch });

  // The provider is checked before creating, the same way Result publication
  // does it. A crash after `createPullRequest` succeeded and before the
  // artifact commit leaves an open PR on the provider with no local row; the
  // retry adopts it. Both providers refuse a second open PR for one head/base
  // pair, so creating again would fail on every retry. A merged PR the provider
  // still lists as open is the one the merge-while-running case moves past.
  const mergedPrNumber = latestPr?.prNumber ?? null;
  await fenceProviderIo();
  const adopted = (await findBranchPullRequests(gitProvider, coordinator.branchName, baseBranch))
    .filter(
      (candidate) =>
        candidate.headBranch === coordinator.branchName &&
        candidate.targetBranch === baseBranch &&
        taskRepositoryPullRequest(candidate, prepared.repository.forgeRepoId) &&
        candidate.state === "open" &&
        candidate.number !== mergedPrNumber,
    )
    .sort((left, right) => left.number - right.number)[0];

  const owner = {
    taskId,
    cycle: state.cycle,
    ownerKey: `push:${pushRequestId ?? `${coordinator.id}:${pushedHeadSha}`}`,
    pushRequestId,
    prepared,
    headBranch: coordinator.branchName,
    baseBranch,
    headSha: pushedHeadSha,
  };
  const owns = async (tx: import("@/server/task-state/tx").Tx) =>
    stillOwned ? stillOwned(tx) : true;
  let pr: import("@/server/git/schemas").CreatePullRequestResult;
  if (adopted) {
    if (!(await recordAdoptedPr(db, owner, adopted, owns))) return "not-owned";
    pr = adopted;
  } else {
    const body = await composeTaskPullRequestBody(db, task);
    const admitted = await db.transaction((tx) => admitPrCreate(tx, owner, owns));
    if (!admitted?.prEvidence) return "not-owned";
    let acknowledgedCreate = false;
    try {
      const created = await gitProvider.createPullRequest(
        {
          headBranch: coordinator.branchName,
          baseBranch,
          title,
          body,
        },
        { deadlineAt: Date.parse(admitted.prEvidence.deadlineAt) },
      );
      acknowledgedCreate = true;
      pr = await verifyCreatedPullRequest(
        gitProvider,
        created,
        prepared.repository.forgeRepoId,
        coordinator.branchName,
        baseBranch,
      );
      await recordCreatedPr(db, admitted, pr);
    } catch (error) {
      if (!acknowledgedCreate && error instanceof Error && isPrMutationKnownUnsent(error))
        await markPrCreateUnsent(db, admitted);
      throw error;
    }
  }
  const currentState = await readTaskLifecycleState(db, taskId);
  if (currentState?.phase === "closed" || currentState?.cycle !== owner.cycle) return "not-owned";

  await fenceProviderIo();
  await onPullRequestReady(db, {
    expectedRepository: prepared.repository,
    projectId: project.id,
    taskId,
    actor,
    pullRequest: pr,
    created: !adopted,
  });
  return recordPullRequestArtifact(db, {
    taskId,
    projectId: project.id,
    agentId: coordinator.id,
    branch: coordinator.branchName,
    title,
    pr,
    stillOwned,
    prepared,
    task,
  });
}

/** The reached publication still belongs to this goal execution cycle. */
export async function ownsReachedGoalPush(
  db: AppDbOrTx,
  effect: { id: string; taskId: string; originCycle: number },
  task: Pick<typeof tasks.$inferSelect, "kind" | "progressPct">,
): Promise<boolean> {
  if (task.kind !== "goal" || task.progressPct !== 100) return false;
  const state = await readTaskLifecycleState(db, effect.taskId);
  return (
    state?.phase === "assess" &&
    state.cycle === effect.originCycle &&
    (await loadGoalPublicationOwner(db, effect.taskId, state.cycle))?.id === effect.id
  );
}

export async function composeTaskPullRequestBody(
  db: AppDbOrTx,
  task: Pick<typeof tasks.$inferSelect, "id" | "number">,
  summary?: string,
): Promise<string> {
  const [plan] = await db
    .select({ content: plans.content })
    .from(plans)
    .where(eq(plans.taskId, task.id))
    .orderBy(desc(plans.id))
    .limit(1);
  const origin = resolveUsableExternalPublicOrigin();
  const taskTarget = origin ? await buildTaskTarget(db, task.id) : null;
  const taskUrl = origin && taskTarget ? externalUrlFor(taskTarget, getUrlPolicy(), origin) : null;
  return composePrBody({ taskUrl, number: task.number, planContent: plan?.content, summary });
}

/** Automatic publication identifies the task and its title. */
export function automaticPullRequestTitle(
  task: Pick<typeof tasks.$inferSelect, "number" | "title">,
): string {
  return `unc #${String(task.number)}: ${task.title}`;
}

const PROVIDER_LOOKUP_TIMEOUT_MS = 20_000;

async function findBranchPullRequests(
  provider: Awaited<ReturnType<typeof createGitProviderForProject>>,
  headBranch: string,
  baseBranch: string,
): Promise<PullRequestStatus[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, PROVIDER_LOOKUP_TIMEOUT_MS);
  try {
    return await provider.findPullRequests({
      headBranch,
      baseBranch,
      deadlineAt: Date.now() + PROVIDER_LOOKUP_TIMEOUT_MS,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Write the `pr` artifact and its `ArtifactCreated` transcript row in ONE
 * transaction. Separate writes would let an event failure leave the artifact
 * behind, and the retry's local dedup would then skip the event for good.
 * The existence check under the card lock covers two pushes that both adopted
 * or created the same PR.
 */
interface RequestArtifactInput {
  taskId: string;
  projectId: string;
  agentId: number;
  branch: string;
  title: string;
  task: typeof tasks.$inferSelect;
  prepared: PreparedPublicationFence | PinnedFence;
  pr: { id: string; number: number; webUrl: string; headSha: string };
  /** Locked owner check; a displaced owner records nothing (`not-owned`). */
  stillOwned?: (tx: AppDbOrTx) => Promise<boolean>;
}

/** The caller holds the task, request and serial locks through its own commit. */
export async function upsertRequestArtifact(
  tx: Tx,
  input: RequestArtifactInput,
  reservation: ArtifactInsertReservation,
  postcommit: FrozenResultInvalidationPostcommitCollector,
  designation: boolean,
) {
  const { pr } = input;
  async function adopted(artifactId: string) {
    if (designation || !("owner" in input.prepared)) return;
    const { admitEvidence, retirePinnedRequests } =
      await import("@/server/integrations/forge/ci-demand");
    await admitEvidence(tx, { taskId: input.taskId, sha: pr.headSha, artifactId });
    await retirePinnedRequests(tx, input.taskId);
  }
  const providerTargetBranch = "owner" in input.prepared ? input.prepared.owner.baseBranch : null;
  if ("owner" in input.prepared) {
    const evidence = await pinnedEvidence(tx, input.prepared);
    if (
      evidence.kind !== "known" ||
      !evidence.operationId ||
      evidence.id !== pr.id ||
      evidence.number !== pr.number ||
      evidence.url !== pr.webUrl
    )
      throw new Error("Request evidence changed");
  }
  const [existing] = await tx
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, input.taskId),
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, pr.number),
        sql`${artifacts.refData}->>'providerId' = ${pr.id}`,
        sql`${artifacts.refData}->>'headBranch' = ${input.branch}`,
      ),
    )
    .limit(1);
  if (existing) {
    const exactRepository = authorizesPrArtifactRepository(existing, input.prepared.repository, pr);
    if (!exactRepository) {
      // A logical-host artifact requires the same completed legacy journal
      // and verified adoption under the final task and branch locks.
      const evidence = "owner" in input.prepared ? await pinnedEvidence(tx, input.prepared) : null;
      if (
        evidence?.kind !== "known" ||
        !evidence.operationId ||
        evidence.id !== pr.id ||
        evidence.number !== pr.number ||
        evidence.url !== pr.webUrl
      )
        throw new Error("PR artifact repository changed");
    }
    if (
      exactRepository &&
      providerTargetBranch &&
      existing.refData.headSha === pr.headSha &&
      existing.refData.providerTargetBranch !== providerTargetBranch
    ) {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Caller captures the exact adoption in the reserved task card transaction.
      await tx
        .update(artifacts)
        .set({
          refData: { ...existing.refData, providerTargetBranch },
        })
        .where(eq(artifacts.id, existing.id));
      await adopted(existing.id);
      if (!designation) await recordTaskCardUpsert(tx, reservation.card);
      return "advanced" as const;
    }
    if (providerTargetBranch && existing.refData.headSha !== pr.headSha) {
      await beforeTagOwnerChange(tx, [input.taskId]);
      // Only the exact live request and landing can replace head-specific state.
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Caller captures artifacts and artifacts.detail in this transaction.
      await tx
        .update(artifacts)
        .set({
          ciNextCheckAt: null,
          ciClaimToken: null,
          ciClaimUntil: null,
          ciReconcileHead: null,
          mergeabilityNextCheckAt: null,
          mergeabilityClaimToken: null,
          mergeabilityClaimUntil: null,
          mergeabilityCheckAttempts: 0,
          refData: withPrArtifactRepository(
            {
              ...(existing.refData.excludedTagCi && {
                excludedTagCi: existing.refData.excludedTagCi,
              }),
              providerId: pr.id,
              headBranch: input.branch,
              headSha: pr.headSha,
              providerTargetBranch,
            },
            input.prepared.repository,
          ),
        })
        .where(eq(artifacts.id, existing.id));
      await adopted(existing.id);
      if (!designation) await recordTaskCardUpsert(tx, reservation.card);
      return "advanced" as const;
    }
    // CI-only changes need a live cursor, not the unused artifact reservation.
    if (!designation) await cancelTaskCardMutation(tx, reservation.card);
    await adopted(existing.id);
    return null;
  }
  const id = ulid();
  await insertArtifact(
    tx,
    {
      id,
      taskId: input.taskId,
      agentId: input.agentId,
      type: "pr",
      title: input.title,
      refData: withPrArtifactRepository(
        providerTargetBranch
          ? {
              providerId: pr.id,
              headBranch: input.branch,
              headSha: pr.headSha,
              providerTargetBranch,
            }
          : await withTaskMergeabilityHead(
              tx,
              input.taskId,
              {},
              { providerId: pr.id, headBranch: input.branch, headSha: pr.headSha },
            ),
        input.prepared.repository,
      ),
      prNumber: pr.number,
      prUrl: pr.webUrl,
    },
    {
      reservation,
      deferCardPublication: designation,
      resultInvalidationPostcommit: postcommit,
      stagedPr: providerTargetBranch ? true : undefined,
    },
  );
  await adopted(id);
  if (!providerTargetBranch) await armMergeabilityRecheck(tx, id);
  return await insertTaskEventRow(tx, {
    taskId: input.taskId,
    agentId: input.agentId,
    eventType: "ArtifactCreated",
    source: "system",
    payload: {
      type: "ArtifactCreated",
      artifactType: "pr",
      title: `PR #${String(pr.number)}: ${input.title}`,
      subtitle: input.branch,
      url: pr.webUrl,
      artifactId: id,
    },
  });
}

async function recordPullRequestArtifact(
  db: AppDb,
  input: RequestArtifactInput,
): Promise<"recorded" | "not-owned"> {
  const boundary = productionTaskEntityMutationBoundary(db);
  const postcommit: FrozenResultInvalidationPostcommitCollector = [];
  const inserted = await db.transaction(async (tx) => {
    if ("owner" in input.prepared) {
      const live = await lockPinnedPublication(tx, input.prepared);
      if (live.mode === "skip_goal_owner") throw new PinnedGoalOwnerRefusal(live.mode);
      if (live.mode !== "publish") return "not-owned" as const;
    } else await fencePublicationFence(tx, input.prepared);
    // `stillOwned` locks the project; it goes before the task card lock.
    if (input.stillOwned) await lockProjectRow(tx, input.projectId, "share");
    const reservation = await reserveArtifactInsert(tx, {
      projectId: input.projectId,
      taskId: input.taskId,
    });
    // The provider PR exists by now. An owner that moved during the provider
    // calls gets no local record of it; the check holds its locks through the
    // insert.
    const liveState = await readTaskLifecycleState(tx, input.taskId);
    if (liveState?.phase === "closed" || (input.stillOwned && !(await input.stillOwned(tx)))) {
      await cancelTaskCardMutation(tx, reservation.card);
      return "not-owned" as const;
    }
    const result = await upsertRequestArtifact(tx, input, reservation, postcommit, false);
    if (result !== "advanced") return result;
    return {
      publication: await boundary.captureCommittedBatchInTransaction(tx, [
        {
          taskId: input.taskId,
          sources: ["artifacts", "artifacts.detail"],
        },
      ]),
    };
  });
  if (inserted === "not-owned") return "not-owned";
  if (!inserted) return "recorded";

  if ("publication" in inserted) {
    await boundary.settle(Promise.resolve(inserted.publication), [input.taskId]);
    return "recorded";
  }
  // The ArtifactCreated row carries the `artifacts` slice refresh.
  await publishInsertedTaskEvent(db, inserted);
  if (postcommit.length > 0) {
    await flushFrozenResultInvalidationPostcommit(db, postcommit);
  }
  return "recorded";
}

/** @public Explicit post-landing integration seam. Result owns its later designation transaction. */
export async function continuePinnedPublication(
  db: AppDb,
  source: PublicationSource,
  prepared?: PinnedFence,
): Promise<PinnedOutcome> {
  const mode = await db.transaction((tx) => pinnedGoalMode(tx, source));
  if (mode === "skip_goal_owner" || mode === "defer_goal_owner") return { kind: mode };
  let f: PinnedFence;
  try {
    f = prepared ?? (await preparePinnedFence(db, source));
  } catch (error) {
    if (error instanceof CoverageChangedError) {
      const current = await db.transaction((tx) => pinnedGoalMode(tx, source));
      if (current !== "publish")
        return { kind: current === "inspect" ? "defer_goal_owner" : current };
    }
    throw error;
  }
  const live = await db.transaction((tx) => lockPinnedPublication(tx, f));
  if (live.mode === "defer_goal_owner" || live.mode === "skip_goal_owner")
    return { kind: live.mode };
  const title = automaticPullRequestTitle(live.task);
  try {
    const outcome = await ensurePinnedRequest(db, f, title, () =>
      composeTaskPullRequestBody(db, live.task),
    );
    if (outcome.kind !== "ready" || source.producer.kind === "result") return outcome;
    const recorded = await recordPullRequestArtifact(db, {
      taskId: source.taskId,
      projectId: source.projectId,
      task: live.task,
      agentId: source.coordinatorAgentId,
      branch: source.headBranch,
      title,
      prepared: f,
      pr: outcome.status,
    });
    if (recorded === "not-owned") return { kind: "blocked" };
    await onPinnedRequestReady(db, f, outcome.operationId, outcome.status.number);
    return outcome;
  } catch (error) {
    if (error instanceof PinnedGoalOwnerRefusal) return { kind: error.outcome };
    throw error;
  }
}
