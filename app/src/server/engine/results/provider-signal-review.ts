import { loadGoalPublicationOwner } from "@/server/task-state/effects/goal-publication-owner";
import { lockProjectCoverage, lockRemoteFenceTarget } from "@/server/git/remote-connection";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { sameForgeSource } from "@/server/git/source-authority";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { canonicalRepoUrl, pullRequestBelongsToRepository } from "@/server/git/repo-url";
import {
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
  retryResultReviewPreparation,
} from "./review-locks";
import {
  assertAccountNotDeleting,
  lockAccountDeletionAuthority,
} from "@/server/db/account-deletion-authority";
import { lockDocumentBindingAuthorities } from "@/server/integrations/provider-sync-storage";
import { ResultReviewPreparationStaleError } from "../validation-cancellation-errors";
import type { Tx } from "@/server/task-state/tx";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  resultAttemptPublications,
  tasks,
  projects,
  gitPushRequests,
  taskEffects,
  resultAttempts,
  taskResults,
  taskStates,
} from "@/server/db/schema";
import {
  requestResultChangesAs,
  requestResultChangesAsInTransaction,
  publishResultReviewPostcommit,
  requestResultChangesInTransaction,
  type ResultChangesPostCommit,
} from "./review";
export type ProviderSignalReviewPostCommit = ResultChangesPostCommit;
export function publishProviderSignalReviewPostCommit(
  db: AppDb,
  postCommit: ProviderSignalReviewPostCommit,
): Promise<void> {
  return publishResultReviewPostcommit(db, postCommit);
}
export interface ProviderSignalReviewOptions {
  feedback?: "queue" | "none";
}

export interface ProviderSignalReviewInput {
  taskId: string;
  prNumber: number;
  repository?: CiReviewRepository;
  /** Fence a pending CI decision to the attempt that owns it. */
  expectedAttemptId?: string;
  /** Head the signal was computed for; a signal without one decides nothing. */
  headSha: string | null | undefined;
  feedback: string;
  commandId: string;
  onQueued?: (tx: Tx) => Promise<void>;
  beforeReview?: (tx: Tx) => Promise<void>;
}

/** Authenticated repository identity frozen before CI work is queued. */
export interface CiReviewRepository {
  provider: "github" | "gitlab";
  host: string;
  forgeRepoId: string;
  repoUrl: string;
  pullRequestId?: string;
}
function matchesRepository(
  source: CiReviewRepository,
  repository: { provider: string; repoUrl: string; forgeRepoId: string | null },
) {
  return (
    repository.forgeRepoId !== null &&
    sameForgeSource(
      {
        provider: repository.provider as CiReviewRepository["provider"],
        forgeRepoId: repository.forgeRepoId,
        host: new URL(canonicalRepoUrl(repository.repoUrl)).host,
      },
      source,
    )
  );
}

/** Caller holds the task lock for any mutation authorized by this evidence. */
export async function matchesFrozenCiRepository(
  db: AppDb | Tx,
  input: {
    taskId: string;
    attemptId?: string;
    headSha: string;
    repository: CiReviewRepository;
    publication?: typeof resultAttemptPublications.$inferSelect;
    pendingSubmission?: boolean;
  },
): Promise<boolean> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId));
  if (!task) return false;
  const source = input.repository;
  let publication = input.publication;
  if (!publication && input.pendingSubmission === undefined) {
    [publication] = await db
      .select({ publication: resultAttemptPublications })
      .from(taskResults)
      .innerJoin(
        resultAttemptPublications,
        and(
          eq(resultAttemptPublications.taskId, taskResults.taskId),
          eq(resultAttemptPublications.attemptId, taskResults.currentAttemptId),
        ),
      )
      .where(
        and(
          eq(taskResults.taskId, input.taskId),
          sql`lower(${resultAttemptPublications.submittedHeadSha}) = ${input.headSha.toLowerCase()}`,
        ),
      )
      .limit(1)
      .then((rows) => rows.map((row) => row.publication));
  }
  if (
    publication &&
    !sameForgeSource(
      {
        ...source,
        provider: publication.provider,
        pullRequestId: publication.providerPullRequestId,
      },
      source,
    )
  )
    return false;
  const target = task.codeTarget?.repository;
  if (target) {
    return (
      matchesRepository(source, target) &&
      (!publication ||
        pullRequestBelongsToRepository(
          publication.providerPullRequestUrl,
          target.repoUrl,
          source.provider,
        ) ||
        pullRequestBelongsToRepository(
          publication.providerPullRequestUrl,
          source.repoUrl,
          source.provider,
        ))
    );
  }
  // A reached goal lands the reviewed head under the cycle's goal effect.
  // Its Result inspects that landing rather than issuing another push.
  let goalOwner;
  if (publication && task.kind === "goal" && task.remoteId) {
    const [attempt] = await db
      .select({ cycle: resultAttempts.cycle })
      .from(resultAttempts)
      .where(and(eq(resultAttempts.id, publication.attemptId), eq(resultAttempts.taskId, task.id)));
    if (attempt) goalOwner = await loadGoalPublicationOwner(db, task.id, attempt.cycle);
  }
  const pushes = await db
    .select({ push: gitPushRequests })
    .from(gitPushRequests)
    .leftJoin(taskEffects, eq(taskEffects.id, gitPushRequests.ownerEffectId))
    .where(
      and(
        eq(gitPushRequests.taskId, input.taskId),
        eq(gitPushRequests.state, "succeeded"),
        sql`lower(${gitPushRequests.headSha}) = ${input.headSha.toLowerCase()}`,
        publication && goalOwner
          ? and(
              eq(gitPushRequests.ownerEffectId, goalOwner.id),
              eq(gitPushRequests.origin, "goal"),
              eq(gitPushRequests.projectId, publication.projectId),
              eq(gitPushRequests.branch, publication.headBranch),
              eq(gitPushRequests.defaultBranch, publication.baseBranch),
              eq(gitPushRequests.headSha, publication.submittedHeadSha),
              sql`${gitPushRequests.credentialFence}->'checkout' is not null`,
            )
          : publication
            ? sql`${taskEffects.payload}->>'attemptId' = ${publication.attemptId} and ${taskEffects.payload}->>'publicationCommandId' = ${publication.publicationCommandId}`
            : undefined,
      ),
    );
  if (
    pushes.some(
      ({ push }) =>
        matchesRepository(source, {
          provider: push.gitProvider,
          repoUrl: push.repoUrl,
          forgeRepoId: push.forgeRepoId,
        }) &&
        (!publication ||
          pullRequestBelongsToRepository(
            publication.providerPullRequestUrl,
            push.repoUrl,
            source.provider,
          )),
    )
  )
    return true;
  // Pending submission demand freezes its authority on the repository-keyed aggregate.
  return !publication && input.pendingSubmission === true;
}

/** The project writer fence precedes the task/review prefix. Delayed CI cannot acquire a new source. */
async function lockCiReviewProject(
  tx: Tx,
  owner: { taskId: string; projectId: string; accountId: string; remoteId: string },
  repository: CiReviewRepository,
): Promise<boolean> {
  const { taskId, ...ref } = owner;
  await lockProjectCoverage(tx, ref.accountId, [ref.projectId]);
  await lockRemoteFenceTarget(tx, ref);
  const [task] = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.projectId, ref.projectId),
        eq(tasks.remoteId, ref.remoteId),
      ),
    )
    .for(TASK_ROW_LOCK);
  if (!task) return false;
  const pin = await readTaskExecutionRepository(tx, task);
  return (
    pin.kind === "pinned" &&
    sameForgeSource(repository, {
      provider: pin.verifiedOwner.provider,
      host: new URL(pin.verifiedOwner.forgeOrigin).host,
      forgeRepoId: pin.verifiedOwner.repositoryId,
    })
  );
}

/**
 * A provider signal (failed CI, merge conflict) on the exact head a Result
 * attempt was submitted from requests changes as the system, so the attempt
 * leaves review and the coordinator can resubmit. Returns `true` when it
 * decided. It decides nothing when no attempt is under review, when the
 * signal names another pull request or another head (a late failure for an
 * older head must not reject a fresh attempt), or when the task is not
 * assessing the attempt (live or parked).
 */
export async function requestChangesForProviderSignal(
  db: AppDb,
  input: ProviderSignalReviewInput,
  options: Readonly<ProviderSignalReviewOptions> = {},
): Promise<boolean> {
  const repository = input.repository;
  if (!repository) return false;
  const committed = await retryResultReviewPreparation(() =>
    withNotificationPublicationTransaction(db, async (tx) => {
      const [task] = await tx
        .select({
          projectId: tasks.projectId,
          accountId: projects.accountId,
          remoteId: tasks.remoteId,
        })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(eq(tasks.id, input.taskId));
      if (!task?.remoteId) return null;
      const open = await resolveProviderSignalAttempt(tx, input);
      const prepared = open
        ? await prepareResultReviewTransaction(tx, {
            taskId: input.taskId,
            ...open,
            decision: "changes_requested",
          })
        : null;
      assertAccountNotDeleting(await lockAccountDeletionAuthority(tx, task.accountId));
      if (prepared) await lockDocumentBindingAuthorities(tx, prepared.bindingAuthorityIds);
      if (
        !(await lockCiReviewProject(
          tx,
          { ...task, taskId: input.taskId, remoteId: task.remoteId },
          repository,
        ))
      )
        return null;
      const fresh = await resolveProviderSignalAttempt(tx, input);
      if (!fresh) return null;
      if (
        !prepared ||
        fresh.attemptId !== prepared.attemptId ||
        fresh.resultId !== prepared.resultId
      )
        throw new ResultReviewPreparationStaleError(
          "Provider signal review attempt changed; retry",
        );
      await prelockResultReviewTransaction(tx, prepared);
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .for(TASK_ROW_LOCK);
      const exact = { ...input, expectedAttemptId: fresh.attemptId };
      if (options.feedback === "none")
        return requestChangesForProviderSignalInTransaction(tx, exact, {
          ...options,
          feedback: "none",
          requireHeldPrelock: true,
        });
      const locked = await resolveProviderSignalAttempt(tx, exact);
      if (!locked) return null;
      await input.beforeReview?.(tx);
      const result = await requestResultChangesAsInTransaction(
        tx,
        {
          taskId: input.taskId,
          ...locked,
          actor: { kind: "system", ingress: "git_webhook" },
          feedback: input.feedback,
          commandId: input.commandId,
        },
        { ...options, onQueued: input.onQueued, requireHeldPrelock: true },
      );
      return { decided: true, postCommit: result.postcommit };
    }),
  );
  if (committed?.postCommit) await publishProviderSignalReviewPostCommit(db, committed.postCommit);
  return committed?.decided ?? false;
}

/** Caller must fence the provider source, task and signal revision before this mutation. */
export async function requestChangesForProviderSignalInTransaction(
  tx: Tx,
  input: ProviderSignalReviewInput,
  options: Readonly<ProviderSignalReviewOptions> & {
    feedback: "none";
    requireHeldPrelock?: boolean;
  },
): Promise<{ decided: boolean; postCommit: ProviderSignalReviewPostCommit | null }> {
  if (!input.repository) return { decided: false, postCommit: null };
  const open = await resolveProviderSignalAttempt(tx, input);
  if (!open) return { decided: false, postCommit: null };
  await input.beforeReview?.(tx);
  const result = await requestResultChangesInTransaction(
    tx,
    {
      taskId: input.taskId,
      resultId: open.resultId,
      attemptId: open.attemptId,
      actor: { kind: "system", ingress: "git_webhook" },
      feedback: input.feedback,
      commandId: input.commandId,
    },
    { ...options, onQueued: input.onQueued },
  );
  return { decided: true, postCommit: result.postCommit };
}

export async function resolveProviderSignalAttempt(
  db: AppDb | Tx,
  input: Pick<
    ProviderSignalReviewInput,
    "taskId" | "headSha" | "repository" | "prNumber" | "expectedAttemptId"
  >,
) {
  if (!input.headSha || !input.repository) return null;
  const open = await loadAssessedSubmittedAttempt(db, input.taskId);
  if (
    !open ||
    (input.expectedAttemptId !== undefined && open.attemptId !== input.expectedAttemptId)
  )
    return null;
  const [publication] = await db
    .select()
    .from(resultAttemptPublications)
    .where(
      and(
        eq(resultAttemptPublications.taskId, input.taskId),
        eq(resultAttemptPublications.attemptId, open.attemptId),
      ),
    )
    .orderBy(desc(resultAttemptPublications.createdAt), desc(resultAttemptPublications.id))
    .limit(1);
  if (
    !publication ||
    publication.providerPullRequestNumber !== input.prNumber ||
    publication.submittedHeadSha.toLowerCase() !== input.headSha.toLowerCase()
  ) {
    return null;
  }
  if (
    !(await matchesFrozenCiRepository(db, {
      taskId: input.taskId,
      attemptId: open.attemptId,
      headSha: input.headSha,
      repository: input.repository,
      publication,
    }))
  )
    return null;
  return open;
}

export interface PublicationConflictReviewInput {
  taskId: string;
  /** The attempt whose publication push the runtime refused. */
  attemptId: string;
  feedback: string;
  commandId: string;
}

/**
 * The runtime refused a Result's publication push because its frozen head
 * conflicts with the base branch. That head can never publish, so the system
 * requests changes on the attempt so the coordinator can resolve conflicts and resubmit.
 * Returns `true` when it decided. It decides nothing when that attempt is no
 * longer the one under review, or when the task is not assessing it.
 */
export async function requestChangesForPublicationConflict(
  db: AppDb,
  input: PublicationConflictReviewInput,
): Promise<boolean> {
  const open = await loadAssessedSubmittedAttempt(db, input.taskId);
  if (open?.attemptId !== input.attemptId) return false;
  await requestResultChangesAs(db, {
    taskId: input.taskId,
    resultId: open.resultId,
    attemptId: open.attemptId,
    actor: { kind: "system", ingress: "effect_callback" },
    feedback: input.feedback,
    commandId: input.commandId,
  });
  return true;
}

/**
 * The current cycle's open Result attempt, when it is `submitted` and the
 * task is assessing it (live or parked). `null` otherwise.
 */
async function loadAssessedSubmittedAttempt(
  db: AppDb | Tx,
  taskId: string,
): Promise<{ resultId: string; attemptId: string } | null> {
  const [state] = await db
    .select({
      phase: taskStates.phase,
      assessMode: taskStates.assessMode,
      cycle: taskStates.cycle,
    })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  if (state?.phase !== "assess") return null;
  if (state.assessMode !== "deliverable" && state.assessMode !== "dormant") return null;
  const [open] = await db
    .select({
      resultId: taskResults.id,
      attemptId: resultAttempts.id,
      attemptState: resultAttempts.state,
    })
    .from(taskResults)
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.id, taskResults.currentAttemptId),
        eq(resultAttempts.resultId, taskResults.id),
        eq(resultAttempts.taskId, taskResults.taskId),
      ),
    )
    .where(
      and(
        eq(taskResults.taskId, taskId),
        eq(taskResults.state, "open"),
        eq(taskResults.cycle, state.cycle),
      ),
    )
    .limit(1);
  if (open?.attemptState !== "submitted") return null;
  return { resultId: open.resultId, attemptId: open.attemptId };
}
