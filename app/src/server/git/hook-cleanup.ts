import type {
  TasklessExpiryCandidate,
  TasklessExpiryGuards,
} from "@/server/scheduler/taskless-expiry";
import { selectedCredentialRelation } from "./connection-candidates";
import { forgeDueObservationSql, forgeDueSuppressedSql } from "./forge-due-sql";
import {
  forgeDueAdmission,
  gateForgeDueDemand,
  runForgeDueUnit,
  forgeDueCall,
} from "./forge-retry";
import {
  credentialKeyFor,
  recordExternalFailure,
  externalRetryDecision,
  externalFailureReport,
  withExternalCause,
  clearExternalFailureCause,
} from "@/server/external-failure";
import { sameRepositoryUrl } from "@/server/git/repo-url";
import { classifyExternalFailure } from "@/server/external-failure/classify";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import type { Tx } from "@/server/task-state/tx";
import {
  accounts,
  hardDeletionRequests,
  projectHookCleanups,
  projects,
  projectWebhookRegistrations,
  type HardDeletionAbandonedHook,
} from "@/server/db/schema";
import { GitProviderError, WebhookRegistrationChangedError } from "@/server/git/errors";
import {
  readProjectPat,
  type GitActor,
  type ResolvedGitCredential,
} from "@/server/git/credentials";
import {
  createGitProviderForProject,
  createGitProviderForSnapshot,
  type HookCleanupLeaseOwner,
} from "@/server/git/provider";
import type { WebhookRegistrationFence } from "@/server/git/webhook-registration";
import { reportOrphanedWebhook } from "@/server/git/webhook-setup";
import { resolveExternalPublicOrigin } from "@/server/lib/external-origin";
import { publicErrorMessage } from "@/server/public-error";
import { retryAfterFailure } from "@/server/retry-policy";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { asError } from "@/server/tracing";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import {
  deletionHookCleanupReadySql,
  isRepositoryRuntimeAsleepOnly,
  isRepositoryRuntimeWaitable,
} from "@/server/runtime/repository-reach";

type HookCleanup = typeof projectHookCleanups.$inferSelect;

/** The frozen repository hook one cleanup row deletes. */
export interface HookCleanupTarget {
  accountId: string;
  projectId: string;
  repoUrl: string;
  provider: "github" | "gitlab";
  hookId: string;
}

/** Caller claims match the hook cleanup job's lease, so either side can recover the other. */
export const HOOK_CLEANUP_CLAIM_MS = 180_000;

const targetMatches = (target: HookCleanupTarget) =>
  and(
    isNull(projectHookCleanups.remoteId),
    eq(projectHookCleanups.projectId, target.projectId),
    eq(projectHookCleanups.repoUrl, target.repoUrl),
    eq(projectHookCleanups.hookId, target.hookId),
  );

/** The recorded outcome of a target's cleanup row, if one exists. */
export async function readHookCleanupOutcome(
  db: AppDb,
  target: HookCleanupTarget,
): Promise<HookCleanup["outcome"] | undefined> {
  const [row] = await db
    .select({ outcome: projectHookCleanups.outcome })
    .from(projectHookCleanups)
    .where(targetMatches(target));
  return row ? row.outcome : undefined;
}

/**
 * Ownership invariant: every remote hook unc owns has an installed/live
 * registration pointer or an incomplete cleanup row. Record the destination
 * before clearing or retiring the source. Completed ordinary targets begin a
 * new cleanup episode; pending/deletion-owned work and all leases stay intact.
 */
export async function recordHookCleanupTarget(
  tx: Tx,
  target: HookCleanupTarget,
  deletionRequestId: string | null = null,
  credentialKeyOverride?: string,
): Promise<void> {
  await tx
    .insert(projectHookCleanups)
    .values({ id: randomUUID(), ...target, deletionRequestId, dueAt: sql`clock_timestamp()` })
    .onConflictDoUpdate({
      target: [
        projectHookCleanups.projectId,
        projectHookCleanups.repoUrl,
        projectHookCleanups.hookId,
      ],
      targetWhere: sql`${projectHookCleanups.remoteId} IS NULL`,
      set: {
        deletionRequestId,
        completedAt: null,
        outcome: null,
        dueAt: sql`clock_timestamp()`,
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryNotBefore: null,
        retryGaveUpAt: null,
        retryLastError: null,
        updatedAt: sql`clock_timestamp()`,
      },
      setWhere: and(
        isNotNull(projectHookCleanups.completedAt),
        isNull(projectHookCleanups.deletionRequestId),
      ),
    });
  const cleanupRows = await tx
    .select({
      id: projectHookCleanups.id,
      observed: forgeDueObservationSql(
        "project_hook_cleanups",
        sql`${projectHookCleanups.id}`,
        true,
      ),
    })
    .from(projectHookCleanups)
    .where(targetMatches(target));
  for (const cleanup of cleanupRows)
    if (cleanup.observed)
      await gateForgeDueDemand(
        tx,
        "project_hook_cleanups",
        cleanup.id,
        credentialKeyOverride,
        true,
      );
}

/**
 * Upsert the target's cleanup row and claim it for this caller. A completed
 * row is re-armed (its lease columns stay, so earlier calls remain visible to
 * hard deletion); a row another caller holds a live claim on is left alone.
 */
async function claimHookCleanup(
  db: AppDb,
  target: HookCleanupTarget,
  credentialKeyOverride?: string,
  forcePat = false,
): Promise<{ row: HookCleanup; claimToken: string; credentialKey: string } | null> {
  const claimToken = randomUUID();
  const selected = selectedCredentialRelation(
    {
      projectId: sql`${projects.id}`,
      accountId: sql`${projects.accountId}`,
      provider: sql`${projects.gitProvider}`,
      repoUrl: sql`${projects.repoUrl}`,
      forgeRepoId: sql`${projects.forgeRepoId}`,
    },
    { forcePat: sql`${forcePat} OR ${projects.gitProvider} = 'github'` },
  );
  return db.transaction(async (tx) => {
    const account = await lockAccountDeletionAuthority(tx, target.accountId);
    // Project deletion and hook registration take the project lock before cleanup state.
    const [project] = await tx
      .select({
        deletionStartedAt: projects.canvasDeletionStartedAt,
        credentialKey: sql<string>`(SELECT credential_key FROM (${selected}) selected)`,
      })
      .from(projects)
      .where(eq(projects.id, target.projectId))
      .for("no key update");
    if (!project) return null;
    const deleting = account.deletionStartedAt !== null || project.deletionStartedAt !== null;
    const [deletion] = deleting
      ? await tx
          .select({ id: hardDeletionRequests.id })
          .from(hardDeletionRequests)
          .where(
            eq(
              hardDeletionRequests.id,
              account.deletionStartedAt !== null ? target.accountId : target.projectId,
            ),
          )
      : [];
    await recordHookCleanupTarget(tx, target, deletion?.id, credentialKeyOverride);
    if (deleting) {
      if (deletion)
        await tx
          .update(projectHookCleanups)
          .set({ deletionRequestId: deletion.id, updatedAt: sql`clock_timestamp()` })
          .where(
            and(
              targetMatches(target),
              isNull(projectHookCleanups.completedAt),
              isNull(projectHookCleanups.deletionRequestId),
            ),
          );
      return null;
    }
    const [current] = await tx
      .select({
        id: projectHookCleanups.id,
        deletionRequestId: projectHookCleanups.deletionRequestId,
        waiting: sql<boolean>`coalesce(${projectHookCleanups.retryNotBefore} > clock_timestamp(), false)`,
        claimLive: sql<boolean>`coalesce(${projectHookCleanups.claimUntil} > clock_timestamp(), false)`,
      })
      .from(projectHookCleanups)
      .where(targetMatches(target))
      .for("update");
    if (!current || current.claimLive || current.waiting || current.deletionRequestId) return null;
    const claimUntil = sql`clock_timestamp() + make_interval(secs => ${HOOK_CLEANUP_CLAIM_MS / 1000})`;
    const [row] = await tx
      .update(projectHookCleanups)
      .set({
        claimToken,
        claimUntil,
        // An abandoned caller claim becomes the cleanup job's work once it expires.
        dueAt: claimUntil,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(projectHookCleanups.id, current.id))
      .returning();
    return row
      ? { row, claimToken, credentialKey: credentialKeyOverride ?? project.credentialKey }
      : null;
  });
}

/**
 * Settle one claimed attempt: a confirmed delete completes the row as
 * `deleted`; a failure schedules the job's retry, and the last allowed failure
 * completes it as `gave_up`. A policy wait (`{ next, preserveRetry: true }`)
 * releases the claim and re-arms `dueAt`, leaving completion, retry state and
 * the project's hook pointer untouched. Persisted deletion ownership selects the
 * 24-hour policy and records abandonment on that request atomically.
 * A snapshot without matching ownership cannot settle an adopted row.
 * Returns whether the row gave up.
 */
export async function completeHookCleanup(
  db: AppDb,
  row: HookCleanup,
  outcome: DueWorkOutcome,
  now?: Date,
  options: { permanent?: boolean; allowCredentialFallback?: boolean } = {},
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const account = await lockAccountDeletionAuthority(tx, row.accountId);
    // Project deletion and hook registration take the project lock before cleanup state.
    const [project] = row.projectId
      ? await tx
          .select({ deletionStartedAt: projects.canvasDeletionStartedAt })
          .from(projects)
          .where(eq(projects.id, row.projectId))
          .for("no key update")
      : [];
    // A policy wait releases the claim only: the hook is still installed.
    const wait =
      !("retryable" in outcome) && outcome.preserveRetry === true && outcome.next !== null;
    if (
      !row.deletionRequestId &&
      ("retryable" in outcome || wait) &&
      (account.deletionStartedAt !== null || project?.deletionStartedAt != null)
    )
      return false;
    const at = await dueWorkTime(tx, row.deletionRequestId ? undefined : now);
    const [live] = await tx
      .select()
      .from(projectHookCleanups)
      .where(
        and(
          isNull(projectHookCleanups.remoteId),
          eq(projectHookCleanups.id, row.id),
          eq(projectHookCleanups.claimToken, row.claimToken ?? ""),
          sql`${projectHookCleanups.claimUntil} > greatest(clock_timestamp(), ${at}::timestamptz)`,
        ),
      )
      .for("update");
    if (!live || live.deletionRequestId !== row.deletionRequestId) return false;
    if (wait) {
      await tx
        .update(projectHookCleanups)
        .set({ claimToken: null, claimUntil: null, dueAt: outcome.next, updatedAt: at })
        .where(eq(projectHookCleanups.id, row.id));
      return false;
    }
    const failed = "retryable" in outcome;
    const externalCause =
      failed && outcome.external
        ? await recordExternalFailure(tx, outcome.external, {
            now: at,
            // The row clock may hold a runtime wait; only the admission clock attributes the cause.
            firstFailedAt: outcome.external.admission.firstFailedAt,
            owner: {
              workKind: "project_hook_cleanups",
              workId: live.id,
              projectId: live.projectId,
            },
          })
        : null;
    if (!failed && outcome.externalSuccess?.observedFailure)
      await clearExternalFailureCause(tx, outcome.externalSuccess, at);
    for (const success of outcome.externalSuccesses ?? [])
      if (success.observedFailure) await clearExternalFailureCause(tx, success, at);
    let retry =
      failed && outcome.external
        ? externalRetryDecision(
            { attempts: live.retryAttempts, firstFailedAt: live.retryFirstFailedAt },
            outcome.external,
            externalCause,
            at,
          )
        : failed
          ? retryAfterFailure(
              { attempts: live.retryAttempts, firstFailedAt: live.retryFirstFailedAt },
              at,
              { giveUp: true },
            )
          : null;
    if (
      retry &&
      failed &&
      options.allowCredentialFallback &&
      outcome.external?.failure.disposition === "access"
    )
      retry = { ...retry, gaveUpAt: null, notBefore: null };
    const done = !retry || options.permanent === true || retry.gaveUpAt !== null;
    await tx
      .update(projectHookCleanups)
      .set({
        claimToken: null,
        claimUntil: null,
        dueAt: done ? null : (retry?.notBefore ?? null),
        completedAt: done ? at : null,
        outcome: done ? (failed ? "gave_up" : "deleted") : null,
        retryAttempts: retry?.attempts ?? live.retryAttempts,
        retryFirstFailedAt: retry?.firstFailedAt ?? live.retryFirstFailedAt,
        retryNotBefore: done ? null : (retry?.notBefore ?? null),
        retryLastError: externalCause?.blockedAt
          ? "external_cause_blocked"
          : failed
            ? outcome.retryable
            : null,
        retryGaveUpAt: failed && done ? at : null,
        orphanReportedAt: failed ? at : live.orphanReportedAt,
        updatedAt: at,
      })
      .where(eq(projectHookCleanups.id, row.id));
    const gaveUp = failed && done;
    if (done) await settleHookCleanupOwner(tx, live, at, gaveUp ? outcome.retryable : undefined);
    return gaveUp;
  });
}

async function settleHookCleanupOwner(
  tx: Tx,
  live: HookCleanup,
  at: Date,
  abandonedReason?: string,
): Promise<void> {
  if (!live.projectId) return;
  await tx
    .update(projects)
    .set({ webhookId: null, webhookSecret: null, webhookEventsVersion: 0 })
    .where(
      and(
        eq(projects.id, live.projectId),
        eq(projects.repoUrl, live.repoUrl),
        eq(projects.gitProvider, live.provider),
        eq(projects.webhookId, live.hookId),
      ),
    );
  if (abandonedReason && live.deletionRequestId)
    await recordAbandonedHooks(tx, live.deletionRequestId, [
      {
        projectId: live.projectId,
        repoUrl: live.repoUrl,
        hookId: live.hookId,
        reason: abandonedReason,
        at: at.toISOString(),
      },
    ]);
}

export async function expireProjectHookCleanup(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
): Promise<boolean> {
  const [id] = candidate.keys;
  if (!id) return false;
  const [snapshot] = await tx
    .select()
    .from(projectHookCleanups)
    .where(and(isNull(projectHookCleanups.remoteId), eq(projectHookCleanups.id, id)));
  if (!snapshot) return false;
  const [account] = await tx
    .select({ deletionStartedAt: accounts.deletionStartedAt })
    .from(accounts)
    .where(eq(accounts.id, snapshot.accountId))
    .for("share", { skipLocked: true });
  if (!account) return false;
  const [project] = snapshot.projectId
    ? await tx
        .select({ deletionStartedAt: projects.canvasDeletionStartedAt })
        .from(projects)
        .where(eq(projects.id, snapshot.projectId))
        .for("no key update", { skipLocked: true })
    : [];
  if (snapshot.projectId && !project) return false;
  if (!(await guards.lock())) return false;
  const [live] = await tx
    .select()
    .from(projectHookCleanups)
    .where(and(isNull(projectHookCleanups.remoteId), eq(projectHookCleanups.id, id)));
  if (!live || live.projectId !== snapshot.projectId) return false;
  if (!live.completedAt) {
    // Deletion adopts cleanup rows under these same owner fences.
    if (
      !live.deletionRequestId &&
      (project?.deletionStartedAt != null || account.deletionStartedAt !== null)
    )
      return false;
    const now = await tx.execute<{ at: string }>(sql`select ${guards.now}::text as at`);
    const at = now.rows[0]?.at;
    if (!at) return false;
    await settleHookCleanupOwner(tx, live, new Date(at), "hook_cleanup_expired");
  }
  return guards.delete();
}

/** Append abandoned hooks to the hard deletion request the settings UI reads. */
async function recordAbandonedHooks(
  tx: Tx,
  requestId: string,
  hooks: readonly HardDeletionAbandonedHook[],
): Promise<void> {
  for (const hook of hooks) {
    const identity = [{ projectId: hook.projectId, repoUrl: hook.repoUrl, hookId: hook.hookId }];
    await tx
      .update(hardDeletionRequests)
      .set({
        abandonedHooks: sql`${hardDeletionRequests.abandonedHooks} || ${JSON.stringify([hook])}::jsonb`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(hardDeletionRequests.id, requestId),
          sql`NOT (${hardDeletionRequests.abandonedHooks} @> ${JSON.stringify(identity)}::jsonb)`,
        ),
      );
  }
}

/**
 * Delete one repository hook through its `project_hook_cleanups` row, so the
 * provider call holds a dispatch lease that hard deletion waits on, and a
 * failure leaves the row to the cleanup job's PAT retries.
 *
 * A resolved credential (or `"pat"`) addresses the frozen target repository;
 * `undefined` selects the project's credential per operation and requires the
 * project to still point at the target. `webhookFence` is asserted beside the
 * dispatch; the lease is always the cleanup row's. Returns `in_progress` without any
 * provider call when another caller holds the target's live claim. Provider
 * errors, including a hook-admin denial, are rethrown after the row records
 * the failure.
 */
export async function deleteHookThroughCleanup(
  db: AppDb,
  target: HookCleanupTarget,
  credential: ResolvedGitCredential | "pat" | null | undefined,
  actor: GitActor,
  options: {
    webhookFence?: WebhookRegistrationFence;
    allowCredentialFallback?: boolean;
  } = {},
): Promise<"deleted" | "in_progress"> {
  const { webhookFence } = options;
  const key =
    credential && typeof credential !== "string" && (credential.authority || credential.userFence)
      ? credentialKeyFor(credential)
      : credential === null
        ? "none"
        : undefined;
  const claimed = await claimHookCleanup(db, target, key, credential === "pat");
  if (!claimed) return "in_progress";
  const row = { ...claimed.row, claimToken: claimed.claimToken };
  const hookCleanup: HookCleanupLeaseOwner = {
    id: row.id,
    claimToken: claimed.claimToken,
    projectId: target.projectId,
  };
  const admission = await forgeDueAdmission(
    db,
    "project_hook_cleanups",
    row.id,
    undefined,
    "deleteWebhook",
    claimed.credentialKey,
    { leaseToken: row.claimToken },
  );
  if (!admission) throw new WebhookRegistrationChangedError();
  if (admission.blocked) {
    await completeHookCleanup(db, row, {
      retryable: "external_cause_blocked",
      external: externalFailureReport(admission, { errorClass: "forbidden" }),
    });
    return "in_progress";
  }
  try {
    const frozen = credential === "pat" ? await readProjectPat(db, target.projectId) : credential;
    await withExternalCause(admission, async () => {
      if (frozen === null) throw new NoHookCredentialError();
      const provider = frozen
        ? await createGitProviderForSnapshot(db, {
            accountId: target.accountId,
            provider: target.provider,
            repoUrl: target.repoUrl,
            projectId: target.projectId,
            envelope: frozen.envelope,
            credential: frozen,
            actor,
            webhookFence,
            hookCleanup,
          })
        : await createGitProviderForProject(db, {
            projectId: target.projectId,
            actor,
            webhookFence,
            hookCleanup,
          });
      const { repoUrl, provider: kind } = provider.repository;
      if (kind !== target.provider || !sameRepositoryUrl(repoUrl, target.repoUrl, kind))
        throw new WebhookRegistrationChangedError();
      const result = await provider.deleteWebhook(target.hookId, {});
      if (result.notFound) throw new Error("Provider did not confirm that the webhook was deleted");
    });
  } catch (caught) {
    const error = asError(caught);
    await completeHookCleanup(
      db,
      row,
      {
        retryable: publicErrorMessage(error),
        error,
        external: externalFailureReport(admission, error),
      },
      undefined,
      { allowCredentialFallback: options.allowCredentialFallback },
    );
    throw error;
  }
  await completeHookCleanup(db, row, { next: null, externalSuccess: admission });
  return "deleted";
}

/** Thrown while a project's hook teardown still has targets to settle. */
export class HookTeardownPending extends Error {
  /** The earliest backoff a pending target waits for; null when another caller holds it. */
  readonly notBefore: Date | null;
  constructor(notBefore: Date | null = null) {
    super("Repository webhook cleanup is still running");
    this.name = "HookTeardownPending";
    this.notBefore = notBefore;
  }
}

/** The settled state of one project's teardown, or the backoff its pending targets wait for. */
export type HookTeardownState = { settled: true } | { settled: false; notBefore: Date | null };

const recoveryHookId = (registrationId: string) => `registration:${registrationId}`;

/**
 * Turn everything the project may still have installed into cleanup rows:
 * the installed hook, every unsettled registration's returned hook, the
 * pending cleanups, and a recovery row for each GitLab registration whose
 * create never reported an id, which the teardown finds again by its
 * registration marker. A hook nothing can find again (a GitHub create that
 * never answered, an installed hook whose repository the project no longer
 * names) is abandoned on the deletion request here. Registrations are
 * retired, so every hook has one owner.
 */
async function armDeletionHookTargets(
  db: AppDb,
  input: { accountId: string; projectId: string; requestId: string },
): Promise<HardDeletionAbandonedHook[]> {
  const { accountId, projectId } = input;
  return db.transaction(async (tx) => {
    const [project] = await tx
      .select({
        repoUrl: projects.repoUrl,
        gitProvider: projects.gitProvider,
        webhookId: projects.webhookId,
      })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("no key update");
    if (!project) return [];
    const registrations = await tx
      .select()
      .from(projectWebhookRegistrations)
      .where(
        and(
          isNull(projectWebhookRegistrations.remoteId),
          eq(projectWebhookRegistrations.projectId, projectId),
          ne(projectWebhookRegistrations.state, "retired"),
        ),
      )
      .orderBy(projectWebhookRegistrations.id)
      .for("update");
    const targets = new Map<string, HookCleanupTarget>();
    const add = (repoUrl: string, provider: "github" | "gitlab", hookId: string) =>
      targets.set(JSON.stringify([repoUrl, hookId]), {
        accountId,
        projectId,
        repoUrl,
        provider,
        hookId,
      });
    const recoveries: (HookCleanupTarget & { registrationId: string })[] = [];
    const at = new Date().toISOString();
    const abandoned: HardDeletionAbandonedHook[] = [];
    if (project.webhookId && project.repoUrl && project.gitProvider)
      add(project.repoUrl, project.gitProvider, project.webhookId);
    else if (project.webhookId) {
      abandoned.push({
        projectId,
        repoUrl: project.repoUrl ?? "",
        hookId: project.webhookId,
        reason: "The project no longer names the hook's repository",
        at,
      });
      await tx.update(projects).set({ webhookId: null }).where(eq(projects.id, projectId));
    }
    for (const registration of registrations) {
      if (registration.webhookId)
        add(registration.repoUrl, registration.provider, registration.webhookId);
      else if (registration.state !== "creating" && registration.state !== "unknown") continue;
      else if (registration.provider === "gitlab")
        recoveries.push({
          accountId,
          projectId,
          repoUrl: registration.repoUrl,
          provider: "gitlab",
          hookId: recoveryHookId(registration.id),
          registrationId: registration.id,
        });
      else
        abandoned.push({
          projectId,
          repoUrl: registration.repoUrl,
          hookId: `unknown, registration attempt ${registration.id}`,
          reason: "The registration's outcome is unknown and GitHub cannot look it up",
          at,
        });
    }
    for (const target of targets.values())
      await recordHookCleanupTarget(tx, target, input.requestId);
    for (const recovery of recoveries)
      await tx
        .insert(projectHookCleanups)
        .values({ id: randomUUID(), ...recovery, deletionRequestId: input.requestId })
        .onConflictDoNothing();
    await tx
      .update(projectHookCleanups)
      .set({ deletionRequestId: input.requestId, updatedAt: sql`clock_timestamp()` })
      .where(
        and(
          isNull(projectHookCleanups.remoteId),
          eq(projectHookCleanups.projectId, projectId),
          isNull(projectHookCleanups.completedAt),
          isNull(projectHookCleanups.deletionRequestId),
        ),
      );
    if (registrations.length > 0)
      await tx
        .update(projectWebhookRegistrations)
        .set({ state: "retired", updatedAt: sql`clock_timestamp()` })
        .where(
          and(
            isNull(projectWebhookRegistrations.remoteId),
            eq(projectWebhookRegistrations.projectId, projectId),
            ne(projectWebhookRegistrations.state, "retired"),
          ),
        );
    await recordAbandonedHooks(tx, input.requestId, abandoned);
    return abandoned;
  });
}

type DeletionClaim =
  | { kind: "claimed"; row: HookCleanup }
  | { kind: "busy" }
  | { kind: "settled" }
  | { kind: "waiting"; notBefore: Date };

/**
 * Claim one pending row for the deletion. Another caller's live claim leaves
 * it `busy`; a row inside its retry backoff stays `waiting` until then, whoever
 * asks.
 */
async function claimDeletionHookCleanup(
  db: AppDb,
  projectId: string,
  id: string,
  allowBlocked = false,
): Promise<DeletionClaim> {
  const claimToken = randomUUID();
  return db.transaction(async (tx) => {
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("no key update");
    const [current] = await tx
      .select({
        ready: sql<boolean>`${deletionHookCleanupReadySql()}`,
        completedAt: projectHookCleanups.completedAt,
        retryNotBefore: projectHookCleanups.retryNotBefore,
        claimLive: sql<boolean>`coalesce(${projectHookCleanups.claimUntil} > clock_timestamp(), false)`,
        waiting: sql<boolean>`coalesce(${projectHookCleanups.retryNotBefore} > clock_timestamp(), false)`,
      })
      .from(projectHookCleanups)
      .where(and(isNull(projectHookCleanups.remoteId), eq(projectHookCleanups.id, id)))
      .for("update");
    if (current?.completedAt) return { kind: "settled" };
    if (!current || current.claimLive) return { kind: "busy" };
    if (current.waiting && current.retryNotBefore)
      return { kind: "waiting", notBefore: current.retryNotBefore };
    if (!current.ready && !allowBlocked) return { kind: "busy" };
    const [row] = await tx
      .update(projectHookCleanups)
      .set({
        claimToken,
        claimUntil: sql`clock_timestamp() + make_interval(secs => ${HOOK_CLEANUP_CLAIM_MS / 1000})`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(isNull(projectHookCleanups.remoteId), eq(projectHookCleanups.id, id)))
      .returning();
    return row ? { kind: "claimed", row } : { kind: "busy" };
  });
}

export class NoHookCredentialError extends GitProviderError {
  constructor() {
    super("No credential can administer this repository's webhooks", 403, "forbidden");
    this.name = "NoHookCredentialError";
  }
}

/**
 * Delete the claimed row's hook under the deletion's cleanup claim. A
 * recovery row first asks GitLab for the hook its registration marker names;
 * finding none proves nothing was installed. A hook the provider no longer
 * has is already gone.
 */
async function deleteHookForDeletion(db: AppDb, row: HookCleanup, projectId: string) {
  const owner: HookCleanupLeaseOwner = {
    id: row.id,
    claimToken: row.claimToken ?? "",
    projectId,
    deletion: true,
  };
  const pat = await readProjectPat(db, projectId);
  const [project] = await db
    .select({ repoUrl: projects.repoUrl, gitProvider: projects.gitProvider })
    .from(projects)
    .where(eq(projects.id, projectId));
  const provider = await forgeDueCall(
    async () => {
      const resolved = pat
        ? await createGitProviderForSnapshot(db, {
            accountId: row.accountId,
            provider: row.provider,
            repoUrl: row.repoUrl,
            projectId,
            envelope: pat.envelope,
            credential: pat,
            actor: null,
            hookCleanup: owner,
          })
        : project?.repoUrl === row.repoUrl && project.gitProvider === row.provider
          ? await createGitProviderForProject(db, { projectId, actor: null, hookCleanup: owner })
          : null;
      if (!resolved) throw new NoHookCredentialError();
      return resolved;
    },
    () => false,
    undefined,
    row.registrationId ? "findWebhookRegistration" : "deleteWebhook",
  );
  let hookId = row.hookId;
  const registrationId = row.registrationId;
  if (registrationId) {
    const origin = resolveExternalPublicOrigin();
    if (!origin) throw new Error("No public origin names the registration's webhook URL");
    const found = await forgeDueCall(
      () =>
        provider
          .findWebhookRegistration({
            registrationId,
            webhookUrl: `${origin}/api/webhooks/${projectId}`,
          })
          .catch((error: Error) => {
            // A missing lookup resource does not confirm deletion of the owned hook.
            if (
              row.provider === "gitlab" &&
              error instanceof GitProviderError &&
              error.errorClass === "not_found" &&
              error.statusCode === 404
            )
              throw new GitProviderError(error.message, error.statusCode, "ambiguous", {
                cause: error,
              });
            throw error;
          }),
      () => true,
      undefined,
      "findWebhookRegistration",
    );
    if (!found.id) return;
    hookId = found.id;
  }
  try {
    await forgeDueCall(
      () => provider.deleteWebhook(hookId),
      () => true,
      undefined,
      "deleteWebhook",
    );
  } catch (error) {
    // Deletion treats an absent hook as settled, even when provider visibility is ambiguous.
    if (!(error instanceof GitProviderError && error.statusCode === 404)) throw error;
  }
}

/** A deletion hook waiting for its runtime rechecks this often. */
const DELETION_HOOK_RUNTIME_WAIT_MS = 5_000;

/**
 * Hard deletion's teardown of every repository hook the project may still
 * own, before its credentials, secret and registrations disappear. The
 * teardown runs each provider call under its claim on the target's cleanup
 * row instead of a provider dispatch lease: the row stays incomplete while
 * the claim is live, and the deletion's final transaction deletes nothing
 * until every one of the project's rows has completed. A transient failure
 * waits out the row's backoff for every caller and keeps retrying for 24
 * hours; a permanent failure, or the 24-hour deadline, abandons the hook on
 * the deletion request `requestId` and reports it as orphaned. While every
 * runtime serving the account is asleep, or one disappears mid-call, a target
 * waits for a runtime without a claim charge, so the wake is not spent as a
 * failure.
 */
export async function teardownProjectHooksForDeletion(
  db: AppDb,
  input: { accountId: string; projectId: string; requestId: string },
): Promise<HookTeardownState> {
  const abandoned = await armDeletionHookTargets(db, input);
  for (const hook of abandoned)
    reportOrphanedWebhook(input.projectId, hook.repoUrl, hook.hookId, new Error(hook.reason));
  const pending = await db
    .select({
      id: projectHookCleanups.id,
      accountId: projectHookCleanups.accountId,
      suppressed: forgeDueSuppressedSql(
        "project_hook_cleanups",
        sql`${projectHookCleanups.id}`,
        undefined,
        true,
      ),
    })
    .from(projectHookCleanups)
    .where(
      and(
        isNull(projectHookCleanups.remoteId),
        eq(projectHookCleanups.projectId, input.projectId),
        isNull(projectHookCleanups.completedAt),
      ),
    )
    .orderBy(projectHookCleanups.id);
  const waits: (Date | null)[] = [];
  const runtimeWait = async () =>
    new Date((await dueWorkTime(db)).getTime() + DELETION_HOOK_RUNTIME_WAIT_MS);
  for (const { id, accountId, suppressed } of pending) {
    const admission = suppressed ? await forgeDueAdmission(db, "project_hook_cleanups", id) : null;
    // Blocked access settles before any runtime wait or wake.
    if (!admission?.blocked && (await isRepositoryRuntimeAsleepOnly(db, accountId))) {
      waits.push(await runtimeWait());
      continue;
    }
    const claim = await claimDeletionHookCleanup(db, input.projectId, id, admission?.blocked);
    // Cause admission can settle an expired target before its claim is acquired.
    if (claim.kind === "settled") continue;
    if (claim.kind !== "claimed") {
      waits.push(claim.kind === "waiting" ? claim.notBefore : null);
      continue;
    }
    const { row } = claim;
    let outcome: DueWorkOutcome;
    try {
      outcome = await runForgeDueUnit(db, "project_hook_cleanups", row.id, async () => {
        await deleteHookForDeletion(db, row, input.projectId);
        return { next: null };
      });
    } catch (caught) {
      const error = asError(caught);
      outcome = { retryable: publicErrorMessage(error), error };
    }
    if ("retryable" in outcome) {
      if (
        (outcome.external?.failure.disposition === "wait" ||
          (outcome.error && isRuntimeAbsentError(outcome.error))) &&
        (await isRepositoryRuntimeWaitable(db, row.accountId))
      ) {
        const next = await runtimeWait();
        await completeHookCleanup(db, row, { next, preserveRetry: true });
        waits.push(next);
        continue;
      }
      const disposition =
        outcome.external?.failure.disposition ??
        (outcome.error ? classifyExternalFailure(outcome.error).disposition : "unknown");
      const gaveUp = await completeHookCleanup(db, row, outcome, undefined, {
        permanent: disposition === "access" || disposition === "unit",
      });
      if (gaveUp)
        reportOrphanedWebhook(
          input.projectId,
          row.repoUrl,
          row.hookId,
          outcome.error ?? new Error(outcome.external?.failure.message ?? "Hook cleanup failed"),
        );
      continue;
    }
    await completeHookCleanup(db, row, outcome);
  }
  if (waits.length > 0)
    return {
      settled: false,
      // A busy target settles whenever its claimant does; only backoffs alone give a time.
      notBefore: waits.includes(null)
        ? null
        : new Date(Math.min(...waits.map((at) => at?.getTime() ?? 0))),
    };
  const [open] = await db
    .select({ notBefore: projectHookCleanups.retryNotBefore })
    .from(projectHookCleanups)
    .where(
      and(
        isNull(projectHookCleanups.remoteId),
        eq(projectHookCleanups.projectId, input.projectId),
        isNull(projectHookCleanups.completedAt),
      ),
    )
    .orderBy(sql`${projectHookCleanups.retryNotBefore} NULLS FIRST`)
    .limit(1);
  return open ? { settled: false, notBefore: open.notBefore } : { settled: true };
}

/**
 * The final deletion transaction's recheck, under the project lock: a hook
 * installed or registered after the teardown read sends deletion back to it.
 */
export async function projectHooksSettledForDeletion(
  tx: Tx,
  projectIds: readonly string[],
): Promise<boolean> {
  if (projectIds.length === 0) return true;
  const ids = [...projectIds];
  const [installed] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(inArray(projects.id, ids), isNotNull(projects.webhookId)))
    .limit(1);
  const [registration] = await tx
    .select({ id: projectWebhookRegistrations.id })
    .from(projectWebhookRegistrations)
    .where(
      and(
        isNull(projectWebhookRegistrations.remoteId),
        inArray(projectWebhookRegistrations.projectId, ids),
        ne(projectWebhookRegistrations.state, "retired"),
      ),
    )
    .limit(1);
  const [cleanup] = await tx
    .select({ id: projectHookCleanups.id })
    .from(projectHookCleanups)
    .where(
      and(
        isNull(projectHookCleanups.remoteId),
        inArray(projectHookCleanups.projectId, ids),
        isNull(projectHookCleanups.completedAt),
      ),
    )
    .limit(1);
  return !installed && !registration && !cleanup;
}
