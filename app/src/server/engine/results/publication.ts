import { resultCheckoutBinding } from "./publication-intent";
import { beforeTagOwnerChange } from "@/server/integrations/forge/tag-owner";
import { continuePinnedPublication, upsertRequestArtifact } from "../push";
import { reserveArtifactInsert } from "../artifacts";
import {
  lockPinnedPublication,
  preparePinnedFence,
  type PinnedFence,
  type PublicationSource,
} from "./pinned-publication-fence";
import { inspectLinkedRequest } from "./pinned-request";
import { linkedRequestNumber } from "./linked-request";
import { taskRepositoryExecutionEnabled } from "@/server/git/task-repository";
import {
  flushFrozenResultInvalidationPostcommit,
  type FrozenResultInvalidationPostcommitCollector,
} from "./invalidation";
import {
  forgeFailureDetail,
  forgeFailureReason,
  providerErrorCause,
  pushFailureReason,
} from "@/server/engine/chat-failure-copy";
import { withUnsentDispatchContention } from "@/server/task-state/effects/lock-contention";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { describeLockContention } from "@/server/db/error";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import {
  recoveryLinkSql,
  externalEffectRecoveryBlockedSql,
} from "@/server/task-state/effects/external-selection";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { taskStateDbNow } from "@/server/task-state/time";
import { clearExternalFailureCause } from "@/server/external-failure";
import { GitProviderError } from "@/server/git/errors";
import type { ExternalFailureReport } from "@/server/external-failure";
import {
  currentPinnedPublisher,
  withExternalEffect,
  effectExternalFailure,
  prepareRecordedEffectExternalOperation,
  prepareExpiredExternalEffectAdmission,
} from "@/server/task-state/effects/external";
import type { CredentialIdentity } from "@/lib/connection-label";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import {
  admitPrCreate,
  isPrMutationKnownUnsent,
  lockPrTask,
  markPrCreateUnsent,
  recordAdoptedPr,
  recordCreatedPr,
  taskRepositoryPullRequest,
  verifyCreatedPullRequest,
} from "./pr-operation-ledger";
import {
  fencePublicationFence,
  preparePublicationFence,
  publicationConnectionChangedReason,
} from "@/server/engine/results/publication-fence";

import { demandResultCi } from "@/server/integrations/forge/ci-demand";
import {
  authorizesPrArtifactRepository,
  withPrArtifactRepository,
} from "../pr-artifact-repository";
import type { PreparedPublicationFence } from "@/server/engine/results/publication-fence";
import { withTaskMergeabilityHead, sameMergeabilityEpisode } from "../mergeability-state";
import { armMergeabilityRecheck } from "@/server/scheduler/due-work-producers";
import { z } from "zod";
import { defineDispatchOwnerPolicy } from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { reportPublicFailure } from "@/server/public-error";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { isRuntimeRequiredError } from "@/server/git/runtime-required";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import { readTaskPinnedRepository } from "@/server/git/repository-conflict";
import { projectRepoSelection } from "@/server/engine/repo";
import { isCiRefDataKey } from "@/lib/ci-status";

import { rearmEffect } from "@/server/task-state/effects/rearm";
import {
  goalOwnerWaitCleanup,
  loadGoalPublicationOwner,
} from "@/server/task-state/effects/goal-publication-owner";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import type { ArtifactRefData } from "@/server/db/json-types";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  events,
  externalFailureBlockedWork,
  forgeSelfOperations,
  gitPushRequests,
  projects,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  allocateProjectArtifactSerial,
  lockProjectArtifactSerial,
} from "@/server/artifacts/project-serial";
import {
  insertTaskEventRow,
  insertTaskEventRowIfAbsent,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import { McpToolError } from "@/server/engine/delivery";
import {
  composeTaskPullRequestBody,
  automaticPullRequestTitle,
  recordBranchPushArtifact,
} from "@/server/engine/push";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import { createGitProviderForProject } from "@/server/git/provider";
import { onPinnedRequestReady, onPullRequestReady } from "@/server/git/pr-hooks";
import type { CreatePullRequestResult, PullRequestStatus } from "@/server/git/provider-types";
import { loadCurrentPushId } from "@/server/task-state/effects/current-push";
import { RepoRuntimeTargetError, resolveRepoRuntimeTarget } from "@/server/engine/repo-runtime";
import {
  deferUntilGitPushSettles,
  driveGitPush,
  insertGitPushRequest,
  isActiveGitPushState,
  isTerminalCodeTargetPushFailure,
  codeTargetPushAdmissionRefusal,
  REMOTE_HEAD_MOVED_REASON,
  replayGitPushRefusalNotice,
  pinnedFence,
  reconcileMissingReport,
  pinnedLandingOwned,
  manualLandingCurrent,
  loadGitPushRequest,
  pushOutcomeCredentialIdentity,
  type GitPushRequestRow,
  pushFailureCatalogCopy,
} from "@/server/engine/git-push-requests";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import {
  completeEffect,
  deferEffectWithoutAttempt,
  deferEffectForContention,
  failEffect,
  killEffect,
  lockActiveEffectLeaseForCommit,
  renewLease,
} from "@/server/task-state/effects/lease";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";
import { lockTaskCardMutation, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import type { ResultPublicationView } from "./types";
import { requestChangesForPublicationConflict } from "./provider-signal-review";
import { formatPublicationConflictMessage } from "@/server/engine/messages/webhooks";
import { hasCoordinatorCommitEvidence } from "./coordinator-commit-evidence";

const RESULT_PUSH_LEASE_SECONDS = 150;
const PROVIDER_LOOKUP_TIMEOUT_MS = 20_000;
/**
 * One wait before the second lookup when the PR sits on the frozen branch at
 * another head. Both providers move a PR's head asynchronously after a push:
 * GitLab in `UpdateMergeRequestsWorker`, an `urgency :high` Sidekiq job that
 * GitLab targets at 10s to schedule and 10s to run; GitHub undocumented and a
 * few seconds in practice.
 */
const RESULT_PUBLISH_HEAD_LAG_RELOOKUP_MS = 10_000;
let headLagRelookupMs = RESULT_PUBLISH_HEAD_LAG_RELOOKUP_MS;

export function setResultPublishHeadLagRelookupMsForTests(ms: number | null): void {
  headLagRelookupMs = ms ?? RESULT_PUBLISH_HEAD_LAG_RELOOKUP_MS;
}

type ResultPublishPayload = ReturnType<
  (typeof EFFECT_INTENT_SPECS)["result_publish"]["payloadSchema"]["parse"]
>;

function parsePayload(effect: TaskEffectRow): ResultPublishPayload {
  return EFFECT_INTENT_SPECS.result_publish.payloadSchema.parse(effect.payload);
}

function lifecycleOriginId(effect: TaskEffectRow): string | null {
  return effect.originKey.startsWith("lifecycle:")
    ? effect.originKey.slice("lifecycle:".length)
    : null;
}

/** Current submission ownership lets dispatch eligibility failures reach the Result card. */
async function loadCurrentPublishOwners(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
) {
  const [owner] = await tx
    .select({
      task: tasks,
      project: projectRepoSelection(),
      state: taskStates,
      result: taskResults,
      attempt: resultAttempts,
      item: resultItems,
      coordinator: agents,
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
    .innerJoin(projects, eq(projects.id, resultAttempts.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, resultAttempts.taskId))
    .innerJoin(resultItems, eq(resultItems.id, payload.primaryItemId))
    .leftJoin(agents, eq(agents.id, resultAttempts.coordinatorAgentId))
    .where(
      and(
        eq(tasks.id, payload.taskId),
        eq(tasks.projectId, payload.projectId),
        eq(taskResults.id, payload.resultId),
        eq(resultAttempts.id, payload.attemptId),
        eq(resultItems.attemptId, payload.attemptId),
      ),
    )
    .limit(1);
  if (
    !owner ||
    effect.taskId !== payload.taskId ||
    effect.target !== payload.attemptId ||
    owner.result.state !== "open" ||
    owner.result.currentAttemptId !== owner.attempt.id ||
    owner.attempt.state !== "submitted" ||
    owner.item.role !== "primary" ||
    owner.item.registeredType !== "repository_snapshot" ||
    owner.item.snapshotProvider !== payload.provider ||
    owner.item.snapshotBranch !== payload.headBranch ||
    owner.item.snapshotHeadSha?.toLowerCase() !== payload.submittedHeadSha ||
    owner.attempt.coordinatorAgentId !== payload.coordinatorAgentId ||
    owner.state.cycle !== owner.attempt.cycle ||
    effect.originCycle !== owner.attempt.cycle
  ) {
    return null;
  }
  const originId = lifecycleOriginId(effect);
  if (!originId) return null;
  const [origin] = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.id, originId),
        eq(events.taskId, payload.taskId),
        eq(events.eventType, "ResultPublicationRequested"),
      ),
    )
    .limit(1);
  const parsedOrigin = taskLifecycleEventPayloadSchema.safeParse(origin?.payload);
  if (
    !parsedOrigin.success ||
    parsedOrigin.data.type !== "ResultPublicationRequested" ||
    parsedOrigin.data.resultId !== payload.resultId ||
    parsedOrigin.data.attemptId !== payload.attemptId ||
    parsedOrigin.data.itemId !== payload.primaryItemId ||
    parsedOrigin.data.cycle !== owner.attempt.cycle
  ) {
    return null;
  }
  return owner;
}

async function loadExactPublishOwners(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
) {
  const owner = await loadCurrentPublishOwners(tx, effect, payload);
  if (
    !owner?.coordinator ||
    owner.task.deliveryCode !== "required" ||
    owner.task.goalTaskId !== null ||
    owner.coordinator.id !== payload.coordinatorAgentId ||
    owner.coordinator.taskId !== payload.taskId ||
    owner.coordinator.executionGeneration !== payload.executionGeneration ||
    owner.coordinator.branchName !== payload.headBranch ||
    (!owner.task.remoteId &&
      (owner.project.gitProvider !== payload.provider || owner.project.repoUrl !== payload.repoUrl))
  )
    return null;
  if (owner.task.remoteId) {
    const repo = await resultCheckoutBinding(tx, owner.task, owner.coordinator.executionRepo);
    if (
      repo?.kind !== "pinned" ||
      owner.item.snapshotSourceTaskId !== payload.taskId ||
      owner.attempt.validationStanding === "running" ||
      owner.attempt.validationStanding === "failed" ||
      owner.result.taskId !== payload.taskId ||
      owner.result.cycle !== owner.state.cycle ||
      owner.item.projectId !== payload.projectId ||
      owner.state.phase === "closed" ||
      repo.savedUrl !== payload.repoUrl ||
      repo.verifiedOwner.provider !== payload.provider ||
      owner.task.baseBranch !== payload.baseBranch
    )
      return null;
  }
  // That the frozen branch has coordinator commit evidence at all, and nothing
  // about which commit: the predicate the freeze and `loadResultPublishIntent`
  // use. This gate runs again before the push, after it, and at settlement, so
  // a sha comparison here would kill the effect as stale for every attempt
  // frozen at a head the monitor never journaled (a rebase), and an unscoped
  // lookup would do the same for a commit on a detour branch that moved
  // nothing. The frozen head is checked where it can be: `pushed.headSha` must
  // equal it, and so must the provider PR's head.
  if (
    !(await hasCoordinatorCommitEvidence(tx, {
      taskId: payload.taskId,
      agentId: payload.coordinatorAgentId,
      branch: payload.headBranch,
    }))
  ) {
    return null;
  }
  return { ...owner, coordinator: owner.coordinator };
}

/** Exact publication ownership, read while the caller holds the task and effect locks. */
export async function hasCurrentResultPublicationOwner(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
): Promise<boolean> {
  const parsed = EFFECT_INTENT_SPECS.result_publish.payloadSchema.safeParse(effect.payload);
  return parsed.success && (await loadExactPublishOwners(tx, effect, parsed.data)) !== null;
}

class PublicationLeaseLostError extends Error {}
class PublicationOwnerStaleError extends Error {}

/** Provider create evidence survives stage checkpoints and effect re-arming. */
function hasCreateEvidence(effect: TaskEffectRow): boolean {
  return (
    (effect.resultPublishCallAttempts ?? 0) > 0 ||
    effect.resultPublishStage === "create_dispatched" ||
    effect.resultPublishStage === "ambiguous_reconciliation"
  );
}

async function checkPublishFence(db: AppDb, effect: TaskEffectRow, payload: ResultPublishPayload) {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") throw new PublicationLeaseLostError();
    const owner = await loadExactPublishOwners(tx, lease.effect, payload);
    if (!owner) throw new PublicationOwnerStaleError("Result publication owner is stale");
    return { ...owner, effect: lease.effect };
  });
}

async function checkpoint(
  db: AppDb,
  effect: TaskEffectRow,
  values: Partial<typeof taskEffects.$inferInsert>,
  options: { createRefused?: boolean } = {},
): Promise<TaskEffectRow | null> {
  return db.transaction(async (tx) => {
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") return null;
    const stickyValues = { ...values };
    if (
      !options.createRefused &&
      hasCreateEvidence(lease.effect) &&
      (values.resultPublishStage === "push_reconciliation" ||
        values.resultPublishStage === "pr_lookup")
    ) {
      stickyValues.resultPublishStage = "ambiguous_reconciliation";
    }
    const [updated] = await tx
      .update(taskEffects)
      .set(stickyValues)
      .where(
        and(
          eq(taskEffects.id, effect.id),
          eq(taskEffects.state, "leased"),
          eq(taskEffects.leaseToken, effect.leaseToken ?? ""),
        ),
      )
      .returning();
    return updated ?? null;
  });
}

/** Release only the stopped effect's provably unsent reservation under its owner transaction. */
async function releaseUnsentPublicationPush(
  tx: Tx,
  effect: Pick<TaskEffectRow, "id" | "taskId">,
  projectId: string,
): Promise<void> {
  // The frozen command can survive an unsent re-arm. A counted send must
  // still reconcile even if the Result or the repository has changed.
  await tx
    .update(gitPushRequests)
    .set({
      state: "failed",
      error: "Result publication stopped before push",
      errorClass: "permanent",
      completedAt: dbNow(),
      deadlineClaimToken: null,
      deadlineClaimUntil: null,
    })
    .where(
      and(
        eq(gitPushRequests.ownerEffectId, effect.id),
        eq(gitPushRequests.taskId, effect.taskId),
        eq(gitPushRequests.projectId, projectId),
        eq(gitPushRequests.origin, "publication"),
        eq(gitPushRequests.state, "dispatching"),
        eq(gitPushRequests.sendAttempts, 0),
      ),
    );
}

async function deferPublication(db: AppDb, effect: TaskEffectRow, reason: string) {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") return "lost_lease" as const;
    const deferred = await deferEffectWithoutAttempt(tx, {
      effect: lease.effect,
      leaseToken: effect.leaseToken ?? "",
      reason,
    });
    if (deferred.outcome === "lost_lease") return "lost_lease" as const;
    if (deferred.effect.state === "dead") {
      await releaseUnsentPublicationPush(
        tx,
        deferred.effect,
        parsePayload(deferred.effect).projectId,
      );
    }
    return "retry_scheduled" as const;
  });
}

/** Safety recheck; the goal owner's settlement wakes the waiting Result first. */
const GOAL_OWNER_WAIT_RECHECK_MS = 60_000;

/**
 * Waits for the goal's reached-publication owner without recording a failure.
 * The task row lock orders this wait against the owner's settlement, which
 * wakes pending Result publications: a wait committed first is woken, and a
 * settlement committed first is seen here as "proceed".
 */
async function waitForGoalPublicationOwner(
  db: AppDb,
  effect: TaskEffectRow,
  cycle: number,
): Promise<"proceed" | "wait_deferred" | "lost_lease"> {
  const boundary = productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, effect.taskId, async (ownerTx) => {
        const leaseToken = effect.leaseToken ?? "";
        const lease = await lockActiveEffectLeaseForCommit(ownerTx, {
          id: effect.id,
          leaseToken,
        });
        if (lease.outcome === "lost_lease") return { value: "lost_lease" as const, sources: [] };
        const owner = await loadGoalPublicationOwner(ownerTx, effect.taskId, cycle);
        if (!owner || (owner.state !== "pending" && owner.state !== "leased"))
          return { value: "proceed" as const, sources: [] };
        const cleanup = goalOwnerWaitCleanup(lease.effect.lastError);
        const rearmed = await rearmEffect(ownerTx, effect.id, {
          availableAt: dbNowPlus(sql`${GOAL_OWNER_WAIT_RECHECK_MS} * interval '1 millisecond'`),
          ...cleanup,
          predicate: and(eq(taskEffects.state, "leased"), eq(taskEffects.leaseToken, leaseToken)),
          changes: { ...cleanup.changes, attemptState: "claimed", dispatchedAt: null },
        });
        if (rearmed.length !== 1) return { value: "lost_lease" as const, sources: [] };
        // Clearing the compatibility diagnostic changes the Result view from failed to pending.
        return {
          value: "wait_deferred" as const,
          sources: cleanup.changes ? (["task_effects"] as const) : [],
        };
      }),
    ),
    [effect.taskId],
  );
}

/** Called only after the task/state/effect prefix is held by a non-waiting external settlement. */
export async function recordBlockedResultPublication(
  db: AppDbOrTx,
  effect: TaskEffectRow,
  dedupeKey: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const parsed = EFFECT_INTENT_SPECS.result_publish.payloadSchema.safeParse(effect.payload);
    if (!parsed.success) return;
    const payload = parsed.data;
    const [existing] = await tx
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.taskId, effect.taskId), eq(events.dedupeKey, dedupeKey)))
      .limit(1);
    if (existing) return;
    const owner = await loadCurrentPublishOwners(tx, effect, payload);
    if (!owner) return;
    const card = await lockTaskCardMutation(tx, {
      projectId: payload.projectId,
      taskId: payload.taskId,
      writerKind: "publication",
    });
    const lifecycle = await appendAndProjectTaskLifecycle(tx, {
      taskId: payload.taskId,
      dedupeKey,
      previousLifecycleEventId: owner.state.lastLifecycleEventId,
      source: "system",
      payload: {
        type: "ResultPublicationFailed",
        cycle: owner.attempt.cycle,
        resultId: payload.resultId,
        attemptId: payload.attemptId,
        itemId: payload.primaryItemId,
        reason: "External repository access is blocked; update credentials or Retry",
      },
      lockOwners: async (ownerTx) => ({
        ...(await readLifecycleOwnerIds(ownerTx, payload.taskId, owner.attempt.cycle)),
        currentResultId: owner.result.id,
        currentResultAttemptId: owner.attempt.id,
      }),
      onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
    });
    if (lifecycle.applied) await recordTaskCardUpsert(tx, card);
  });
}

async function settlePublicationFailure(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
  reason: string,
  ambiguousCreate: boolean,
  terminal = false,
  rejectedPushSequence: number | "retire_pinned_landing" | null = null,
  external?: ExternalFailureReport,
  publicReason?: string,
): Promise<"retry_scheduled" | "settled" | "lost_lease"> {
  const safeReason = sanitizeEffectDiagnostic(external?.failure.message ?? reason);
  const publicFailure = (publicReason ?? safeReason).slice(0, 1_000) || "Result publication failed";
  const storedFailureNotice = { reason: publicFailure };
  const committed = await db.transaction(async (tx) => {
    const card = await lockTaskCardMutation(tx, {
      projectId: payload.projectId,
      taskId: payload.taskId,
      writerKind: "publication",
    });
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") return { outcome: "lost_lease" as const, changed: false };
    const owner = await loadCurrentPublishOwners(tx, lease.effect, payload);
    // Only the current Result can retire its pinned reservation. Explicit Retry
    // then gets a fresh sequence without treating displaced evidence as success.
    const rejectedSequence =
      rejectedPushSequence === "retire_pinned_landing"
        ? (await loadExactPublishOwners(tx, lease.effect, payload))
          ? effect.resultPublishPushSequence
          : null
        : rejectedPushSequence;
    if (rejectedSequence !== null) {
      const advanced = await tx
        .update(taskEffects)
        .set({ resultPublishPushSequence: rejectedSequence + 1 })
        .where(
          and(
            eq(taskEffects.id, effect.id),
            eq(taskEffects.state, "leased"),
            eq(taskEffects.leaseToken, effect.leaseToken ?? ""),
            eq(taskEffects.resultPublishPushSequence, rejectedSequence),
          ),
        )
        .returning();
      if (advanced.length !== 1) throw new Error("Result push sequence changed under its lease");
    }
    if (owner) {
      const lifecycle = await appendAndProjectTaskLifecycle(tx, {
        taskId: payload.taskId,
        dedupeKey: `result-publication-failed:${effect.id}:${effect.leaseToken ?? ""}`,
        previousLifecycleEventId: owner.state.lastLifecycleEventId,
        source: "system",
        payload: {
          type: "ResultPublicationFailed",
          cycle: owner.attempt.cycle,
          resultId: payload.resultId,
          attemptId: payload.attemptId,
          itemId: payload.primaryItemId,
          reason: publicFailure,
        },
        lockOwners: async (ownerTx) => ({
          ...(await readLifecycleOwnerIds(ownerTx, payload.taskId, owner.attempt.cycle)),
          currentResultId: owner.result.id,
          currentResultAttemptId: owner.attempt.id,
        }),
        onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
      });
      if (!lifecycle.applied) throw new Error("Result publication failure owner became stale");
    }
    if (ambiguousCreate) {
      await tx
        .update(taskEffects)
        .set({ resultPublishStage: "ambiguous_reconciliation" })
        .where(eq(taskEffects.id, effect.id));
    }
    const failed =
      terminal || !owner
        ? await killEffect(tx, { id: effect.id, leaseToken: effect.leaseToken ?? "" }, safeReason, {
            storedFailureNotice,
          })
        : await failEffect(tx, {
            effect: lease.effect,
            leaseToken: effect.leaseToken ?? "",
            error: safeReason,
            storedFailureNotice,
            reconciliation: null,
            external,
          });
    if (failed.outcome === "lost_lease") throw new PublicationLeaseLostError();
    const stopped = failed.effect.state === "dead";
    if (stopped) await releaseUnsentPublicationPush(tx, failed.effect, payload.projectId);
    if (owner) await recordTaskCardUpsert(tx, card);
    // A stopped publication of the current attempt gets one chat error row,
    // committed with its settlement. Backoff retries and stale attempts get none.
    const chatEvent =
      owner && stopped
        ? await insertTaskEventRowIfAbsent(tx, {
            taskId: payload.taskId,
            agentId: payload.coordinatorAgentId,
            eventType: "SystemPublicationFailed",
            source: "system",
            payload: {
              type: "SystemPublicationFailed",
              reason: publicFailure,
            },
            dedupeKey: `result-publication-dead:${effect.id}:${effect.leaseToken ?? ""}`,
            publication: "caller",
          })
        : null;
    return {
      outcome: terminal || !owner ? ("settled" as const) : ("retry_scheduled" as const),
      changed: !!owner,
      chatEvent: chatEvent?.row ?? null,
    };
  });
  // The Results frame goes first: the chat event's own task frame installs the
  // same card version without the `results` slice.
  if (committed.changed) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: payload.taskId,
      projectId: payload.projectId,
      signals: [{ tag: "taskChanged" }],
      slices: ["results"],
    });
  }
  if ("chatEvent" in committed && committed.chatEvent)
    await publishInsertedTaskEvent(db, committed.chatEvent);
  return committed.outcome;
}

/**
 * Takes the `ci_*` keys and `ciRun` check webhooks recorded on the task's `branch-pushed`
 * artifact for this exact branch head (events that arrived while no PR
 * artifact recorded the head) and removes them from that artifact.
 */
async function takeBranchHeadCi(
  tx: Tx,
  input: {
    taskId: string;
    branch: string;
    headSha: string;
    repository: PreparedPublicationFence["repository"];
  },
): Promise<ArtifactRefData> {
  const rows = await tx
    .select({ id: artifacts.id, refData: artifacts.refData })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, input.taskId),
        eq(artifacts.type, "branch-pushed"),
        sql`${artifacts.refData}->>'branch' = ${input.branch}`,
        sql`lower(${artifacts.refData}->>'sha') = ${input.headSha.toLowerCase()}`,
      ),
    )
    .orderBy(artifacts.createdAt, artifacts.id);
  let ci: ArtifactRefData = {};
  for (const row of rows) {
    if (
      !authorizesPrArtifactRepository(
        { refData: row.refData, prNumber: null, prUrl: null },
        input.repository,
      )
    )
      continue;
    const entries = Object.entries(row.refData);
    const rowCi = entries.filter(([key]) => key !== "gitlabCiProof" && isCiRefDataKey(key));
    if (rowCi.length === 0) continue;
    ci = { ...ci, ...Object.fromEntries(rowCi) };
    await tx
      .update(artifacts)
      .set({ refData: Object.fromEntries(entries.filter(([key]) => !isCiRefDataKey(key))) })
      .where(eq(artifacts.id, row.id));
  }
  return ci;
}

/**
 * Sets a reused PR artifact's CI state to the published head. When its
 * `headSha` differs from the submitted head or is missing, its `ci_*` keys and `ciRun` are
 * removed and `headSha` is set, matching live PR reconciliation. Keys from
 * `takeBranchHeadCi` are added; keys the artifact already holds for this head
 * take precedence.
 */
async function resetReusedPrArtifactHead(
  tx: Tx,
  artifact: { id: string; refData: ArtifactRefData },
  taskId: string,
  submittedHeadSha: string,
  branchHeadCi: ArtifactRefData,
  repository: PreparedPublicationFence["repository"],
): Promise<void> {
  const current = artifact.refData.headSha;
  const sameHead =
    typeof current === "string" && current.toLowerCase() === submittedHeadSha.toLowerCase();
  const derived: ArtifactRefData = sameHead
    ? { ...branchHeadCi, ...artifact.refData }
    : {
        ...branchHeadCi,
        ...Object.fromEntries(
          Object.entries(artifact.refData).filter(([key]) => !isCiRefDataKey(key)),
        ),
        headSha: submittedHeadSha,
      };
  const next = await withTaskMergeabilityHead(
    tx,
    taskId,
    artifact.refData,
    withPrArtifactRepository(derived, repository),
  );
  await beforeTagOwnerChange(tx, [taskId]);
  if (hashTaskStatePayload(next) === hashTaskStatePayload(artifact.refData)) return;
  await tx
    .update(artifacts)
    .set({
      refData: next,
    })
    .where(eq(artifacts.id, artifact.id));
  if (!sameMergeabilityEpisode(artifact.refData, next))
    await armMergeabilityRecheck(tx, artifact.id);
}

async function settlePublicationSuccess(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
  status: PullRequestStatus,
  prepared: PreparedPublicationFence | PinnedFence,
): Promise<"settled" | "lost_lease"> {
  const postcommit: FrozenResultInvalidationPostcommitCollector = [];
  const boundary = productionTaskEntityMutationBoundary(db);
  const committed = await db.transaction(async (tx) => {
    const target = { projectId: payload.projectId, taskId: payload.taskId };
    if ("owner" in prepared) {
      const live = await lockPinnedPublication(tx, prepared);
      if (
        !("linkedNumber" in live) ||
        (live.task.codeTarget && live.linkedNumber !== status.number) ||
        status.headSha.toLowerCase() !== payload.submittedHeadSha ||
        status.state !== "open" ||
        status.headBranch !== payload.headBranch ||
        status.targetBranch !== payload.baseBranch ||
        !taskRepositoryPullRequest(status, prepared.repository.forgeRepoId)
      )
        throw new PublicationOwnerStaleError("Request owner changed");
    } else await fencePublicationFence(tx, prepared);
    const reservation = "owner" in prepared ? await reserveArtifactInsert(tx, target) : null;
    const card =
      reservation?.card ??
      (await lockTaskCardMutation(tx, { ...target, writerKind: "publication" }));
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") return { outcome: "lost_lease" as const, event: undefined };
    await lockProjectArtifactSerial(tx, payload.projectId);
    const owner = await loadExactPublishOwners(tx, effect, payload);
    if (!owner) {
      return { outcome: "stale" as const, event: undefined };
    }
    const [existingPublication] = await tx
      .select()
      .from(resultAttemptPublications)
      .where(
        and(
          eq(resultAttemptPublications.attemptId, payload.attemptId),
          eq(resultAttemptPublications.primaryItemId, payload.primaryItemId),
        ),
      )
      .limit(1);
    if (
      existingPublication &&
      (existingPublication.provider !== payload.provider ||
        existingPublication.providerPullRequestId !== status.id ||
        existingPublication.providerPullRequestNumber !== status.number ||
        existingPublication.providerPullRequestUrl !== status.webUrl ||
        existingPublication.baseBranch !== payload.baseBranch ||
        existingPublication.headBranch !== payload.headBranch ||
        existingPublication.submittedHeadSha.toLowerCase() !== payload.submittedHeadSha ||
        existingPublication.publicationCommandId !== payload.publicationCommandId)
    ) {
      throw new McpToolError("Result publication designation conflicts with immutable evidence");
    }
    let ordinaryEvent: Awaited<ReturnType<typeof insertTaskEventRow>>;
    if ("owner" in prepared && reservation) {
      if (!owner.task.codeTarget) {
        const changed = await upsertRequestArtifact(
          tx,
          {
            taskId: payload.taskId,
            projectId: payload.projectId,
            task: owner.task,
            agentId: payload.coordinatorAgentId,
            title: automaticPullRequestTitle(owner.task),
            branch: payload.headBranch,
            prepared,
            pr: status,
          },
          reservation,
          postcommit,
          true,
        );
        if (changed && changed !== "advanced") ordinaryEvent = changed;
      }
    } else {
      const [existingArtifact] = await tx
        .select()
        .from(artifacts)
        .where(
          and(
            eq(artifacts.taskId, payload.taskId),
            eq(artifacts.type, "pr"),
            eq(artifacts.prNumber, status.number),
            sql`${artifacts.refData}->>'providerId' = ${status.id}`,
          ),
        )
        .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
        .limit(1);
      const branchHeadCi = await takeBranchHeadCi(tx, {
        repository: prepared.repository,
        taskId: payload.taskId,
        branch: payload.headBranch,
        headSha: payload.submittedHeadSha,
      });
      if (existingArtifact) {
        if (!authorizesPrArtifactRepository(existingArtifact, prepared.repository, status))
          throw new McpToolError("PR artifact repository changed");
        await resetReusedPrArtifactHead(
          tx,
          existingArtifact,
          payload.taskId,
          payload.submittedHeadSha,
          branchHeadCi,
          prepared.repository,
        );
      } else {
        await beforeTagOwnerChange(tx, [payload.taskId]);
        const serial = await allocateProjectArtifactSerial(tx, payload.taskId);
        const artifactId = ulid();
        const title = `unc #${String(owner.task.number)}: ${owner.task.title}`;
        await tx.insert(artifacts).values({
          id: artifactId,
          taskId: payload.taskId,
          projectId: serial.projectId,
          seq: serial.seq,
          agentId: payload.coordinatorAgentId,
          type: "pr",
          title,
          refData: withPrArtifactRepository(
            await withTaskMergeabilityHead(
              tx,
              payload.taskId,
              {},
              {
                ...branchHeadCi,
                providerId: status.id,
                headBranch: payload.headBranch,
                headSha: payload.submittedHeadSha,
              },
              payload.baseBranch,
            ),
            prepared.repository,
          ),
          prNumber: status.number,
          prUrl: status.webUrl,
        });
        await armMergeabilityRecheck(tx, artifactId);
        ordinaryEvent = await insertTaskEventRow(tx, {
          taskId: payload.taskId,
          agentId: payload.coordinatorAgentId,
          eventType: "ArtifactCreated",
          source: "system",
          payload: {
            type: "ArtifactCreated",
            artifactType: "pr",
            title: `PR #${String(status.number)}: ${title}`,
            subtitle: payload.headBranch,
            url: status.webUrl,
            artifactId,
          },
        });
      }
    }
    const publicationId = existingPublication?.id ?? ulid();
    if (!existingPublication) {
      await tx.insert(resultAttemptPublications).values({
        id: publicationId,
        projectId: payload.projectId,
        taskId: payload.taskId,
        resultId: payload.resultId,
        attemptId: payload.attemptId,
        primaryItemId: payload.primaryItemId,
        provider: payload.provider,
        providerPullRequestId: status.id,
        providerPullRequestNumber: status.number,
        providerPullRequestUrl: status.webUrl,
        baseBranch: payload.baseBranch,
        headBranch: payload.headBranch,
        submittedHeadSha: payload.submittedHeadSha,
        publicationCommandId: payload.publicationCommandId,
      });
    }
    if (!("owner" in prepared))
      await demandResultCi(tx, {
        projectId: payload.projectId,
        taskId: payload.taskId,
        attemptId: payload.attemptId,
        sha: payload.submittedHeadSha,
        prNumber: status.number,
      });
    const lifecycle = await appendAndProjectTaskLifecycle(tx, {
      taskId: payload.taskId,
      dedupeKey: `result-published:${payload.attemptId}`,
      previousLifecycleEventId: owner.state.lastLifecycleEventId,
      source: "system",
      payload: {
        type: "ResultPublished",
        cycle: owner.attempt.cycle,
        resultId: payload.resultId,
        attemptId: payload.attemptId,
        itemId: payload.primaryItemId,
        publicationId,
      },
      lockOwners: async (ownerTx) => ({
        ...(await readLifecycleOwnerIds(ownerTx, payload.taskId, owner.attempt.cycle)),
        currentResultId: owner.result.id,
        currentResultAttemptId: owner.attempt.id,
      }),
      onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
    });
    if (!lifecycle.applied) throw new Error("Result publication owner became stale");
    await tx
      .update(taskEffects)
      .set({
        resultPublishStage: "finalize",
        resultPublishCallCompletedAt: new Date(),
        resultPublishProviderPullRequestId: status.id,
        resultPublishProviderPullRequestNumber: status.number,
        resultPublishProviderPullRequestUrl: status.webUrl,
      })
      .where(
        and(eq(taskEffects.id, effect.id), eq(taskEffects.leaseToken, effect.leaseToken ?? "")),
      );
    const completed = await completeEffect(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (completed.outcome === "lost_lease") throw new PublicationLeaseLostError();
    if ("owner" in prepared) {
      const { admitEvidence, retirePinnedRequests } =
        await import("@/server/integrations/forge/ci-demand");
      await retirePinnedRequests(tx, payload.taskId);
      if (
        !(await admitEvidence(tx, {
          taskId: payload.taskId,
          attemptId: payload.attemptId,
          sha: payload.submittedHeadSha,
        }))
      )
        throw Error("Missing pinned publication evidence");
    }
    await tx.update(tasks).set({ dirty: false }).where(eq(tasks.id, payload.taskId));
    await recordTaskCardUpsert(tx, card);
    // The owner frame carries every completion dependency before drawn events adopt its cursor.
    const publication = await boundary.captureCommittedBatchInTransaction(tx, [
      {
        taskId: payload.taskId,
        sources: ["result_attempt_publications", "task_effects", "artifacts", "artifacts.detail"],
      },
    ]);
    return { outcome: "settled" as const, event: ordinaryEvent, publication };
  });
  if (committed.outcome === "stale") {
    const staleOutcome = await settlePublicationFailure(
      db,
      effect,
      payload,
      "Result publication owner is stale",
      hasCreateEvidence(effect),
      true,
    );
    return staleOutcome === "lost_lease" ? "lost_lease" : "settled";
  }
  if (committed.outcome === "lost_lease") return "lost_lease";
  await boundary.settle(Promise.resolve(committed.publication), [payload.taskId]);
  if (postcommit.length) await flushFrozenResultInvalidationPostcommit(db, postcommit);
  if (committed.event) await publishInsertedTaskEvent(db, committed.event);
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId: payload.taskId,
    projectId: payload.projectId,
    signals: [{ tag: "taskChanged" }],
    slices: ["results", "artifacts"],
  });
  return "settled";
}

async function findProviderPullRequests(
  provider: Awaited<ReturnType<typeof createGitProviderForProject>>,
  payload: ResultPublishPayload,
): Promise<PullRequestStatus[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, PROVIDER_LOOKUP_TIMEOUT_MS);
  try {
    return await provider.findPullRequests({
      headBranch: payload.headBranch,
      baseBranch: payload.baseBranch,
      deadlineAt: Date.now() + PROVIDER_LOOKUP_TIMEOUT_MS,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

export function publicationPrPolicy(
  task: Pick<typeof tasks.$inferSelect, "codeTarget">,
): "create" | "link_existing" {
  return task.codeTarget === null ? "create" : "link_existing";
}

/** The provider refused a create because an open PR already exists for the head. */
function isDuplicatePullRequestRefusal(error: GitProviderError): boolean {
  return error.errorClass === "conflict" || error.statusCode === 409 || error.statusCode === 422;
}

function exactPullRequest(
  candidates: readonly PullRequestStatus[],
  payload: ResultPublishPayload,
): PullRequestStatus | undefined {
  return candidates
    .filter(
      (candidate) =>
        candidate.headBranch === payload.headBranch &&
        candidate.headSha.toLowerCase() === payload.submittedHeadSha,
    )
    .sort((left, right) => left.number - right.number)[0];
}

/** The journal is the authoritative no-send certificate for this exact CREATE.
 * A lost lease or interrupted checkpoint refund must not strand the next owner.
 */
async function recoverUnsentCreate(db: AppDb, effect: TaskEffectRow): Promise<TaskEffectRow> {
  if (!hasCreateEvidence(effect) || !effect.resultPublishCallStartedAt) return effect;
  return db.transaction(async (tx) => {
    const locked = await lockPrTask(tx, effect.taskId);
    if (!locked || locked.state.cycle !== effect.originCycle || locked.state.phase === "closed")
      throw new PublicationOwnerStaleError("Result publication owner is stale");
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome !== "applied") throw new PublicationLeaseLostError();
    const current = lease.effect;
    if (!hasCreateEvidence(current) || !current.resultPublishCallStartedAt) return current;
    const [operation] = await tx
      .select()
      .from(forgeSelfOperations)
      .where(
        and(
          eq(forgeSelfOperations.taskId, current.taskId),
          eq(forgeSelfOperations.kind, "pr_open"),
          eq(forgeSelfOperations.ownerKey, `result:${current.id}`),
          eq(forgeSelfOperations.dispatchedAt, current.resultPublishCallStartedAt),
        ),
      );
    if (
      !operation?.prEvidence?.knownUnsent ||
      operation.prEvidence.request ||
      operation.prEvidence.cycle !== current.originCycle
    )
      return current;
    const [released] = await tx
      .update(taskEffects)
      .set({
        resultPublishStage: "pr_lookup",
        resultPublishCallAttempts: 0,
        resultPublishCallStartedAt: null,
        resultPublishCallCompletedAt: null,
      })
      .where(eq(taskEffects.id, current.id))
      .returning();
    if (!released) throw new PublicationLeaseLostError();
    return released;
  });
}

async function finishPinnedPublication(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
  task: typeof tasks.$inferSelect,
  pushId: string | null,
  inspectOnly: boolean,
) {
  const block = async (reason: string, terminal = true) =>
    ({
      outcome: await settlePublicationFailure(db, effect, payload, reason, false, terminal),
    }) as const;
  if (!effect.leaseToken) throw new PublicationLeaseLostError();
  if (!pushId || !taskRepositoryExecutionEnabled()) return block("No verified publication landing");
  if (
    !(await checkpoint(db, effect, {
      resultPublishStage: "pr_lookup",
      resultPublishCallStartedAt: effect.resultPublishCallStartedAt ?? new Date(),
    }))
  )
    throw new PublicationLeaseLostError();
  const source: PublicationSource = {
    projectId: task.projectId,
    taskId: task.id,
    cycle: effect.originCycle,
    baseBranch: payload.baseBranch,
    headBranch: payload.headBranch,
    headSha: payload.submittedHeadSha,
    pushRequestId: pushId,
    executionGeneration: payload.executionGeneration,
    coordinatorAgentId: payload.coordinatorAgentId,
    producer: { kind: "result", effect: { id: effect.id, leaseToken: effect.leaseToken } },
  };
  const prepared = await preparePinnedFence(db, source);
  if (task.codeTarget) {
    const number = await linkedRequestNumber(db, task, prepared.anchor);
    const status = number && (await inspectLinkedRequest(db, prepared, number));
    if (!status) return block("Triggering pull request could not be verified");
    return {
      outcome: await settlePublicationSuccess(db, effect, payload, status, prepared),
    } as const;
  }
  const outcome = await continuePinnedPublication(db, source, prepared);
  if (outcome.kind === "ready") {
    if (!inspectOnly)
      await onPinnedRequestReady(db, prepared, outcome.operationId, outcome.status.number);
    return {
      outcome: await settlePublicationSuccess(db, effect, payload, outcome.status, prepared),
    } as const;
  }
  if (outcome.kind === "defer_goal_owner" && !inspectOnly) {
    const waited = await waitForGoalPublicationOwner(db, effect, effect.originCycle);
    if (waited !== "proceed") return { outcome: waited } as const;
  }
  return block(
    "No verified open request for this Result",
    inspectOnly || outcome.kind !== "unresolved",
  );
}

async function handleResultPublishEffectInner(db: AppDb, claimed: TaskEffectRow) {
  const payload = parsePayload(claimed);
  let ambiguousRetry = hasCreateEvidence(claimed);
  let effect = claimed;
  let pushPublicReason: string | undefined;
  let rejectedPushSequence: number | null = null;
  // Dispatch errors carry exact admission evidence (null); a settled row attributes only to its
  // recorded identity, and an unverifiable one ("none") reports nothing.
  let pushAttribution: CredentialIdentity | null | "none" = null;
  // A drive exception carries no terminal push outcome: only its typed evidence reports.
  let pinnedPushId: string | undefined;
  let pushDriveFailed = false as boolean;
  const prepare = <T>(run: () => Promise<T>) =>
    withUnsentDispatchContention("publication preparation", run);
  try {
    let fence = await prepare(() => checkPublishFence(db, effect, payload));
    effect = await prepare(() => recoverUnsentCreate(db, fence.effect));
    ambiguousRetry = hasCreateEvidence(effect);
    const goalOwner =
      fence.task.kind === "goal"
        ? await loadGoalPublicationOwner(db, payload.taskId, fence.state.cycle)
        : null;
    if (goalOwner && (goalOwner.state === "pending" || goalOwner.state === "leased")) {
      const waited = await waitForGoalPublicationOwner(db, effect, fence.state.cycle);
      if (waited !== "proceed") return { outcome: waited } as const;
    }
    if (fence.task.remoteId && goalOwner) {
      const [landing] = await db
        .select()
        .from(gitPushRequests)
        .where(
          and(
            eq(gitPushRequests.ownerEffectId, goalOwner.id),
            eq(gitPushRequests.origin, "goal"),
            eq(gitPushRequests.taskId, payload.taskId),
            eq(gitPushRequests.state, "succeeded"),
            eq(gitPushRequests.branch, payload.headBranch),
            eq(gitPushRequests.headSha, payload.submittedHeadSha),
          ),
        )
        .orderBy(desc(gitPushRequests.completedAt), desc(gitPushRequests.createdAt))
        .limit(1);
      return await finishPinnedPublication(
        db,
        effect,
        payload,
        fence.task,
        landing && pinnedFence(landing) ? landing.id : null,
        true,
      );
    }
    // A failed push advances this sequence, so the retry pushes under a new
    // id; a push still in flight keeps its id across effect runs.
    const pushSequence = effect.resultPublishPushSequence;
    const pushId = await loadCurrentPushId(db, effect.id, "result_publish");
    // Send admission belongs to `driveGitPush`; a started or settled row reconciles unvetoed.
    let row = await loadGitPushRequest(db, pushId);
    // Only starting or sending a push needs the runtime. A started or settled
    // row is read from the database, so an offline runtime cannot hold back
    // its outcome.
    let runtimeId: string | null = null;
    const admissionRefusal =
      row === null ? codeTargetPushAdmissionRefusal(fence.task, fence.project) : null;
    if (admissionRefusal)
      return {
        outcome: await settlePublicationFailure(
          db,
          effect,
          payload,
          admissionRefusal,
          ambiguousRetry,
          true,
        ),
      } as const;
    if (
      row === null ||
      (row.state === "dispatching" && !(pinnedFence(row) && row.sendAttempts > 0))
    ) {
      const runtime = await resolveRepoRuntimeTarget(db, fence.task, fence.coordinator);
      if (runtime.outcome !== "available") {
        return { outcome: await deferPublication(db, effect, runtime.reason) } as const;
      }
      runtimeId = runtime.target.runtimeId;
    }
    const renewed = await prepare(() =>
      renewLease(
        db,
        { id: effect.id, leaseToken: effect.leaseToken ?? "" },
        RESULT_PUSH_LEASE_SECONDS,
      ),
    );
    if (renewed.outcome === "lost_lease") return { outcome: "lost_lease" as const };
    effect = renewed.effect;
    const pushing = await prepare(() =>
      checkpoint(db, effect, {
        resultPublishStage: "push_reconciliation",
        resultPublishCallStartedAt: effect.resultPublishCallStartedAt ?? new Date(),
      }),
    );
    if (!pushing) return { outcome: "lost_lease" as const };
    effect = pushing;
    if (!row && runtimeId !== null) {
      const coordinatorId = fence.coordinator.id;
      const project = fence.project;
      const inserted = await prepare(() =>
        db.transaction(async (tx) => {
          await lockProjectRow(tx, project.id, fence.task.remoteId ? "no key update" : "share");
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, effect.taskId))
            .for(TASK_ROW_LOCK);
          const lease = await lockActiveEffectLeaseForCommit(tx, {
            id: effect.id,
            leaseToken: effect.leaseToken ?? "",
          });
          if (lease.outcome === "lost_lease") throw new PublicationLeaseLostError();
          if (!(await loadExactPublishOwners(tx, lease.effect, payload))) {
            throw new PublicationOwnerStaleError("Result publication owner is stale");
          }
          if (
            fence.task.remoteId &&
            fence.task.kind === "goal" &&
            (await loadGoalPublicationOwner(tx, payload.taskId, effect.originCycle))
          )
            return "push-in-progress" as const;
          return insertGitPushRequest(tx, {
            pushId,
            origin: "publication",
            sourceSha: payload.submittedHeadSha,
            taskId: payload.taskId,
            project,
            coordinator: { id: coordinatorId, branchName: payload.headBranch },
            runtimeId,
            ownerEffectId: effect.id,
            // A head that can't merge into its base would only start a CI run
            // that fails; the runtime refuses it before it reaches the remote.
            mergeCheckBase: project.nudgeOnMergeConflict ? payload.baseBranch : null,
          });
        }),
      );
      if (inserted === "push-in-progress") {
        return {
          outcome: await deferPublication(db, effect, "waiting for another push of this task"),
        } as const;
      }
      if (isTerminalCodeTargetPushFailure(inserted)) {
        return {
          outcome: await settlePublicationFailure(
            db,
            effect,
            payload,
            inserted,
            ambiguousRetry,
            true,
          ),
        } as const;
      }
      row = await loadGitPushRequest(db, pushId);
    }
    if (row?.state === "dispatching") {
      const leased = effect;
      try {
        row = await driveGitPush(db, pushId, {
          credential: { kind: "token" },
          nonWaiting: true,
          lockOwners: publicationOwnerPolicy.bind({
            id: leased.id,
            leaseToken: leased.leaseToken ?? "",
            payload,
          }),
        });
      } catch (error) {
        pushDriveFailed = true;
        const failedPush = await loadGitPushRequest(db, pushId);
        if (failedPush?.state === "failed") rejectedPushSequence = pushSequence;
        throw error;
      }
    }
    if (row && isActiveGitPushState(row.state)) {
      const deferred = await deferUntilGitPushSettles(db, effect, pushId);
      if (deferred !== "settled") return { outcome: deferred } as const;
      row = await loadGitPushRequest(db, pushId);
    }
    if (!row) throw new McpToolError("Result publication push request is missing");
    const pin = pinnedFence(row);
    pinnedPushId = pin ? row.id : undefined;
    const recovery = await reconcileMissingReport(db, effect, row);
    if (recovery && recovery.outcome !== "recovered") return recovery;
    const retirePinnedLanding = async (reason: string) =>
      ({
        outcome: await settlePublicationFailure(
          db,
          effect,
          payload,
          reason,
          false,
          true,
          "retire_pinned_landing",
        ),
      }) as const;
    if (recovery) {
      const manual = recovery.manual;
      if (
        !pin ||
        manual.headSha !== payload.submittedHeadSha ||
        manual.coordinatorAgentId !== row.coordinatorAgentId ||
        manual.codeTargetEpoch !== row.codeTargetEpoch ||
        manual.runtimeId !== row.runtimeId ||
        manual.expectedRemoteHeadSha !== row.expectedRemoteHeadSha ||
        !recovery.sameCheckout
      )
        return await retirePinnedLanding("Manual recovery did not prove the submitted head");
      row = manual;
    }
    const outcomeIdentity = recovery ? null : pushOutcomeCredentialIdentity(row);
    await replayGitPushRefusalNotice(db, row);
    // The fence runs before the outcome is read: a push that failed because
    // its owner went stale settles as stale.
    fence = await prepare(() => checkPublishFence(db, effect, payload));
    effect = fence.effect;
    if (row.state !== "succeeded" || row.headSha === null) {
      pushPublicReason = pushFailureReason(pushFailureCatalogCopy(row), row.error);
      if (
        row.errorClass === "remote_head_moved" ||
        isTerminalCodeTargetPushFailure(row.error ?? "")
      ) {
        return {
          outcome: await settlePublicationFailure(
            db,
            effect,
            payload,
            row.errorClass === "remote_head_moved"
              ? REMOTE_HEAD_MOVED_REASON
              : (row.error ?? "code_target_push_blocked"),
            ambiguousRetry,
            true,
            null,
            undefined,
            pushPublicReason,
          ),
        } as const;
      }
      if (row.errorClass === "redaction_capacity_exceeded") {
        return {
          outcome: await settlePublicationFailure(
            db,
            effect,
            payload,
            "runtime redaction registry is full",
            ambiguousRetry || hasCreateEvidence(effect),
            true,
            null,
            undefined,
            pushPublicReason,
          ),
        } as const;
      }
      const accessRefusal = publicationAccessRefusal(row.errorClass);
      if (accessRefusal) {
        // A credential or permission refusal stops only this attempt. The
        // sequence advances, so an explicit Retry pushes under a new id with
        // the credential current at that time; no shared external cause is
        // recorded, so other publications on the same credential carry on.
        console.warn("[publication] access refused", {
          effectId: effect.id,
          errorClass: row.errorClass,
        });
        return {
          outcome: await settlePublicationFailure(
            db,
            effect,
            payload,
            accessRefusal,
            ambiguousRetry || hasCreateEvidence(effect),
            true,
            pushSequence,
            undefined,
            pushPublicReason,
          ),
        } as const;
      }
      rejectedPushSequence = pushSequence;
      pushAttribution = outcomeIdentity ?? "none";
      const reason = row.error ?? "Result publication push failed";
      // A frozen head that conflicts with its base can never publish: the
      // attempt goes back to the coordinator instead of retrying.
      if (
        row.errorClass === "conflict" &&
        (await requestConflictChanges(db, payload, row, fence.task.kind === "goal"))
      ) {
        return {
          outcome: await settlePublicationFailure(
            db,
            effect,
            payload,
            reason,
            ambiguousRetry || hasCreateEvidence(effect),
            true,
            rejectedPushSequence,
            undefined,
            pushPublicReason,
          ),
        } as const;
      }
      throw new GitProviderError(
        reason,
        null,
        row.errorClass === "permanent" ? "invalid" : row.errorClass,
      );
    }
    if (
      row.branch !== payload.headBranch ||
      row.headSha.toLowerCase() !== payload.submittedHeadSha
    ) {
      throw new McpToolError("Result publication push did not preserve the frozen head");
    }

    if (pin) {
      const landed = row;
      const artifact = await recordBranchPushArtifact(db, {
        taskId: payload.taskId,
        project: fence.project,
        pinned: true,
        repository: {
          repoUrl: row.repoUrl,
          provider: row.gitProvider,
          forgeRepoId: row.forgeRepoId,
        },
        agentId: fence.coordinator.id,
        branch: payload.headBranch,
        headSha: row.headSha,
        repositoryHeadAdvance: false,
        stillOwned: async (tx) => {
          const lease = await lockActiveEffectLeaseForCommit(tx, {
            id: effect.id,
            leaseToken: effect.leaseToken ?? "",
          });
          if (lease.outcome === "lost_lease") throw new PublicationLeaseLostError();
          return (
            !!(await loadExactPublishOwners(tx, lease.effect, payload)) &&
            (recovery
              ? await manualLandingCurrent(tx, landed)
              : await pinnedLandingOwned(tx, landed))
          );
        },
      });
      if (artifact === "not-owned") return await retirePinnedLanding("Landing displaced");
      const admission = await prepareRecordedEffectExternalOperation(
        "push",
        outcomeIdentity,
        landed.id,
      );
      if (
        admission &&
        pin.episode &&
        admission.causeId === pin.episode.causeId &&
        admission.episode === pin.episode.episode &&
        admission.failureRevision === pin.episode.failureRevision &&
        admission.credentialEpoch === pin.episode.credentialEpoch
      )
        await clearExternalFailureCause(db, admission);
      return await finishPinnedPublication(db, effect, payload, fence.task, landed.id, false);
    }
    if (fence.task.remoteId) throw new PublicationOwnerStaleError("Missing pinned landing");
    const prepared = await withUnsentDispatchContention("publication provider preparation", () =>
      preparePublicationFence(db, fence.project.id, {
        repoUrl: row.repoUrl,
        provider: row.gitProvider,
        forgeRepoId: row.forgeRepoId,
      }),
    );
    if (
      prepared.repository.provider !== payload.provider ||
      prepared.repository.repoUrl !== payload.repoUrl
    )
      throw new PublicationOwnerStaleError("Repository connection changed during publication");
    const fenceProviderIo = () =>
      withUnsentDispatchContention("publication provider fence", () =>
        db.transaction((tx) => fencePublicationFence(tx, prepared)),
      );
    const succeededPushAdmission = await prepareRecordedEffectExternalOperation(
      "push",
      outcomeIdentity,
    );
    if (succeededPushAdmission) await clearExternalFailureCause(db, succeededPushAdmission);
    const pushedHeadSha = row.headSha;
    // The push happened: record it before the provider half, which can fail on
    // its own. Five branch-to-task lookups in `webhooks.ts` and the
    // merge-conflict dedup all read this artifact, and publication was the one
    // push path that never wrote one.
    //
    // `repositoryHeadAdvance: false` because this sha is already on record as a
    // `commit` artifact and already ran the head-advance hook then. Left at the
    // default, a publication landing late (ref since moved to a newer head, this
    // attempt invalidated, the newer one under validation) would make its STALE
    // sha the newest artifact, which is how `latestRepositoryHead` picks a head,
    // and cancel the newer head's running validation as stale. `stillOwned` is
    // the second half of that: an attempt that is no longer the current open
    // submitted one records nothing, and the successor's own publication push
    // supplies the row the webhooks want.
    await recordBranchPushArtifact(db, {
      taskId: payload.taskId,
      project: fence.project,
      repository: { repoUrl: row.repoUrl, provider: row.gitProvider, forgeRepoId: row.forgeRepoId },
      agentId: fence.coordinator.id,
      branch: payload.headBranch,
      headSha: pushedHeadSha,
      repositoryHeadAdvance: false,
      stillOwned: async (tx) => (await loadExactPublishOwners(tx, effect, payload)) !== null,
    });
    fence = await prepare(() => checkPublishFence(db, effect, payload));
    const providerLease = await prepare(() =>
      renewLease(
        db,
        { id: effect.id, leaseToken: effect.leaseToken ?? "" },
        RESULT_PUSH_LEASE_SECONDS,
      ),
    );
    if (providerLease.outcome === "lost_lease") return { outcome: "lost_lease" as const };
    effect = providerLease.effect;
    const lookup = await prepare(() =>
      checkpoint(db, effect, {
        resultPublishStage: ambiguousRetry ? "ambiguous_reconciliation" : "pr_lookup",
      }),
    );
    if (!lookup) return { outcome: "lost_lease" as const };
    effect = lookup;
    const provider = await withUnsentDispatchContention("publication provider preparation", () =>
      createGitProviderForProject(db, {
        expectedRepository: prepared.repository,
        projectId: fence.project.id,
        taskId: effect.taskId,
        actor: { userId: fence.task.createdBy },
      }),
    );
    const prPolicy = publicationPrPolicy(fence.task);
    const lookupPayload = fence.task.codeTarget
      ? {
          ...payload,
          headBranch: fence.task.codeTarget.branch,
          baseBranch: fence.task.codeTarget.baseBranch,
        }
      : payload;
    const findCandidates = async () => {
      await fenceProviderIo();
      const found = await findProviderPullRequests(provider, lookupPayload);
      return prPolicy === "link_existing"
        ? found.filter((candidate) => candidate.state === "open")
        : found.filter(
            (candidate) =>
              taskRepositoryPullRequest(candidate, prepared.repository.forgeRepoId) &&
              candidate.targetBranch === payload.baseBranch,
          );
    };
    let candidates = await findCandidates();
    let pullRequestCreated = false;
    let status = exactPullRequest(candidates, payload);
    // The push ack already matched the frozen head, so a PR on this branch at
    // another head right after it is the provider still applying the push.
    // Look once more before counting it; a head that still differs fails
    // closed below.
    if (
      !status &&
      candidates.length > 0 &&
      candidates.every((candidate) => candidate.headBranch === payload.headBranch)
    ) {
      await new Promise((resolve) => setTimeout(resolve, headLagRelookupMs));
      candidates = await findCandidates();
      status = exactPullRequest(candidates, payload);
    }
    if (!status && prPolicy === "link_existing") {
      return {
        outcome: await settlePublicationFailure(
          db,
          effect,
          payload,
          "code_target_pr_not_found",
          false,
          true,
        ),
      } as const;
    }
    if (!status && candidates.length > 0) {
      throw new McpToolError("provider pull request head does not match the frozen Result");
    }
    if (!status && ambiguousRetry) {
      throw new McpToolError(
        "provider has not exposed the created pull request yet; reconciliation will retry",
      );
    }
    if (!status && goalOwner) {
      throw new McpToolError(
        "the goal merge request is not visible yet; reconciliation will retry",
      );
    }
    const prOwner = {
      taskId: payload.taskId,
      cycle: effect.originCycle,
      ownerKey: `result:${effect.id}`,
      prepared,
      headBranch: payload.headBranch,
      baseBranch: payload.baseBranch,
      headSha: pushedHeadSha,
    };
    const ownsPr = async (tx: import("@/server/task-state/tx").Tx) => {
      const lease = await lockActiveEffectLeaseForCommit(tx, {
        id: effect.id,
        leaseToken: effect.leaseToken ?? "",
      });
      return (
        lease.outcome === "applied" &&
        (await loadExactPublishOwners(tx, lease.effect, payload)) !== null
      );
    };
    const goalBody =
      prPolicy === "create" && fence.task.kind === "goal"
        ? await composeTaskPullRequestBody(db, fence.task, fence.attempt.summary)
        : undefined;
    if (!status) {
      fence = await prepare(() => checkPublishFence(db, effect, payload));
      const createLease = await prepare(() =>
        renewLease(
          db,
          { id: effect.id, leaseToken: effect.leaseToken ?? "" },
          RESULT_PUSH_LEASE_SECONDS,
        ),
      );
      if (createLease.outcome === "lost_lease") return { outcome: "lost_lease" as const };
      effect = createLease.effect;
      await fenceProviderIo();
      const beforeCreate = {
        resultPublishStage: effect.resultPublishStage,
        resultPublishCallAttempts: effect.resultPublishCallAttempts,
        resultPublishCallStartedAt: effect.resultPublishCallStartedAt,
        resultPublishCallCompletedAt: effect.resultPublishCallCompletedAt,
      };
      const admission = await prepare(() =>
        db.transaction(async (tx) => {
          const operation = await admitPrCreate(tx, prOwner, ownsPr);
          if (!operation?.prEvidence) return null;
          const [checkpointed] = await tx
            .update(taskEffects)
            .set({
              resultPublishStage: "create_dispatched",
              resultPublishCallAttempts: (effect.resultPublishCallAttempts ?? 0) + 1,
              resultPublishCallStartedAt: operation.dispatchedAt,
              resultPublishCallCompletedAt: null,
            })
            .where(
              and(
                eq(taskEffects.id, effect.id),
                eq(taskEffects.state, "leased"),
                eq(taskEffects.leaseToken, effect.leaseToken ?? ""),
              ),
            )
            .returning();
          if (!checkpointed) throw new PublicationLeaseLostError();
          return { operation, checkpointed };
        }),
      );
      if (!admission) return { outcome: "lost_lease" as const };
      effect = admission.checkpointed;
      let created: CreatePullRequestResult | null = null;
      let acknowledgedCreate = false;
      try {
        const acknowledged = await provider.createPullRequest(
          {
            headBranch: payload.headBranch,
            baseBranch: payload.baseBranch,
            title: automaticPullRequestTitle(fence.task),
            ...(goalBody === undefined ? {} : { body: goalBody }),
          },
          { deadlineAt: Date.parse(admission.operation.prEvidence?.deadlineAt ?? "") },
        );
        acknowledgedCreate = true;
        created = await verifyCreatedPullRequest(
          provider,
          acknowledged,
          prepared.repository.forgeRepoId,
          payload.headBranch,
          payload.baseBranch,
        );
        await recordCreatedPr(db, admission.operation, created);
      } catch (error) {
        if (!acknowledgedCreate && error instanceof UnsentDispatchContentionError) {
          await markPrCreateUnsent(db, admission.operation);
          const site = describeLockContention(error, "publication create");
          const deferred = await deferEffectForContention(db, effect, {
            site,
            changes: beforeCreate,
            predicate: and(
              eq(taskEffects.resultPublishStage, "create_dispatched"),
              eq(
                taskEffects.resultPublishCallAttempts,
                (beforeCreate.resultPublishCallAttempts ?? 0) + 1,
              ),
            ),
          });
          return deferred.outcome === "applied"
            ? ({ outcome: "contention_deferred", site } as const)
            : ({ outcome: "lost_lease" } as const);
        }
        // Another creator (the branch push's automatic PR) can open the PR
        // between our lookup and this create; the provider then refuses the
        // duplicate. An exact PR on the frozen head is ours to adopt.
        const adopted =
          !acknowledgedCreate &&
          error instanceof GitProviderError &&
          isDuplicatePullRequestRefusal(error)
            ? exactPullRequest(await findCandidates(), payload)
            : undefined;
        if (adopted) {
          status = adopted;
        } else {
          const failure = await effectExternalFailure(
            error instanceof Error ? error : new Error("PR creation failed"),
            "createPullRequest",
          );
          if (
            !acknowledgedCreate &&
            ((error instanceof Error && isPrMutationKnownUnsent(error)) ||
              failure?.failure.disposition === "access" ||
              failure?.failure.disposition === "unit")
          ) {
            await markPrCreateUnsent(db, admission.operation);
            const released = await checkpoint(
              db,
              effect,
              {
                resultPublishStage: "pr_lookup",
                resultPublishCallAttempts: 0,
                resultPublishCallStartedAt: null,
                resultPublishCallCompletedAt: null,
              },
              { createRefused: true },
            );
            if (!released) throw new PublicationLeaseLostError();
            effect = released;
          }
          throw error;
        }
      }
      if (created) {
        if (created.headSha.toLowerCase() !== payload.submittedHeadSha) {
          throw new McpToolError("created pull request head does not match the frozen Result");
        }
        status = {
          id: created.id,
          number: created.number,
          state: "open",
          webUrl: created.webUrl,
          targetBranch: payload.baseBranch,
          mergeable: null,
          headBranch: payload.headBranch,
          headSha: created.headSha,
          sourceRepositoryId: created.sourceRepositoryId,
          targetRepositoryId: created.targetRepositoryId,
          mergeCommitSha: null,
          mergedAt: null,
        };
        pullRequestCreated = true;
      }
    }
    if (!status) throw new McpToolError("pull request is not available after creation");
    if (
      prPolicy === "create" &&
      !pullRequestCreated &&
      !(await recordAdoptedPr(db, prOwner, status, ownsPr))
    ) {
      throw new PublicationOwnerStaleError("Result publication owner is stale");
    }
    await db.transaction(async (tx) => {
      await fencePublicationFence(tx, prepared);
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, payload.taskId))
        .for(TASK_ROW_LOCK);
      const cached = await tx
        .select()
        .from(artifacts)
        .where(
          and(
            eq(artifacts.taskId, payload.taskId),
            eq(artifacts.type, "pr"),
            eq(artifacts.prNumber, status.number),
            sql`${artifacts.refData}->>'providerId' = ${status.id}`,
          ),
        );
      if (
        cached.some(
          (artifact) => !authorizesPrArtifactRepository(artifact, prepared.repository, status),
        )
      )
        throw new McpToolError("PR artifact repository changed");
    });
    await fenceProviderIo();
    await onPullRequestReady(db, {
      expectedRepository: prepared.repository,
      projectId: fence.project.id,
      taskId: effect.taskId,
      actor: { userId: fence.task.createdBy },
      pullRequest: status,
      created: pullRequestCreated,
    });
    if (goalBody !== undefined) {
      await checkPublishFence(db, effect, payload);
      await fenceProviderIo();
      await provider.updatePullRequest(
        { number: status.number },
        {
          title: automaticPullRequestTitle(fence.task),
          body: goalBody,
        },
      );
    }
    return {
      outcome: await settlePublicationSuccess(db, effect, payload, status, prepared),
    } as const;
  } catch (error) {
    if (error instanceof PublicationLeaseLostError) return { outcome: "lost_lease" as const };
    if (error instanceof UnsentDispatchContentionError) {
      const site = describeLockContention(error, "publication");
      const deferred = await deferEffectForContention(db, effect, {
        site,
      });
      return deferred.outcome === "applied"
        ? ({ outcome: "contention_deferred", site } as const)
        : ({ outcome: "lost_lease" } as const);
    }
    if (error instanceof PublicationOwnerStaleError) {
      console.warn("[publication] stale owner", {
        effectId: effect.id,
        reason: error.message,
      });
      return {
        outcome: await settlePublicationFailure(
          db,
          effect,
          payload,
          error.message,
          ambiguousRetry || hasCreateEvidence(effect),
          true,
          rejectedPushSequence,
        ),
      } as const;
    }
    const connectionReason = publicationConnectionChangedReason(error);
    if (connectionReason !== null) {
      console.warn("[publication] connection changed", {
        effectId: effect.id,
        reason: connectionReason,
      });
      return {
        outcome: await settlePublicationFailure(
          db,
          effect,
          payload,
          connectionReason,
          ambiguousRetry || hasCreateEvidence(effect),
          false,
          rejectedPushSequence,
        ),
      } as const;
    }
    const reason = reportPublicFailure(error, "publication");
    const forgeDetail = forgeFailureDetail(error instanceof Error ? error : null);
    const publicReason =
      pushPublicReason ??
      (forgeDetail
        ? forgeFailureReason({
            provider: payload.provider,
            ...forgeDetail,
            cause: providerErrorCause(error instanceof Error ? error : null),
            operation: "publish the Result pull request",
          })
        : undefined);
    if (
      error instanceof RepoRuntimeTargetError ||
      (error instanceof Error && isRuntimeRequiredError(error))
    ) {
      return { outcome: await deferPublication(db, effect, reason) } as const;
    }
    return {
      outcome: await settlePublicationFailure(
        db,
        effect,
        payload,
        reason,
        ambiguousRetry || hasCreateEvidence(effect),
        false,
        rejectedPushSequence,
        pushDriveFailed
          ? await effectExternalFailure(
              error instanceof Error ? error : new Error("publication failed"),
              "push",
              null,
            )
          : rejectedPushSequence === null
            ? await effectExternalFailure(
                error instanceof Error ? error : new Error("publication failed"),
                "findPullRequests",
              )
            : pushAttribution === "none"
              ? undefined
              : await effectExternalFailure(
                  error instanceof Error ? error : new Error("publication failed"),
                  "push",
                  pushAttribution,
                  pinnedPushId,
                ),
        publicReason,
      ),
    } as const;
  }
}

/**
 * Request changes on the attempt whose publication push the runtime refused
 * for a merge conflict. `false` when the attempt is no longer under review or
 * the request failed; publication then fails and retries as usual.
 */
async function requestConflictChanges(
  db: AppDb,
  payload: ResultPublishPayload,
  row: GitPushRequestRow,
  goal: boolean,
): Promise<boolean> {
  try {
    return await requestChangesForPublicationConflict(db, {
      taskId: payload.taskId,
      attemptId: payload.attemptId,
      feedback: formatPublicationConflictMessage(
        payload.headBranch,
        payload.baseBranch,
        row.error ?? `branch ${payload.headBranch} conflicts with origin/${payload.baseBranch}`,
        { goal },
      ),
      commandId: `push-conflict:${row.id}`,
    });
  } catch (error) {
    console.warn(
      `[publication] request changes for push conflict on task ${payload.taskId}:`,
      error,
    );
    return false;
  }
}

export const PUBLICATION_WORKFLOW_PERMISSION_REFUSED =
  "The repository credential cannot update .github/workflows: grant the workflow scope (classic PAT or OAuth app) or Workflows write (fine-grained PAT or GitHub App, and approve the updated installation permissions for a GitHub App), reconnect the credential, then Retry publication.";
export const PUBLICATION_CREDENTIAL_REJECTED =
  "The repository credential was rejected or changed during the push: update or reconnect it, then Retry publication.";

/** Fixed access copy for a push refused over its credential or permission. */
function publicationAccessRefusal(errorClass: GitPushRequestRow["errorClass"]): string | null {
  if (errorClass === "permission_denied") return PUBLICATION_WORKFLOW_PERMISSION_REFUSED;
  if (errorClass === "credential_rejected" || errorClass === "credential_reissue_exhausted")
    return PUBLICATION_CREDENTIAL_REJECTED;
  return null;
}

export const PUBLICATION_ACCESS_BLOCKED =
  "External repository access is blocked; update credentials or retry the external failure";

async function publicationRecoveryBlocked(db: AppDbOrTx, effect: TaskEffectRow): Promise<boolean> {
  const [row] = await db
    .select({
      blocked: externalEffectRecoveryBlockedSql(
        sql`${effect.id}`,
        await currentPinnedPublisher(db, effect),
      ),
    })
    .from(taskEffects)
    .where(eq(taskEffects.id, effect.id));
  return row?.blocked ?? true;
}

/** Structural eligibility is independent of the completed retry episode. */
async function isPublicationRecoverable(db: AppDbOrTx, effect: TaskEffectRow): Promise<boolean> {
  if (effect.state !== "pending" && effect.state !== "dead") return false;
  const parsed = EFFECT_INTENT_SPECS.result_publish.payloadSchema.safeParse(effect.payload);
  if (!parsed.success) return false;
  const owner = await loadExactPublishOwners(db, effect, parsed.data);
  if (!owner) return false;
  // Target recovery requires a fresh reopen, not another publication attempt.
  if (
    owner.task.codeTarget !== null &&
    (effect.lastError === "code_target_pr_not_found" ||
      effect.lastError === "remote_head_moved" ||
      effect.lastError === REMOTE_HEAD_MOVED_REASON ||
      isTerminalCodeTargetPushFailure(effect.lastError ?? ""))
  )
    return false;
  const [designation] = await db
    .select({ id: resultAttemptPublications.id })
    .from(resultAttemptPublications)
    .where(
      and(
        eq(resultAttemptPublications.taskId, effect.taskId),
        eq(resultAttemptPublications.attemptId, parsed.data.attemptId),
      ),
    )
    .limit(1);
  return !designation;
}

/** Re-read the immutable designation and released source, not a cached view. */
export async function exactDesignationCurrent(db: AppDbOrTx, input: PublicationViewInput) {
  if (!taskRepositoryExecutionEnabled()) return true;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId));
  if (!task?.remoteId) return !!task;
  const [pub] = await db
    .select()
    .from(resultAttemptPublications)
    .where(
      and(
        eq(resultAttemptPublications.taskId, task.id),
        eq(resultAttemptPublications.attemptId, input.attemptId),
        eq(resultAttemptPublications.projectId, task.projectId),
      ),
    );
  if (!pub) return false;
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, task.id),
        eq(taskEffects.effectKind, "result_publish"),
        eq(taskEffects.target, pub.attemptId),
      ),
    );
  if (effect?.state !== "succeeded") return false;
  const payload = parsePayload(effect);
  if (
    payload.resultId !== pub.resultId ||
    payload.primaryItemId !== pub.primaryItemId ||
    payload.provider !== pub.provider ||
    payload.headBranch !== pub.headBranch ||
    payload.baseBranch !== pub.baseBranch ||
    payload.submittedHeadSha !== pub.submittedHeadSha ||
    payload.publicationCommandId !== pub.publicationCommandId ||
    pub.providerPullRequestId !== effect.resultPublishProviderPullRequestId ||
    pub.providerPullRequestNumber !== effect.resultPublishProviderPullRequestNumber ||
    pub.providerPullRequestUrl !== effect.resultPublishProviderPullRequestUrl
  )
    return false;
  const owner = await loadExactPublishOwners(db, effect, payload);
  if (!owner) return false;
  const repo = await readTaskPinnedRepository(db, {
    taskId: task.id,
    accountId: owner.project.accountId,
    projectId: task.projectId,
  });
  if (!repo) return false;
  if (task.codeTarget)
    return (
      pub.providerPullRequestNumber ===
      (await linkedRequestNumber(db, task, { ...repo, provider: repo.gitProvider }))
    );
  const { forgeSelfOperations: op } = await import("@/server/db/schema");
  const [operation] = await db
    .select({ id: op.id })
    .from(op)
    .where(
      and(
        eq(op.taskId, task.id),
        eq(op.accountId, repo.accountId),
        eq(op.provider, pub.provider),
        eq(op.repoId, repo.forgeRepoId),
        eq(op.target, pub.headBranch),
        inArray(op.kind, ["pr_open", "pr_adopt"]),
        sql`${op.ownerKey} LIKE 'pinned-pr-v1:%' AND ${op.prEvidence}->>'completedAt' IS NOT NULL AND ${op.prEvidence} @> ${JSON.stringify(
          {
            projectId: task.projectId,
            repoUrl: repo.repoUrl,
            headBranch: pub.headBranch,
            baseBranch: pub.baseBranch,
            request: {
              id: pub.providerPullRequestId,
              number: pub.providerPullRequestNumber,
              url: pub.providerPullRequestUrl,
              sourceRepositoryId: repo.forgeRepoId,
              targetRepositoryId: repo.forgeRepoId,
            },
          },
        )}::jsonb`,
      ),
    )
    .limit(1);
  return !!operation;
}

interface PublicationViewInput {
  taskId: string;
  attemptId: string;
}

function publicationViewKey(input: PublicationViewInput): string {
  return `${input.taskId}:${input.attemptId}`;
}

export async function loadResultPublicationViews(
  db: AppDbOrTx,
  inputs: readonly PublicationViewInput[],
): Promise<Map<string, ResultPublicationView>> {
  const unique = [...new Map(inputs.map((input) => [publicationViewKey(input), input])).values()];
  if (unique.length === 0) return new Map();
  const taskIds = [...new Set(unique.map((input) => input.taskId))];
  const attemptIds = [...new Set(unique.map((input) => input.attemptId))];
  const publications = await db
    .select()
    .from(resultAttemptPublications)
    .where(
      and(
        inArray(resultAttemptPublications.taskId, taskIds),
        inArray(resultAttemptPublications.attemptId, attemptIds),
      ),
    );
  const effects = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        inArray(taskEffects.taskId, taskIds),
        eq(taskEffects.effectKind, "result_publish"),
        inArray(taskEffects.target, attemptIds),
      ),
    )
    .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id));
  const waitingEffectIds = effects
    .filter(
      (effect) => (effect.state === "pending" || effect.state === "leased") && effect.lastError,
    )
    .map((effect) => effect.id);
  const pushes = waitingEffectIds.length
    ? await db
        .select({ ownerEffectId: gitPushRequests.ownerEffectId, state: gitPushRequests.state })
        .from(gitPushRequests)
        .where(inArray(gitPushRequests.ownerEffectId, waitingEffectIds))
    : [];
  // The push's terminal report owns completion. An active push keeps publication pending.
  const waitingPushOwners = new Set(
    pushes.flatMap((push) =>
      push.ownerEffectId && isActiveGitPushState(push.state) ? [push.ownerEffectId] : [],
    ),
  );
  const result = new Map<string, ResultPublicationView>();
  for (const input of unique) {
    const key = publicationViewKey(input);
    const designation = publications.find(
      (row) => row.taskId === input.taskId && row.attemptId === input.attemptId,
    );
    const effect = effects.find(
      (row) => row.taskId === input.taskId && row.target === input.attemptId,
    );
    if (designation) {
      result.set(key, {
        attemptId: input.attemptId,
        state: "designated",
        retryable: false,
        failure: null,
        designation: {
          id: designation.id,
          provider: designation.provider,
          pullRequestId: designation.providerPullRequestId,
          pullRequestNumber: designation.providerPullRequestNumber,
          pullRequestUrl: designation.providerPullRequestUrl,
          baseBranch: designation.baseBranch,
          headBranch: designation.headBranch,
          submittedHeadSha: designation.submittedHeadSha,
        },
      });
    } else if (!effect) {
      result.set(key, {
        attemptId: input.attemptId,
        state: "not_applicable",
        retryable: false,
        failure: null,
        designation: null,
      });
    } else if ((effect.lastError || effect.state === "dead") && !waitingPushOwners.has(effect.id)) {
      const blocked = await publicationRecoveryBlocked(db, effect);
      result.set(key, {
        attemptId: input.attemptId,
        state: "failed",
        retryable: !blocked && (await isPublicationRecoverable(db, effect)),
        ...(blocked ? { retryBlockedReason: PUBLICATION_ACCESS_BLOCKED } : {}),
        failure:
          effect.failureNotice && "reason" in effect.failureNotice
            ? effect.failureNotice.reason
            : blocked
              ? PUBLICATION_ACCESS_BLOCKED
              : (effect.lastError ?? "Result publication stopped"),
        designation: null,
      });
    } else {
      result.set(key, {
        attemptId: input.attemptId,
        state: "pending",
        retryable: false,
        failure: null,
        designation: null,
      });
    }
  }
  return result;
}

export async function loadResultPublicationView(
  db: AppDbOrTx,
  input: PublicationViewInput,
): Promise<ResultPublicationView> {
  const views = await loadResultPublicationViews(db, [input]);
  const view = views.get(publicationViewKey(input));
  if (!view) throw new Error("Result publication view projection is missing");
  return view;
}

export async function retryResultPublication(
  db: AppDb,
  input: {
    projectId: string;
    taskId: string;
    resultId: string;
    attemptId: string;
    /** Trusted browser session identity; omitted by machine callers. */
    actorUserId?: string;
  },
): Promise<
  {
    publication: ResultPublicationView;
    replayed: boolean;
  } & ({ status: "queued"; reason: null } | { status: "blocked"; reason: string })
> {
  const outcome = await db.transaction(async (tx) => {
    const card = await lockTaskCardMutation(tx, {
      projectId: input.projectId,
      taskId: input.taskId,
      writerKind: "publication",
    });
    const retry = async () => {
      const [owner] = await tx
        .select({ result: taskResults, attempt: resultAttempts })
        .from(resultAttempts)
        .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
        .where(
          and(
            eq(resultAttempts.projectId, input.projectId),
            eq(resultAttempts.taskId, input.taskId),
            eq(resultAttempts.resultId, input.resultId),
            eq(resultAttempts.id, input.attemptId),
          ),
        )
        .for("update")
        .limit(1);
      if (
        owner?.result.state !== "open" ||
        owner.result.currentAttemptId !== owner.attempt.id ||
        owner.attempt.state !== "submitted"
      ) {
        throw new McpToolError("Result publication retry owner is stale");
      }
      const [existingDesignation] = await tx
        .select({ id: resultAttemptPublications.id })
        .from(resultAttemptPublications)
        .where(
          and(
            eq(resultAttemptPublications.taskId, input.taskId),
            eq(resultAttemptPublications.attemptId, input.attemptId),
          ),
        )
        .limit(1);
      if (existingDesignation) {
        return { changed: false as const, blocked: false };
      }
      const [lockedEffect] = await tx
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, input.taskId),
            eq(taskEffects.effectKind, "result_publish"),
            eq(taskEffects.target, input.attemptId),
          ),
        )
        .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id))
        .for("update")
        .limit(1);
      if (!lockedEffect) {
        throw new McpToolError("Result publication retry has no exact failed effect");
      }
      if (lockedEffect.state === "leased") return { changed: false as const, blocked: false };
      if (lockedEffect.state !== "pending" && lockedEffect.state !== "dead") {
        throw new McpToolError("Result publication retry is not available");
      }
      const [activePush] = await tx
        .select({ id: gitPushRequests.id })
        .from(gitPushRequests)
        .where(
          and(
            eq(gitPushRequests.ownerEffectId, lockedEffect.id),
            inArray(gitPushRequests.state, ["dispatching", "awaiting_result", "running"]),
          ),
        )
        .limit(1);
      if (activePush) return { changed: false as const, blocked: false };
      if (
        lockedEffect.state === "pending" &&
        lockedEffect.lastError === null &&
        !lockedEffect.retryGaveUpAt
      ) {
        return { changed: false as const, blocked: false };
      }
      if (!(await isPublicationRecoverable(tx, lockedEffect))) {
        throw new McpToolError("Result publication retry owner is stale");
      }
      const publisher = await currentPinnedPublisher(tx, lockedEffect);
      const admission = await prepareExpiredExternalEffectAdmission(
        tx,
        lockedEffect,
        await taskStateDbNow(tx),
        publisher,
      );
      if (admission?.blocked) return { changed: false as const, blocked: true };
      // The gate locks each retained/current cause before this explicit recovery.
      // Cleared links must not keep suppressing this same owner after it is rearmed.
      await tx
        .delete(externalFailureBlockedWork)
        .where(
          and(
            eq(externalFailureBlockedWork.workKind, "task_effects"),
            eq(externalFailureBlockedWork.workId, lockedEffect.id),
            recoveryLinkSql(
              sql`${lockedEffect.id}`,
              sql`${externalFailureBlockedWork.causeId}`,
              publisher,
            ),
          ),
        );
      await tx.update(taskEffects).set(effectRetryReset).where(eq(taskEffects.id, lockedEffect.id));
      const updated = await rearmEffect(tx, lockedEffect.id, {
        reset: true,
        changes: { lastError: null, failureNotice: null },
        predicate: eq(taskEffects.state, lockedEffect.state),
      });
      if (updated.length !== 1)
        throw new Error("Result publication recovery lost its locked owner");
      if (!input.actorUserId) await recordTaskCardUpsert(tx, card);
      return { changed: true as const, blocked: false };
    };
    const userId = input.actorUserId;
    if (!userId) return retry();
    const boundary = productionTaskEntityMutationBoundary();
    const commit = await boundary.mutateInTransaction(tx, input.taskId, async (tx) => {
      const value = await retry();
      await recordHumanTaskAction(tx, { taskId: input.taskId, userId });
      return { value, sources: value.changed ? ["task_effects"] : [] };
    });
    boundary.publishAfterCommit(
      tx,
      commit,
      [input.taskId],
      "result-publication-retry",
      async (root, settlement) => {
        if (commit.value.changed) {
          await publishCommittedTaskMutation(root, {
            taskId: input.taskId,
            projectId: input.projectId,
            signals: [{ tag: "taskChanged" }],
            slices: ["results"],
            settlement,
          });
        }
      },
    );
    return commit.value;
  });
  if (outcome.changed && !input.actorUserId) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: input.taskId,
      projectId: input.projectId,
      signals: [{ tag: "taskChanged" }],
      slices: ["results"],
    });
  }
  return {
    publication: await loadResultPublicationView(db, input),
    replayed: !outcome.changed,
    ...(outcome.blocked
      ? { status: "blocked" as const, reason: PUBLICATION_ACCESS_BLOCKED }
      : { status: "queued" as const, reason: null }),
  };
}

registerRuntimePolicyError("PublicationLeaseLostError", PublicationLeaseLostError.prototype);
registerRuntimePolicyError("PublicationOwnerStaleError", PublicationOwnerStaleError.prototype);
const publicationOwnerPolicy = defineDispatchOwnerPolicy(
  "publication-owner",
  z.object({
    id: z.string(),
    leaseToken: z.string(),
    payload: EFFECT_INTENT_SPECS.result_publish.payloadSchema,
  }),
  async (tx, { id, leaseToken, payload }) => {
    const lease = await lockActiveEffectLeaseForCommit(tx as Tx, { id, leaseToken });
    if (lease.outcome === "lost_lease") throw new PublicationLeaseLostError();
    if (!(await loadExactPublishOwners(tx, lease.effect, payload)))
      throw new PublicationOwnerStaleError("Result publication owner is stale");
  },
);

export function handleResultPublishEffect(db: AppDb, effect: TaskEffectRow) {
  return withExternalEffect(db, effect, () => handleResultPublishEffectInner(db, effect));
}
