import { freeOfInstalledPointer } from "./remote-hook-cleanup-sql";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import {
  assertAccountNotDeleting,
  lockAccountDeletionAuthority,
} from "@/server/db/account-deletion-authority";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { AppDb } from "@/server/db/client";
import {
  accounts,
  hardDeletionRequests as requests,
  projectGitRemotes as remotes,
  projectHookCleanups as cleanups,
  projectWebhookRegistrations as registrations,
  projects,
  projectHookReconciles,
} from "@/server/db/schema";
import {
  clearExternalFailureCause,
  ExternalCauseBlockedError,
  externalCauseKeyIdentity,
  externalFailureFromError,
} from "@/server/external-failure";
import { retryAfterFailure, RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import {
  HOOK_CALLBACK_MISMATCH,
  REPOSITORY_BOUND_HOOKS_CAPABILITY,
} from "@/server/runtime/protocol";
import { limitLockWaits } from "@/server/runtime/authority-gate";
import { repositoryRuntimeWaitableSql } from "@/server/runtime/repository-reach";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { Tx } from "@/server/task-state/tx";
import { asError } from "@/server/tracing";
import { GitProviderError } from "./errors";
import { sameRepositoryUrl } from "./repo-url";
import { hookEndpoint, legacyOriginId } from "./legacy-authority";
import { retireProjectRemote } from "./project-remotes";
import {
  frozenRemoteHookSelection,
  lockProjectCoverage,
  lockRemoteCoverage,
  remoteHasAppDelivery,
  type RemoteRef,
} from "./remote-connection";
import {
  remoteHookCallbackSchema,
  remoteHookCredentialWitnessSchema,
  remoteHookTargetSchema,
  type RemoteHookCleanupApi,
  type RemoteHookCleanupTarget,
  type RemoteHookDispatchApi,
  type RemoteHookDrainStatus,
  type RemoteHookOperation,
} from "./remote-hook-contracts";
import {
  gateRemoteHookFailure,
  hookMutationUnsent,
  type HookWorkOutcome,
  isHookContention,
  remoteHookFailureKey,
  settleRemoteHookFailure,
} from "./remote-hook-failure";
import { isRuntimeAbsentError } from "./runtime-required";
import { armRemoteHookReconcile } from "./remote-hook-jobs";
import { remoteHookWitness } from "./remote-credentials";
import { publishProjectChanged } from "@/server/engine/user-signals";

export type RemoteHookCleanupRow = typeof cleanups.$inferSelect;
type Remote = typeof remotes.$inferSelect;
type Registration = typeof registrations.$inferSelect;
interface DeletionScope {
  deletionClaim?: string;
  accountId: string;
  projectId: string;
  requestId: string;
}

export interface RemoteHookCleanupAdmission {
  hasPending(tx: Tx, ref: RemoteRef): Promise<boolean>;
  cancelForDeletion(
    tx: Tx,
    ref: RemoteRef & { requestId: string; deletionClaim?: string },
  ): Promise<void>;
}

export interface RemoteHookHardDeletion {
  deletionClaim: string;
  prefix: (tx: Tx) => Promise<void>;
  drain: () => Promise<void>;
  teardownForDeletion(
    db: AppDb,
    input: DeletionScope,
  ): Promise<{ settled: boolean; notBefore: Date | null }>;
  settledForDeletion: (tx: Tx, projectIds: readonly string[]) => Promise<boolean>;
}

export interface RemoteHookCleanupWorker {
  run(db: AppDb, row: RemoteHookCleanupRow, now: Date, expired?: boolean): Promise<DueWorkOutcome>;
  complete(db: AppDb, row: RemoteHookCleanupRow, outcome: DueWorkOutcome, now: Date): Promise<void>;
}

export type RemoteHookRetirementStatus = RemoteHookDrainStatus;

const CLEANUP_LEASE_MS = 180_000;
const WAIT_RUNTIME_MS = 5000;
const MARKER_UNCONFIRMED = "hook_registration_unconfirmed";
const RUNTIME_UNAVAILABLE = "hook_runtime_unavailable";
const DISPATCH_UNKNOWN = "deletion_dispatch_unknown";
const clock = sql`date_trunc('milliseconds', clock_timestamp())`;
const expired = (until: typeof cleanups.claimUntil) =>
  or(isNull(until), lte(until, sql`clock_timestamp()`));
const remoteOwner = (ref: RemoteRef) =>
  and(
    eq(remotes.accountId, ref.accountId),
    eq(remotes.projectId, ref.projectId),
    eq(remotes.id, ref.remoteId),
  );
// A released, certified refusal retains the reservation until the next claim.
// An interrupted reservation still owns its token; an ambiguous reply parks explicitly.
const uncertainDelete = sql`(${cleanups.retryLastError} is not distinct from 'deletion_dispatch_unknown'
  or (${cleanups.claimToken} is not null and ${cleanups.providerDispatchStartedAt} is not null))`;

const cleanupOwner = (ref: RemoteRef) =>
  and(
    eq(cleanups.accountId, ref.accountId),
    eq(cleanups.projectId, ref.projectId),
    eq(cleanups.remoteId, ref.remoteId),
  );
const attemptOwner = (ref: RemoteRef) =>
  and(eq(registrations.projectId, ref.projectId), eq(registrations.remoteId, ref.remoteId));

function refOf(remote: Remote): RemoteRef {
  return { accountId: remote.accountId, projectId: remote.projectId, remoteId: remote.id };
}

/**
 * Order: account (held by caller), project, remote, then claims and evidence.
 * Sharing the project still excludes the start of its deletion, but not its deliveries.
 */
async function lockRemote(
  tx: Tx,
  ref: RemoteRef,
  locks: { project?: "share"; remote?: "share" } = {},
) {
  const [project] = await tx
    .select({ deletionStarted: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(and(eq(projects.id, ref.projectId), eq(projects.accountId, ref.accountId)))
    .for(locks.project ?? "no key update");
  if (!project) return null;
  const [remote] = await tx
    .select()
    .from(remotes)
    .where(remoteOwner(ref))
    .for(locks.remote ?? "no key update");
  return remote ? { remote, projectDeleting: project.deletionStarted !== null } : null;
}

function callbackFor(ref: RemoteRef, url: string) {
  const legacy = new URL(url).pathname === `/api/webhooks/${encodeURIComponent(ref.projectId)}`;
  if (legacy && legacyOriginId(ref) !== ref.remoteId)
    throw new Error("Legacy callback does not belong to this remote");
  return remoteHookCallbackSchema.parse({ route: legacy ? "legacy" : "remote", url });
}

function targetOf(remote: Remote) {
  return remoteHookTargetSchema.parse({
    ...refOf(remote),
    provider: remote.gitProvider,
    ...hookEndpoint(remote),
    forgeRepoId: remote.forgeRepoId,
  });
}

function installedTarget(remote: Remote): RemoteHookCleanupTarget | null {
  if (!remote.webhookId) return null;
  if (!remote.webhookCallbackUrl || !remote.webhookInstalledGeneration)
    throw new Error("Installed hook lacks frozen callback or generation evidence");
  return {
    target: targetOf(remote),
    hookId: remote.webhookId,
    callback: callbackFor(refOf(remote), remote.webhookCallbackUrl),
    credentialWitness: remoteHookCredentialWitnessSchema.parse(remote.webhookCredentialWitness),
    installedGeneration: remote.webhookInstalledGeneration,
  };
}

function targetForAttempt(remote: Remote, row: Registration): RemoteHookCleanupTarget {
  if (
    row.forgeRepoId !== remote.forgeRepoId ||
    row.repoUrl !== hookEndpoint(remote).repoUrl ||
    row.provider !== remote.gitProvider ||
    !row.callbackUrl
  )
    throw new Error("Hook attempt lacks matching frozen repository evidence");
  // Restore demand authorizes registration, not cleanup. Retain all other
  // fields for strict validation of the frozen credential generation.
  const witness = { ...row.credentialWitness };
  if ("restore" in witness) delete witness.restore;
  return {
    target: targetOf(remote),
    callback: callbackFor(refOf(remote), row.callbackUrl),
    credentialWitness: remoteHookCredentialWitnessSchema.parse(witness),
    installedGeneration: null,
    hookId: row.webhookId ?? `registration:${row.id}`,
    ...(row.webhookId ? {} : { registrationId: row.id }),
  };
}

/**
 * Caller retains the account authority and project/remote owner locks.
 * A late create response can journal its exact hook even after normal admission closes.
 */
export async function recordRemoteHookCleanupTarget(
  tx: Tx,
  input: Parameters<RemoteHookCleanupApi["recordTarget"]>[1],
  deletionRequestId?: string,
): Promise<void> {
  const ref = input.target;
  const owner = await lockRemote(tx, ref, { project: "share" });
  if (
    !owner ||
    hookEndpoint(owner.remote).repoUrl !== ref.repoUrl ||
    owner.remote.forgeRepoId !== ref.forgeRepoId ||
    owner.remote.gitProvider !== ref.provider ||
    owner.remote.origin !== ref.origin
  )
    throw new Error("Cleanup target does not belong to the remote");
  const frozen = {
    projectId: ref.projectId,
    remoteProjectId: ref.projectId,
    remoteId: ref.remoteId,
    accountId: ref.accountId,
    repoUrl: ref.repoUrl,
    provider: ref.provider,
    forgeRepoId: ref.forgeRepoId,
    hookId: input.hookId,
    registrationId: input.registrationId ?? null,
    callbackUrl: input.callback.url,
    credentialWitness: input.credentialWitness,
    installedGeneration: input.installedGeneration,
  };
  const existingFilter = and(cleanupOwner(ref), eq(cleanups.hookId, input.hookId));
  const [existing] = await tx.select().from(cleanups).where(existingFilter).for("update");
  if (!existing) {
    await tx.insert(cleanups).values({
      // Share the ID only for a fresh episode. A pre-existing target does not
      // inherit another registration's proof that its candidate stayed disabled.
      id: input.disabledCandidateAttemptId ?? randomUUID(),
      ...frozen,
      deletionRequestId: deletionRequestId ?? null,
      dueAt: clock,
    });
    return;
  }
  const sameTarget = matchesCleanupTarget(existing, input);
  if (!existing.completedAt || existing.deletionRequestId) {
    // Don't overwrite an outstanding cleanup's registrar, lease, or callback.
    if (!sameTarget) throw new Error("Hook ID is already owned by a different cleanup");
    return;
  }
  if (existing.outcome === "gave_up" && sameTarget) return;
  const [rearmed] = await tx
    .update(cleanups)
    .set({
      ...frozen,
      deletionRequestId: deletionRequestId ?? null,
      completedAt: null,
      outcome: null,
      dueAt: clock,
      retryAttempts: 0,
      retryFirstFailedAt: null,
      retryNotBefore: null,
      retryGaveUpAt: null,
      retryLastError: null,
      updatedAt: clock,
    })
    .where(
      and(
        eq(cleanups.id, existing.id),
        expired(cleanups.providerDispatchLeaseUntil),
        expired(cleanups.claimUntil),
      ),
    )
    .returning({ id: cleanups.id });
  if (!rearmed) throw new Error("Prior hook cleanup is still draining");
  // The row ID survives rearming, but any proof attached to the completed
  // compensation cannot authorize replacement in a new cleanup episode.
  await tx
    .update(registrations)
    .set({ failedAt: null })
    .where(
      and(
        eq(registrations.id, existing.id),
        eq(registrations.projectId, ref.projectId),
        eq(registrations.remoteId, ref.remoteId),
        eq(registrations.purpose, "register"),
        eq(registrations.state, "retired"),
        isNotNull(registrations.failedAt),
      ),
    );
}

const clearedHook = {
  webhookId: null,
  webhookSecret: null,
  webhookCallbackUrl: null,
  webhookIntegrationId: null,
  webhookRegistrarKind: null,
  webhookCredentialWitness: null,
  webhookInstalledGeneration: null,
  webhookEventsVersion: 0,
  updatedAt: clock,
};

async function clearInstalled(
  tx: Tx,
  ref: RemoteRef,
  input: { hookId: string; installedGeneration: string | null },
) {
  // Compensation and marker recovery must not clear an installed replacement.
  if (!input.installedGeneration) return false;
  const [cleared] = await tx
    .update(remotes)
    .set(clearedHook)
    .where(
      and(
        remoteOwner(ref),
        eq(remotes.webhookId, input.hookId),
        eq(remotes.webhookInstalledGeneration, input.installedGeneration),
      ),
    )
    .returning({ id: remotes.id });
  return !!cleared;
}

async function retireAttempt(tx: Tx, ref: RemoteRef, row: Registration) {
  await tx
    .update(registrations)
    .set({ state: "retired", updatedAt: clock })
    .where(and(attemptOwner(ref), eq(registrations.id, row.id)));
}

async function abandon(
  tx: Tx,
  input: DeletionScope,
  remoteId: string,
  repoUrl: string,
  hookId: string,
  reason: string,
  now: Date,
) {
  const witness = { projectId: input.projectId, remoteId, repoUrl, hookId };
  await tx
    .update(requests)
    .set({
      abandonedHooks: sql`${requests.abandonedHooks} || ${JSON.stringify([{ ...witness, reason, at: now.toISOString() }])}::jsonb`,
      updatedAt: clock,
    })
    .where(
      and(
        eq(requests.id, input.requestId),
        eq(requests.accountId, input.accountId),
        sql`NOT (${requests.abandonedHooks} @> ${JSON.stringify([witness])}::jsonb)`,
      ),
    );
}

async function lockDeletionRequest(
  tx: Tx,
  input: DeletionScope,
  clocks: { projectDeleting: boolean; accountDeleting: boolean },
) {
  const [request] = await tx
    .select({ id: requests.id })
    .from(requests)
    .where(
      and(
        eq(requests.id, input.requestId),
        eq(requests.accountId, input.accountId),
        isNull(requests.blockedReason),
        input.deletionClaim
          ? and(
              eq(requests.claimToken, input.deletionClaim),
              sql`${requests.claimUntil} > clock_timestamp()`,
            )
          : isNull(requests.claimToken),
        or(
          and(
            eq(requests.kind, "project"),
            eq(requests.projectId, input.projectId),
            eq(requests.id, input.projectId),
            sql`${clocks.projectDeleting && !clocks.accountDeleting}::boolean`,
          ),
          and(
            eq(requests.kind, "account"),
            isNull(requests.projectId),
            eq(requests.id, input.accountId),
            sql`${clocks.accountDeleting}::boolean`,
          ),
        ),
      ),
    )
    .for("no key update");
  return request !== undefined;
}

const gaveUp = {
  claimToken: null,
  claimUntil: null,
  dueAt: null,
  completedAt: clock,
  orphanReportedAt: clock,
  retryGaveUpAt: clock,
  updatedAt: clock,
  outcome: "gave_up" as const,
};

// Published journals carry neither a callback nor a slot generation. Never
// turn a project match into authority to read or mutate a provider hook.
async function legacyScope(tx: AppDbOrTx, ref: RemoteRef, remote?: Remote) {
  const scope = {
    registration: and(
      eq(registrations.projectId, ref.projectId),
      isNull(registrations.remoteId),
      remote ? eq(registrations.provider, remote.gitProvider) : undefined,
      or(
        ne(registrations.state, "retired"),
        sql`${registrations.providerDispatchLeaseUntil}>clock_timestamp()`,
      ),
    ),
    cleanup: and(
      eq(cleanups.projectId, ref.projectId),
      isNull(cleanups.remoteId),
      remote ? eq(cleanups.provider, remote.gitProvider) : undefined,
      or(
        isNull(cleanups.completedAt),
        sql`greatest(${cleanups.providerDispatchLeaseUntil},${cleanups.claimUntil})>clock_timestamp()`,
      ),
    ),
  };
  if (!remote) return { ...scope, attempts: [], work: [] };
  // Compare only local custody. A spelling match never supplies a registrar.
  const matching = (r: { repoUrl: string }) =>
    r.repoUrl === remote.repoUrl ||
    sameRepositoryUrl(r.repoUrl, remote.repoUrl, remote.gitProvider);
  const attempts = (await tx.select().from(registrations).where(scope.registration)).filter(
    matching,
  );
  const work = (await tx.select().from(cleanups).where(scope.cleanup)).filter(matching);
  return {
    registration: and(
      scope.registration,
      inArray(
        registrations.id,
        attempts.map((r) => r.id),
      ),
    ),
    cleanup: and(
      scope.cleanup,
      inArray(
        cleanups.id,
        work.map((r) => r.id),
      ),
    ),
    attempts,
    work,
  };
}

export const PREDISPATCH_GRACE_MS = 180_000;

function localReservationUntil(row: Registration) {
  if (
    row.purpose !== "register" ||
    row.state !== "creating" ||
    row.webhookId !== null ||
    row.providerDispatchStartedAt !== null ||
    row.providerDispatchLeaseUntil !== null
  )
    return null;
  return new Date(row.createdAt.getTime() + PREDISPATCH_GRACE_MS);
}

/** Status never consumes a reservation. Only a locked new registration can retire it. */
export async function legacyRegistrationGate(
  access: { inspect: AppDbOrTx } | { reserve: Tx },
  remote: Remote,
  now: Date,
): Promise<"failed" | Date | null> {
  const db = "reserve" in access ? access.reserve : access.inspect;
  const { attempts, work } = await legacyScope(db, refOf(remote), remote);
  if (work.some((r) => !r.completedAt)) return "failed";
  let wait: Date | null = null;
  for (const row of work) {
    for (const until of [row.claimUntil, row.providerDispatchLeaseUntil])
      if (until && until > now && (!wait || until > wait)) wait = until;
  }
  for (const row of attempts) {
    const until = localReservationUntil(row);
    if (!until && row.state !== "retired") return "failed";
    const deadline = until ?? row.providerDispatchLeaseUntil;
    if (deadline && deadline > now) {
      if (!wait || deadline > wait) wait = deadline;
      continue;
    }
    if (!until || !("reserve" in access)) continue;
    const [retired] = await access.reserve
      .update(registrations)
      .set({ state: "retired", updatedAt: clock })
      .where(
        and(
          eq(registrations.id, row.id),
          isNull(registrations.remoteId),
          eq(registrations.projectId, remote.projectId),
          eq(registrations.provider, remote.gitProvider),
          eq(registrations.repoUrl, row.repoUrl),
          eq(registrations.purpose, "register"),
          eq(registrations.state, "creating"),
          isNull(registrations.webhookId),
          isNull(registrations.providerDispatchStartedAt),
          isNull(registrations.providerDispatchLeaseUntil),
          sql`${registrations.createdAt} + ${PREDISPATCH_GRACE_MS} * interval '1 millisecond' <= clock_timestamp()`,
        ),
      )
      .returning({ id: registrations.id });
    if (!retired) return "failed";
  }
  return wait;
}

async function settleLegacy(
  tx: Tx,
  ref: RemoteRef,
  now: Date,
  deletion?: DeletionScope,
  remote?: Remote,
) {
  if (await reconcileLease(tx, ref)) return false;
  const scope = await legacyScope(tx, ref, deletion ? undefined : remote);
  const work = await tx.select().from(cleanups).where(scope.cleanup).for("update");
  const attempts = await tx.select().from(registrations).where(scope.registration).for("update");
  if (
    attempts.some((r) => {
      const until = localReservationUntil(r);
      return until && until > now;
    }) ||
    work.some(
      (r) =>
        (r.claimUntil !== null && r.claimUntil > now) ||
        (r.deletionRequestId !== null &&
          r.deletionRequestId !== deletion?.requestId &&
          !(deletion?.requestId === ref.accountId && r.deletionRequestId === ref.projectId)),
    ) ||
    [...work, ...attempts].some(
      (r) => r.providerDispatchLeaseUntil && r.providerDispatchLeaseUntil > now,
    )
  )
    return false;
  for (const row of work) {
    if (deletion)
      await abandon(tx, deletion, ref.remoteId, row.repoUrl, row.hookId, "Unproved registrar", now);
    await tx
      .update(cleanups)
      .set({ ...gaveUp, deletionRequestId: deletion?.requestId })
      .where(eq(cleanups.id, row.id));
  }
  for (const row of attempts) {
    if (
      row.purpose === "register" &&
      (row.webhookId ||
        row.providerDispatchStartedAt ||
        row.providerDispatchLeaseUntil ||
        row.state === "unknown")
    ) {
      const hookId = row.webhookId ?? "registration:" + row.id;
      if (deletion)
        await abandon(
          tx,
          deletion,
          ref.remoteId,
          row.repoUrl,
          hookId,
          "Unproved registration",
          now,
        );
      await tx
        .insert(cleanups)
        .values({
          ...gaveUp,
          id: randomUUID(),
          accountId: ref.accountId,
          projectId: ref.projectId,
          provider: row.provider,
          repoUrl: row.repoUrl,
          hookId,
          registrationId: row.id,
          deletionRequestId: deletion?.requestId,
        })
        .onConflictDoNothing();
    }
    await tx
      .update(registrations)
      .set({ state: "retired", updatedAt: clock })
      .where(eq(registrations.id, row.id));
  }
  return true;
}

/** Transfer potentially owned hooks before retiring attempt evidence. Keep installed pointer until confirmed deletion. */
async function reconcileLease(tx: Tx, ref: RemoteRef) {
  const [lease] = await tx
    .select({ until: projectHookReconciles.claimUntil })
    .from(projectHookReconciles)
    .where(
      and(
        eq(projectHookReconciles.remoteId, ref.remoteId),
        sql`${projectHookReconciles.claimUntil}>clock_timestamp()`,
      ),
    );
  return lease?.until;
}

function matchesCleanupTarget(row: RemoteHookCleanupRow, input: RemoteHookCleanupTarget) {
  return (
    row.hookId === input.hookId &&
    row.callbackUrl === input.callback.url &&
    row.forgeRepoId === input.target.forgeRepoId &&
    row.registrationId === (input.registrationId ?? null) &&
    row.installedGeneration === input.installedGeneration &&
    row.credentialWitness?.integrationId === input.credentialWitness.integrationId &&
    row.credentialWitness.kind === input.credentialWitness.kind
  );
}

function abandonmentKind(row: RemoteHookCleanupRow) {
  if (
    !row.registrationId &&
    (row.retryLastError === DISPATCH_UNKNOWN || (row.claimToken && row.providerDispatchStartedAt))
  )
    return "uncertain";
  return row.retryGaveUpAt ? "unavailable" : null;
}

async function transferHooks(tx: Tx, remote: Remote, now: Date, deletion?: DeletionScope) {
  const ref = refOf(remote);
  if (await reconcileLease(tx, ref)) return;
  if (!deletion && !(await settleLegacy(tx, ref, now, undefined, remote))) return;
  const [leased] = await tx
    .select({ id: registrations.id })
    .from(registrations)
    .where(
      and(attemptOwner(ref), sql`${registrations.providerDispatchLeaseUntil}>clock_timestamp()`),
    )
    .limit(1);
  if (leased) return;
  if (
    remote.id === legacyOriginId(ref) &&
    remote.webhookId &&
    !remote.webhookCredentialWitness &&
    !remote.webhookCallbackUrl &&
    !remote.webhookInstalledGeneration
  ) {
    // No proven target or installed generation: this is local abandonment, not remote cleanup.
    await tx
      .insert(cleanups)
      .values({
        ...gaveUp,
        id: randomUUID(),
        accountId: ref.accountId,
        projectId: ref.projectId,
        repoUrl: remote.repoUrl,
        provider: remote.gitProvider,
        hookId: remote.webhookId,
        deletionRequestId: deletion?.requestId,
      })
      .onConflictDoNothing();
    if (deletion)
      await abandon(
        tx,
        deletion,
        remote.id,
        remote.repoUrl,
        remote.webhookId,
        "Unproved hook target",
        now,
      );
    await tx
      .update(remotes)
      .set(clearedHook)
      .where(
        and(
          remoteOwner(ref),
          eq(remotes.repoUrl, remote.repoUrl),
          eq(remotes.webhookId, remote.webhookId),
          isNull(remotes.webhookCredentialWitness),
          isNull(remotes.webhookCallbackUrl),
          isNull(remotes.webhookInstalledGeneration),
        ),
      );
  }
  if (
    remote.webhookId &&
    !remote.webhookCredentialWitness &&
    remote.webhookCallbackUrl &&
    remote.webhookInstalledGeneration &&
    remote.forgeRepoId
  ) {
    const target = {
      hookId: remote.webhookId,
      installedGeneration: remote.webhookInstalledGeneration,
    };
    await tx.insert(cleanups).values({
      ...target,
      id: randomUUID(),
      accountId: ref.accountId,
      remoteId: ref.remoteId,
      remoteProjectId: ref.projectId,
      projectId: ref.projectId,
      repoUrl: remote.repoUrl,
      provider: remote.gitProvider,
      forgeRepoId: remote.forgeRepoId,
      callbackUrl: remote.webhookCallbackUrl,
      deletionRequestId: deletion?.requestId,
      outcome: "gave_up",
      completedAt: clock,
      orphanReportedAt: clock,
    });
    if (deletion)
      await abandon(
        tx,
        deletion,
        remote.id,
        remote.repoUrl,
        target.hookId,
        "Registrar not proven",
        now,
      );
    await clearInstalled(tx, ref, target);
  }
  const installed = remote.webhookCredentialWitness ? installedTarget(remote) : null;
  if (installed) {
    // Consume a receipt before recording custody can rearm an ordinary cleanup.
    const [proof] = deletion
      ? await tx
          .select()
          .from(cleanups)
          .where(
            and(
              cleanupOwner(ref),
              eq(cleanups.hookId, installed.hookId),
              eq(cleanups.outcome, "deleted"),
              isNotNull(cleanups.completedAt),
              isNull(cleanups.registrationId),
              eq(cleanups.provider, installed.target.provider),
              eq(cleanups.repoUrl, installed.target.repoUrl),
              eq(cleanups.forgeRepoId, installed.target.forgeRepoId),
              eq(cleanups.callbackUrl, installed.callback.url),
              sql`${cleanups.installedGeneration} = ${installed.installedGeneration}::uuid`,
              sql`${cleanups.credentialWitness}->>'integrationId' = ${installed.credentialWitness.integrationId}`,
              sql`${cleanups.credentialWitness}->>'kind' = ${installed.credentialWitness.kind}`,
            ),
          )
          .for("update")
      : [];
    if (proof) await clearInstalled(tx, ref, proof);
    else await recordRemoteHookCleanupTarget(tx, installed, deletion?.requestId);
  }
  const rows = await tx
    .select()
    .from(registrations)
    .where(and(attemptOwner(ref), ne(registrations.state, "retired")))
    .orderBy(asc(registrations.id))
    .for("update");
  for (const row of rows) {
    if (row.providerDispatchLeaseUntil && row.providerDispatchLeaseUntil > now) continue;
    if (row.purpose === "update") {
      await retireAttempt(tx, ref, row);
      continue;
    }
    if (row.webhookId) {
      // Prefer the installed-generation witness when both journals know the same hook.
      if (row.webhookId !== installed?.hookId)
        await recordRemoteHookCleanupTarget(tx, targetForAttempt(remote, row), deletion?.requestId);
      await retireAttempt(tx, ref, row);
      continue;
    }
    if (row.state === "unknown" || row.providerDispatchStartedAt) {
      if (row.provider === "gitlab")
        await recordRemoteHookCleanupTarget(tx, targetForAttempt(remote, row), deletion?.requestId);
      else if (deletion)
        await abandon(
          tx,
          deletion,
          remote.id,
          row.repoUrl,
          "registration:" + row.id,
          "Unconfirmed hook creation",
          now,
        );
      else {
        // A missing ID is evidence of a possible orphan, never a DELETE target.
        await tx.insert(cleanups).values({
          ...gaveUp,
          id: randomUUID(),
          accountId: ref.accountId,
          projectId: ref.projectId,
          remoteProjectId: ref.projectId,
          remoteId: ref.remoteId,
          provider: row.provider,
          repoUrl: row.repoUrl,
          forgeRepoId: row.forgeRepoId,
          callbackUrl: row.callbackUrl,
          hookId: "registration:" + row.id,
          registrationId: row.id,
        });
      }
    }
    await retireAttempt(tx, ref, row);
  }
  if (deletion) {
    // Transfer parent custody only. A live child keeps its claim and dispatch fence.
    await tx
      .update(cleanups)
      .set({
        deletionRequestId: deletion.requestId,
        updatedAt: clock,
      })
      .where(
        and(
          cleanupOwner(ref),
          isNull(cleanups.completedAt),
          or(
            isNull(cleanups.deletionRequestId),
            deletion.requestId === ref.accountId
              ? eq(cleanups.deletionRequestId, ref.projectId)
              : undefined,
          ),
        ),
      );
  }
  // An expired lease ends ownership, not uncertainty. Only explicit teardown
  // may relinquish a hook whose deletion cannot be proved.
  const pending = await tx
    .select()
    .from(cleanups)
    .where(
      and(
        cleanupOwner(ref),
        isNull(cleanups.completedAt),
        deletion
          ? eq(cleanups.deletionRequestId, deletion.requestId)
          : isNull(cleanups.deletionRequestId),
        expired(cleanups.claimUntil),
        expired(cleanups.providerDispatchLeaseUntil),
      ),
    )
    .for("update");
  for (const item of pending) {
    const kind = abandonmentKind(item);
    if (!kind) continue;
    if (deletion)
      await abandon(
        tx,
        deletion,
        remote.id,
        item.repoUrl,
        item.hookId,
        kind === "uncertain" ? "Unconfirmed hook deletion" : "Hook cleanup unavailable",
        now,
      );
    await tx
      .update(cleanups)
      .set({
        ...gaveUp,
        retryLastError: kind === "uncertain" ? DISPATCH_UNKNOWN : item.retryLastError,
      })
      .where(eq(cleanups.id, item.id));
    await clearInstalled(tx, ref, item);
  }
}

/** Called under the live deletion prefix, before any other owner can defer. */
export async function adoptDeletionHooks(
  tx: Tx,
  input: Omit<DeletionScope, "projectId"> & { projectId?: string },
) {
  const owners = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, input.accountId),
        input.projectId ? eq(projects.id, input.projectId) : undefined,
      ),
    )
    .orderBy(projects.id)
    .for("no key update", { noWait: true });
  const ids = owners.map((p) => p.id);
  const rows = await tx
    .select()
    .from(remotes)
    .where(and(eq(remotes.accountId, input.accountId), inArray(remotes.projectId, ids)))
    .orderBy(remotes.id)
    .for("no key update", { noWait: true });
  const now = await dueWorkTime(tx);
  for (const projectId of ids) {
    const owner = { accountId: input.accountId, projectId };
    const scope = { ...input, projectId };
    const [account] = await tx.select().from(accounts).where(eq(accounts.id, input.accountId));
    const [project] = await tx.select().from(projects).where(eq(projects.id, projectId));
    if (
      !(await lockDeletionRequest(tx, scope, {
        accountDeleting: !!account?.deletionStartedAt,
        projectDeleting: !!project?.canvasDeletionStartedAt,
      }))
    )
      continue;
    if (!(await settleLegacy(tx, { ...owner, remoteId: legacyOriginId(owner) }, now, scope)))
      continue;
    for (const row of rows)
      if (row.projectId === projectId) await transferHooks(tx, row, now, scope);
  }
  return ids;
}

export async function wakeDeletion(tx: Tx, id: string) {
  await tx
    .update(requests)
    .set({ dueAt: clock, retryNotBefore: null })
    .where(and(eq(requests.id, id), isNull(requests.blockedReason)));
}

function earlier(next: Date | null, candidate: Date | null) {
  return candidate && (!next || candidate < next) ? candidate : next;
}

async function readDrain(
  tx: Tx,
  remote: Remote,
  now: Date,
  deleting = false,
): Promise<RemoteHookRetirementStatus> {
  const ref = refOf(remote);
  const until = await reconcileLease(tx, ref);
  if (until) return { kind: "pending", notBefore: until };
  const attempts = await tx
    .select()
    .from(registrations)
    .where(
      and(
        attemptOwner(ref),
        or(
          ne(registrations.state, "retired"),
          sql`${registrations.providerDispatchLeaseUntil} > clock_timestamp()`,
        ),
      ),
    );
  const rows = await tx
    .select()
    .from(cleanups)
    .where(
      and(
        cleanupOwner(ref),
        or(
          isNull(cleanups.completedAt),
          sql`${cleanups.claimUntil} > clock_timestamp()`,
          sql`${cleanups.providerDispatchLeaseUntil} > clock_timestamp()`,
        ),
      ),
    );
  if (deleting && (rows.length || attempts.length)) {
    const retry = [...attempts, ...rows].map((row) => {
      const lease = Math.max(
        row.providerDispatchLeaseUntil?.getTime() ?? 0,
        "claimUntil" in row ? (row.claimUntil?.getTime() ?? 0) : 0,
      );
      return Math.max(lease, "retryNotBefore" in row ? (row.retryNotBefore?.getTime() ?? 0) : 0);
    });
    const next = Math.min(...retry);
    return { kind: "pending", notBefore: next > now.getTime() ? new Date(next) : null };
  }
  const [current] = await tx
    .select({ hook: remotes.webhookId })
    .from(remotes)
    .where(remoteOwner(ref));
  const legacy = await legacyScope(tx, ref, remote);
  const outstanding = legacy.work.length > 0 || legacy.attempts.length > 0;
  if (!current?.hook && !attempts.length && !rows.length && !outstanding)
    return { kind: "settled" };
  let notBefore: Date | null = null;
  for (const deadline of [
    ...rows.flatMap((r) => [r.claimUntil, r.providerDispatchLeaseUntil]),
    ...attempts.map((r) => r.providerDispatchLeaseUntil),
    ...legacy.work.flatMap((r) => [r.claimUntil, r.providerDispatchLeaseUntil]),
    ...legacy.attempts.map((r) => r.providerDispatchLeaseUntil ?? localReservationUntil(r)),
  ])
    if (deadline && deadline > now && (!notBefore || deadline > notBefore)) notBefore = deadline;
  // Predict only the local work explicit Remove can finish now. A different
  // installed generation needs its own cleanup, even with the same hook ID.
  const installed =
    remote.webhookCredentialWitness && current?.hook ? installedTarget(remote) : null;
  if (
    !deleting &&
    (outstanding || rows.length) &&
    !notBefore &&
    !attempts.length &&
    !legacy.work.some((r) => r.deletionRequestId) &&
    rows.every((r) => !r.deletionRequestId && !r.completedAt && abandonmentKind(r)) &&
    (!installed || rows.some((r) => matchesCleanupTarget(r, installed)))
  )
    return { kind: "pending", notBefore: null, canFinish: true };
  if (notBefore) return { kind: "pending", notBefore };
  for (const row of rows) {
    if (row.retryNotBefore && row.retryNotBefore > now)
      notBefore = earlier(notBefore, row.retryNotBefore);
  }
  return { kind: "pending", notBefore };
}

/** Resume hook transfer on a retiring remote; attached status cannot start retirement. */
async function retirementStatus(
  tx: Tx,
  ref: RemoteRef,
  { resume = true }: { resume?: boolean } = {},
): Promise<RemoteHookRetirementStatus> {
  const account = await lockAccountDeletionAuthority(tx, ref.accountId);
  const owner = await lockRemote(tx, ref);
  if (!owner) throw new Error("Remote not found");
  const now = await dueWorkTime(tx);
  if (
    resume &&
    owner.remote.state === "retiring" &&
    !owner.projectDeleting &&
    account.deletionStartedAt === null
  )
    await transferHooks(tx, owner.remote, now);
  return readDrain(tx, owner.remote, now);
}

export const remoteHookCleanup: RemoteHookCleanupApi = {
  recordTarget: recordRemoteHookCleanupTarget,
  retirementStatus,
};

/** Cancel only an untouched/definitively denied cleanup, atomically with the caller's restoration. */
export async function cancelRestoredRemoteHookCleanup(
  tx: Tx,
  input: RemoteHookCleanupTarget,
): Promise<boolean> {
  const ref = input.target;
  const account = await lockAccountDeletionAuthority(tx, ref.accountId);
  const owner = await lockRemote(tx, ref, { project: "share" });
  if (
    !owner ||
    owner.projectDeleting ||
    account.deletionStartedAt ||
    owner.remote.state !== "attached"
  )
    return false;
  const rows = await tx
    .update(cleanups)
    .set({
      outcome: "cancelled",
      completedAt: clock,
      dueAt: null,
      claimToken: null,
      claimUntil: null,
      updatedAt: clock,
    })
    .where(
      and(
        cleanupOwner(ref),
        eq(cleanups.hookId, input.hookId),
        eq(cleanups.forgeRepoId, ref.forgeRepoId),
        eq(cleanups.repoUrl, ref.repoUrl),
        eq(cleanups.callbackUrl, input.callback.url),
        sql`${cleanups.installedGeneration} IS NOT DISTINCT FROM ${input.installedGeneration}::uuid`,
        sql`${cleanups.credentialWitness}->>'integrationId' = ${input.credentialWitness.integrationId}`,
        sql`${cleanups.credentialWitness}->>'kind' = ${input.credentialWitness.kind}`,
        isNull(cleanups.registrationId),
        isNull(cleanups.deletionRequestId),
        isNull(cleanups.completedAt),
        isNull(cleanups.outcome),
        expired(cleanups.claimUntil),
        expired(cleanups.providerDispatchLeaseUntil),
        or(
          and(
            isNull(cleanups.providerDispatchStartedAt),
            isNull(cleanups.providerDispatchLeaseUntil),
          ),
          eq(cleanups.retryLastError, "hook_admin_denied"),
        ),
      ),
    )
    .returning();
  return rows.length > 0;
}

function refFromRow(row: RemoteHookCleanupRow): RemoteRef {
  if (!row.projectId || !row.remoteId) throw new Error("Remote cleanup has no live owner");
  return { accountId: row.accountId, projectId: row.projectId, remoteId: row.remoteId };
}

function cleanupWorkOwner(row: RemoteHookCleanupRow) {
  return { workKind: "remote_hook_cleanups", workId: row.id, projectId: row.projectId };
}

function frozenTarget(remote: Remote, row: RemoteHookCleanupRow): RemoteHookCleanupTarget {
  const ref = refFromRow(row);
  if (
    !row.callbackUrl ||
    hookEndpoint(remote).repoUrl !== row.repoUrl ||
    remote.forgeRepoId !== row.forgeRepoId ||
    remote.gitProvider !== row.provider ||
    remote.id !== row.remoteId ||
    row.remoteProjectId !== row.projectId
  )
    throw new Error("Cleanup identity changed");
  return {
    target: targetOf(remote),
    hookId: row.hookId,
    callback: callbackFor(ref, row.callbackUrl),
    credentialWitness: remoteHookCredentialWitnessSchema.parse(row.credentialWitness),
    installedGeneration: row.installedGeneration,
    ...(row.registrationId ? { registrationId: row.registrationId } : {}),
  };
}

// A resolved marker must be persisted as a separate exact known-ID target before deleting.
type CleanupOutcome = HookWorkOutcome & {
  recoveredHookId?: string;
  deleteUnsent?: boolean;
  reservedWitness?: RemoteHookCleanupRow["credentialWitness"];
};

function refusedDelete(error: Error | undefined, row: RemoteHookCleanupRow) {
  if (!(error instanceof GitProviderError) || error.wireProvider !== row.provider) return false;
  const { httpStatus, providerClass } = error.wireDetail ?? {};
  return (
    (httpStatus === 401 && providerClass === "unauthorized") ||
    (httpStatus === 403 && providerClass === "forbidden") ||
    ((httpStatus === 403 || httpStatus === 429) && providerClass === "rate_limited")
  );
}

function answeredFailure(error: Error | undefined, row: RemoteHookCleanupRow) {
  return (
    error instanceof GitProviderError &&
    error.wireProvider === row.provider &&
    error.wireDetail?.httpStatus !== undefined
  );
}

function accessError(error: Error) {
  return (
    error instanceof GitProviderError &&
    (error.statusCode === 401 ||
      error.statusCode === 403 ||
      error.errorClass === "credential_key_retired")
  );
}

export function definitiveGitlabHookDenial(error: Error) {
  // A bound callback GET can return a genuine refusal even though no mutation
  // was sent. A locally synthesized 403 or an ambiguous result is not proof.
  return (
    error instanceof GitProviderError &&
    error.statusCode === 403 &&
    error.errorClass === "forbidden" &&
    error.wireProvider === "gitlab" &&
    error.wireDetail?.httpStatus === 403 &&
    error.wireDetail.providerClass === "forbidden"
  );
}

function failureOf(error: Error, row: RemoteHookCleanupRow) {
  if (
    error instanceof GitProviderError &&
    (error.errorClass === "rate_limited" || error.wireDetail?.providerClass === "rate_limited")
  )
    return { reason: "hook_rate_limited", manual: null } as const;
  if (error instanceof GitProviderError && error.message === HOOK_CALLBACK_MISMATCH)
    return { reason: "hook_callback_changed", manual: "callback_changed" } as const;
  if (
    !row.registrationId &&
    row.credentialWitness?.kind === "gitlab_bot" &&
    error instanceof GitProviderError &&
    error.statusCode === 403 &&
    (row.installedGeneration !== null || definitiveGitlabHookDenial(error))
  )
    return { reason: "hook_admin_denied", manual: "credential_unavailable" } as const;
  if (
    accessError(error) ||
    error.name === "CoverageChangedError" ||
    error.name === "RemoteHookCredentialUnavailableError"
  )
    return { reason: "hook_credential_unavailable", manual: "credential_unavailable" } as const;
  return { reason: "hook_cleanup_unconfirmed", manual: null } as const;
}

/** What the answer of the forge proves about an exact DELETE or the lookup of its hook. */
function evidenceOf(row: RemoteHookCleanupRow, outcome: CleanupOutcome) {
  const error = "retryable" in outcome ? outcome.error : undefined;
  const refused = refusedDelete(error, row);
  const read = row.registrationId !== null || outcome.deleteUnsent === true;
  return {
    // Any failed answer to a read counts. A sent DELETE needs a clear refusal.
    answered: refused || (read && answeredFailure(error, row)),
    safeToRetry: !row.registrationId && (outcome.deleteUnsent === true || refused),
    confirmed: !row.registrationId && !("retryable" in outcome) && !outcome.next,
  };
}

function sameChild(
  current: RemoteHookCleanupRow,
  row: RemoteHookCleanupRow,
  outcome: CleanupOutcome,
) {
  return (
    current.remoteProjectId === row.remoteProjectId &&
    current.provider === row.provider &&
    current.hookId === row.hookId &&
    current.callbackUrl === row.callbackUrl &&
    current.repoUrl === row.repoUrl &&
    current.forgeRepoId === row.forgeRepoId &&
    current.installedGeneration === row.installedGeneration &&
    isDeepStrictEqual(current.credentialWitness, outcome.reservedWitness ?? row.credentialWitness)
  );
}

const contentionDue = (now: Date) => new Date(now.getTime() + WAIT_RUNTIME_MS);

/** Put a live ordinary claim back without its parents. False leaves the row to the completion. */
async function deferCleanup(db: AppDb, row: RemoteHookCleanupRow, now: Date) {
  const deferred = await db
    .update(cleanups)
    .set({ claimToken: null, claimUntil: null, dueAt: contentionDue(now), updatedAt: clock })
    .where(
      and(
        eq(cleanups.id, row.id),
        eq(cleanups.claimToken, row.claimToken ?? ""),
        sql`${cleanups.claimUntil} > clock_timestamp()`,
        sql`${cleanups.retryLastError} IS DISTINCT FROM ${DISPATCH_UNKNOWN}`,
        isNull(cleanups.completedAt),
        isNull(cleanups.deletionRequestId),
        sql`EXISTS (SELECT FROM ${projects} JOIN ${accounts} ON ${accounts.id} = ${projects.accountId}
          WHERE ${projects.id} = ${cleanups.projectId}
            AND ${projects.canvasDeletionStartedAt} IS NULL AND ${accounts.deletionStartedAt} IS NULL)`,
      ),
    )
    .returning({ id: cleanups.id });
  return deferred.length > 0;
}

/**
 * The parents are busy, but the answer of the forge must survive the claim. Keep it on the
 * exact row alone and make the row due, so that a later pass finishes the bookkeeping.
 */
async function keepEvidence(
  db: AppDb,
  row: RemoteHookCleanupRow,
  outcome: CleanupOutcome,
  now: Date,
) {
  const { confirmed, answered, safeToRetry } = evidenceOf(row, outcome);
  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ row: cleanups, live: sql<boolean>`${cleanups.claimUntil} > clock_timestamp()` })
      .from(cleanups)
      .where(
        and(
          eq(cleanups.id, row.id),
          eq(cleanups.claimToken, row.claimToken ?? ""),
          isNull(cleanups.completedAt),
        ),
      )
      .for("update");
    if (!locked || !sameChild(locked.row, row, outcome)) return;
    const current = locked.row;
    // After expiry or a takeover only evidence about the exact DELETE still counts.
    const owned = locked.live && current.deletionRequestId === null;
    if (!owned && !confirmed && !safeToRetry) return;
    const released = { claimToken: null, claimUntil: null, updatedAt: clock };
    const save = (set: Partial<typeof cleanups.$inferInsert>) =>
      tx
        .update(cleanups)
        .set({ ...set, ...released })
        .where(eq(cleanups.id, row.id));
    if (
      !current.registrationId &&
      current.providerDispatchStartedAt &&
      !confirmed &&
      !safeToRetry
    ) {
      await save({ dueAt: null, retryLastError: DISPATCH_UNKNOWN });
      return;
    }
    const charge =
      owned && answered
        ? retryAfterFailure(
            { attempts: current.retryAttempts, firstFailedAt: current.retryFirstFailedAt },
            await dueWorkTime(tx, now),
          )
        : null;
    // Giving up needs the parents, so the next pass decides it.
    if (charge && !charge.gaveUpAt && "retryable" in outcome) {
      await save({
        dueAt: charge.notBefore,
        retryAttempts: charge.attempts,
        retryFirstFailedAt: charge.firstFailedAt,
        retryNotBefore: charge.notBefore,
        retryLastError: outcome.retryable,
      });
      return;
    }
    await save({
      dueAt: contentionDue(now),
      ...(confirmed ? { outcome: "deleted" as const } : {}),
      ...(current.retryLastError === DISPATCH_UNKNOWN ? { retryLastError: null } : {}),
    });
  });
}

export function createRemoteHookCleanup(deps: {
  dispatch: RemoteHookDispatchApi;
  admission: RemoteHookCleanupAdmission;
  failure?: { settle: typeof settleRemoteHookFailure };
}) {
  const failure = deps.failure ?? { settle: settleRemoteHookFailure };

  async function run(
    db: AppDb,
    row: RemoteHookCleanupRow,
    now: Date,
    expired = false,
    deletionClaim?: string,
  ): Promise<CleanupOutcome> {
    if (!row.claimToken) throw new Error("Cleanup claim required");
    // The forge confirmed this deletion before its bookkeeping could finish.
    if (row.outcome === "deleted") return { next: null };
    const exhausted =
      row.retryFirstFailedAt &&
      now.getTime() >= row.retryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS;
    if (expired && !exhausted) return { retryable: "lease_expired" };
    const ref = refFromRow(row);
    const [remote] = await db.select().from(remotes).where(remoteOwner(ref));
    if (!remote) return { retryable: "hook_owner_missing" };
    const input = frozenTarget(remote, row);
    const shared = {
      expectedRepositoryId: input.target.forgeRepoId,
      webhookUrl: input.callback.url,
    };
    const operation: RemoteHookOperation = input.registrationId
      ? { type: "findWebhookRegistration", registrationId: input.registrationId, ...shared }
      : { type: "deleteWebhook", webhookId: input.hookId, ...shared };
    const fence = {
      kind: "cleanup" as const,
      target: input.target,
      callback: input.callback,
      cleanupId: row.id,
      claimToken: row.claimToken,
      deletionRequestId: row.deletionRequestId,
      deletionClaim,
      credentialWitness: input.credentialWitness,
    };
    // Let dispatch reverify the original registrar before gating its actual generation.
    // A gate for the frozen generation would let stale failure state obstruct renewal.
    let reservedWitness: CleanupOutcome["reservedWitness"];
    try {
      if (exhausted) {
        // A local lease deadline alone is not evidence that the registrar was refused.
        const admission = await gateRemoteHookFailure(db, {
          target: input.target,
          credential: input.credentialWitness,
          operation: operation.type,
          owner: cleanupWorkOwner(row),
          now,
        });
        if (admission.blocked) throw new ExternalCauseBlockedError(admission);
        return {
          retryable:
            row.retryLastError === RUNTIME_UNAVAILABLE
              ? RUNTIME_UNAVAILABLE
              : "hook_cleanup_exhausted",
        };
      }
      if (operation.type === "findWebhookRegistration") {
        const result = await deps.dispatch.send(db, { fence, operation });
        // The editable registration marker can disappear without the hook disappearing.
        return result.id
          ? { next: null, recoveredHookId: result.id }
          : { retryable: MARKER_UNCONFIRMED };
      }
      const result = await deps.dispatch.send(db, {
        fence,
        operation,
        onReserved: (witness) => {
          reservedWitness = witness;
        },
      });
      // A 404 or callback mismatch is not proof of deletion, even for hard deletion.
      return result?.notFound
        ? { retryable: "hook_cleanup_unconfirmed", reservedWitness }
        : { next: null, reservedWitness };
    } catch (caught) {
      const error = asError(caught);
      const external = externalFailureFromError(error);
      // Keep transport evidence independent of live-owner failure classification.
      const deleteUnsent = operation.type === "deleteWebhook" && hookMutationUnsent(error);
      const wait = {
        next: new Date(now.getTime() + WAIT_RUNTIME_MS),
        preserveRetry: true,
        deleteUnsent,
        reservedWitness,
      };
      if (
        (deletionClaim &&
          error instanceof GitProviderError &&
          error.mutationUnsent &&
          error.errorClass === "deadline") ||
        error.name === "ExternalAdmissionSupersededError"
      )
        return wait;
      // An exhausted pass never reaches the forge.
      if (
        !row.deletionRequestId &&
        (hookMutationUnsent(error) || exhausted) &&
        isHookContention(error)
      )
        return { ...wait, contention: true };
      if (isRuntimeAbsentError(error) || external?.failure.disposition === "wait") {
        if (row.deletionRequestId) {
          const result = await db.execute<{ waitable: boolean }>(
            sql`SELECT ${repositoryRuntimeWaitableSql(
              sql`${ref.accountId}`,
              undefined,
              REPOSITORY_BOUND_HOOKS_CAPABILITY,
            )} AS waitable`,
          );
          // Without a compatible runtime to wake, bound the wait by a local retry episode.
          if (!result.rows[0]?.waitable)
            return { retryable: RUNTIME_UNAVAILABLE, deleteUnsent, reservedWitness };
        }
        return wait;
      }
      return {
        retryable: failureOf(error, row).reason,
        error,
        deleteUnsent,
        reservedWitness,
        ...(external ? { external } : {}),
      };
    }
  }

  async function complete(
    db: AppDb,
    row: RemoteHookCleanupRow,
    outcome: CleanupOutcome,
    now: Date,
    deletionClaim?: string,
  ) {
    if (!row.claimToken) return;
    if (outcome.contention && (await deferCleanup(db, row, now))) return;
    try {
      await settle(db, row, outcome, now, deletionClaim);
    } catch (error) {
      if (row.deletionRequestId || !(error instanceof Error) || !isHookContention(error))
        throw error;
      await keepEvidence(db, row, outcome, now);
    }
  }

  async function settle(
    db: AppDb,
    row: RemoteHookCleanupRow,
    outcome: CleanupOutcome,
    now: Date,
    deletionClaim?: string,
  ) {
    const token = row.claimToken ?? "";
    const ref = refFromRow(row);
    const { confirmed, safeToRetry } = evidenceOf(row, outcome);
    await db.transaction(async (tx) => {
      if (!row.deletionRequestId) await limitLockWaits(tx);
      const account = await lockAccountDeletionAuthority(tx, ref.accountId);
      const owner = await lockRemote(
        tx,
        ref,
        row.deletionRequestId
          ? {}
          : {
              project: "share",
              // Only a confirmed deletion or a recovered hook ID writes the remote.
              remote: confirmed || outcome.recoveredHookId ? undefined : "share",
            },
      );
      if (!owner) return;
      const deletion = row.deletionRequestId
        ? { ...ref, requestId: row.deletionRequestId, deletionClaim }
        : null;
      // Each child token owns one operation. After expiry or takeover the
      // sender can still report evidence for that child, never settle the parent.
      const deleting = owner.projectDeleting || account.deletionStartedAt !== null;
      let evidenceOnly = false;
      if (deletion) {
        evidenceOnly = !(await lockDeletionRequest(tx, deletion, {
          projectDeleting: owner.projectDeleting,
          accountDeleting: account.deletionStartedAt !== null,
        }));
        if (evidenceOnly && (!deletionClaim || (!safeToRetry && !confirmed))) return;
      } else if (deleting) {
        if (!safeToRetry && !confirmed) return;
        evidenceOnly = true;
      }
      const [locked] = await tx
        .select({ row: cleanups, live: sql<boolean>`${cleanups.claimUntil} > clock_timestamp()` })
        .from(cleanups)
        .where(
          and(
            cleanupOwner(ref),
            eq(cleanups.id, row.id),
            eq(cleanups.claimToken, token),
            isNull(cleanups.completedAt),
            // Only exact child evidence may cross an ownership change.
            or(
              sql`${cleanups.deletionRequestId} IS NOT DISTINCT FROM ${row.deletionRequestId}::text`,
              evidenceOnly && owner.projectDeleting && !deletion
                ? eq(cleanups.deletionRequestId, ref.projectId)
                : undefined,
              evidenceOnly && account.deletionStartedAt
                ? eq(cleanups.deletionRequestId, ref.accountId)
                : undefined,
            ),
          ),
        )
        .for("update");
      if (!locked) return;
      const current = locked.row;
      const live = and(eq(cleanups.id, row.id), eq(cleanups.claimToken, token));
      if (!locked.live && !safeToRetry && !confirmed) return;
      if (evidenceOnly || !locked.live) {
        if (
          (!safeToRetry && !current.providerDispatchStartedAt && current.outcome !== "deleted") ||
          current.registrationId ||
          !sameChild(current, row, outcome)
        )
          return;
        // An expired ordinary confirmation still runs normal child success,
        // including reconciliation after candidate compensation.
        if (deletion || deleting || safeToRetry) {
          const retryAt = new Date(now.getTime() + WAIT_RUNTIME_MS);
          await tx
            .update(cleanups)
            .set({
              retryLastError: null,
              ...(safeToRetry
                ? { dueAt: retryAt, retryNotBefore: retryAt }
                : { outcome: "deleted" as const, completedAt: clock, dueAt: null }),
              claimToken: null,
              claimUntil: null,
              updatedAt: clock,
            })
            .where(live);
          if (deleting)
            await wakeDeletion(tx, account.deletionStartedAt ? ref.accountId : ref.projectId);
          return;
        }
      }
      const at = await dueWorkTime(tx, now);
      const input = frozenTarget(owner.remote, current);
      const key = remoteHookFailureKey(
        input.target,
        input.credentialWitness,
        current.registrationId ? "findWebhookRegistration" : "deleteWebhook",
      );
      if (
        !current.registrationId &&
        current.providerDispatchStartedAt &&
        !confirmed &&
        !safeToRetry
      ) {
        await tx
          .update(cleanups)
          .set({
            claimToken: null,
            claimUntil: null,
            dueAt: null,
            retryLastError: DISPATCH_UNKNOWN,
            updatedAt: clock,
          })
          .where(live);
        return;
      }
      if (!("retryable" in outcome)) {
        if (outcome.next) {
          await tx
            .update(cleanups)
            .set({
              claimToken: null,
              claimUntil: null,
              dueAt: outcome.next,

              ...(deletion ? { retryNotBefore: outcome.next } : {}),
              updatedAt: clock,
            })
            .where(live);
          return;
        }
        if (current.registrationId) {
          if (!outcome.recoveredHookId)
            throw new Error("Marker recovery requires a confirmed hook ID");
          if (outcome.recoveredHookId !== owner.remote.webhookId) {
            await recordRemoteHookCleanupTarget(
              tx,
              {
                target: input.target,
                callback: input.callback,
                credentialWitness: input.credentialWitness,
                hookId: outcome.recoveredHookId,
                installedGeneration: null,
              },
              deletion?.requestId,
            );
          }
        } else {
          const cleared = await clearInstalled(tx, ref, current);
          if (
            !deletion &&
            !deleting &&
            owner.remote.state === "attached" &&
            (!current.installedGeneration || cleared) &&
            (current.provider !== "github" || !(await remoteHasAppDelivery(tx, ref)))
          ) {
            await armRemoteHookReconcile(tx, ref);
          }
        }
        const success = outcome.externalSuccess;
        if (success && externalCauseKeyIdentity(success.key) === externalCauseKeyIdentity(key))
          await clearExternalFailureCause(tx, success, at);
        await tx
          .update(cleanups)
          .set({
            completedAt: at,
            outcome: current.registrationId ? "cancelled" : "deleted",
            dueAt: null,
            claimToken: null,
            claimUntil: null,
            retryNotBefore: null,
            retryLastError: null,
            updatedAt: clock,
          })
          .where(live);
        return;
      }
      const reported = outcome.external;
      const report =
        reported &&
        externalCauseKeyIdentity(reported.admission.key) === externalCauseKeyIdentity(key)
          ? reported
          : null;
      const state = { attempts: current.retryAttempts, firstFailedAt: current.retryFirstFailedAt };
      const decision = report
        ? await failure.settle(tx, report, cleanupWorkOwner(current), state, at)
        : retryAfterFailure(state, at);
      const refusal =
        current.registrationId && outcome.retryable === MARKER_UNCONFIRMED
          ? "registration_unconfirmed"
          : outcome.error
            ? failureOf(outcome.error, current).manual
            : null;
      // Preserve unfinished ownership without demanding a runtime. Exact credential
      // changes or an explicit cause reset can rearm this row; manual refusals cannot.
      const externallyParked =
        !refusal &&
        !deletion &&
        !!decision.gaveUpAt &&
        !!report &&
        (report.admission.blocked ||
          report.failure.disposition === "access" ||
          report.failure.disposition === "transient");
      const manual =
        refusal ??
        (!externallyParked && (decision.gaveUpAt || outcome.retryable === "hook_cleanup_exhausted")
          ? "cleanup_unconfirmed"
          : null);
      const stopped = externallyParked || !!manual;
      if (manual && deletion && !deletionClaim && !current.providerDispatchStartedAt) {
        await abandon(
          tx,
          deletion,
          ref.remoteId,
          current.repoUrl,
          current.hookId,
          outcome.retryable === MARKER_UNCONFIRMED
            ? "Hook registration is unconfirmed: no exact marker found"
            : outcome.retryable,
          at,
        );
        await clearInstalled(tx, ref, current);
      }
      await tx
        .update(cleanups)
        .set({
          claimToken: null,
          claimUntil: null,

          retryAttempts: decision.attempts,
          retryFirstFailedAt: decision.firstFailedAt,
          retryLastError: externallyParked ? "external_cause_blocked" : outcome.retryable,
          retryNotBefore: stopped ? null : decision.notBefore,
          retryGaveUpAt: stopped ? at : null,
          dueAt: stopped ? null : decision.notBefore,
          ...(manual && deletion && !deletionClaim && !current.providerDispatchStartedAt
            ? { completedAt: at, outcome: "gave_up", orphanReportedAt: at }
            : {}),
          updatedAt: clock,
        })
        .where(live);
    });
  }

  async function beginRetirement(tx: Tx, ref: RemoteRef): Promise<RemoteHookRetirementStatus> {
    const authority = await lockAccountDeletionAuthority(tx, ref.accountId);
    assertAccountNotDeleting(authority);
    const owner = await lockRemote(tx, ref);
    if (!owner || owner.projectDeleting)
      throw new Error("Remote belongs to a missing or deleting project");
    const { remote } = owner;
    if (remote.state === "retired") return readDrain(tx, remote, await dueWorkTime(tx));
    if (remote.state !== "attached" && remote.state !== "retiring")
      throw new Error("Remote cannot be retired");
    if (await deps.admission.hasPending(tx, ref)) return { kind: "pending", notBefore: null };
    if (remote.state === "attached")
      await retireProjectRemote(tx, { ...ref, id: ref.remoteId }, "retiring");
    const now = await dueWorkTime(tx);
    await tx
      .update(projectHookReconciles)
      .set({ dueAt: null, updatedAt: clock })
      .where(
        and(
          eq(projectHookReconciles.remoteId, ref.remoteId),
          eq(projectHookReconciles.projectId, ref.projectId),
        ),
      );
    await transferHooks(tx, remote, now);
    return readDrain(tx, remote, now);
  }

  async function claimDeletion(db: AppDb, input: DeletionScope, ref: RemoteRef) {
    return db.transaction(async (tx) => {
      const account = await lockAccountDeletionAuthority(tx, input.accountId);
      const owner = await lockRemote(tx, ref);
      if (
        !owner ||
        !(await lockDeletionRequest(tx, input, {
          projectDeleting: owner.projectDeleting,
          accountDeleting: account.deletionStartedAt !== null,
        }))
      )
        return null;
      const now = await dueWorkTime(tx);
      const [candidate] = await tx
        .select()
        .from(cleanups)
        .where(
          and(
            cleanupOwner(ref),
            eq(cleanups.deletionRequestId, input.requestId),
            isNull(cleanups.retryGaveUpAt),
            sql`(${cleanups.registrationId} is not null or not ${uncertainDelete})`,
            isNull(cleanups.completedAt),
            expired(cleanups.claimUntil),
            expired(cleanups.providerDispatchLeaseUntil),
            or(isNull(cleanups.retryNotBefore), lte(cleanups.retryNotBefore, now)),
          ),
        )
        .orderBy(sql`${cleanups.registrationId} is not null`, asc(cleanups.id))
        .limit(1)
        .for("update");
      if (!candidate) return null;
      const [claimed] = await tx
        .update(cleanups)
        .set({
          providerDispatchStartedAt: null,
          claimToken: randomUUID(),
          claimUntil: new Date(now.getTime() + CLEANUP_LEASE_MS),
          updatedAt: clock,
        })
        .where(eq(cleanups.id, candidate.id))
        .returning();
      return claimed ? { row: claimed, now } : null;
    });
  }

  async function teardownForDeletion(db: AppDb, input: DeletionScope) {
    const refs = await db.transaction(async (tx) => {
      const account = await lockRemoteCoverage(tx, input.accountId, { deletionOwned: true });
      const [project] = await tx
        .select({ deletionStarted: projects.canvasDeletionStartedAt })
        .from(projects)
        .where(and(eq(projects.id, input.projectId), eq(projects.accountId, input.accountId)))
        .for("no key update");
      if (!project) return [];
      const rows = await tx
        .select()
        .from(remotes)
        .where(and(eq(remotes.accountId, input.accountId), eq(remotes.projectId, input.projectId)))
        .orderBy(asc(remotes.id))
        .for("no key update");
      if (
        !(await lockDeletionRequest(tx, input, {
          projectDeleting: project.deletionStarted !== null,
          accountDeleting: account.deletionStartedAt !== null,
        }))
      ) {
        if (input.deletionClaim) return null;
        throw new Error("Remote hook deletion requires an exact live request");
      }
      const now = await dueWorkTime(tx);
      if (!(await settleLegacy(tx, { ...input, remoteId: legacyOriginId(input) }, now, input)))
        return null;
      for (const remote of rows) {
        const ref = refOf(remote);
        await deps.admission.cancelForDeletion(tx, {
          ...ref,
          requestId: input.requestId,
          deletionClaim: input.deletionClaim,
        });
        await transferHooks(tx, remote, now, input);
      }
      return rows.map(refOf);
    });
    let settled = true;
    if (!refs) return { settled: false, notBefore: null };
    let readyAgain = false;
    let notBefore: Date | null = null;
    // At most one operation per remote per pass; other hooks remain durable.
    for (const ref of refs) {
      const claim = await claimDeletion(db, input, ref);
      if (claim) {
        const { row, now } = claim;
        const outcome = await run(db, row, now, false, input.deletionClaim);
        await complete(db, row, outcome, now, input.deletionClaim);
      }
      const status = await db.transaction(async (tx): Promise<RemoteHookRetirementStatus> => {
        await lockAccountDeletionAuthority(tx, ref.accountId);
        const owner = await lockRemote(tx, ref);
        if (!owner) return { kind: "settled" };
        if (await deps.admission.hasPending(tx, ref)) return { kind: "pending", notBefore: null };
        return readDrain(tx, owner.remote, await dueWorkTime(tx), !!input.deletionClaim);
      });
      if (status.kind !== "settled") settled = false;
      if (status.kind === "pending" && !status.notBefore) readyAgain = true;
      if (status.kind === "pending") notBefore = earlier(notBefore, status.notBefore);
    }
    return { settled, notBefore: readyAgain ? null : notBefore };
  }

  async function settledForDeletion(tx: Tx, projectIds: readonly string[]) {
    if (!(await remoteHooksSettledForDeletion(tx, projectIds))) return false;
    if (projectIds.length === 0) return true;
    const rows = await tx
      .select()
      .from(remotes)
      .where(inArray(remotes.projectId, [...projectIds]))
      .orderBy(asc(remotes.id))
      .for("no key update");
    for (const remote of rows) if (await deps.admission.hasPending(tx, refOf(remote))) return false;
    return true;
  }

  return {
    ...remoteHookCleanup,
    retirementStatus,
    beginRetirement,
    worker: { run, complete },
    teardownForDeletion,
    settledForDeletion,
  };
}

/** Final remote custody recheck under the deletion graph's project locks. */
export async function remoteHooksSettledForDeletion(
  tx: Tx,
  projectIds: readonly string[],
): Promise<boolean> {
  const ids = [...projectIds];
  if (!ids.length) return true;
  const [liveJob] = await tx
    .select({ projectId: projectHookReconciles.projectId })
    .from(projectHookReconciles)
    .where(
      and(
        inArray(projectHookReconciles.projectId, ids),
        sql`${projectHookReconciles.claimUntil}>clock_timestamp()`,
      ),
    )
    .limit(1);
  if (liveJob) return false;
  const [installed] = await tx
    .select({ id: remotes.id })
    .from(remotes)
    .where(and(inArray(remotes.projectId, ids), isNotNull(remotes.webhookId)))
    .limit(1);
  if (installed) return false;
  const [attempt] = await tx
    .select({ id: registrations.id })
    .from(registrations)
    .where(
      and(
        inArray(registrations.projectId, ids),
        isNotNull(registrations.remoteId),
        or(
          ne(registrations.state, "retired"),
          sql`${registrations.providerDispatchLeaseUntil} > clock_timestamp()`,
        ),
      ),
    )
    .limit(1);
  if (attempt) return false;
  const [cleanup] = await tx
    .select({ id: cleanups.id })
    .from(cleanups)
    .where(
      and(
        inArray(cleanups.projectId, ids),
        isNotNull(cleanups.remoteId),
        or(
          isNull(cleanups.completedAt),
          sql`${cleanups.claimUntil} > clock_timestamp()`,
          sql`${cleanups.providerDispatchLeaseUntil} > clock_timestamp()`,
        ),
      ),
    )
    .limit(1);
  return cleanup === undefined;
}

/** Only settled history expires. Unresolved evidence remains an owner. */
export async function expireRemoteHookCleanup(
  tx: Tx,
  id: string,
  before: Date | SQL,
): Promise<boolean> {
  const rows = await tx
    .delete(cleanups)
    .where(
      and(
        eq(cleanups.id, id),
        isNotNull(cleanups.remoteId),
        freeOfInstalledPointer,
        lte(cleanups.completedAt, before),
        inArray(cleanups.outcome, ["deleted", "cancelled"]),
        expired(cleanups.claimUntil),
        expired(cleanups.providerDispatchLeaseUntil),
        isNull(cleanups.deletionRequestId),
      ),
    )
    .returning();
  return rows.length > 0;
}

export const unconfirmedGithubCreate = sql`(${registrations.provider}='github' and ${registrations.webhookId} is null and
     (${registrations.state}='unknown' or ${registrations.providerDispatchStartedAt} is not null))`;

const expiredAttempt = and(
  eq(registrations.purpose, "register"),
  ne(registrations.state, "retired"),
  ne(registrations.state, "failed"),
  sql`not ${unconfirmedGithubCreate}`,
  sql`coalesce(${registrations.providerDispatchLeaseUntil},${registrations.createdAt}+interval '180 seconds') <= clock_timestamp()`,
);

/**
 * The forge refused to enable a new hook while other work held the repository, so its attempt kept
 * the refusal. With the owners locked, record it for the bot. The result ties the cleanup to the
 * attempt as proof that the hook stayed disabled.
 */
export async function applyRefusedActivation(tx: Tx, remote: Remote, attempt: Registration) {
  const witness = attempt.credentialWitness;
  if (
    !attempt.failedAt ||
    attempt.state !== "ready" ||
    remote.state !== "attached" ||
    remote.webhookId !== attempt.expectedWebhookId ||
    remote.webhookInstalledGeneration !== attempt.expectedInstalledGeneration ||
    !witness ||
    (witness.restore && remote.webhookCutoverIntegrationId !== witness.restore.marker)
  )
    return null;
  const { integrationId, lifecycleRevision } = witness;
  await tx
    .update(remotes)
    .set({ webhookBotDenied: { integrationId, lifecycleRevision } })
    .where(remoteOwner(refOf(remote)));
  return { disabledCandidateAttemptId: attempt.id };
}

/** Owner and coverage are locked. Recovery only transfers custody, never creates a hook. */
export async function recoverHookAttempt(tx: Tx, remote: Remote, attemptId?: string) {
  const ref = refOf(remote);
  const [attempt] = await tx
    .select()
    .from(registrations)
    .where(
      and(
        attemptOwner(ref),
        expiredAttempt,
        attemptId ? eq(registrations.id, attemptId) : undefined,
      ),
    )
    .orderBy(registrations.createdAt)
    .limit(1)
    .for("update");
  if (!attempt) return false;
  const uncertain = attempt.state === "unknown" || !!attempt.providerDispatchStartedAt;
  if (!attempt.webhookId && !uncertain && !attempt.providerDispatchLeaseUntil) {
    await retireAttempt(tx, ref, attempt);
    if (remote.state === "attached") {
      // A new generation survives completion of the pass retiring the reservation.
      await armRemoteHookReconcile(tx, ref);
    }
    return "unsent" as const;
  }
  const frozen = targetForAttempt(remote, attempt);
  const selection = await frozenRemoteHookSelection(
    tx,
    frozen.target,
    frozen.credentialWitness,
    remote.projectId,
    false,
  );
  const witness = selection && remoteHookWitness(selection.anchor);
  if (!isDeepStrictEqual(witness, frozen.credentialWitness)) return false;
  const refused = await applyRefusedActivation(tx, remote, attempt);
  await recordRemoteHookCleanupTarget(tx, { ...frozen, ...refused });
  await retireAttempt(tx, ref, attempt);
  // Another credential can register once the bot's hook cannot be deleted.
  if (refused) await armRemoteHookReconcile(tx, ref);
  return true;
}

/** A browser action may have no reconcile row. Scan durable journal demand directly. */
export function remoteHookJournalEndQuery(db: AppDb) {
  return db
    .select({ stamp: sql<string>`${registrations.createdAt}::text`, id: registrations.id })
    .from(registrations)
    .where(
      and(
        isNotNull(registrations.remoteId),
        sql`${registrations.createdAt} <= statement_timestamp()`,
        expiredAttempt,
      ),
    )
    .orderBy(sql`${registrations.createdAt} desc,${registrations.id} desc`)
    .limit(1);
}

export async function recoverHookJournals(db: AppDb, limit: number, signal?: AbortSignal) {
  if (limit <= 0) return false;
  const stamp = sql<string>`${registrations.createdAt}::text`;
  // A blocked registrar is not runnable. Keep paging past other ineligible
  // witnesses; full coverage and slot binding are rechecked under owner locks.
  const w = registrations.credentialWitness;
  const eligible = sql`((${registrations.webhookId} is null and ${registrations.providerDispatchStartedAt} is null
    and ${registrations.providerDispatchLeaseUntil} is null and ${registrations.state}<>'unknown')
    or exists(select from account_integrations i
      join secrets s on s.account_id=i.account_id and s.scope='account' and s.scope_id=i.id
      join account_keys k on k.id=s.kid and k.account_id=i.account_id
      where i.id=${w}->>'integrationId' and i.account_id=${remotes.accountId} and i.provider::text=${w}->>'kind'
        and i.lifecycle_revision::text=${w}->>'lifecycleRevision' and i.access_revision::text=${w}->>'accessRevision'
        and i.disabled_at is null and i.health_error is null and i.teardown_pending_at is null
        and (i.access_mode='all_projects' or exists(select from account_integration_projects g
          where g.account_id=i.account_id and g.account_integration_id=i.id and g.project_id=${remotes.projectId}))
        and k.status in ('active','retiring') and k.retire_requested_at is null
        and s.bind_purpose='git-token' and s.bind_label=''
        and s.id=${w}#>>'{slot,secretId}' and s.kid=${w}#>>'{slot,kid}'
        and to_char(s.updated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')=${w}#>>'{slot,updatedAt}'))`;
  const position = sql`(${registrations.createdAt},${registrations.id})`;
  const [last] = await remoteHookJournalEndQuery(db);
  if (!last) return false;
  let cursor: typeof last | undefined;
  const pageSize = Math.max(limit, 32);
  let remaining = limit;
  while (remaining > 0) {
    signal?.throwIfAborted();
    const rows = await db
      .select({
        stamp,
        accountId: remotes.accountId,
        projectId: remotes.projectId,
        remoteId: remotes.id,
        attemptId: registrations.id,
      })
      .from(registrations)
      .innerJoin(
        remotes,
        and(eq(registrations.remoteId, remotes.id), eq(registrations.projectId, remotes.projectId)),
      )
      .innerJoin(projects, eq(projects.id, remotes.projectId))
      .innerJoin(accounts, eq(accounts.id, remotes.accountId))
      .where(
        and(
          expiredAttempt,
          eligible,
          sql`${position}<=(${last.stamp}::timestamptz,${last.id})`,
          cursor ? sql`${position}>(${cursor.stamp}::timestamptz,${cursor.id})` : undefined,
          isNull(accounts.deletionStartedAt),
          isNull(projects.canvasDeletionStartedAt),
          inArray(remotes.state, ["attached", "retiring"]),
        ),
      )
      .orderBy(registrations.createdAt, registrations.id)
      .limit(pageSize);
    for (const ref of rows) {
      signal?.throwIfAborted();
      const changed = await db
        .transaction(async (tx) => {
          await limitLockWaits(tx);
          await lockProjectCoverage(tx, ref.accountId, [ref.projectId]);
          const owner = await lockRemote(tx, ref, { project: "share" });
          if (
            !owner ||
            owner.projectDeleting ||
            !["attached", "retiring"].includes(owner.remote.state)
          )
            return false;
          return recoverHookAttempt(tx, owner.remote, ref.attemptId);
        })
        .catch((error: Error) => {
          // The next sweep finds the attempt of a busy repository again.
          if (isHookContention(error)) return false;
          throw error;
        });
      if (changed) {
        await publishProjectChanged(db, ref.projectId);
        if (--remaining <= 0) break;
      }
    }
    const next = rows.at(-1);
    if (!next || rows.length < pageSize) break;
    cursor = { stamp: next.stamp, id: next.attemptId };
  }
  return remaining < limit;
}
