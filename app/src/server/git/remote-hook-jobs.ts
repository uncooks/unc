import { and, asc, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { describeDbError } from "@/server/db/error";
import {
  accounts,
  integrationChangeEvents,
  hardDeletionRequests,
  projectGitRemotes as remotes,
  projectHookCleanups as cleanups,
  projects,
  remoteHookReconciles as reconciles,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { DueWorkJob, DueWorkOutcome, DueWorkPassJob } from "@/server/scheduler/due-work";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { RETRY_GIVE_UP_MS, retryAfterFailure } from "@/server/retry-policy";
import {
  ExternalCauseBlockedError,
  clearExternalFailureCause,
  externalFailureFromError,
} from "@/server/external-failure";
import { REPOSITORY_BOUND_HOOKS_CAPABILITY } from "@/server/runtime/protocol";
import {
  runTasklessExpiry,
  TASKLESS_EXPIRY_CUTOFF,
  type TasklessExpiryEntry,
} from "@/server/scheduler/taskless-expiry";
import { repositoryRuntimeWaitableSql } from "@/server/runtime/repository-reach";
import { githubAppCandidatesSql, gitlabBotCandidatesSql } from "./connection-candidates";
import {
  recoverHookAttempt,
  cancelRestoredRemoteHookCleanup,
  expireRemoteHookCleanup,
  freeOfInstalledPointer,
  type RemoteHookCleanupWorker,
} from "./remote-hook-cleanup";
import { CoverageChangedError } from "./coverage-changed-error";
import { isRuntimeAbsentError, RuntimeRequiredError } from "./runtime-required";
import { lockRemoteCoverage, requireRemoteSelection, type RemoteRef } from "./remote-connection";
import type {
  RemoteHookCleanupApi,
  RemoteHookCleanupTarget,
  RemoteHookCredentialWitness,
  RemoteHookRegistrationApi,
  RemoteHookTarget,
} from "./remote-hook-contracts";
import {
  gateRemoteHookFailure,
  remoteHookFailureBlocked,
  remoteHookFailureKey,
  remoteHookFailureScope,
  settleRemoteHookFailure,
} from "./remote-hook-failure";

type Remote = typeof remotes.$inferSelect;
type Reconcile = typeof reconciles.$inferSelect;
type Cleanup = typeof cleanups.$inferSelect;

/** Reads only verified authority for the frozen registrar; no provider I/O or renewal writes. */
export type ResolveRemoteHookCleanupWitness = (
  db: AppDbOrTx,
  row: Cleanup,
) => Promise<RemoteHookCredentialWitness | null>;

interface RemoteHookCleanupReach {
  resolveCleanupWitness: ResolveRemoteHookCleanupWitness;
  deletionRequestId?: string;
}
const LEASE_MS = 180_000;
const WAIT_MS = 5_000;
const changeProviders = ["github_app", "gitlab_bot", "git_pat"] as const;
const jobs = [
  "remote-hook-change-consumer",
  "remote-hook-reconcile",
  "remote-hook-cleanup",
] as const;

const targetOf = (remote: Remote): RemoteHookTarget | null =>
  remote.forgeRepoId
    ? {
        accountId: remote.accountId,
        projectId: remote.projectId,
        remoteId: remote.id,
        origin: remote.origin,
        repoUrl: remote.repoUrl,
        provider: remote.gitProvider,
        forgeRepoId: remote.forgeRepoId,
      }
    : null;

const ownerOf = (target: RemoteRef) => ({
  workKind: "remote_hook_reconciles",
  workId: target.remoteId,
  projectId: target.projectId,
});

const cleanupOwner = (row: Cleanup) => ({
  workKind: "remote_hook_cleanups",
  workId: row.id,
  projectId: row.projectId,
});

function refPredicate(ref: RemoteRef) {
  return and(
    eq(remotes.id, ref.remoteId),
    eq(remotes.projectId, ref.projectId),
    eq(remotes.accountId, ref.accountId),
    eq(remotes.state, "attached"),
  );
}

async function liveRemote(tx: Tx, ref: RemoteRef, lock: "share" | "no key update" = "share") {
  // Retirement/default writers take the project before the remote.
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, ref.projectId),
        eq(projects.accountId, ref.accountId),
        isNull(projects.canvasDeletionStartedAt),
        isNull(projects.gitUpgrade),
      ),
    )
    .for(lock);
  if (!project) return null;
  const [remote] = await tx.select().from(remotes).where(refPredicate(ref)).for("no key update");
  return remote ?? null;
}

async function armRows(tx: Tx, owners: readonly Pick<Remote, "id" | "projectId">[]) {
  if (!owners.length) return;
  await tx
    .insert(reconciles)
    .values(
      owners.map((remote) => ({
        remoteId: remote.id,
        projectId: remote.projectId,
        demandGeneration: 1,
        dueAt: dbNow(),
      })),
    )
    .onConflictDoUpdate({
      target: reconciles.remoteId,
      set: {
        demandGeneration: sql`${reconciles.demandGeneration} + 1`,
        dueAt: dbNow(),
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryNotBefore: null,
        retryLastError: null,
        retryGaveUpAt: null,
        updatedAt: dbNow(),
      },
    });
  wakeDueWorkJobs([jobs[1]]);
}

/** @public Attach/settings entry point; compose with the owner write in the same transaction. */
export async function armRemoteHookReconcile(tx: Tx, ref: RemoteRef): Promise<boolean> {
  const row = await liveRemote(tx, ref);
  if (!row) return false;
  await armRows(tx, [row]);
  return true;
}

/** @public Initial activation seed; subsequent eligibility events arm exact affected rows. */
export function seedRemoteHookReconciles(tx: Tx, accountId: string): Promise<number> {
  return armAccountRemoteHooks(tx, accountId);
}

async function armAccountRemoteHooks(tx: Tx, accountId: string, affected?: SQL) {
  const owners = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, accountId),
        isNull(projects.canvasDeletionStartedAt),
        isNull(projects.gitUpgrade),
      ),
    )
    .orderBy(asc(projects.id))
    .for("share");
  if (!owners.length) return 0;
  const rows = await tx
    .select({ id: remotes.id, projectId: remotes.projectId })
    .from(remotes)
    .where(
      and(
        eq(remotes.accountId, accountId),
        inArray(
          remotes.projectId,
          owners.map(({ id }) => id),
        ),
        eq(remotes.state, "attached"),
        affected,
      ),
    )
    .orderBy(asc(remotes.projectId), asc(remotes.id))
    .for("no key update");
  await armRows(tx, rows);
  return rows.length;
}

function affectedByChanges(ids: readonly string[]): SQL {
  const values = sql.join(
    [...new Set(ids)].map((id) => sql`${id}`),
    sql`, `,
  );
  const nativeTarget = {
    projectId: sql`project_git_remotes.project_id`,
    accountId: sql`project_git_remotes.account_id`,
    repoUrl: sql`project_git_remotes.repo_url`,
    provider: sql`project_git_remotes.git_provider`,
    forgeRepoId: sql`project_git_remotes.forge_repo_id`,
  };
  return sql`(
    project_git_remotes.webhook_integration_id IN (${values})
    OR project_git_remotes.webhook_cutover_integration_id IN (${values})
    OR project_git_remotes.webhook_bot_denied->>'integrationId' IN (${values})
    OR EXISTS (SELECT 1 FROM (${githubAppCandidatesSql(nativeTarget)}) AS native
      WHERE native.integration_id IN (${values}))
    OR EXISTS (SELECT 1 FROM (${gitlabBotCandidatesSql(nativeTarget, true)}) AS native
      WHERE native.integration_id IN (${values}))
    OR EXISTS (SELECT 1 FROM account_integrations pat
      WHERE pat.account_id = project_git_remotes.account_id AND pat.id IN (${values}) AND pat.provider = 'git_pat'
        AND pat.config->>'provider' = project_git_remotes.git_provider AND pat.config->>'origin' = project_git_remotes.origin
        AND pat.coverage @> jsonb_build_array(jsonb_build_object('forgeRepoId', project_git_remotes.forge_repo_id,
          'repoUrlKey', project_git_remotes.repo_url_key)))
    OR EXISTS (SELECT 1 FROM project_webhook_registrations owned
      WHERE owned.remote_id = project_git_remotes.id AND owned.state <> 'retired'
        AND owned.credential_witness->>'integrationId' IN (${values}))
    OR EXISTS (SELECT 1 FROM external_failure_causes failure
      WHERE failure.account_id = project_git_remotes.account_id AND failure.integration_id IN (${values})
        AND failure.scope_key = concat('["remote-hook-v1",', to_json(project_git_remotes.project_id)::text,
          ',', to_json(project_git_remotes.id)::text, ',', to_json(project_git_remotes.origin)::text,
          ',', to_json(project_git_remotes.forge_repo_id)::text, ']'))
    OR (project_git_remotes.webhook_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM remote_hook_reconciles work WHERE work.remote_id = project_git_remotes.id
        AND (work.claim_token IS NOT NULL OR work.due_at IS NOT NULL OR work.retry_last_error IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM project_webhook_registrations owned WHERE owned.remote_id = project_git_remotes.id
        AND owned.manual_block IS NOT NULL AND owned.manual_resolution IS NULL))
  )`;
}

/** @public Replacement cursor: install only when both scalar change consumers are stopped. */
export async function consumeRemoteHookChanges(
  db: AppDb,
  limit: number,
  options?: { resolveCleanupWitness: ResolveRemoteHookCleanupWitness },
): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: integrationChangeEvents.id,
        accountId: integrationChangeEvents.accountId,
        integrationId: integrationChangeEvents.integrationId,
      })
      .from(integrationChangeEvents)
      .where(
        and(
          inArray(integrationChangeEvents.provider, [...changeProviders]),
          isNull(integrationChangeEvents.consumedAt),
        ),
      )
      .orderBy(asc(integrationChangeEvents.id))
      .limit(limit)
      .for("update", { skipLocked: true });
    if (rows.length === 0) return 0;
    for (const id of [...new Set(rows.map(({ accountId }) => accountId))].sort()) {
      // Compatible with PAT slot mutation and Cutover's account → project lock order.
      const [account] = await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(and(eq(accounts.id, id), isNull(accounts.deletionStartedAt)))
        .for("share");
      if (account) {
        const integrationIds = rows
          .filter((event) => event.accountId === id)
          .map((event) => event.integrationId);
        await armAccountRemoteHooks(tx, id, affectedByChanges(integrationIds));
        if (options)
          await rearmRotatedCleanup(tx, id, integrationIds, options.resolveCleanupWitness);
      }
    }
    await tx
      .update(integrationChangeEvents)
      .set({ consumedAt: dbNow() })
      .where(
        inArray(
          integrationChangeEvents.id,
          rows.map(({ id }) => id),
        ),
      );
    return rows.length;
  });
}

/** @public Installed only by the post-cutover scheduler. */
export function createRemoteHookChangeConsumerJob(options: {
  resolveCleanupWitness: ResolveRemoteHookCleanupWitness;
}): DueWorkPassJob {
  return {
    name: jobs[0],
    pollMs: 1_000,
    concurrency: 1,
    planCases: () => [],
    async claim(db, { limit }) {
      const [pending] = await db
        .select({ id: integrationChangeEvents.id })
        .from(integrationChangeEvents)
        .where(
          and(
            inArray(integrationChangeEvents.provider, [...changeProviders]),
            isNull(integrationChangeEvents.consumedAt),
          ),
        )
        .limit(1);
      return { worked: !!pending && (await consumeRemoteHookChanges(db, limit, options)) > 0 };
    },
  };
}

interface ClaimItem<Row> {
  row: Row;
  now: Date;
  expired: boolean;
}

function dueAt(
  due: typeof reconciles.dueAt | typeof cleanups.dueAt,
  retry: typeof reconciles.retryNotBefore | typeof cleanups.retryNotBefore,
  at: Date,
) {
  return sql`${due} IS NOT NULL AND greatest(${due}, coalesce(${retry}, ${due})) <= ${at}::timestamptz`;
}

async function claimReconciles(db: AppDb, limit: number, now?: Date) {
  return db.transaction(async (tx) => {
    const at = await dueWorkTime(tx, now);
    const rows = await tx
      .select({
        id: reconciles.remoteId,
        // Producer demand on a leased row belongs to its newer generation.
        expired: sql<boolean>`(${reconciles.claimUntil} <= ${at}::timestamptz AND ${reconciles.dueAt} IS NULL) IS TRUE`,
      })
      .from(reconciles)
      .innerJoin(remotes, eq(remotes.id, reconciles.remoteId))
      .innerJoin(projects, eq(projects.id, remotes.projectId))
      .innerJoin(accounts, eq(accounts.id, remotes.accountId))
      .where(
        and(
          eq(remotes.state, "attached"),
          isNull(projects.canvasDeletionStartedAt),
          isNull(projects.gitUpgrade),
          isNull(accounts.deletionStartedAt),
          isNull(reconciles.retryGaveUpAt),
          or(
            and(
              isNull(reconciles.claimToken),
              dueAt(reconciles.dueAt, reconciles.retryNotBefore, at),
            ),
            sql`${reconciles.claimUntil} <= ${at}::timestamptz`,
          ),
        ),
      )
      .orderBy(asc(reconciles.dueAt), asc(reconciles.remoteId))
      .limit(limit)
      .for("update", { of: reconciles, skipLocked: true });
    if (!rows.length) return [];
    const claimed = await tx
      .update(reconciles)
      .set({
        dueAt: null,
        claimToken: sql`gen_random_uuid()::text`,
        claimUntil: new Date(at.getTime() + LEASE_MS),
        updatedAt: at,
      })
      .where(
        inArray(
          reconciles.remoteId,
          rows.map(({ id }) => id),
        ),
      )
      .returning();
    return claimed.map((row) => ({
      row,
      now: at,
      expired: rows.some(({ id, expired }) => id === row.remoteId && expired),
    }));
  });
}

async function claimCleanup(db: AppDb, limit: number, now?: Date) {
  return db.transaction(async (tx) => {
    const at = await dueWorkTime(tx, now);
    const rows = await tx
      .select({
        id: cleanups.id,
        interrupted: sql<boolean>`${cleanups.registrationId} is null and ${cleanups.claimToken} is not null and ${cleanups.providerDispatchStartedAt} is not null`,
        expired: sql<boolean>`(${cleanups.claimUntil} <= ${at}::timestamptz) IS TRUE`,
      })
      .from(cleanups)
      .innerJoin(remotes, eq(remotes.id, cleanups.remoteId))
      .innerJoin(projects, eq(projects.id, cleanups.projectId))
      .innerJoin(accounts, eq(accounts.id, cleanups.accountId))
      .where(
        and(
          inArray(remotes.state, ["attached", "retiring"]),
          isNull(projects.canvasDeletionStartedAt),
          isNull(projects.gitUpgrade),
          isNull(accounts.deletionStartedAt),
          isNull(cleanups.deletionRequestId),
          isNull(cleanups.manualBlock),
          isNull(cleanups.completedAt),
          isNull(cleanups.retryGaveUpAt),
          sql`(${cleanups.providerDispatchLeaseUntil} IS NULL OR ${cleanups.providerDispatchLeaseUntil} <= clock_timestamp())`,
          or(
            and(isNull(cleanups.claimToken), dueAt(cleanups.dueAt, cleanups.retryNotBefore, at)),
            sql`${cleanups.claimUntil} <= ${at}::timestamptz`,
          ),
        ),
      )
      .orderBy(asc(cleanups.dueAt), asc(cleanups.id))
      .limit(limit)
      .for("update", { of: cleanups, skipLocked: true });
    if (!rows.length) return [];
    // Keep the reservation token so a delayed reply can still prove its outcome.
    for (const row of rows) {
      if (!row.interrupted) continue;
      await tx
        .update(cleanups)
        .set({
          dueAt: null,
          retryLastError: "deletion_dispatch_unknown",
          manualBlock: { code: "cleanup_unconfirmed", generation: crypto.randomUUID() },
          updatedAt: at,
        })
        .where(eq(cleanups.id, row.id));
    }
    const ready = rows.filter((row) => !row.interrupted);
    if (!ready.length) return [];
    const claimed = await tx
      .update(cleanups)
      .set({
        dueAt: null,
        providerDispatchStartedAt: null,
        claimToken: sql`gen_random_uuid()::text`,
        claimUntil: new Date(at.getTime() + LEASE_MS),
        updatedAt: at,
      })
      .where(
        inArray(
          cleanups.id,
          ready.map(({ id }) => id),
        ),
      )
      .returning();
    return claimed.map((row) => ({
      row,
      now: at,
      expired: rows.some(({ id, expired }) => id === row.id && expired),
    }));
  });
}

async function remoteSelection(
  db: AppDbOrTx,
  ref: RemoteRef,
  purpose: "automation" | "webhook_admin",
) {
  try {
    return await requireRemoteSelection(db, ref, purpose);
  } catch (error) {
    if (!(error instanceof CoverageChangedError)) throw error;
    return null;
  }
}

async function desiredHook(db: AppDbOrTx, remote: Remote, target: RemoteHookTarget) {
  if (target.provider === "github") {
    const automation = await remoteSelection(db, target, "automation");
    if (automation?.anchor.kind === "github_app")
      return { kind: "app" as const, integrationId: automation.anchor.integrationId };
  }
  const { anchor } = (await remoteSelection(db, target, "webhook_admin")) ?? {};
  if (!anchor?.slot || anchor.kind === "github_app") return { kind: "none" as const };
  const credential: RemoteHookCredentialWitness = {
    kind: anchor.kind === "pat" ? "git_pat" : "gitlab_bot",
    integrationId: anchor.integrationId,
    lifecycleRevision: anchor.lifecycleRevision,
    accessRevision: anchor.accessRevision,
    slot: anchor.slot,
  };
  if (
    remote.webhookId &&
    !remote.webhookReplacementPendingAt &&
    !remote.webhookCutoverIntegrationId &&
    remote.webhookIntegrationId === credential.integrationId &&
    remote.webhookRegistrarKind === credential.kind
  )
    return { kind: "none" as const };
  return { kind: "register" as const, credential, marker: remote.webhookCutoverIntegrationId };
}

interface Restore {
  claimToken: string;
  demandGeneration: number;
  marker: string | null;
}
export interface RemoteHookJobsRegistration extends RemoteHookRegistrationApi {
  register(
    db: AppDb,
    ref: RemoteRef,
    restore?: Restore,
  ): ReturnType<RemoteHookRegistrationApi["register"]>;
}

function liveClaim(row: Reconcile, now: Date) {
  return and(
    eq(reconciles.remoteId, row.remoteId),
    eq(reconciles.claimToken, row.claimToken ?? ""),
    gt(reconciles.claimUntil, now),
    sql`${reconciles.claimUntil} > clock_timestamp()`,
  );
}

function hookCleanupTarget(
  remote: Remote,
  target: RemoteHookTarget,
): RemoteHookCleanupTarget | null {
  const { webhookId, webhookCallbackUrl, webhookInstalledGeneration, webhookCredentialWitness } =
    remote;
  if (!webhookId || !webhookCallbackUrl || !webhookInstalledGeneration || !webhookCredentialWitness)
    return null;
  return {
    target,
    hookId: webhookId,
    credentialWitness: webhookCredentialWitness,
    installedGeneration: webhookInstalledGeneration,
    callback: {
      url: webhookCallbackUrl,
      route:
        new URL(webhookCallbackUrl).pathname ===
        `/api/webhooks/${encodeURIComponent(target.projectId)}`
          ? "legacy"
          : "remote",
    },
  };
}

/** Caller holds coverage and owner locks and has reselected delivery mode and hook admin. */
export async function retainPatHook(
  tx: Tx,
  remote: Remote,
  target: RemoteHookTarget,
  credential: RemoteHookCredentialWitness,
  claim?: Pick<Cleanup, "id" | "claimToken">,
): Promise<{ kind: "retained" | "not_applicable" } | { kind: "pending"; notBefore: Date | null }> {
  if (
    target.provider !== "github" ||
    !remote.webhookCutoverIntegrationId ||
    remote.webhookReplacementPendingAt ||
    !remote.webhookSecret ||
    credential.kind !== "git_pat" ||
    remote.webhookRegistrarKind !== credential.kind ||
    remote.webhookIntegrationId !== credential.integrationId
  )
    return { kind: "not_applicable" };
  const installed = hookCleanupTarget(remote, target);
  if (
    !installed ||
    installed.credentialWitness.kind !== credential.kind ||
    installed.credentialWitness.integrationId !== credential.integrationId
  )
    return { kind: "not_applicable" };
  // The cleanup helper also supports a conclusively denied bot delete. App
  // restoration needs the stronger proof that no delete was ever reserved.
  const [unsent] = await tx
    .select({
      id: cleanups.id,
      claimUntil: cleanups.claimUntil,
      claimLive: sql<boolean>`(${cleanups.claimUntil} > clock_timestamp()) IS TRUE`,
    })
    .from(cleanups)
    .where(
      and(
        eq(cleanups.accountId, target.accountId),
        eq(cleanups.projectId, target.projectId),
        eq(cleanups.remoteProjectId, target.projectId),
        eq(cleanups.remoteId, target.remoteId),
        eq(cleanups.provider, target.provider),
        eq(cleanups.hookId, installed.hookId),
        eq(cleanups.forgeRepoId, target.forgeRepoId),
        eq(cleanups.repoUrl, target.repoUrl),
        eq(cleanups.callbackUrl, installed.callback.url),
        sql`${cleanups.installedGeneration} = ${installed.installedGeneration}::uuid`,
        sql`${cleanups.credentialWitness}->>'integrationId' = ${credential.integrationId}`,
        sql`${cleanups.credentialWitness}->>'kind' = ${credential.kind}`,
        isNull(cleanups.registrationId),
        isNull(cleanups.providerDispatchStartedAt),
        isNull(cleanups.providerDispatchLeaseUntil),
        isNull(cleanups.completedAt),
        isNull(cleanups.deletionRequestId),
        claim
          ? and(
              eq(cleanups.id, claim.id),
              eq(cleanups.claimToken, claim.claimToken ?? ""),
              sql`${cleanups.claimUntil} > clock_timestamp()`,
            )
          : undefined,
      ),
    )
    .for("update");
  if (!unsent) return { kind: "not_applicable" };
  // Distinguish an untouched cleanup with a live lease from a possible send.
  // Registration must wait without arming replacement when it cannot cancel.
  if (!claim && unsent.claimLive) return { kind: "pending", notBefore: unsent.claimUntil };
  if (claim)
    await tx
      .update(cleanups)
      .set({ claimToken: null, claimUntil: null })
      .where(eq(cleanups.id, unsent.id));
  if (!(await cancelRestoredRemoteHookCleanup(tx, installed))) {
    // The claim release must never commit without the exact cancellation.
    if (claim) throw new CoverageChangedError();
    return { kind: "pending", notBefore: null };
  }
  await tx
    .update(remotes)
    .set({ webhookCutoverIntegrationId: null, webhookSetupFailure: null })
    .where(refPredicate(target));
  return { kind: "retained" };
}

async function prepareReconcile(
  db: AppDb,
  item: ClaimItem<Reconcile>,
  cleanup: RemoteHookCleanupApi,
) {
  const { row, now } = item;
  const [snapshot] = await db
    .select({ accountId: remotes.accountId })
    .from(remotes)
    .where(
      and(
        eq(remotes.id, row.remoteId),
        eq(remotes.projectId, row.projectId),
        eq(remotes.state, "attached"),
      ),
    );
  if (!snapshot) return null;
  return db.transaction(async (tx) => {
    await lockRemoteCoverage(tx, snapshot.accountId);
    const remote = await liveRemote(
      tx,
      { ...snapshot, projectId: row.projectId, remoteId: row.remoteId },
      "no key update",
    );
    const target = remote && targetOf(remote);
    if (!remote || !target) return null;
    const [current] = await tx
      .select({ id: reconciles.remoteId })
      .from(reconciles)
      .where(and(liveClaim(row, now), eq(reconciles.demandGeneration, row.demandGeneration)))
      .for("update");
    if (!current) return null;
    if (await recoverHookAttempt(tx, remote)) return null;
    const desired = await desiredHook(tx, remote, target);
    if (desired.kind === "register")
      return (await retainPatHook(tx, remote, target, desired.credential)).kind === "retained"
        ? null
        : { target, ...desired };
    if (desired.kind === "none") return null;
    if (remote.webhookId) {
      const [owned] = await tx
        .select({ id: cleanups.id })
        .from(cleanups)
        .where(and(eq(cleanups.remoteId, remote.id), eq(cleanups.hookId, remote.webhookId)));
      if (!remote.webhookCutoverIntegrationId || !owned) {
        const installed = hookCleanupTarget(remote, target);
        if (!installed) return { kind: "missing_hook_evidence" as const };
        await cleanup.recordTarget(tx, installed);
        wakeDueWorkJobs([jobs[2]]);
      }
    }
    if (remote.webhookCutoverIntegrationId !== desired.integrationId || remote.webhookSetupFailure)
      await tx
        .update(remotes)
        .set({ webhookCutoverIntegrationId: desired.integrationId, webhookSetupFailure: null })
        .where(eq(remotes.id, remote.id));
    return null;
  });
}

function wait(now: Date, notBefore: Date | null = null): DueWorkOutcome {
  return {
    next: new Date(Math.max(now.getTime() + WAIT_MS, notBefore?.getTime() ?? 0)),
    preserveRetry: true,
  };
}

function isPending(error: Error): error is Error & { notBefore: Date | null } {
  return (
    error.name === "RemoteHookRegistrationPendingError" &&
    "notBefore" in error &&
    (error.notBefore === null || error.notBefore instanceof Date)
  );
}

// This local deadline bounds an account with no compatible runtime. It
// belongs neither to a provider failure nor to an eventual wakeable wait.
const NO_COMPATIBLE_RUNTIME = "no_compatible_hook_runtime";

function runtimeOnly(row: Reconcile) {
  return row.retryLastError === NO_COMPATIBLE_RUNTIME && row.retryAttempts === 0;
}

async function canWakeRuntime(db: AppDb, { row, now }: ClaimItem<Reconcile>) {
  const [remote] = await db
    .select({ id: remotes.id })
    .from(remotes)
    .where(
      and(
        eq(remotes.id, row.remoteId),
        eq(remotes.projectId, row.projectId),
        repositoryRuntimeWaitableSql(
          sql`${remotes.accountId}`,
          now,
          REPOSITORY_BOUND_HOOKS_CAPABILITY,
        ),
      ),
    );
  return !!remote;
}

async function failureOutcome(
  db: AppDb,
  item: ClaimItem<Reconcile>,
  error: Error,
): Promise<DueWorkOutcome> {
  const { row, now } = item;
  if (isPending(error)) return wait(now, error.notBefore);
  if (isRuntimeAbsentError(error)) {
    const external = externalFailureFromError(error);
    if (!external) return wait(now);
    if (
      error instanceof RuntimeRequiredError &&
      error.mutationUnsent &&
      external.failure.disposition === "wait" &&
      !external.admission.firstFailedAt
    ) {
      if (await canWakeRuntime(db, item)) return wait(now);
      if (row.retryAttempts === 0 && (!row.retryFirstFailedAt || runtimeOnly(row)))
        return { retryable: NO_COMPATIBLE_RUNTIME, external };
    }
    return { retryable: "runtime_unavailable", external };
  }
  if (error instanceof CoverageChangedError || error.name === "ExternalAdmissionSupersededError")
    return wait(now);
  const external = externalFailureFromError(error);
  return {
    retryable: external?.failure.errorClass ?? "remote_hook_reconcile_failed",
    ...(external ? { external } : {}),
  };
}

async function runReconcile(
  db: AppDb,
  item: ClaimItem<Reconcile>,
  registration: RemoteHookJobsRegistration,
  cleanup: RemoteHookCleanupApi,
): Promise<DueWorkOutcome> {
  const { row, now, expired } = item;
  if (expired) return { retryable: "lease_expired" };
  if (
    row.retryFirstFailedAt &&
    row.retryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS <= now.getTime()
  ) {
    if (runtimeOnly(row) && (await canWakeRuntime(db, item))) return { next: now };
    return { retryable: "retry_exhausted_24h" };
  }
  try {
    const prepared = await prepareReconcile(db, item, cleanup);
    if (!prepared) return { next: null };
    if (prepared.kind === "missing_hook_evidence")
      return { retryable: "remote_hook_ownership_unproven" };
    const owner = ownerOf(prepared.target);
    const admission = await gateRemoteHookFailure(db, {
      target: prepared.target,
      credential: prepared.credential,
      operation: "registerWebhook",
      owner,
      now,
    });
    if (admission.blocked) throw new ExternalCauseBlockedError(admission);
    if (admission.pendingUnblock) return wait(now);
    // Exact operation gates for activation, recovery and cleanup also run in dispatch.
    const result = await registration.register(db, prepared.target, {
      claimToken: row.claimToken ?? "",
      demandGeneration: row.demandGeneration,
      marker: prepared.marker,
    });
    return result === "no_public_origin"
      ? { retryable: "public_origin_unavailable" }
      : { next: null };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return failureOutcome(db, item, error);
  }
}

async function completeReconcile(
  db: AppDb,
  { row, now }: ClaimItem<Reconcile>,
  outcome: DueWorkOutcome,
) {
  await db.transaction(async (tx) => {
    const [snapshot] = await tx
      .select({ accountId: remotes.accountId })
      .from(remotes)
      .where(and(eq(remotes.id, row.remoteId), eq(remotes.projectId, row.projectId)));
    if (!snapshot) return;
    const [account] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.id, snapshot.accountId), isNull(accounts.deletionStartedAt)))
      .for("share");
    const remote = account
      ? await liveRemote(tx, { ...snapshot, projectId: row.projectId, remoteId: row.remoteId })
      : null;
    const target = remote && targetOf(remote);
    const [current] = await tx.select().from(reconciles).where(liveClaim(row, now)).for("update");
    if (!current) return;
    if (!target || current.demandGeneration !== row.demandGeneration) {
      await tx
        .update(reconciles)
        .set({ claimToken: null, claimUntil: null, updatedAt: dbNow() })
        .where(eq(reconciles.remoteId, row.remoteId));
      return;
    }
    const at = await dueWorkTime(tx);
    const failed = "retryable" in outcome;
    const leaveRuntimeWait =
      runtimeOnly(current) &&
      (!failed ||
        (outcome.retryable !== NO_COMPATIBLE_RUNTIME &&
          outcome.retryable !== "retry_exhausted_24h"));
    const state = {
      attempts: current.retryAttempts,
      firstFailedAt: leaveRuntimeWait ? null : current.retryFirstFailedAt,
    };
    const external = failed ? outcome.external : undefined;
    const next = failed
      ? external &&
        external.admission.key.accountId === target.accountId &&
        external.admission.key.system === target.provider &&
        external.admission.key.scopeKey === remoteHookFailureScope(target)
        ? await settleRemoteHookFailure(
            tx,
            external,
            {
              workKind: "remote_hook_reconciles",
              workId: row.remoteId,
              projectId: row.projectId,
            },
            state,
            at,
          )
        : retryAfterFailure(state, at)
      : null;
    const successes = [
      ...(!failed && outcome.externalSuccess ? [outcome.externalSuccess] : []),
      ...(outcome.externalSuccesses ?? []),
    ];
    for (const success of successes)
      if (
        success.observedFailure &&
        success.key.accountId === target.accountId &&
        success.key.system === target.provider &&
        success.key.scopeKey === remoteHookFailureScope(target)
      )
        await clearExternalFailureCause(tx, success, at);
    const due = failed ? (next?.notBefore ?? null) : outcome.next;
    const preserve = !failed && outcome.preserveRetry && !leaveRuntimeWait;
    await tx
      .update(reconciles)
      .set({
        claimToken: null,
        claimUntil: null,
        dueAt: due,
        ...(preserve
          ? {}
          : {
              retryAttempts: next?.attempts ?? 0,
              retryFirstFailedAt: next?.firstFailedAt ?? null,
              retryNotBefore: next?.notBefore ?? null,
              retryGaveUpAt: next?.gaveUpAt ?? null,
              retryLastError: failed
                ? external?.admission.blocked ||
                  (external &&
                    ["access", "transient"].includes(external.failure.disposition) &&
                    next?.gaveUpAt)
                  ? "external_cause_blocked"
                  : outcome.retryable
                : null,
            }),
        updatedAt: at,
      })
      .where(eq(reconciles.remoteId, row.remoteId));
  });
}

/** @public Installed only by the post-cutover scheduler. */
export function createRemoteHookReconcileJob(
  db: AppDb,
  dependencies: { registration: RemoteHookJobsRegistration; cleanup: RemoteHookCleanupApi },
): DueWorkJob<ClaimItem<Reconcile>> {
  return {
    name: jobs[1],
    pollMs: 1_000,
    concurrency: 2,
    planCases: () => [],
    claim: (connection, { limit, now }) => claimReconciles(connection, limit, now),
    run: (item) => runReconcile(db, item, dependencies.registration, dependencies.cleanup),
    complete: (item, outcome) => completeReconcile(db, item, outcome),
  };
}

function cleanupTarget(row: Cleanup): RemoteHookTarget | null {
  return row.remoteId && row.remoteProjectId && row.forgeRepoId
    ? {
        accountId: row.accountId,
        projectId: row.remoteProjectId,
        remoteId: row.remoteId,
        origin: new URL(row.repoUrl).origin,
        repoUrl: row.repoUrl,
        provider: row.provider,
        forgeRepoId: row.forgeRepoId,
      }
    : null;
}

async function retainBeforeCleanup(db: AppDb, row: Cleanup) {
  if (
    row.provider !== "github" ||
    row.credentialWitness?.kind !== "git_pat" ||
    !row.installedGeneration ||
    row.providerDispatchStartedAt ||
    row.providerDispatchLeaseUntil ||
    row.registrationId ||
    row.deletionRequestId
  )
    return false;
  const target = cleanupTarget(row);
  if (!target) return false;
  return db.transaction(async (tx) => {
    await lockRemoteCoverage(tx, row.accountId);
    const remote = await liveRemote(tx, target, "no key update");
    if (
      !remote?.webhookCutoverIntegrationId ||
      remote.gitProvider !== target.provider ||
      remote.repoUrl !== target.repoUrl ||
      remote.origin !== target.origin ||
      remote.forgeRepoId !== target.forgeRepoId
    )
      return false;
    const desired = await desiredHook(tx, remote, target);
    return (
      desired.kind === "register" &&
      (await retainPatHook(tx, remote, target, desired.credential, row)).kind === "retained"
    );
  });
}

/** @public Installed only by the post-cutover scheduler. */
export function createRemoteHookCleanupJob(
  db: AppDb,
  worker: RemoteHookCleanupWorker,
  options: { resolveCleanupWitness: ResolveRemoteHookCleanupWitness },
): DueWorkJob<ClaimItem<Cleanup>> {
  return {
    name: jobs[2],
    pollMs: 1_000,
    concurrency: 2,
    planCases: () => [],
    claim: (connection, { limit, now }) => claimCleanup(connection, limit, now),
    async run({ row, now, expired }) {
      try {
        if (await retainBeforeCleanup(db, row)) return { next: null };
      } catch (error) {
        if (
          error instanceof CoverageChangedError ||
          error instanceof AccountDeletionStartedError ||
          describeDbError(error)?.code === "55P03"
        )
          return wait(now);
        throw error;
      }
      return worker.run(db, row, now, expired);
    },
    async complete({ row, now }, outcome) {
      await worker.complete(db, row, outcome, now);
      // A token can rotate after dispatch but before the old failure parks its row.
      // Recheck the exact registrar after settlement even if its change is already consumed.
      const registrarId = row.credentialWitness?.integrationId;
      if ("retryable" in outcome && registrarId)
        await db.transaction((tx) =>
          rearmRotatedCleanup(
            tx,
            row.accountId,
            [registrarId],
            options.resolveCleanupWitness,
            row.id,
          ),
        );
    },
  };
}

/** @public Post-cutover runtime-reach adapter; DB-only App transitions never demand a runtime. */
export async function remoteHookRuntimeDemand(
  db: AppDbOrTx,
  ref: RemoteRef,
  now: Date,
  options: RemoteHookCleanupReach,
): Promise<boolean> {
  const { deletionRequestId, resolveCleanupWitness } = options;
  const [remote] = await db
    .select()
    .from(remotes)
    .innerJoin(projects, eq(projects.id, remotes.projectId))
    .innerJoin(accounts, eq(accounts.id, remotes.accountId))
    .where(
      and(
        eq(remotes.id, ref.remoteId),
        eq(remotes.accountId, ref.accountId),
        eq(remotes.projectId, ref.projectId),
        inArray(remotes.state, ["attached", "retiring"]),
        deletionRequestId === undefined
          ? and(isNull(projects.canvasDeletionStartedAt), isNull(accounts.deletionStartedAt))
          : sql`EXISTS (SELECT 1 FROM ${hardDeletionRequests} AS request
              WHERE request.id = ${deletionRequestId}
                AND request.account_id = ${ref.accountId}
                AND request.blocked_reason IS NULL
                AND ((request.kind = 'project' AND request.project_id = ${ref.projectId}
                      AND ${projects.canvasDeletionStartedAt} IS NOT NULL AND ${accounts.deletionStartedAt} IS NULL)
                  OR (request.kind = 'account' AND request.project_id IS NULL
                      AND ${accounts.deletionStartedAt} IS NOT NULL)))`,
        repositoryRuntimeWaitableSql(sql`${ref.accountId}`, now, REPOSITORY_BOUND_HOOKS_CAPABILITY),
      ),
    );
  if (!remote) return false;
  const repository = remote.project_git_remotes;
  const target = targetOf(repository);
  if (!target) return false;
  const cleanupRows = await db
    .select()
    .from(cleanups)
    .where(
      and(
        eq(cleanups.remoteId, ref.remoteId),
        deletionRequestId === undefined
          ? isNull(cleanups.deletionRequestId)
          : eq(cleanups.deletionRequestId, deletionRequestId),
        isNull(cleanups.completedAt),
        isNull(cleanups.manualBlock),
        isNull(cleanups.retryGaveUpAt),
        or(dueAt(cleanups.dueAt, cleanups.retryNotBefore, now), gt(cleanups.claimUntil, now)),
      ),
    );
  for (const row of cleanupRows) {
    const frozen = cleanupTarget(row);
    if (
      !frozen ||
      !row.credentialWitness ||
      (row.retryFirstFailedAt &&
        row.retryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS <= now.getTime())
    )
      continue;
    const credential = await cleanupWitness(db, row, resolveCleanupWitness);
    if (!credential) continue;
    if (
      !(await remoteHookFailureBlocked(db, {
        target: frozen,
        credential,
        operation: row.registrationId ? "findWebhookRegistration" : "deleteWebhook",
        owner: cleanupOwner(row),
        now,
      }))
    )
      return true;
  }
  if (deletionRequestId !== undefined || repository.state !== "attached") return false;
  const [row] = await db
    .select()
    .from(reconciles)
    .where(
      and(
        eq(reconciles.remoteId, ref.remoteId),
        isNull(reconciles.retryGaveUpAt),
        or(dueAt(reconciles.dueAt, reconciles.retryNotBefore, now), gt(reconciles.claimUntil, now)),
      ),
    );
  if (
    !row ||
    (!runtimeOnly(row) &&
      row.retryFirstFailedAt &&
      row.retryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS <= now.getTime())
  )
    return false;
  const desired = await desiredHook(db, repository, target);
  return (
    desired.kind === "register" &&
    !(await remoteHookFailureBlocked(db, {
      target,
      credential: desired.credential,
      operation: "registerWebhook",
      owner: ownerOf(target),
      now,
    }))
  );
}

async function cleanupWitness(
  db: AppDbOrTx,
  row: Cleanup,
  resolve: ResolveRemoteHookCleanupWitness,
) {
  const witness = await resolve(db, row);
  return witness &&
    witness.integrationId === row.credentialWitness?.integrationId &&
    witness.kind === row.credentialWitness.kind
    ? witness
    : null;
}

function cleanupWorkReset() {
  return {
    completedAt: null,
    outcome: null,
    retryAttempts: 0,
    retryFirstFailedAt: null,
    retryNotBefore: null,
    retryLastError: null,
    retryGaveUpAt: null,
    claimToken: null,
    claimUntil: null,
    dueAt: dbNow(),
    updatedAt: dbNow(),
  };
}

async function lockCleanupOwner(tx: Tx, ref: RemoteRef) {
  const [account] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.id, ref.accountId), isNull(accounts.deletionStartedAt)))
    .for("share");
  if (!account) return false;
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, ref.projectId),
        eq(projects.accountId, ref.accountId),
        isNull(projects.canvasDeletionStartedAt),
        isNull(projects.gitUpgrade),
      ),
    )
    .for("share");
  if (!project) return false;
  const [remote] = await tx
    .select({ id: remotes.id })
    .from(remotes)
    .where(
      and(
        eq(remotes.id, ref.remoteId),
        eq(remotes.accountId, ref.accountId),
        eq(remotes.projectId, ref.projectId),
        inArray(remotes.state, ["attached", "retiring"]),
      ),
    )
    .for("no key update");
  return !!remote;
}

function idleOrdinaryCleanup(ref: RemoteRef) {
  return and(
    eq(cleanups.accountId, ref.accountId),
    eq(cleanups.projectId, ref.projectId),
    eq(cleanups.remoteId, ref.remoteId),
    isNull(cleanups.deletionRequestId),
    sql`(greatest(${cleanups.claimUntil}, ${cleanups.providerDispatchLeaseUntil}) > clock_timestamp()) IS NOT TRUE`,
    or(isNull(cleanups.outcome), eq(cleanups.outcome, "gave_up")),
  );
}

async function rearmRotatedCleanup(
  tx: Tx,
  accountId: string,
  integrationIds: readonly string[],
  resolve: ResolveRemoteHookCleanupWitness,
  cleanupId?: string,
) {
  const parked = await tx
    .select()
    .from(cleanups)
    .where(
      and(
        eq(cleanups.accountId, accountId),
        cleanupId === undefined ? undefined : eq(cleanups.id, cleanupId),
        isNull(cleanups.deletionRequestId),
        eq(cleanups.retryLastError, "external_cause_blocked"),
        isNull(cleanups.manualBlock),
        isNull(cleanups.manualResolution),
        inArray(sql`credential_witness->>'integrationId'`, [...new Set(integrationIds)]),
      ),
    )
    .orderBy(asc(cleanups.projectId), asc(cleanups.remoteId), asc(cleanups.id));
  for (const snapshot of parked) {
    const target = cleanupTarget(snapshot);
    if (!target || !(await lockCleanupOwner(tx, target))) continue;
    const [row] = await tx
      .select()
      .from(cleanups)
      .where(
        and(
          eq(cleanups.id, snapshot.id),
          idleOrdinaryCleanup(target),
          eq(cleanups.retryLastError, "external_cause_blocked"),
          isNull(cleanups.manualBlock),
          isNull(cleanups.manualResolution),
        ),
      )
      .for("update");
    if (!row?.credentialWitness) continue;
    const credential = await cleanupWitness(tx, row, resolve);
    const operation = row.registrationId ? "findWebhookRegistration" : "deleteWebhook";
    if (
      !credential ||
      remoteHookFailureKey(target, credential, operation).credentialKey ===
        remoteHookFailureKey(target, row.credentialWitness, operation).credentialKey ||
      (await remoteHookFailureBlocked(tx, { target, credential, operation }))
    )
      continue;
    await tx.update(cleanups).set(cleanupWorkReset()).where(eq(cleanups.id, row.id));
    wakeDueWorkJobs([jobs[2]]);
  }
}

async function retryableCleanup(
  tx: Tx,
  ref: RemoteRef,
  input: { cleanupId: string; expectedManualGeneration: string },
  resolve: ResolveRemoteHookCleanupWitness,
  lock: boolean,
) {
  const query = tx
    .select()
    .from(cleanups)
    .where(
      and(
        eq(cleanups.id, input.cleanupId),
        idleOrdinaryCleanup(ref),
        sql`${cleanups.manualBlock}->>'code' = 'credential_unavailable'`,
        sql`${cleanups.manualBlock}->>'generation' = ${input.expectedManualGeneration}`,
        isNull(cleanups.manualResolution),
      ),
    );
  const [row] = await (lock ? query.for("update") : query);
  if (!row) return null;
  const target = cleanupTarget(row);
  const credential = await cleanupWitness(tx, row, resolve);
  if (
    !target ||
    !credential ||
    (await remoteHookFailureBlocked(tx, {
      target,
      credential,
      operation: row.registrationId ? "findWebhookRegistration" : "deleteWebhook",
    }))
  )
    return null;
  return row;
}

/** Read-only projection. Dispatch always rechecks under the owner and cleanup locks. */
export async function canRetryRemoteHookCleanup(
  tx: Tx,
  ref: RemoteRef,
  input: { cleanupId: string; expectedManualGeneration: string },
  resolve: ResolveRemoteHookCleanupWitness,
) {
  return !!(await retryableCleanup(tx, ref, input, resolve, false));
}

/** @public Settings-facing retry after authorization. This does not acknowledge provider resolution. */
export async function retryRemoteHookCleanupWithVerifiedRegistrar(
  tx: Tx,
  ref: RemoteRef,
  input: { cleanupId: string; expectedManualGeneration: string },
  resolve: ResolveRemoteHookCleanupWitness,
): Promise<boolean> {
  if (!(await lockCleanupOwner(tx, ref))) return false;
  const row = await retryableCleanup(tx, ref, input, resolve, true);
  if (!row) return false;
  await tx
    .update(cleanups)
    .set({ ...cleanupWorkReset(), manualBlock: null })
    .where(eq(cleanups.id, row.id));
  wakeDueWorkJobs([jobs[2]]);
  return true;
}

const remoteHookCleanupExpiry: TasklessExpiryEntry = {
  table: cleanups,
  keyColumns: [cleanups.id],
  createdColumn: cleanups.createdAt,
  // Unresolved/manual evidence remains retained. Terminal known deletes/cancellations
  // have no retry authority once both claim and dispatch leases are gone.
  ownerFree: sql`${cleanups.remoteId} IS NOT NULL AND ${cleanups.outcome} IN ('deleted', 'cancelled')
    AND ${cleanups.manualBlock} IS NULL AND ${cleanups.manualResolution} IS NULL
    AND ${cleanups.deletionRequestId} IS NULL AND ${freeOfInstalledPointer}`,
  discoveryPredicate: (now) => sql`${cleanups.completedAt} <= ${now} - ${TASKLESS_EXPIRY_CUTOFF}`,
  leaseColumns: [cleanups.claimUntil, cleanups.providerDispatchLeaseUntil],
  async handler(tx, candidate, guards) {
    const id = candidate.keys[0];
    return (
      !!id &&
      (await guards.lock()) &&
      expireRemoteHookCleanup(tx, id, sql`${guards.now} - ${TASKLESS_EXPIRY_CUTOFF}`)
    );
  },
};

/** @public Remote-only retention is installed with the post-cutover worker set. */
export function createRemoteHookCleanupExpiryJob(): DueWorkPassJob {
  return {
    name: "remote-hook-cleanup-expiry",
    pollMs: 60_000,
    concurrency: 1,
    planCases: () => [],
    async claim(db, { now }) {
      const result = await runTasklessExpiry(db, { tables: [remoteHookCleanupExpiry], now });
      return { worked: result.deleted > 0 };
    },
  };
}
