import { beforeTagOwnerChange } from "@/server/integrations/forge/tag-owner";
import { withUnsentDispatchContention } from "@/server/task-state/effects/lock-contention";
import { hasLimitedLockWaits, withLimitedLockWaits } from "@/server/runtime/authority-gate";
import { withoutSchedulerAdmission } from "@/server/scheduler/admission-context";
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
import { getUrlPolicy } from "@/server/routing/url-policy";
import { externalUrlFor } from "@/lib/tenant-host";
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
import { pinnedEvidence } from "./results/pr-operation-ledger";
import { flushFrozenResultInvalidationPostcommit } from "@/server/engine/results/invalidation";

import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";

import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { frozenForgeSource } from "@/server/git/source-authority";
import type { SourceRepositoryIdentity } from "@/server/db/json-types";
import { authorizesPrArtifactRepository, withPrArtifactRepository } from "./pr-artifact-repository";
import type { SealedEnvelope } from "@/lib/sealed-secret";
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { insertArtifact, reserveArtifactInsert } from "@/server/engine/artifacts";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { artifacts, gitPushRequests, plans, tasks } from "@/server/db/schema";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import { composePrBody } from "@/server/engine/pr-body";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import { buildTaskTarget } from "@/server/routing/task-url";
import { RepoNotReadyError } from "@/server/engine/repo";
import { insertTaskEventRow, publishInsertedTaskEvent } from "@/server/engine/events";
import { cancelTaskCardMutation } from "@/server/task-state/card-publication";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { FrozenResultInvalidationPostcommitCollector } from "@/server/engine/results/invalidation";
import {
  driveGitPush,
  runOwnerEffects,
  startCoordinatorPush,
  type StartCoordinatorPushResult,
} from "@/server/engine/git-push-requests";
import { admitEvidence, retirePinnedRequests } from "@/server/integrations/forge/ci-demand";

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
  expectedRoute?: { remoteId: string; repoUrl: string },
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
 * Record a push that landed on origin: insert the `branch-pushed` artifact and
 * append the matching ArtifactCreated event.
 *
 * Every settled successful push reaches this function through
 * `applyGitPushOutcome`, which opens the pull request afterwards.
 */
export async function recordSuccessfulPush(
  db: AppDb,
  taskId: string,
  project: { id: string },
  coordinator: { id: number; branchName: string },
  headSha: string,
  opts: {
    repositoryHeadAdvance?: boolean;
    /** Landed SSH history is independently owned even when live PR coverage disappears. */
    ssh?: true;
    /** Repository identity frozen by the succeeded push, never a refreshed project. */
    publicationRepository: SourceRepositoryIdentity;
    /** The push's owner check. It runs locked inside the artifact transaction. */
    stillOwned: (tx: AppDbOrTx) => Promise<boolean>;
  },
): Promise<"recorded" | "not-owned"> {
  const artifact = await recordBranchPushArtifact(db, {
    taskId,
    project,
    repository: opts.publicationRepository,
    agentId: coordinator.id,
    branch: coordinator.branchName,
    headSha,
    repositoryHeadAdvance: opts.repositoryHeadAdvance,
    ssh: opts.ssh,
    stillOwned: opts.stillOwned,
  });
  return artifact === "not-owned" ? "not-owned" : "recorded";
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
    project: { id: string };
    repository: SourceRepositoryIdentity;
    ssh?: true;
    agentId: number;
    branch: string;
    headSha: string;
    /**
     * Re-read under the insert's own lock; the row is written only while this
     * still holds. Publication passes its frozen-attempt check here, so a push
     * whose attempt was invalidated or replaced records nothing at all.
     */
    stillOwned: (tx: Tx) => Promise<boolean>;
    /** See `insertArtifact`; publication's row never advances the head. */
    repositoryHeadAdvance?: boolean;
  },
): Promise<"recorded" | "exists" | "not-owned"> {
  const branchBase = input.repository.repoUrl.replace(/\.git$/i, "").replace(/\/$/, "");
  const branchSep = input.repository.provider === "gitlab" ? "/-" : "";
  const branchUrl = `${branchBase}${branchSep}/tree/${encodeURIComponent(input.branch)}`;
  const sha = input.headSha.toLowerCase();
  const source = frozenForgeSource(input.repository);
  if (!source) return "not-owned";

  // A new head can invalidate the task's submitted Result inside this
  // transaction; its follow-up work is flushed after commit.
  const postcommit: FrozenResultInvalidationPostcommitCollector = [];
  const boundary = productionTaskEntityMutationBoundary(db);
  const inserted = await db.transaction(async (tx) => {
    await lockProjectRow(tx, input.project.id, "share");
    const reservation = await reserveArtifactInsert(tx, {
      projectId: input.project.id,
      taskId: input.taskId,
    });
    if (!(await input.stillOwned(tx))) {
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
  // Committed: no later attempt repeats what follows, so it does not limit its lock waits.
  db = withoutSchedulerAdmission(db);
  if (inserted.publication) {
    await boundary.settle(Promise.resolve(inserted.publication), [input.taskId]);
  }
  if (inserted.event) await publishInsertedTaskEvent(db, inserted.event);
  if (postcommit.length > 0) {
    await flushFrozenResultInvalidationPostcommit(db, postcommit);
  }
  return "recorded";
}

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

interface RequestArtifactInput {
  taskId: string;
  projectId: string;
  agentId: number;
  branch: string;
  title: string;
  task: typeof tasks.$inferSelect;
  prepared: PinnedFence;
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
    if (designation) return;
    await admitEvidence(tx, { taskId: input.taskId, sha: pr.headSha, artifactId });
    await retirePinnedRequests(tx, input.taskId);
  }
  const providerTargetBranch = input.prepared.owner.baseBranch;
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
      const evidence = await pinnedEvidence(tx, input.prepared);
      if (
        evidence.kind !== "known" ||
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
        { providerId: pr.id, headBranch: input.branch, headSha: pr.headSha, providerTargetBranch },
        input.prepared.repository,
      ),
      prNumber: pr.number,
      prUrl: pr.webUrl,
    },
    {
      reservation,
      deferCardPublication: designation,
      resultInvalidationPostcommit: postcommit,
      stagedPr: true,
    },
  );
  await adopted(id);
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
    const live = await lockPinnedPublication(tx, input.prepared);
    if (live.mode === "skip_goal_owner") throw new PinnedGoalOwnerRefusal(live.mode);
    if (live.mode !== "publish") return "not-owned" as const;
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

  // Committed: no later attempt repeats what follows, so it does not limit its lock waits.
  db = withoutSchedulerAdmission(db);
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

/**
 * @public Explicit post-landing integration seam. Result owns its later designation transaction.
 * A lock busy for 2 s throws as contention; the caller's effect runs the whole step again.
 */
export async function continuePinnedPublication(
  root: AppDb,
  source: PublicationSource,
  prepared?: PinnedFence,
): Promise<PinnedOutcome> {
  const db = hasLimitedLockWaits(root) ? root : withLimitedLockWaits(root);
  const prepare = <T>(run: () => Promise<T>) =>
    withUnsentDispatchContention("pinned request preparation", run);
  const mode = await prepare(() => db.transaction((tx) => pinnedGoalMode(tx, source)));
  if (mode === "skip_goal_owner" || mode === "defer_goal_owner") return { kind: mode };
  let f: PinnedFence;
  try {
    f = prepared ?? (await prepare(() => preparePinnedFence(db, source)));
  } catch (error) {
    if (error instanceof CoverageChangedError) {
      const current = await prepare(() => db.transaction((tx) => pinnedGoalMode(tx, source)));
      if (current !== "publish")
        return { kind: current === "inspect" ? "defer_goal_owner" : current };
    }
    throw error;
  }
  const live = await prepare(() => db.transaction((tx) => lockPinnedPublication(tx, f)));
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
