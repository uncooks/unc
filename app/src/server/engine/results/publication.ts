import { withDbRetry } from "@/server/db/retry";
import { landingHoldForE2e } from "./publication-e2e-hold";
import { resultCheckoutBinding } from "./publication-intent";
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
import {
  isLockContention,
  withUnsentDispatchContention,
} from "@/server/task-state/effects/lock-contention";
import { withLimitedLockWaits } from "@/server/runtime/authority-gate";
import { withoutSchedulerAdmission } from "@/server/scheduler/admission-context";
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
import {
  pinnedPushCheckoutMatches,
  taskRepositoryFromRemote,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import type { SelectedFields } from "drizzle-orm/pg-core";
import type { ExternalFailureReport } from "@/server/external-failure";
import {
  currentPinnedPublisher,
  withExternalEffect,
  effectExternalFailure,
  prepareRecordedEffectExternalOperation,
  prepareExpiredExternalEffectAdmission,
} from "@/server/task-state/effects/external";
import { signedCommitsBaseMessage, type CredentialIdentity } from "@/lib/connection-label";
import { recheckRecordedSigningRules } from "@/server/git/remote-branch-rules";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { lockPrTask, taskRepositoryPullRequest } from "./pr-operation-ledger";
import { publicationConnectionChangedReason } from "@/server/engine/results/publication-fence";

import { z } from "zod";
import { defineDispatchOwnerPolicy } from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { reportPublicFailure } from "@/server/public-error";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { isRuntimeRequiredError, RuntimeRequiredError } from "@/server/git/runtime-required";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import { readTaskPinnedRepository } from "@/server/git/repository-conflict";

import { rearmEffect } from "@/server/task-state/effects/rearm";
import {
  goalOwnerRefusedForSigning,
  goalOwnerWaitCleanup,
  loadGoalPublicationOwner,
} from "@/server/task-state/effects/goal-publication-owner";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  externalFailureBlockedWork,
  forgeSelfOperations,
  gitPushRequests,
  projects,
  projectGitRemotes,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  taskEffects,
  taskResults,
  taskStates,
  validationRounds,
  tasks,
} from "@/server/db/schema";
import { lockProjectArtifactSerial } from "@/server/artifacts/project-serial";
import {
  insertTaskEventRow,
  insertTaskEventRowIfAbsent,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import { McpToolError } from "@/server/engine/delivery";
import { automaticPullRequestTitle, recordBranchPushArtifact } from "@/server/engine/push";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import { onPinnedRequestReady } from "@/server/git/pr-hooks";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { loadCurrentPushId } from "@/server/task-state/effects/current-push";
import { RepoRuntimeTargetError, resolveRepoRuntimeTarget } from "@/server/engine/repo-runtime";
import {
  GIT_PUSH_START_ACK_TIMEOUT_MS,
  deferUntilGitPushSettles,
  driveGitPush,
  insertGitPushRequest,
  PUSH_CHECKOUT_REMOVAL_PENDING,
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
  reserveRepairedPublicationPush,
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
  lockEffectLeaseForSend,
  renewLease,
} from "@/server/task-state/effects/lease";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";
import { lockTaskCardMutation, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import type { ResultPublicationView } from "./types";
import { requestChangesForPublicationConflict } from "./provider-signal-review";
import { formatPublicationConflictMessage } from "@/server/engine/messages/webhooks";
import {
  coordinatorCommitEvidenceSelection,
  hasCoordinatorCommitEvidence,
} from "./coordinator-commit-evidence";
import { withResultNoticeBatch } from "@/server/integrations/outbound/result-notices";
import { admitEvidence, retirePinnedRequests } from "@/server/integrations/forge/ci-demand";

const RESULT_PUSH_LEASE_SECONDS = 150;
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

const publishEvidenceSelection = {
  task: tasks,
  project: {
    id: projects.id,
    accountId: projects.accountId,
    slug: projects.slug,
    prePushHookTimeoutSeconds: projects.prePushHookTimeoutSeconds,
    nudgeOnMergeConflict: projects.nudgeOnMergeConflict,
  },
  state: taskStates,
  result: taskResults,
  attempt: resultAttempts,
  item: resultItems,
  coordinator: agents,
};

function selectPublishEvidence<S extends SelectedFields>(
  tx: AppDbOrTx,
  payload: ResultPublishPayload,
  selection: S,
) {
  return tx
    .select({ ...publishEvidenceSelection, ...selection })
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
}

interface PublishEvidence {
  item: typeof resultItems.$inferSelect;
  attempt: typeof resultAttempts.$inferSelect;
  result: typeof taskResults.$inferSelect;
}

function matchesPublishEvidence(
  owner: PublishEvidence,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
) {
  return !(
    effect.taskId !== payload.taskId ||
    effect.target !== payload.attemptId ||
    owner.item.role !== "primary" ||
    owner.item.registeredType !== "repository_snapshot" ||
    owner.item.snapshotProvider !== payload.provider ||
    owner.item.snapshotBranch !== payload.headBranch ||
    owner.item.snapshotHeadSha?.toLowerCase() !== payload.submittedHeadSha ||
    owner.attempt.coordinatorAgentId !== payload.coordinatorAgentId ||
    owner.attempt.resultId !== owner.result.id ||
    owner.attempt.projectId !== payload.projectId ||
    owner.result.taskId !== payload.taskId ||
    owner.result.projectId !== payload.projectId ||
    owner.result.cycle !== owner.attempt.cycle ||
    owner.item.projectId !== payload.projectId ||
    owner.item.snapshotSourceTaskId !== payload.taskId ||
    effect.originCycle !== owner.attempt.cycle
  );
}

function matchesPublishOrigin(
  owner: PublishEvidence,
  payload: ResultPublishPayload,
  origin: typeof events.$inferSelect.payload | null | undefined,
) {
  const parsedOrigin = taskLifecycleEventPayloadSchema.safeParse(origin);
  return (
    parsedOrigin.success &&
    parsedOrigin.data.type === "ResultPublicationRequested" &&
    parsedOrigin.data.resultId === payload.resultId &&
    parsedOrigin.data.attemptId === payload.attemptId &&
    parsedOrigin.data.itemId === payload.primaryItemId &&
    parsedOrigin.data.cycle === owner.attempt.cycle
  );
}

/** Immutable Result, item, effect, and lifecycle origin bound to this publication. */
async function loadPublishEvidenceOwners(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
) {
  const [owner] = await selectPublishEvidence(tx, payload, {});
  if (!owner || !matchesPublishEvidence(owner, effect, payload)) return null;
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
  return matchesPublishOrigin(owner, payload, origin?.payload) ? owner : null;
}

type PublishOwner = NonNullable<Awaited<ReturnType<typeof loadPublishEvidenceOwners>>>;

function currentSubmission(owner: PublishOwner) {
  return (
    owner.result.state === "open" &&
    owner.result.currentAttemptId === owner.attempt.id &&
    owner.attempt.state === "submitted" &&
    owner.state.cycle === owner.attempt.cycle
  );
}

/** Current submission ownership lets dispatch eligibility failures reach the Result card. */
async function loadCurrentPublishOwners(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
) {
  const owner = await loadPublishEvidenceOwners(tx, effect, payload);
  return owner && currentSubmission(owner) ? owner : null;
}

function checkoutOwner(owner: PublishOwner, payload: ResultPublishPayload) {
  const coordinator = owner.coordinator;
  return coordinator &&
    owner.task.deliveryCode === "required" &&
    owner.task.goalTaskId === null &&
    coordinator.id === payload.coordinatorAgentId &&
    coordinator.taskId === payload.taskId &&
    coordinator.executionGeneration === payload.executionGeneration &&
    coordinator.branchName === payload.headBranch &&
    owner.task.remoteId
    ? coordinator
    : null;
}

function matchesPublishCheckout(
  owner: PublishOwner,
  payload: ResultPublishPayload,
  repo: Awaited<ReturnType<typeof resultCheckoutBinding>>,
  purpose: "dispatch" | "designation",
) {
  return !(
    repo?.kind !== "pinned" ||
    owner.item.snapshotSourceTaskId !== payload.taskId ||
    (purpose === "dispatch" &&
      (owner.attempt.validationStanding === "running" ||
        owner.attempt.validationStanding === "failed")) ||
    owner.result.taskId !== payload.taskId ||
    owner.result.cycle !== owner.state.cycle ||
    owner.item.projectId !== payload.projectId ||
    owner.state.phase === "closed" ||
    repo.savedUrl !== payload.repoUrl ||
    repo.verifiedOwner.provider !== payload.provider ||
    owner.task.baseBranch !== payload.baseBranch
  );
}

async function loadCurrentPublishCheckout(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
  purpose: "dispatch" | "designation",
) {
  const owner = await loadCurrentPublishOwners(tx, effect, payload);
  const coordinator = owner && checkoutOwner(owner, payload);
  if (!owner || !coordinator) return null;
  const repo = await resultCheckoutBinding(tx, owner.task, coordinator.executionRepo);
  if (!matchesPublishCheckout(owner, payload, repo, purpose)) return null;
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
  return { ...owner, coordinator };
}

function loadExactPublishOwners(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
) {
  return loadCurrentPublishCheckout(tx, effect, payload, "dispatch");
}

/** Exact publication ownership, read while the caller holds the task and effect locks. */
export async function hasCurrentResultPublicationOwner(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  validation?: "wait" | "receipt" | "validationHold",
): Promise<boolean> {
  const parsed = EFFECT_INTENT_SPECS.result_publish.payloadSchema.safeParse(effect.payload);
  if (!parsed.success) return false;
  // Settling an authenticated push is evidence, not permission to dispatch or designate.
  if (validation === "receipt" || validation === "validationHold") {
    const owner = await loadCurrentPublishCheckout(tx, effect, parsed.data, "designation");
    if (validation === "validationHold") return owner?.attempt.validationStanding === "running";
    return owner !== null && owner.attempt.validationStanding !== "failed";
  }
  const load = validation === "wait" ? dispatchOwnerOrWait : loadExactPublishOwners;
  return (await load(tx, effect, parsed.data)) !== null;
}

class PublicationLeaseLostError extends Error {}
class PublicationOwnerStaleError extends Error {}

// A retry or memory re-verification can start after this attempt has
// already armed its unique publication. Keep the same effect until release.
async function dispatchOwnerOrWait(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
) {
  const owner = await loadExactPublishOwners(tx, effect, payload);
  if (owner) return owner;
  if (
    (await loadCurrentPublishCheckout(tx, effect, payload, "designation"))?.attempt
      .validationStanding === "running"
  ) {
    const [round] = await tx
      .select({ id: validationRounds.id })
      .from(validationRounds)
      .where(
        and(
          eq(validationRounds.taskId, effect.taskId),
          eq(validationRounds.attemptId, effect.target),
          eq(validationRounds.status, "running"),
        ),
      );
    throw new PublicationValidationPending(round?.id);
  }
  return null;
}

async function requireDispatchOwner(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
) {
  const owner = await dispatchOwnerOrWait(tx, effect, payload);
  if (owner) return owner;
  throw new PublicationOwnerStaleError("Result publication owner is stale");
}

/** The publication waits and rechecks. Nothing was sent and nothing failed. */
export abstract class PublicationWait extends Error {}

export class PublicationValidationPending extends PublicationWait {
  constructor(readonly roundId?: string) {
    super();
  }
}

/** The coordinator row names a process that has not started, so no pin can match the runtime. */
export class PublicationStartPending extends PublicationWait {}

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
    const owner = await requireDispatchOwner(tx, lease.effect, payload);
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

/** Release only the effect's provably unsent reservation under its owner transaction. */
async function releaseUnsentPublicationPush(
  tx: Tx,
  effect: Pick<TaskEffectRow, "id" | "taskId">,
  projectId: string,
  restart?: { startingIncarnation: string | null },
): Promise<boolean> {
  // The frozen command can survive an unsent re-arm. A counted send must
  // still reconcile even if the Result or the repository has changed.
  const released = await tx
    .update(gitPushRequests)
    .set({
      state: "failed",
      error: restart
        ? "The coordinator restarted before the push was sent"
        : "Result publication stopped before push",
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
        // A reservation pinned to the starting process becomes valid once it runs.
        restart &&
          sql`${gitPushRequests.credentialFence}->'checkout'->>'expectedSpawnIncarnationId' IS DISTINCT FROM ${restart.startingIncarnation}`,
      ),
    )
    .returning({ id: gitPushRequests.id });
  return released.length > 0;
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

/** Validation and coordinator starts own no retry budget. Recheck eligibility
 * without recording an error or requiring a second request. Validation keeps
 * the same landing; a start releases a reservation that pins another process. */
async function waitForPublication(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
  wait: PublicationWait,
) {
  const boundary = productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, effect.taskId, async (ownerTx) => {
        const leaseToken = effect.leaseToken ?? "";
        const lease = await lockActiveEffectLeaseForCommit(ownerTx, { id: effect.id, leaseToken });
        if (lease.outcome === "lost_lease") return { value: "lost_lease" as const, sources: [] };
        const { lastError } = lease.effect;
        const clearWait =
          lastError === "waiting for Result validation" ||
          lastError?.startsWith("waiting for push ");
        let released = false;
        if (wait instanceof PublicationStartPending) {
          const [coordinator] = await ownerTx
            .select({ startingIncarnation: agents.turnIncarnationId })
            .from(agents)
            .where(and(eq(agents.taskId, effect.taskId), eq(agents.wireName, "coordinator")))
            .limit(1);
          released = await releaseUnsentPublicationPush(ownerTx, effect, payload.projectId, {
            startingIncarnation: coordinator?.startingIncarnation ?? null,
          });
        }
        const rearmed = await rearmEffect(ownerTx, effect.id, {
          availableAt: dbNowPlus(sql`interval '5 seconds'`),
          predicate: and(eq(taskEffects.state, "leased"), eq(taskEffects.leaseToken, leaseToken)),
          changes: {
            attemptState: "claimed",
            dispatchedAt: null,
            ...(clearWait ? { lastError: null } : {}),
            // A released id is settled; the next push needs its own.
            ...(released
              ? { resultPublishPushSequence: lease.effect.resultPublishPushSequence + 1 }
              : {}),
          },
        });
        if (!rearmed.length) return { value: "lost_lease" as const, sources: [] };
        return { value: "wait_deferred" as const, sources: ["task_effects"] as const };
      }),
    ),
    [effect.taskId],
  );
}

/** Safety recheck; the goal owner's settlement wakes the waiting Result first. */
const GOAL_OWNER_WAIT_RECHECK_MS = 60_000;

/**
 * Waits for the goal's reached-publication owner without recording a failure.
 * The task row lock orders this wait against the owner's settlement, which
 * wakes pending Result publications: a wait committed first is woken, and a
 * settlement committed first is seen here as "proceed". With
 * `restartSigningRefusal`, the rule that stopped the owner now reads as
 * lifted: that same owner runs again, and its settled push or request is reused.
 */
async function waitForGoalPublicationOwner(
  db: AppDb,
  effect: TaskEffectRow,
  cycle: number,
  options?: { restartSigningRefusal: true },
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
        const restart =
          !!options?.restartSigningRefusal && !!owner && goalOwnerRefusedForSigning(owner);
        if (!owner || (owner.state !== "pending" && owner.state !== "leased" && !restart))
          return { value: "proceed" as const, sources: [] };
        if (restart) {
          await ownerTx
            .update(taskEffects)
            .set(effectRetryReset)
            .where(eq(taskEffects.id, owner.id));
          const restarted = await rearmEffect(ownerTx, owner.id, {
            reset: true,
            changes: { lastError: null, failureNotice: null },
            predicate: eq(taskEffects.state, "dead"),
          });
          if (restarted.length !== 1)
            throw new Error("Goal publication owner changed under its task");
        }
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
          sources: cleanup.changes || restart ? (["task_effects"] as const) : [],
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
    // A provider read may outlive its attempt. Its error or inconclusive result
    // does not describe the displaced owner, even when the effect lease survives.
    const safeReason = owner
      ? sanitizeEffectDiagnostic(external?.failure.message ?? reason)
      : "Result publication owner is stale";
    const publicFailure =
      ((owner ? publicReason : undefined) ?? safeReason).slice(0, 1_000) ||
      "Result publication failed";
    const storedFailureNotice = { reason: publicFailure };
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
  // Committed: no later attempt repeats what follows, so it does not limit its lock waits.
  db = withoutSchedulerAdmission(db);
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
async function settlePublicationSuccess(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ResultPublishPayload,
  status: PullRequestStatus,
  prepared: PinnedFence,
): Promise<"settled" | "lost_lease"> {
  const postcommit: FrozenResultInvalidationPostcommitCollector = [];
  const boundary = productionTaskEntityMutationBoundary(db);
  const committed = await db.transaction(async (tx) => {
    const target = { projectId: payload.projectId, taskId: payload.taskId };
    {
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
    }
    const reservation = await reserveArtifactInsert(tx, target);
    const card = reservation.card;
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") return { outcome: "lost_lease" as const, event: undefined };
    await lockProjectArtifactSerial(tx, payload.projectId);
    const owner = await dispatchOwnerOrWait(tx, lease.effect, payload);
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
    const ordinaryEvent = await withResultNoticeBatch(tx, async () => {
      let ordinaryEvent: Awaited<ReturnType<typeof insertTaskEventRow>>;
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
      {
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
      return ordinaryEvent;
    });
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
  // Committed: no later attempt repeats what follows, so it does not limit its lock waits.
  db = withoutSchedulerAdmission(db);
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
  if (!pushId) return block("No verified publication landing");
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
  const prepared = await withUnsentDispatchContention("pinned publication preparation", () =>
    preparePinnedFence(db, source),
  );
  if (task.codeTarget) {
    const number = await linkedRequestNumber(db, task, prepared.anchor);
    const status = number && (await inspectLinkedRequest(db, prepared, number));
    if (!status) return block("Triggering pull request could not be verified");
    const hold = landingHoldForE2e(payload.taskId, pushId, "linkedRead");
    if (hold) await hold;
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

async function handleResultPublishEffectInner(root: AppDb, claimed: TaskEffectRow) {
  // A busy account, project or task ends this attempt after 2 s, and the effect runs again.
  // Settling the attempt and recording a sent push wait on the root handle.
  const db = withLimitedLockWaits(root);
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
  let signingRulesRead = false;
  /** Reads the recorded signing rules once per attempt; a result ends this attempt. */
  const signingRefusal = async (
    { task, project }: Awaited<ReturnType<typeof checkPublishFence>>,
    unsentPushSequence: number | null,
  ) => {
    if (signingRulesRead || !task.remoteId) return null;
    signingRulesRead = true;
    const rules = await recheckRecordedSigningRules(
      db,
      { accountId: project.accountId, projectId: project.id, remoteId: task.remoteId },
      [payload.baseBranch, payload.headBranch],
    );
    if (rules.outcome === "clear") return null;
    if (rules.outcome === "no_runtime")
      return {
        outcome: await deferPublication(db, effect, new RuntimeRequiredError().message),
      } as const;
    return {
      outcome: await settlePublicationFailure(
        db,
        effect,
        payload,
        signedCommitsBaseMessage(rules.branch),
        ambiguousRetry || hasCreateEvidence(effect),
        true,
        unsentPushSequence,
      ),
    } as const;
  };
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
      const refused = await signingRefusal(fence, null);
      if (refused) return refused;
      const settledOwner = await loadGoalPublicationOwner(db, payload.taskId, fence.state.cycle);
      if (settledOwner && goalOwnerRefusedForSigning(settledOwner)) {
        const waited = await waitForGoalPublicationOwner(db, effect, fence.state.cycle, {
          restartSigningRefusal: true,
        });
        if (waited !== "proceed") return { outcome: waited } as const;
      }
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
    const admissionRefusal = row === null ? codeTargetPushAdmissionRefusal(fence.task) : null;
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
      if (row === null || row.sendAttempts === 0) {
        const refused = await signingRefusal(fence, row && pushSequence);
        if (refused) return refused;
      }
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
          await lockProjectRow(tx, project.id, "share");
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
          await requireDispatchOwner(tx, lease.effect, payload);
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
            startAdmission: true,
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
      if (inserted === PUSH_CHECKOUT_REMOVAL_PENDING) {
        return {
          outcome: await deferPublication(
            db,
            effect,
            "Agent data removal is pending for this checkout",
          ),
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
        row = await driveGitPush(root, pushId, {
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
      // A round that commits after the fence above owns this wait, uncharged.
      const deferred = await deferUntilGitPushSettles(db, effect, pushId, async (tx, locked) => {
        if (await hasCurrentResultPublicationOwner(tx, locked, "validationHold"))
          throw new PublicationValidationPending();
      });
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
      const hold = landingHoldForE2e(payload.taskId, landed.id, "push");
      if (hold) await hold;
      const artifact = await recordBranchPushArtifact(db, {
        taskId: payload.taskId,
        project: fence.project,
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
            !!(await dispatchOwnerOrWait(tx, lease.effect, payload)) &&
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
        await clearExternalFailureCause(root, admission);
      const refused = await signingRefusal(fence, null);
      if (refused) return refused;
      return await finishPinnedPublication(db, effect, payload, fence.task, landed.id, false);
    }
    throw new PublicationOwnerStaleError("Missing pinned landing");
  } catch (error) {
    if (error instanceof PublicationLeaseLostError) return { outcome: "lost_lease" as const };
    if (error instanceof Error && isLockContention(error)) {
      const site = describeLockContention(error, "publication");
      const deferred = await deferEffectForContention(root, effect, {
        site,
      });
      return deferred.outcome === "applied"
        ? ({ outcome: "contention_deferred", site } as const)
        : ({ outcome: "lost_lease" } as const);
    }
    if (error instanceof PublicationWait)
      return {
        outcome: await waitForPublication(root, effect, payload, error),
      } as const;
    if (error instanceof PublicationOwnerStaleError) {
      console.warn("[publication] stale owner", {
        effectId: effect.id,
        reason: error.message,
      });
      return {
        outcome: await settlePublicationFailure(
          root,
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
          root,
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
      return { outcome: await deferPublication(root, effect, reason) } as const;
    }
    return {
      outcome: await settlePublicationFailure(
        root,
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
    if (error instanceof Error && isLockContention(error)) throw error;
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
export async function exactDesignationCurrent(
  db: AppDbOrTx,
  input: PublicationViewInput,
  options?: { lock?: boolean },
) {
  return exactDesignation(db, input, "active", options);
}

async function exactDesignation(
  db: AppDbOrTx,
  input: PublicationViewInput,
  use: "active" | "settled",
  options?: { lock?: boolean },
) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId));
  if (!task?.remoteId) return false;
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
  const proof = await designationEffect(db, task, pub);
  if (!proof) return false;
  const { effect, payload } = proof;
  const owner =
    use === "active"
      ? await loadCurrentPublishCheckout(db, effect, payload, "designation")
      : await loadPublishEvidenceOwners(db, effect, payload);
  if (!owner || (use === "settled" && owner.state.phase !== "closed")) return false;
  const repo = await readTaskPinnedRepository(db, {
    taskId: task.id,
    accountId: owner.project.accountId,
    projectId: task.projectId,
  });
  if (
    repo?.repositoryConflictRevision !== null ||
    repo.gitProvider !== payload.provider ||
    repo.repoUrl !== payload.repoUrl ||
    task.baseBranch !== payload.baseBranch
  )
    return false;
  if (task.codeTarget)
    return (
      pub.providerPullRequestNumber ===
      (await linkedRequestNumber(db, task, { ...repo, provider: repo.gitProvider }, options))
    );
  const op = forgeSelfOperations;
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

async function designationEffect(
  db: AppDbOrTx,
  task: typeof tasks.$inferSelect,
  pub: typeof resultAttemptPublications.$inferSelect,
) {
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
  if (effect?.state !== "succeeded") return null;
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
    return null;
  return { effect, payload };
}

/** The caller holds the exact task and publication rows, with no intervening writes. */
export async function exactLockedMemberDesignation(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  pub: typeof resultAttemptPublications.$inferSelect,
  use: "active" | "settled" = "active",
) {
  if (!task.remoteId || pub.taskId !== task.id || pub.projectId !== task.projectId) return false;
  // Linked requests have a separate locking receipt proof.
  if (task.codeTarget) return exactDesignation(tx, pub, use);
  const proof = await designationEffect(tx, task, pub);
  if (!proof) return false;
  const { effect, payload } = proof;
  const originId = lifecycleOriginId(effect);
  if (!originId) return false;
  const op = forgeSelfOperations;
  const remote = projectGitRemotes;
  const journal = tx
    .select({ id: op.id })
    .from(op)
    .where(
      and(
        eq(op.taskId, task.id),
        eq(op.accountId, remote.accountId),
        eq(op.provider, pub.provider),
        eq(op.repoId, remote.forgeRepoId),
        eq(op.target, pub.headBranch),
        inArray(op.kind, ["pr_open", "pr_adopt"]),
        sql`${op.ownerKey} LIKE 'pinned-pr-v1:%' AND ${op.prEvidence}->>'completedAt' IS NOT NULL AND
      ${op.prEvidence} @> ${JSON.stringify({
        projectId: task.projectId,
        repoUrl: payload.repoUrl,
        headBranch: pub.headBranch,
        baseBranch: pub.baseBranch,
        request: {
          id: pub.providerPullRequestId,
          number: pub.providerPullRequestNumber,
          url: pub.providerPullRequestUrl,
        },
      })}::jsonb AND
      ${op.prEvidence}#>'{request,sourceRepositoryId}' = to_jsonb(${remote.forgeRepoId}) AND
      ${op.prEvidence}#>'{request,targetRepositoryId}' = to_jsonb(${remote.forgeRepoId})`,
      ),
    );
  // Read only post-lock witnesses; none of these reads takes ownership locks.
  const [owner] = await selectPublishEvidence(tx, payload, {
    remote,
    originPayload: sql<
      typeof events.$inferSelect.payload | null
    >`(SELECT ${events.payload} FROM ${events} WHERE
      ${events.id} = ${originId} AND ${events.taskId} = ${payload.taskId}
      AND ${events.eventType} = 'ResultPublicationRequested' LIMIT 1)`,
    ...coordinatorCommitEvidenceSelection(tx, {
      taskId: payload.taskId,
      agentId: payload.coordinatorAgentId,
      branch: payload.headBranch,
    }),
    journal: sql<boolean>`EXISTS (${journal})`,
  }).innerJoin(
    remote,
    and(
      eq(remote.id, task.remoteId),
      eq(remote.projectId, task.projectId),
      eq(remote.accountId, projects.accountId),
    ),
  );
  if (
    !owner ||
    !matchesPublishEvidence(owner, effect, payload) ||
    !matchesPublishOrigin(owner, payload, owner.originPayload) ||
    owner.remote.state !== "attached" ||
    !owner.remote.forgeRepoId ||
    owner.remote.repositoryConflictRevision !== null ||
    owner.remote.gitProvider !== payload.provider ||
    owner.remote.repoUrl !== payload.repoUrl ||
    task.baseBranch !== payload.baseBranch ||
    !owner.journal
  )
    return false;
  if (use === "settled") return owner.state.phase === "closed";
  const coordinator = checkoutOwner(owner, payload);
  if (!coordinator || !currentSubmission(owner) || !(owner.artifact || owner.observed))
    return false;
  try {
    const repo = taskRepositoryFromRemote(task, owner.remote);
    return (
      pinnedPushCheckoutMatches(repo, coordinator.executionRepo) &&
      matchesPublishCheckout(owner, payload, repo, "designation")
    );
  } catch (error) {
    if (error instanceof TaskRepositoryUnavailable || error instanceof GitProviderError)
      return false;
    throw error;
  }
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
  const attempt = async (tx: Tx) => {
    if (input.actorUserId)
      await lockProjectRow(tx, input.projectId, "no key update", { nonWaiting: true });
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
      if (
        input.actorUserId &&
        lockedEffect.state === "dead" &&
        lockedEffect.resultPublishPushSequence > 0 &&
        (lockedEffect.lastError === PUBLICATION_WORKFLOW_PERMISSION_REFUSED ||
          lockedEffect.lastError === PUBLICATION_CREDENTIAL_REJECTED) &&
        !hasCreateEvidence(lockedEffect)
      ) {
        const payload = parsePayload(lockedEffect);
        const exact = await loadExactPublishOwners(tx, lockedEffect, payload);
        if (exact)
          await reserveRepairedPublicationPush(tx, {
            effect: lockedEffect,
            runtimeCommandId: payload.runtimeCommandId,
            task: exact.task,
            project: exact.project,
            coordinator: exact.coordinator,
            actorUserId: input.actorUserId,
            sourceSha: payload.submittedHeadSha,
            headBranch: payload.headBranch,
            baseBranch: payload.baseBranch,
          });
      }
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
  };
  // The project row is taken without waiting, so a passing writer refuses an attempt.
  const outcome = await withDbRetry(() => db.transaction(attempt), {
    extraRetryableCodes: new Set(["55P03"]),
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
registerRuntimePolicyError("PublicationValidationPending", PublicationValidationPending.prototype);
registerRuntimePolicyError("PublicationStartPending", PublicationStartPending.prototype);
const publicationOwnerPolicy = defineDispatchOwnerPolicy(
  "publication-owner",
  z.object({
    id: z.string(),
    leaseToken: z.string(),
    payload: EFFECT_INTENT_SPECS.result_publish.payloadSchema,
  }),
  async (tx, { id, leaseToken, payload }) => {
    const lease = await lockEffectLeaseForSend(
      tx as Tx,
      { id, leaseToken },
      { ackTimeoutMs: GIT_PUSH_START_ACK_TIMEOUT_MS },
    );
    if (lease.outcome === "lost_lease") throw new PublicationLeaseLostError();
    await requireDispatchOwner(tx, lease.effect, payload);
  },
);

export function handleResultPublishEffect(db: AppDb, effect: TaskEffectRow) {
  return withExternalEffect(db, effect, () => handleResultPublishEffectInner(db, effect));
}
