import { retireAccountInstallationDemand } from "@/server/git/github-app/reconcile-pending";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { taskStateDbNow } from "@/server/task-state/time";
import { wakeDetachedParentDocumentApplications } from "@/server/engine/results/document-application-owner";
import { asError } from "@/server/tracing";
import { TRPCError } from "@trpc/server";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  survivingResultReviewActorWhere,
  type ResultReviewActorDeletionScope,
} from "@/server/db/result-review-actor-deletion";
import type { AppDb } from "@/server/db/client";
import {
  accounts,
  resultReviews,
  hardDeletionOutcomes,
  hardDeletionRequests,
  members,
  memories,
  memoryChangelog,
  memorySeqCounters,
  projectArtifactSerials,
  projectIntegrations,
  projects,
  projectSerials,
  runtimes,
  pendingInputCancellations,
  tasks,
  workflows,
  type HardDeletionAbandonedHook,
} from "@/server/db/schema";
import {
  HardDeleteCleanupPending,
  HardDeletePreparationChanged,
  prepareHardDelete,
  preflightHardDelete,
  markAccountHardDeletionStarted,
  markProjectHardDeletionStarted,
  startProjectHardDeletion,
  type HardDeleteSettlement,
} from "@/server/engine/hard-delete";
import {
  prelockProjectHandoffDeletion,
  settleProjectHandoffDeletion,
  settleProjectHandoffDeletions,
  settleTaskHandoffDeletion,
} from "@/server/engine/handoff-return";
import {
  deleteProjectRoutingLoops,
  preDeleteProjectRoutingData,
  lockFailureOwnerDeliveryDependents,
} from "@/server/integrations/routing/project-deletion";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { bumpAuthConfigRevision } from "@/server/auth/auth-config-revision";
import { deleteSecrets } from "@/server/kbs/secrets-store";
import { armStrandedRepairForRuntimes } from "@/server/scheduler/due-work-producers";
import {
  captureValidationEntityPublication,
  enclosedValidationEntityPublication,
} from "@/server/engine/validation-entity-publication";
import {
  cleanupProjectWorktrees,
  CleanupAuthorityLostError,
  WorktreeCleanupPendingError,
} from "@/server/engine/worktree-cleanup";
import { invalidateAgentExecutionTargets } from "@/server/engine/agent-execution-repo";
import {
  CanvasCleanupError,
  cleanupProjectCanvasMirrors,
  type CanvasAbandonment,
} from "@/server/integrations/slack/canvas-mirror";
import {
  drainSlackProjectBindingsForDeletion,
  revokeSlackAccountInstallationsForDeletion,
  SlackTokenRevokeBlockedError,
} from "@/server/integrations/slack/teardown";
import {
  beginResultCardDeletion,
  captureTaskAttachmentRelease,
  clearResultCardDeletionFence,
  preDeleteWave1ProjectData,
  ResultCardDrainError,
} from "@/server/db/wave1-deletion";
import {
  lockProjectArtifactDeletion,
  runProjectDeletionTransaction,
} from "@/server/artifacts/project-serial";
import { terminalizeValidationReservationsForRuntimesInTransaction } from "@/server/engine/validation-rounds";
import {
  collectDeletedTaskNotificationKeys,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import {
  productionTaskEntityMutationBoundary,
  publishNoticesToConnectedMembers,
  publishProjectListChanged,
  publishProjectListChangedToFormerMembers,
} from "@/server/engine/user-signals";
import { publicErrorMessage } from "@/server/public-error";
import { describeDbError } from "@/server/db/error";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import {
  HookTeardownPending,
  projectHooksSettledForDeletion,
  teardownProjectHooksForDeletion,
} from "@/server/git/hook-cleanup";
import {
  remoteHooksSettledForDeletion,
  type RemoteHookHardDeletion,
} from "@/server/git/remote-hook-cleanup";
import type { Tx } from "@/server/task-state/tx";
import type { DueWorkJob, DueWorkOutcome } from "@/server/scheduler/due-work";
import { claimDueRows, completeDueRow, defineDueClaim } from "@/server/scheduler/due-work";

class AccountRuntimeInventoryChanged extends Error {
  readonly code = "40001";
}

export type HardDeletionTarget =
  | { kind: "project"; accountId: string; projectId: string }
  | { kind: "account"; accountId: string };

export interface HardDeletionInput {
  target: HardDeletionTarget;
  actorUserId: string | null;
  forceAbandonSlackCanvases: boolean;
  forceAbandonSlackTokens: boolean;
}

export type HardDeletionBlockedReason = NonNullable<
  (typeof hardDeletionRequests.$inferSelect)["blockedReason"]
>;
/** The owner consents a request carries, so a resubmit restores every one already confirmed. */
export interface HardDeletionConsent {
  canvases: boolean;
  tokens: boolean;
}
export type HardDeletionState = (
  | { state: "deleting" }
  | { state: "blocked"; reason: HardDeletionBlockedReason }
) & { consent: HardDeletionConsent; abandonedHooks: HardDeletionAbandonedHook[] };

/** A reason the owner can resolve by removing again with consent to abandon. */
export type HardDeletionForceReason = Exclude<HardDeletionBlockedReason, "failed">;

/** What a delete request reports; refusals the owner can force past are a status, not an error. */
export type HardDeletionResult =
  | { status: "deleted" }
  | { status: "deleting" }
  | { status: "blocked"; reason: HardDeletionForceReason; ownerForceAvailable: true };

/** Crash recovery for a request whose first attempt never reported back. */
const REQUEST_RECOVERY_MS = 5 * 60_000;
const COMPLETION_LEASE_MS = 300_000;

type Disposition =
  | { kind: "deferred"; message: string; notBefore?: Date | null; preferChildDeadline?: boolean }
  | { kind: "blocked"; reason: HardDeletionBlockedReason; message: string };

/**
 * In-flight provider work and transient refusals keep the deletion accepted;
 * force-required refusals wait for the owner; anything else is a failure.
 */
export function classifyHardDeletionError(error: Error, fenced = false): Disposition {
  if (fenced && describeDbError(error)?.code === "55P03")
    return { kind: "deferred", message: "Deletion is waiting for a database lock" };
  const message = publicErrorMessage(error);
  if (fenced && error instanceof HardDeleteCleanupPending)
    return { kind: "deferred", message, preferChildDeadline: true };
  if (error instanceof HookTeardownPending)
    return { kind: "deferred", message, notBefore: error.notBefore };
  if (
    error instanceof HardDeleteCleanupPending ||
    error instanceof WorktreeCleanupPendingError ||
    error instanceof LockContentionBusyError ||
    error instanceof ResultCardDrainError ||
    (error instanceof CanvasCleanupError && error.disposition === "transient")
  )
    return { kind: "deferred", message };
  if (error instanceof CanvasCleanupError)
    return { kind: "blocked", reason: "canvas_cleanup_permanent", message };
  if (error instanceof SlackTokenRevokeBlockedError)
    return { kind: "blocked", reason: "slack_token_revoke_blocked", message };
  return { kind: "blocked", reason: "failed", message };
}

/** The request a pipeline attempt runs under, and the backoff a replay must wait out first. */
export type AcceptedHardDeletion = HardDeletionInput & { waitingUntil: Date | null };

/**
 * Sets the deletion clock and records the accepted request in one transaction,
 * so a crash before the first attempt reports back still completes. A request
 * already accepted and not blocked keeps its actor and consent: a repeated
 * Delete changes nothing and continues under the accepted request, after its
 * retry backoff. Only a blocked or failed request is replaced, which is how
 * the owner resubmits with consent; consents it already carries stay, so
 * successive refusals add up to one combined consent.
 */
export async function requestHardDeletion(
  db: AppDb,
  input: HardDeletionInput,
  immediateToken?: string,
): Promise<AcceptedHardDeletion> {
  const { target } = input;
  const id = requestId(target);
  return db.transaction(async (tx) => {
    if (immediateToken) {
      const account = await lockAccountDeletionAuthority(tx, target.accountId, "update");
      if (!input.actorUserId) throw new TRPCError({ code: "FORBIDDEN" });
      const [actor] = await tx
        .select({ role: members.role })
        .from(members)
        .where(
          and(eq(members.organizationId, target.accountId), eq(members.userId, input.actorUserId)),
        )
        .for("share");
      if (
        !actor ||
        (actor.role !== "owner" &&
          (actor.role !== "admin" ||
            target.kind === "account" ||
            input.forceAbandonSlackCanvases ||
            input.forceAbandonSlackTokens))
      )
        throw new TRPCError({ code: "FORBIDDEN" });
      if (target.kind === "project") {
        const [owner] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.id, target.projectId), eq(projects.accountId, target.accountId)))
          .for("update");
        if (!owner || account.deletionStartedAt) throw new TRPCError({ code: "NOT_FOUND" });
      } else {
        // Account custody parks child requests without shortening outstanding leases.
        await tx
          .update(hardDeletionRequests)
          .set({ dueAt: null })
          .where(
            and(
              eq(hardDeletionRequests.accountId, target.accountId),
              eq(hardDeletionRequests.kind, "project"),
            ),
          );
      }
    }
    const lease = immediateToken
      ? {
          claimToken: immediateToken,
          claimUntil: sql`clock_timestamp()+make_interval(secs => ${COMPLETION_LEASE_MS / 1000})`,
        }
      : {};
    if (target.kind === "account") await markAccountHardDeletionStarted(tx, target.accountId);
    else await markProjectHardDeletionStarted(tx, [target.projectId]);
    const [existing] = await tx
      .select({
        blockedReason: hardDeletionRequests.blockedReason,
        audienceUserIds: hardDeletionRequests.audienceUserIds,
        requestedByUserId: hardDeletionRequests.requestedByUserId,
        forceAbandonSlackCanvases: hardDeletionRequests.forceAbandonSlackCanvases,
        forceAbandonSlackTokens: hardDeletionRequests.forceAbandonSlackTokens,
        live: sql<
          string | null
        >`case when ${hardDeletionRequests.claimUntil}>clock_timestamp() then ${hardDeletionRequests.claimUntil} end`,
        waitingUntil: sql<Date | null>`CASE WHEN ${hardDeletionRequests.retryNotBefore} > clock_timestamp() THEN ${hardDeletionRequests.retryNotBefore} END`,
      })
      .from(hardDeletionRequests)
      .where(eq(hardDeletionRequests.id, id))
      .for("update");
    if (existing?.blockedReason === null) {
      if (immediateToken && !existing.live && !existing.waitingUntil)
        await tx
          .update(hardDeletionRequests)
          .set({ ...lease, dueAt: null })
          .where(eq(hardDeletionRequests.id, id));
      return {
        target,
        actorUserId: existing.requestedByUserId ?? input.actorUserId,
        forceAbandonSlackCanvases: existing.forceAbandonSlackCanvases,
        forceAbandonSlackTokens: existing.forceAbandonSlackTokens,
        waitingUntil:
          immediateToken && existing.live
            ? new Date(existing.live)
            : existing.waitingUntil
              ? new Date(existing.waitingUntil)
              : null,
      };
    }
    const consent = {
      forceAbandonSlackCanvases:
        input.forceAbandonSlackCanvases || existing?.forceAbandonSlackCanvases === true,
      forceAbandonSlackTokens:
        input.forceAbandonSlackTokens || existing?.forceAbandonSlackTokens === true,
    };
    const audience =
      target.kind === "account"
        ? [...new Set([...(existing?.audienceUserIds ?? []), ...(await memberIds(tx, id))])]
        : [];
    const values = {
      ...lease,
      requestedByUserId: input.actorUserId,
      ...consent,
      blockedReason: null,
      audienceUserIds: audience,
      // Like a scheduled claim, a fenced immediate claim consumes demand.
      // Lease expiry recovers a crash; new demand belongs to its children.
      dueAt: immediateToken
        ? null
        : sql`clock_timestamp() + make_interval(secs => ${REQUEST_RECOVERY_MS / 1000})`,
      retryAttempts: 0,
      retryNotBefore: null,
      retryLastError: null,
      updatedAt: sql`clock_timestamp()`,
    };
    await tx
      .insert(hardDeletionRequests)
      .values({
        id,
        kind: target.kind,
        accountId: target.accountId,
        projectId: target.kind === "project" ? target.projectId : null,
        ...values,
      })
      .onConflictDoUpdate({ target: hardDeletionRequests.id, set: values });
    return { ...input, ...consent, waitingUntil: null };
  });
}

async function markRequest(
  db: AppDb,
  id: string,
  disposition: Disposition,
  claim?: { token: string; target: HardDeletionTarget },
) {
  const token = claim?.token;
  const release = token ? { claimToken: null, claimUntil: null } : {};
  // Each child enforces its own retry gate. A parked hook must not move
  // a sibling's wake later, on either the scheduled or direct entry path.
  const gate = disposition.kind === "deferred" ? disposition.notBefore : null;
  const next =
    token && gate
      ? sql`least(${hardDeletionRequests.dueAt},${gate.toISOString()}::timestamptz)`
      : gate;
  const settle = (connection: Tx | AppDb) =>
    connection
      .update(hardDeletionRequests)
      .set(
        disposition.kind === "deferred"
          ? {
              ...release,
              blockedReason: null,
              ...(next
                ? { dueAt: next, retryNotBefore: next }
                : {
                    dueAt: disposition.preferChildDeadline
                      ? sql`coalesce(${hardDeletionRequests.dueAt},clock_timestamp()+interval '1 second')`
                      : sql`least(${hardDeletionRequests.dueAt}, clock_timestamp() + interval '1 second')`,
                    ...(disposition.preferChildDeadline
                      ? { retryNotBefore: sql`${hardDeletionRequests.dueAt}` }
                      : {}),
                  }),
              retryLastError: disposition.message,
              updatedAt: sql`clock_timestamp()`,
            }
          : {
              ...release,
              blockedReason: disposition.reason,
              dueAt: null,
              retryLastError: disposition.message,
              updatedAt: sql`clock_timestamp()`,
            },
      )
      .where(
        and(
          eq(hardDeletionRequests.id, id),
          token
            ? and(
                eq(hardDeletionRequests.claimToken, token),
                sql`${hardDeletionRequests.claimUntil}>clock_timestamp()`,
                isNull(hardDeletionRequests.blockedReason),
              )
            : undefined,
        ),
      )
      .returning({ id: hardDeletionRequests.id });
  if (!claim) {
    await settle(db);
    return true;
  }
  return db.transaction(async (tx) => {
    // Order against takeover before taking the request lock. A statement
    // snapshot alone can predate a concurrent account acceptance.
    const [account] = await tx
      .select({ clock: accounts.deletionStartedAt })
      .from(accounts)
      .where(eq(accounts.id, claim.target.accountId))
      .for("share");
    if (!account || (claim.target.kind === "project" ? account.clock : !account.clock))
      return false;
    return (await settle(tx)).length > 0;
  });
}

function requestId(target: HardDeletionTarget): string {
  return target.kind === "account" ? target.accountId : target.projectId;
}

async function memberIds(db: AppDb | Tx, accountId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: members.userId })
    .from(members)
    .where(eq(members.organizationId, accountId));
  return [...new Set(rows.map((row) => row.userId))];
}

/**
 * One idempotent attempt; throws the pipeline's own errors. `claimed` runs hold
 * the request's durable completion claim and recover a crashed attempt's fences.
 */
async function runPipeline(
  db: AppDb,
  input: HardDeletionInput,
  claimed = false,
  remoteHooks?: RemoteHookHardDeletion,
): Promise<void> {
  await remoteHooks?.drain?.();
  if (input.target.kind === "project")
    await runProjectDeletion(db, { ...input, ...input.target, claimed, remoteHooks });
  else {
    const { accountId } = input.target;
    const [request] = await db
      .select({ audienceUserIds: hardDeletionRequests.audienceUserIds })
      .from(hardDeletionRequests)
      .where(eq(hardDeletionRequests.id, accountId));
    const formerMembers = [
      ...new Set([...(request?.audienceUserIds ?? []), ...(await memberIds(db, accountId))]),
    ];
    await runAccountDeletion(db, { ...input, accountId, claimed, formerMembers, remoteHooks });
  }
}

async function publishDeletionListChanged(db: AppDb, target: HardDeletionInput["target"]) {
  await publishProjectListChanged(
    db,
    target.accountId,
    target.kind === "project" ? target.projectId : undefined,
  );
  if (target.kind === "project") await publishNoticesToConnectedMembers(db, target.accountId);
}

/**
 * The request path: record the accepted deletion, attempt it once, and report
 * whether it finished. A replay inside the request's retry backoff reports
 * `deleting` without an attempt. Force-required refusals are a blocked status;
 * failed attempts rethrow after the request records why.
 */
export async function deleteOrAcceptHardDeletion(
  db: AppDb,
  input: HardDeletionInput,
  remoteHooks?: RemoteHookHardDeletion,
): Promise<HardDeletionResult> {
  const accepted = await requestHardDeletion(db, input, remoteHooks?.deletionClaim);
  if (accepted.waitingUntil) {
    // The committed deletion clock already hides the target from `project.list`;
    // the attempt that would announce it waits out the backoff.
    await publishDeletionListChanged(db, input.target);
    return { status: "deleting" };
  }
  try {
    if (remoteHooks?.deletionClaim && input.target.kind === "project")
      await publishProjectListChanged(db, input.target.accountId, input.target.projectId);
    await runPipeline(db, accepted, false, remoteHooks);
  } catch (error) {
    const disposition = classifyHardDeletionError(asError(error), !!remoteHooks?.deletionClaim);
    const applied = await markRequest(
      db,
      requestId(input.target),
      disposition,
      remoteHooks?.deletionClaim
        ? { token: remoteHooks.deletionClaim, target: input.target }
        : undefined,
    );
    await publishDeletionListChanged(db, input.target);
    if (!applied || disposition.kind === "deferred") return { status: "deleting" };
    if (disposition.reason !== "failed")
      return { status: "blocked", reason: disposition.reason, ownerForceAvailable: true };
    throw error;
  }
  if (input.target.kind === "project") await publishDeletionListChanged(db, input.target);
  return { status: "deleted" };
}

type HardDeletionRequestRow = typeof hardDeletionRequests.$inferSelect;

export const hardDeletionRequestColumns = {
  table: hardDeletionRequests,
  idColumn: hardDeletionRequests.id,
  dueColumn: hardDeletionRequests.dueAt,
  claimTokenColumn: hardDeletionRequests.claimToken,
  claimUntilColumn: hardDeletionRequests.claimUntil,
  rowLock: "update" as const,
  retryAttemptsColumn: hardDeletionRequests.retryAttempts,
  retryNotBeforeColumn: hardDeletionRequests.retryNotBefore,
  retryLastErrorColumn: hardDeletionRequests.retryLastError,
};

function inputOf(row: HardDeletionRequestRow): HardDeletionInput {
  return {
    target:
      row.kind === "project" && row.projectId
        ? { kind: "project", accountId: row.accountId, projectId: row.projectId }
        : { kind: "account", accountId: row.accountId },
    actorUserId: row.requestedByUserId,
    forceAbandonSlackCanvases: row.forceAbandonSlackCanvases,
    forceAbandonSlackTokens: row.forceAbandonSlackTokens,
  };
}

/** Background completion of one claimed request; never runs provider I/O in a transaction. */
export async function completeHardDeletionRequest(
  db: AppDb,
  row: HardDeletionRequestRow,
  remoteHooks?: RemoteHookHardDeletion,
): Promise<DueWorkOutcome> {
  const input = inputOf(row);
  try {
    await runPipeline(db, input, true, remoteHooks);
  } catch (caught) {
    const error = asError(caught);
    const disposition = classifyHardDeletionError(error, !!remoteHooks?.deletionClaim);
    if (remoteHooks?.deletionClaim) {
      await markRequest(db, row.id, disposition, {
        token: remoteHooks.deletionClaim,
        target: input.target,
      });
      await publishDeletionListChanged(db, input.target);
      return { next: null };
    }
    if (disposition.kind === "blocked" && disposition.reason !== "failed") {
      await markRequest(db, row.id, disposition);
      await publishDeletionListChanged(db, input.target);
      return { next: null };
    }
    if (disposition.kind === "deferred" && disposition.notBefore) {
      await markRequest(db, row.id, disposition);
      return { next: disposition.notBefore, preserveRetry: true };
    }
    return {
      retryable: disposition.message,
      error,
    };
  }
  if (input.target.kind === "project") await publishDeletionListChanged(db, input.target);
  return { next: null };
}

export function createHardDeletionCompletionJob(
  db: AppDb,
  remoteHooks?: RemoteHookHardDeletion,
  bind?: (row: HardDeletionRequestRow) => RemoteHookHardDeletion,
) {
  const defineClaim = (target?: HardDeletionTarget) =>
    defineDueClaim({
      ...hardDeletionRequestColumns,
      name: "hard-deletion-completion",
      extraPredicate: and(
        isNull(hardDeletionRequests.blockedReason),
        bind &&
          sql`(${hardDeletionRequests.kind}='account' OR NOT EXISTS (SELECT FROM accounts a WHERE a.id=${hardDeletionRequests.accountId} and a.deletion_started_at is not null))`,
        target && eq(hardDeletionRequests.accountId, target.accountId),
        target && eq(hardDeletionRequests.kind, target.kind),
        target &&
          eq(
            hardDeletionRequests.id,
            target.kind === "account" ? target.accountId : target.projectId,
          ),
      ),
    });
  const claim = defineClaim();
  return {
    planCases: () => claim.planCases(),
    name: "hard-deletion-completion",
    pollMs: 2000,
    concurrency: 2,
    claim: async (
      connection,
      { limit, now, target }: { limit: number; now?: Date; target?: HardDeletionTarget },
    ) =>
      (
        await claimDueRows(connection, target ? defineClaim(target) : claim, {
          limit,
          now,
          leaseMs: COMPLETION_LEASE_MS,
        })
      ).map((row) => ({ row, now })),
    run: ({ row }) => completeHardDeletionRequest(db, row, bind ? bind(row) : remoteHooks),
    complete: async ({ row, now }, outcome) => {
      if (bind) return;
      await completeDueRow(db, {
        ...hardDeletionRequestColumns,
        id: row.id,
        token: row.claimToken ?? randomUUID(),
        now,
        outcome,
      });
    },
  } satisfies DueWorkJob<{ row: HardDeletionRequestRow; now?: Date }>;
}

/** Pending request states for list reads, keyed by project or account id. */
export async function loadHardDeletionStates(
  db: AppDb | Tx,
  ids: readonly string[],
): Promise<Map<string, HardDeletionState>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({
      id: hardDeletionRequests.id,
      blockedReason: hardDeletionRequests.blockedReason,
      canvases: hardDeletionRequests.forceAbandonSlackCanvases,
      tokens: hardDeletionRequests.forceAbandonSlackTokens,
      abandonedHooks: hardDeletionRequests.abandonedHooks,
    })
    .from(hardDeletionRequests)
    .where(inArray(hardDeletionRequests.id, [...ids]));
  return new Map(
    rows.map((row): [string, HardDeletionState] => {
      const detail = {
        consent: { canvases: row.canvases, tokens: row.tokens },
        abandonedHooks: row.abandonedHooks,
      };
      return [
        row.id,
        row.blockedReason
          ? { state: "blocked", reason: row.blockedReason, ...detail }
          : { state: "deleting", ...detail },
      ];
    }),
  );
}

/** A completed deletion that abandoned repository hooks, as the settings UI lists it. */
export type HardDeletionOutcome = Pick<
  typeof hardDeletionOutcomes.$inferSelect,
  "id" | "kind" | "name" | "abandonedHooks" | "completedAt"
>;

const outcomeColumns = {
  id: hardDeletionOutcomes.id,
  kind: hardDeletionOutcomes.kind,
  name: hardDeletionOutcomes.name,
  abandonedHooks: hardDeletionOutcomes.abandonedHooks,
  completedAt: hardDeletionOutcomes.completedAt,
};

/** Deleted projects of one organization that left hooks behind. */
export async function loadProjectDeletionOutcomes(
  db: AppDb,
  accountId: string,
): Promise<HardDeletionOutcome[]> {
  return db
    .select(outcomeColumns)
    .from(hardDeletionOutcomes)
    .where(
      and(eq(hardDeletionOutcomes.kind, "project"), eq(hardDeletionOutcomes.accountId, accountId)),
    )
    .orderBy(asc(hardDeletionOutcomes.completedAt), asc(hardDeletionOutcomes.id));
}

/** Deleted organizations that left hooks behind, for their requester and former members. */
export async function loadAccountDeletionOutcomes(
  db: AppDb,
  userId: string,
): Promise<HardDeletionOutcome[]> {
  return db
    .select(outcomeColumns)
    .from(hardDeletionOutcomes)
    .where(
      and(
        eq(hardDeletionOutcomes.kind, "account"),
        or(
          eq(hardDeletionOutcomes.requestedByUserId, userId),
          sql`${hardDeletionOutcomes.audienceUserIds} @> ${JSON.stringify([userId])}::jsonb`,
        ),
      ),
    )
    .orderBy(asc(hardDeletionOutcomes.completedAt), asc(hardDeletionOutcomes.id));
}

/**
 * Inside the final deletion transaction: keep the hooks the teardown
 * abandoned on an outcome row that outlives the deleted project or account.
 * An account's outcome also takes its projects' pending requests and earlier
 * project outcomes, which its cascade removes.
 */
async function recordDeletionOutcome(
  tx: Tx,
  input:
    | { kind: "project"; accountId: string; projectId: string }
    | { kind: "account"; accountId: string; audienceUserIds: readonly string[] },
): Promise<void> {
  const id = input.kind === "project" ? input.projectId : input.accountId;
  const [request] = await tx
    .select({
      requestedByUserId: hardDeletionRequests.requestedByUserId,
      abandonedHooks: hardDeletionRequests.abandonedHooks,
    })
    .from(hardDeletionRequests)
    .where(eq(hardDeletionRequests.id, id));
  const hooks: HardDeletionAbandonedHook[] = [];
  let name: string;
  if (input.kind === "project") {
    hooks.push(...(request?.abandonedHooks ?? []));
    const [project] = await tx
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, input.projectId));
    name = project?.slug ?? input.projectId;
  } else {
    const requests = await tx
      .select({ abandonedHooks: hardDeletionRequests.abandonedHooks })
      .from(hardDeletionRequests)
      .where(eq(hardDeletionRequests.accountId, input.accountId))
      .orderBy(asc(hardDeletionRequests.id));
    const outcomes = await tx
      .select({ abandonedHooks: hardDeletionOutcomes.abandonedHooks })
      .from(hardDeletionOutcomes)
      .where(eq(hardDeletionOutcomes.accountId, input.accountId))
      .orderBy(asc(hardDeletionOutcomes.id));
    for (const row of [...outcomes, ...requests]) hooks.push(...row.abandonedHooks);
    const [account] = await tx
      .select({ slug: accounts.slug })
      .from(accounts)
      .where(eq(accounts.id, input.accountId));
    name = account?.slug ?? input.accountId;
  }
  if (hooks.length === 0) return;
  await tx
    .insert(hardDeletionOutcomes)
    .values({
      id,
      kind: input.kind,
      accountId: input.kind === "project" ? input.accountId : null,
      name,
      requestedByUserId: request?.requestedByUserId ?? null,
      audienceUserIds: input.kind === "account" ? [...input.audienceUserIds] : [],
      abandonedHooks: hooks,
    })
    .onConflictDoNothing();
}

/** Remove attributable history while task provenance still survives. */
async function deleteProjectMemoryHistory(tx: Tx, projectIds: readonly string[]): Promise<void> {
  await tx.delete(memoryChangelog).where(
    or(
      inArray(memoryChangelog.projectId, [...projectIds]),
      inArray(
        memoryChangelog.taskId,
        tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(inArray(tasks.projectId, [...projectIds])),
      ),
    ),
  );
}

/** Detach deleted parent actors without changing a surviving Result's command identity. */
async function detachDeletedResultReviewActors(
  tx: Tx,
  scope: ResultReviewActorDeletionScope,
): Promise<void> {
  if (!("projectIds" in scope ? scope.projectIds : scope.taskIds).length) return;
  const affected = survivingResultReviewActorWhere(tx, scope);
  const owners = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      inArray(
        tasks.id,
        tx.select({ id: resultReviews.taskId }).from(resultReviews).where(affected),
      ),
    )
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK, { noWait: true });

  const boundary = productionTaskEntityMutationBoundary();
  for (const { id } of owners) {
    await boundary.mutateInTransaction(tx, id, async (ownerTx) => {
      const owner = and(affected, eq(resultReviews.taskId, id));
      const frozenActor = {
        deletedGoalieAgentId: sql<number>`${resultReviews.goalieAgentId}`,
        goalieAgentId: null,
      };
      const abandoned = await ownerTx
        .update(resultReviews)
        .set({
          ...frozenActor,
          state: "abandoned",
          abandonmentCode: "parent_deleted",
          abandonedAt: await taskStateDbNow(ownerTx),
        })
        .where(and(owner, eq(resultReviews.state, "pending"), eq(resultReviews.decision, "accept")))
        .returning({ id: resultReviews.id });
      await wakeDetachedParentDocumentApplications(
        ownerTx,
        id,
        abandoned.map(({ id }) => id),
      );
      const detached = await ownerTx
        .update(resultReviews)
        .set(frozenActor)
        .where(owner)
        .returning({ id: resultReviews.id });
      return {
        value: undefined,
        sources: ["result_reviews"],
        committed: abandoned.length > 0 || detached.length > 0,
      };
    });
  }
}

/** Called with the deleting tasks' reference fence held, before cascading their agents. */
export async function settleExactTaskDeletion(
  tx: Tx,
  taskIds: readonly string[],
): Promise<HardDeleteSettlement> {
  await lockFailureOwnerDeliveryDependents(tx, taskIds);
  const settled = await settleTaskHandoffDeletion(tx, taskIds);
  if (settled.status === "deferred") return settled;
  if (settled.hasSurvivingReviewActors) await detachDeletedResultReviewActors(tx, { taskIds });
  return { status: "ready" };
}

/**
 * The final project deletion transaction: lock the project's deletion graph,
 * remove the dependents with RESTRICT foreign keys whose parents would
 * otherwise be touched in an indeterminate order during the cascade, then
 * delete the tasks, counters, integrations, workflows, memories and the
 * project row. {@link runProjectDeletion} runs Canvas cleanup, Slack teardown
 * and worktree cleanup before it.
 */

export async function deleteProjectRows(
  db: AppDb,
  input: Readonly<{ accountId: string; projectId: string }>,
  remoteHooks?: RemoteHookHardDeletion,
): Promise<void> {
  await startProjectHardDeletion(db, [input.projectId]);
  await runProjectDeletionTransaction(() => deleteProjectRowsOnce(db, input, remoteHooks));
}

/** The chosen hook consumer must own both the teardown and the final cascade check. */
async function deletionHooksSettled(
  tx: Tx,
  projectIds: readonly string[],
  remoteHooks?: RemoteHookHardDeletion,
) {
  if (remoteHooks) return remoteHooks.settledForDeletion(tx, projectIds);
  return (
    (await projectHooksSettledForDeletion(tx, projectIds)) &&
    (await remoteHooksSettledForDeletion(tx, projectIds))
  );
}

async function deleteProjectRowsOnce(
  db: AppDb,
  input: Readonly<{ accountId: string; projectId: string }>,
  remoteHooks?: RemoteHookHardDeletion,
): Promise<void> {
  const settled = await withNotificationPublicationTransaction(db, async (tx) => {
    const projectIds = [input.projectId];
    const release = await captureTaskAttachmentRelease(tx, { projectIds });
    await prepareHardDelete(tx, {
      taskIds: [],
      projectIds,
      afterCanvasLocks: remoteHooks?.prefix,
      authorityProjectIds: release.projectIds,
    });
    await prelockProjectHandoffDeletion(tx, input.projectId);
    const authority = await lockProjectArtifactDeletion(
      tx,
      projectIds,
      async () => {
        if (!isDeepStrictEqual(await captureTaskAttachmentRelease(tx, { projectIds }), release))
          throw new HardDeletePreparationChanged();
        const settled = await settleProjectHandoffDeletion(tx, input.accountId, input.projectId);
        if (settled.status === "deferred") return settled;
        if (!(await deletionHooksSettled(tx, projectIds, remoteHooks)))
          return { status: "deferred", reason: "cleanup_unavailable" } as const;
        await detachDeletedResultReviewActors(tx, { projectIds });
        return settled;
      },
      { releaseTaskIds: release.rearmTaskIds },
    );
    if (authority.status === "deferred") return authority;
    await preDeleteProjectRoutingData(tx, [input.projectId]);
    await preDeleteWave1ProjectData(tx, projectIds, release);
    const notificationTaskIds = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.projectId, input.projectId));
    await collectDeletedTaskNotificationKeys(
      tx,
      notificationTaskIds.map((task) => task.id),
    );
    await recordDeletionOutcome(tx, { kind: "project", ...input });
    await deleteSecrets(tx, "project", input.projectId);
    await deleteProjectMemoryHistory(tx, [input.projectId]);
    await tx.delete(tasks).where(eq(tasks.projectId, input.projectId));
    await deleteProjectRoutingLoops(tx, [input.projectId]);
    await tx
      .delete(projectArtifactSerials)
      .where(eq(projectArtifactSerials.projectId, input.projectId));
    await tx.delete(projectSerials).where(eq(projectSerials.projectId, input.projectId));
    await tx.delete(projectIntegrations).where(eq(projectIntegrations.projectId, input.projectId));
    await tx.delete(workflows).where(eq(workflows.projectId, input.projectId));
    await tx.delete(memorySeqCounters).where(eq(memorySeqCounters.projectId, input.projectId));
    await tx.delete(memories).where(eq(memories.projectId, input.projectId));
    await tx
      .delete(projects)
      .where(and(eq(projects.id, input.projectId), eq(projects.accountId, input.accountId)));
    return { status: "ready" } as const;
  });
  if (settled.status === "deferred") throw new HardDeleteCleanupPending();
}

type PipelineInput = Omit<HardDeletionInput, "target"> & {
  claimed: boolean;
  remoteHooks?: RemoteHookHardDeletion;
};

/**
 * Removes every remote hook the projects still own; a pending target defers
 * deletion until its backoff. Abandoned hooks are recorded on `requestId`.
 */
async function teardownProjectHooks(
  db: AppDb,
  input: { accountId: string; requestId: string },
  projectIds: readonly string[],
  remoteHooks?: RemoteHookHardDeletion,
): Promise<void> {
  let settled = true;
  let waitAll = false;
  let notBefore: Date | null = null;
  for (const projectId of projectIds) {
    const state = remoteHooks
      ? await remoteHooks.teardownForDeletion(db, {
          ...input,
          projectId,
          deletionClaim: remoteHooks.deletionClaim,
        })
      : await teardownProjectHooksForDeletion(db, { ...input, projectId });
    if (state.settled) continue;
    settled = false;
    if (!state.notBefore) waitAll = true;
    else if (!notBefore || state.notBefore < notBefore) notBefore = state.notBefore;
  }
  if (!settled) throw new HookTeardownPending(waitAll ? null : notBefore);
}

/** Canvas cleanup, Slack drain and worktree reclaim, then the final row transaction. */
async function runProjectDeletion(
  db: AppDb,
  input: PipelineInput & { accountId: string; projectId: string },
): Promise<void> {
  const [project] = await db
    .select({ repoUrl: projects.repoUrl })
    .from(projects)
    .where(and(eq(projects.id, input.projectId), eq(projects.accountId, input.accountId)))
    .limit(1);
  if (!project) return;
  let abandoned: CanvasAbandonment[] = [];
  let cardDeletionToken: string | null = null;
  try {
    await startProjectHardDeletion(db, [input.projectId]);
    // The committed access fence already drops the project from `project.list`;
    // clients must hear it before cleanup, or a mounted sidebar keeps reading it.
    if (!input.remoteHooks?.deletionClaim || input.claimed)
      await publishProjectListChanged(db, input.accountId, input.projectId);
    cardDeletionToken = await beginResultCardDeletion(db, [input.projectId], {
      takeOver: input.claimed,
    });
    const cleanup = await cleanupProjectCanvasMirrors(db, input.projectId, {
      forceAbandon: input.forceAbandonSlackCanvases,
    });
    abandoned = cleanup.abandoned;
    await preflightHardDelete(db, { taskIds: [], projectIds: [input.projectId] });
    // Remote hooks go while the project's credentials, secret and registrations still exist.
    await teardownProjectHooks(
      db,
      { accountId: input.accountId, requestId: input.projectId },
      [input.projectId],
      input.remoteHooks,
    );
    // Slack teardown runs AFTER canvas cleanup and BEFORE the delete
    // transaction below — load-bearing in both directions. Canvas cleanup
    // calls Slack, and outbound calls are refused once a binding is
    // disabled (`assertSlackBindingEnabled`), so disabling first would
    // silently break canvas cleanup. The transaction deletes
    // `project_integrations`, which holds the resumable teardown job, so
    // teardown cannot run after it — there would be nothing left to
    // disable or drain, and any undrained refs would be orphaned rather
    // than closed. (Credentials survive on `account_integrations`, which
    // this deletion does not touch.)
    //
    // The DRAIN itself makes zero Slack API calls (see terminal.ts's
    // file header) — it is pure local DB state (disable the binding,
    // close refs, conclude conversations). There is no provider
    // operation IN THE DRAIN that can fail, so unlike canvas cleanup it
    // has no force-abandon escape hatch of its own: a binding that
    // cannot be drained is a defect, and deletion fails closed rather
    // than inventing a failure mode that cannot occur.
    await drainSlackProjectBindingsForDeletion(db, input.projectId, new Date());
    if (!input.remoteHooks?.deletionClaim)
      await invalidateAgentExecutionTargets(db, {
        executionProjectId: input.projectId,
        scalarDeletion: true,
      });
    // Keep the owning rows until runtime cleanup has settled; an unavailable
    // runtime does not authorize the tenant cascade.
    await cleanupProjectWorktrees(
      db,
      input.projectId,
      project.repoUrl,
      input.remoteHooks?.deletionClaim
        ? { requestId: input.projectId, token: input.remoteHooks.deletionClaim }
        : undefined,
    );
    await deleteProjectRows(
      db,
      { accountId: input.accountId, projectId: input.projectId },
      input.remoteHooks,
    );
  } finally {
    await clearResultCardDeletionFence(db, [input.projectId], cardDeletionToken).catch((error) => {
      console.warn(
        "[result-cards] clear aborted project deletion fence",
        error instanceof Error ? error.name : "unknown",
      );
    });
  }
  if (abandoned.length > 0) {
    // The project/account cascade would delete any in-band audit row too.
    // This fully detailed structured log is the only record that survives
    // the owner-confirmed destruction of the tenant-scoped inventory.
    console.warn("[slack-canvas-audit] owner forced project deletion with abandoned canvases", {
      actorUserId: input.actorUserId,
      accountId: input.accountId,
      projectId: input.projectId,
      canvases: abandoned,
    });
  }
}

/** Every project's cleanup, credential revocation, then the account cascade. */
async function runAccountDeletion(
  db: AppDb,
  input: PipelineInput & { accountId: string; formerMembers: readonly string[] },
): Promise<void> {
  const [account] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, input.accountId))
    .limit(1);
  if (!account) return;

  // Keep runtime connections and ownership rows intact through reclamation.
  const projectsToReclaim = await db
    .select({ id: projects.id, repoUrl: projects.repoUrl })
    .from(projects)
    .where(eq(projects.accountId, input.accountId));
  const abandoned: (CanvasAbandonment & { projectId: string })[] = [];
  const abandonedTokens: { integrationId: string; code: string }[] = [];
  // A skip is not a force-recoverable failure — it is the correct,
  // silent-by-default outcome when a binding OUTSIDE this account still
  // needs the token. Recorded the same way an abandoned token is, ids
  // only.
  const sharedTokens: { integrationId: string }[] = [];
  // Accumulated across every project so a token shared by two projects
  // IN THIS ACCOUNT is revoked once, not once per project — see the
  // dedup pass below.
  const projectIdsToReclaim = projectsToReclaim.map((project) => project.id);
  let cardDeletionToken: string | null = null;
  try {
    await startProjectHardDeletion(db, projectIdsToReclaim);
    cardDeletionToken = await beginResultCardDeletion(db, projectIdsToReclaim, {
      takeOver: input.claimed,
    });
    for (const project of projectsToReclaim) {
      const cleanup = await cleanupProjectCanvasMirrors(db, project.id, {
        forceAbandon: input.forceAbandonSlackCanvases,
      });
      abandoned.push(...cleanup.abandoned.map((canvas) => ({ ...canvas, projectId: project.id })));
    }
    const deletionScope = {
      taskIds: [],
      projectIds: projectIdsToReclaim,
      accountIds: [input.accountId],
    };
    // All reversible provider cleanup must settle before any binding is disabled.
    await preflightHardDelete(db, deletionScope);
    await teardownProjectHooks(
      db,
      { accountId: input.accountId, requestId: input.accountId },
      projectIdsToReclaim,
      input.remoteHooks,
    );
    let worktreeCleanupPending = false;
    for (const project of projectsToReclaim) {
      await drainSlackProjectBindingsForDeletion(db, project.id, new Date());
      try {
        await cleanupProjectWorktrees(
          db,
          project.id,
          project.repoUrl,
          input.remoteHooks?.deletionClaim
            ? { requestId: input.accountId, token: input.remoteHooks.deletionClaim }
            : undefined,
        );
      } catch (error) {
        if (
          !(error instanceof WorktreeCleanupPendingError) ||
          error instanceof CleanupAuthorityLostError
        )
          throw error;
        worktreeCleanupPending = true;
      }
    }
    if (worktreeCleanupPending) throw new WorktreeCleanupPendingError();
    // The drain is local-only; recheck the same complete scope before credential teardown.
    await preflightHardDelete(db, deletionScope);

    // Revoke each distinct bot token ONCE, only after every binding in
    // this account deletion has already been disabled+drained by the
    // loop above. `revokeSlackBindingToken` must run strictly after
    // `drainSlackBindingForDeletion` for the SAME reason it does in
    // `project.deleteForAccount` (see its doc comment) — running it here,
    // after the whole per-project loop, satisfies that for every
    // integration at once rather than requiring it be threaded through
    // per-project. `excludeIntegrationIds` is the full set of ids this
    // account deletion is tearing down, so two projects in THIS account
    // sharing one token never count each other as "still live" — by the
    // time this pass runs they are already disabled anyway, but passing
    // it explicitly does not depend on that ordering being preserved
    // later.
    const revocations = await revokeSlackAccountInstallationsForDeletion(db, input.accountId, {
      forceAbandon: input.forceAbandonSlackTokens,
    });
    abandonedTokens.push(...revocations.abandoned);
    sharedTokens.push(...revocations.shared);

    // Project cascade hits the same RESTRICT chain as project.deleteForAccount.
    const deletion = await runProjectDeletionTransaction(() =>
      db.transaction(async (tx) => {
        const publication = captureValidationEntityPublication(db);
        const projectRows = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.accountId, input.accountId));
        const projectIds = projectRows.map((r) => r.id).sort();
        const release = await captureTaskAttachmentRelease(tx, { projectIds });
        await prepareHardDelete(tx, {
          taskIds: [],
          projectIds,
          accountIds: [input.accountId],
          afterCanvasLocks: input.remoteHooks?.prefix,
          authorityProjectIds: release.projectIds,
        });
        for (const projectId of projectIds) await prelockProjectHandoffDeletion(tx, projectId);
        const accountRuntimes = () =>
          tx
            .select({ id: runtimes.id })
            .from(runtimes)
            .where(eq(runtimes.accountId, input.accountId))
            .orderBy(asc(runtimes.id));
        // Runtime authority follows Canvas/document owners and precedes shared counters.
        let runtimeIds: string[] = [];
        const authority = await lockProjectArtifactDeletion(
          tx,
          projectIds,
          async () => {
            if (!isDeepStrictEqual(await captureTaskAttachmentRelease(tx, { projectIds }), release))
              throw new HardDeletePreparationChanged();
            const settled = await settleProjectHandoffDeletions(
              tx,
              input.accountId,
              projectIds,
              true,
            );
            if (settled.status === "deferred") return settled;
            runtimeIds = (await accountRuntimes()).map(({ id }) => id);
            await lockRuntimeAuthorityGates(tx, runtimeIds, "update", { noWait: true });
            if (runtimeIds.length > 0)
              await tx
                .select({ id: runtimes.id })
                .from(runtimes)
                .where(inArray(runtimes.id, runtimeIds))
                .orderBy(asc(runtimes.id))
                .for("update", { noWait: true });
            const deletedTaskRows =
              projectIds.length > 0
                ? await tx
                    .select({ id: tasks.id })
                    .from(tasks)
                    .where(inArray(tasks.projectId, projectIds))
                : [];
            const deletedTaskIds = new Set(deletedTaskRows.map((task) => task.id));
            const enclosed = enclosedValidationEntityPublication(new Set());
            await terminalizeValidationReservationsForRuntimesInTransaction(tx, runtimeIds, {
              mutate: (ownerTx, taskId, run) =>
                deletedTaskIds.has(taskId)
                  ? enclosed.mutate(ownerTx, taskId, run)
                  : publication.mutate(ownerTx, taskId, run),
            });
            await armStrandedRepairForRuntimes(tx, runtimeIds);
            if (!(await deletionHooksSettled(tx, projectIds, input.remoteHooks)))
              return { status: "deferred", reason: "cleanup_unavailable" } as const;
            await detachDeletedResultReviewActors(tx, { projectIds });
            return settled;
          },
          { releaseTaskIds: release.rearmTaskIds },
        );
        if (authority.status === "deferred") return authority;
        // Exclusive account ownership comes only after the complete Canvas/deletion graph.
        await tx
          .select({ id: accounts.id })
          .from(accounts)
          .where(eq(accounts.id, input.accountId))
          .for("update", { noWait: true });
        // The runtime's account FK serializes new inserts on this lock. Retry
        // if one committed before the lock so its secrets and authority are
        // retired explicitly rather than letting the account cascade remove it.
        const prelockedRuntimeIds = new Set(runtimeIds);
        if ((await accountRuntimes()).some(({ id }) => !prelockedRuntimeIds.has(id)))
          throw new AccountRuntimeInventoryChanged("A runtime arrived during account deletion");
        if (projectIds.length > 0) {
          await preDeleteProjectRoutingData(tx, projectIds);
          await preDeleteWave1ProjectData(tx, projectIds, release);
          await deleteProjectMemoryHistory(tx, projectIds);
          await tx.delete(tasks).where(inArray(tasks.projectId, projectIds));
          await deleteProjectRoutingLoops(tx, projectIds);
          await tx
            .delete(projectArtifactSerials)
            .where(inArray(projectArtifactSerials.projectId, projectIds));
          await tx.delete(projectSerials).where(inArray(projectSerials.projectId, projectIds));
          await tx
            .delete(projectIntegrations)
            .where(inArray(projectIntegrations.projectId, projectIds));
          await tx.delete(workflows).where(inArray(workflows.projectId, projectIds));
          await tx
            .delete(memorySeqCounters)
            .where(inArray(memorySeqCounters.projectId, projectIds));
          await tx.delete(memories).where(inArray(memories.projectId, projectIds));
        }
        await recordDeletionOutcome(tx, {
          kind: "account",
          accountId: input.accountId,
          audienceUserIds: input.formerMembers,
        });
        for (const runtimeId of runtimeIds) await deleteSecrets(tx, "runtime", runtimeId);
        if (runtimeIds.length > 0) {
          await tx
            .delete(pendingInputCancellations)
            .where(inArray(pendingInputCancellations.runtimeId, runtimeIds));
          await tx.delete(runtimes).where(inArray(runtimes.id, runtimeIds));
        }
        await retireAccountInstallationDemand(tx, input.accountId);
        await tx.delete(accounts).where(eq(accounts.id, input.accountId));
        await bumpAuthConfigRevision(tx);
        return { status: "ready" as const, publication };
      }),
    );
    if (deletion.status === "deferred") throw new HardDeleteCleanupPending();
    // Before any publication whose admission closes the former members' sockets.
    await publishProjectListChangedToFormerMembers(db, input.accountId, input.formerMembers);
    await deletion.publication.publish();
  } finally {
    await clearResultCardDeletionFence(db, projectIdsToReclaim, cardDeletionToken).catch(
      (error) => {
        console.warn(
          "[result-cards] clear aborted account deletion fence",
          error instanceof Error ? error.name : "unknown",
        );
      },
    );
  }

  if (abandoned.length > 0) {
    // The project/account cascade would delete any in-band audit row too.
    // This fully detailed structured log is the only record that survives
    // the owner-confirmed destruction of the tenant-scoped inventory.
    console.warn("[slack-canvas-audit] owner forced account deletion with abandoned canvases", {
      actorUserId: input.actorUserId,
      accountId: input.accountId,
      canvases: abandoned,
    });
  }
  if (abandonedTokens.length > 0) {
    // Ids and Slack error codes only — never the token itself.
    console.warn("[slack-token-audit] owner forced account deletion with abandoned tokens", {
      actorUserId: input.actorUserId,
      accountId: input.accountId,
      integrations: abandonedTokens,
    });
  }
  if (sharedTokens.length > 0) {
    // Unconditional, not gated on force — see project.deleteForAccount's
    // identical log for why a normal skip still needs a durable record.
    console.warn(
      "[slack-token-audit] token left live because another binding outside this account still uses it",
      {
        actorUserId: input.actorUserId,
        accountId: input.accountId,
        integrations: sharedTokens,
      },
    );
  }
}
