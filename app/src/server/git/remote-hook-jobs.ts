import { freeOfInstalledPointer } from "./remote-hook-cleanup-sql";
import { changedRemotes } from "@/server/integrations/change-events";
import { boundWait, busy } from "./forge-recovery";
import { hookEndpoint } from "./legacy-authority";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { effectiveDueAtSql } from "@/server/db/effective-due";
import { withoutJit } from "@/server/db/jit";
import {
  accounts,
  integrationChangeEvents,
  hardDeletionRequests,
  projectGitRemotes as remotes,
  projectHookCleanups as cleanups,
  projects,
  projectHookReconciles as reconciles,
} from "@/server/db/schema";
import { timestamptzArg } from "@/server/db/clock-arg";
import { dbNow } from "@/server/db/sql-clock";
import { limitLockWaits } from "@/server/runtime/authority-gate";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { DueWorkJob, DueWorkOutcome, DueWorkPassJob } from "@/server/scheduler/due-work";
import { remoteHookReachRanges } from "./remote-hook-reach-sql";
import { idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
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
  tasklessExpiryPlanCases,
  type TasklessExpiryEntry,
} from "@/server/scheduler/taskless-expiry";
import { repositoryRuntimeWaitableSql } from "@/server/runtime/repository-reach";
import { githubAppCandidatesSql, gitlabBotCandidatesSql } from "./connection-candidates";
import {
  recoverHookAttempt,
  cancelRestoredRemoteHookCleanup,
  expireRemoteHookCleanup,
  type RemoteHookCleanupWorker,
} from "./remote-hook-cleanup";
import { CoverageChangedError } from "./coverage-changed-error";
import { isRuntimeAbsentError, RuntimeRequiredError } from "./runtime-required";
import { lockProjectCoverage, requireRemoteSelection, type RemoteRef } from "./remote-connection";
import type {
  RemoteHookCleanupApi,
  RemoteHookCleanupTarget,
  RemoteHookCredentialWitness,
  RemoteHookRegistrationApi,
  RemoteHookTarget,
} from "./remote-hook-contracts";
import {
  gateRemoteHookFailure,
  isHookContention,
  type HookWorkOutcome,
  remoteHookFailureBlocked,
  remoteHookFailureScope,
  settleRemoteHookFailure,
} from "./remote-hook-failure";
import {
  integrationAccessChanged,
  grantAccessChanged,
} from "@/server/integrations/forge/machine-access";
import { repairRepositoryRollovers } from "../engine/results/conversation-branch-rollover";
import { heldRemoteHookProjectsForE2e } from "./remote-hook-e2e-hold";

type Remote = typeof remotes.$inferSelect;
type Reconcile = typeof reconciles.$inferSelect & { remoteId: string };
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
export const REMOTE_HOOK_LEASE_MS = 180_000;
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
        ...hookEndpoint(remote),
        provider: remote.gitProvider,
        forgeRepoId: remote.forgeRepoId,
      }
    : null;

const ownerOf = (target: RemoteRef) => ({
  workKind: "remote_hook_reconcile",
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

/** Deliveries share the project with this work. Hook and identity changes exclude it on the remote. */
async function liveRemote(
  tx: Tx,
  ref: RemoteRef,
  lock: "share" | "no key update" = "no key update",
) {
  // Retirement/default writers take the project before the remote.
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, ref.projectId),
        eq(projects.accountId, ref.accountId),
        isNull(projects.canvasDeletionStartedAt),
      ),
    )
    .for("share");
  if (!project) return null;
  const [remote] = await tx.select().from(remotes).where(refPredicate(ref)).for(lock);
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

async function armAccountRemoteHooks(tx: Tx, accountId: string, affected: SQL) {
  const owners = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, accountId),
        isNull(projects.canvasDeletionStartedAt),
        sql`exists(select from project_git_remotes
            where project_id=${projects.id} and state='attached' and ${affected})`,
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

  )`;
}

const changeCursor = new WeakMap<AppDb, number>();
/** @public Replacement cursor: install only when both scalar change consumers are stopped. */
export async function consumeRemoteHookChanges(
  db: AppDb,
  limit: number,
  signal?: AbortSignal,
): Promise<number> {
  const next = async (after: number) =>
    db
      .select({
        account: integrationChangeEvents.accountId,
        id: integrationChangeEvents.id,
        kind: integrationChangeEvents.kind,
      })
      .from(integrationChangeEvents)
      .where(
        and(
          gt(integrationChangeEvents.id, after),
          inArray(integrationChangeEvents.provider, [...changeProviders]),
          isNull(integrationChangeEvents.consumedAt),
        ),
      )
      .orderBy(integrationChangeEvents.id)
      .limit(limit);
  const cursor = changeCursor.get(db) ?? 0;
  let page = await next(cursor);
  signal?.throwIfAborted();
  if (!page.length && cursor) page = await next(0);
  let count = 0;
  // Scoped edits retry independently even when one account owns the entire page.
  const groups = new Map<string, typeof page>();
  for (const row of page) {
    const key = changedRemotes(row.kind) ? `event:${row.id}` : `account:${row.account}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const attempted = new Set<number>();
  try {
    for (const group of groups.values()) {
      signal?.throwIfAborted();
      const ids = group.map((e) => e.id);
      try {
        count += await consumeAccountChanges(db, ids);
      } catch (error) {
        if (!busy(error)) throw error;
      }
      for (const id of ids) attempted.add(id);
    }
    return count;
  } finally {
    // Groups can interleave by ID. Advance only through the attempted prefix,
    // including busy groups; wrapping will revisit any still unconsumed.
    let last: number | undefined;
    for (const row of page) {
      if (!attempted.has(row.id)) break;
      last = row.id;
    }
    if (last !== undefined) changeCursor.set(db, last);
    else if (!page.length) changeCursor.set(db, 0);
  }
}

async function consumeAccountChanges(db: AppDb, eventIds: number[]) {
  return db.transaction(async (tx) => {
    // Hook and rollover writers share this account's retry boundary.
    await boundWait(tx);
    const rows = await tx
      .select({
        id: integrationChangeEvents.id,
        accountId: integrationChangeEvents.accountId,
        integrationId: integrationChangeEvents.integrationId,
        kind: integrationChangeEvents.kind,
      })
      .from(integrationChangeEvents)
      .where(
        and(
          inArray(integrationChangeEvents.id, eventIds),
          inArray(integrationChangeEvents.provider, [...changeProviders]),
          isNull(integrationChangeEvents.consumedAt),
        ),
      )
      .orderBy(asc(integrationChangeEvents.id))
      .for("update", { skipLocked: true });
    if (!rows[0]) return 0;
    const remoteIds = changedRemotes(rows[0].kind);
    for (const id of [...new Set(rows.map(({ accountId }) => accountId))].sort()) {
      // Compatible with PAT slot mutation and Cutover's account → project lock order.
      const [account] = await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(and(eq(accounts.id, id), isNull(accounts.deletionStartedAt)))
        .for("share", { noWait: true });
      if (account) {
        const integrationIds = rows
          .filter((event) => event.accountId === id)
          .map((event) => event.integrationId);
        if (remoteIds) {
          await grantAccessChanged(tx, id, remoteIds);
          if (remoteIds.length) {
            const scope = sql`${remotes.id} in (select jsonb_array_elements_text(${JSON.stringify(remoteIds)}::jsonb))`;
            await armAccountRemoteHooks(tx, id, scope);
          }
        } else {
          await integrationAccessChanged(tx, id, integrationIds);
          await armAccountRemoteHooks(tx, id, affectedByChanges(integrationIds));
        }
      }
    }
    await repairRepositoryRollovers(
      db,
      tx,
      remoteIds ? rows.map((row) => ({ ...row, kind: "access_changed" })) : rows,
      remoteIds,
    );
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

function pendingHookChangeQuery(db: AppDb) {
  return db
    .select({ id: integrationChangeEvents.id })
    .from(integrationChangeEvents)
    .where(
      and(
        inArray(integrationChangeEvents.provider, [...changeProviders]),
        isNull(integrationChangeEvents.consumedAt),
      ),
    )
    .limit(1);
}

/** @public Installed only by the post-cutover scheduler. */
export function createRemoteHookChangeConsumerJob(): DueWorkPassJob {
  return {
    name: jobs[0],
    pollMs: 1_000,
    concurrency: 1,
    planCases: () => [
      {
        key: "remote-hook-change-consumer:claim",
        selectiveOn: [
          "integration_change_events.consumed_at",
          "integration_change_events.provider",
        ],
        build: (db) => pendingHookChangeQuery(db).getSQL(),
      },
    ],
    async claim(db, { limit }, signal) {
      const [pending] = await pendingHookChangeQuery(db);
      signal?.throwIfAborted();
      return { worked: !!pending && (await consumeRemoteHookChanges(db, limit, signal)) > 0 };
    },
  };
}

function boundJob(row: typeof reconciles.$inferSelect): Reconcile {
  if (!row.remoteId) throw new Error("Unbound reconciliation");
  return { ...row, remoteId: row.remoteId };
}

interface ClaimItem<Row> {
  row: Row;
  now: Date;
  expired: boolean;
}

export interface HeldRemoteHookScope {
  projectId: string;
  demands: readonly { remoteId: string; demandGeneration: number }[];
}

function remoteHookReconcileCandidates(limit: number, at: Date | SQL, lock = true, filter?: SQL) {
  const clock = sql`${at}::timestamptz`;
  const due = effectiveDueAtSql(reconciles.dueAt, reconciles.retryNotBefore);
  const ready = sql`${reconciles.claimToken} IS NULL AND ${reconciles.dueAt} IS NOT NULL AND ${due} <= ${clock}`;
  const expired = sql`${reconciles.claimUntil} <= ${clock}
    AND (${reconciles.dueAt} IS NULL OR ${reconciles.dueAt} <= ${clock})
    AND (${reconciles.retryNotBefore} IS NULL OR ${reconciles.retryNotBefore} <= ${clock})`;
  const scope = and(isNotNull(reconciles.remoteId), isNull(reconciles.retryGaveUpAt), filter);
  const range = (predicate: SQL, order: SQL) => sql`(SELECT ${reconciles}.ctid AS row_tid,
    ${reconciles.dueAt} AS original_due, ${reconciles.remoteId} AS id FROM ${reconciles}
    WHERE ${predicate} AND ${scope} ORDER BY ${order})`;
  // Discover from the queue clocks before touching attachments. A live newer
  // generation on a leased row still orders by its original due timestamp.
  return sql`SELECT candidate.id, candidate.expired FROM (
    SELECT row_tid, original_due, id FROM (
      ${range(ready, sql`${due}, ${reconciles.remoteId}`)}
      UNION ALL
      ${range(expired, sql`${reconciles.claimUntil}`)}
    ) AS ranges ORDER BY original_due, id OFFSET 0
  ) AS work
  CROSS JOIN LATERAL (
    SELECT ${reconciles}.ctid AS row_tid, ${reconciles.remoteId} AS id,
      (${reconciles.claimUntil} <= ${clock} AND ${reconciles.dueAt} IS NULL) IS TRUE AS expired
    FROM ${reconciles}
    JOIN ${remotes} ON ${remotes.id} = ${reconciles.remoteId}
    JOIN ${projects} ON ${projects.id} = ${remotes.projectId}
    JOIN ${accounts} ON ${accounts.id} = ${remotes.accountId}
    WHERE ${reconciles}.ctid = work.row_tid
      AND ${remotes.state} = 'attached'
      AND ${projects.canvasDeletionStartedAt} IS NULL AND ${accounts.deletionStartedAt} IS NULL
      AND (SELECT (${scope} AND (${ready} OR ${expired}))) IS TRUE
    LIMIT 1 ${lock ? sql`FOR UPDATE OF ${reconciles} SKIP LOCKED` : sql.empty()}
  ) AS candidate WHERE candidate.row_tid = work.row_tid
  ORDER BY work.original_due, work.id LIMIT ${limit}`;
}

async function claimReconciles(
  db: AppDb,
  limit: number,
  now?: Date,
  signal?: AbortSignal,
  held?: HeldRemoteHookScope,
) {
  const heldProjects = heldRemoteHookProjectsForE2e();
  if (held && (!heldProjects.includes(held.projectId) || !held.demands.length)) return [];
  const filter = held
    ? and(
        eq(reconciles.projectId, held.projectId),
        isNull(reconciles.claimToken),
        or(
          ...held.demands.map(({ remoteId, demandGeneration }) =>
            and(
              eq(reconciles.remoteId, remoteId),
              eq(reconciles.demandGeneration, demandGeneration),
            ),
          ),
        ),
      )
    : heldProjects.length
      ? notInArray(reconciles.projectId, heldProjects)
      : undefined;
  if (
    idleClaimProbe(db) &&
    !(await db.execute(remoteHookReconcileCandidates(1, now ?? dbNow(), false, filter))).rows.length
  )
    return [];
  signal?.throwIfAborted();
  return db.transaction(async (tx) => {
    const at = await dueWorkTime(tx, now);
    const { rows } = await tx.execute<{ id: string; expired: boolean }>(
      remoteHookReconcileCandidates(limit, at, true, filter),
    );
    if (!rows.length || (held && rows.length !== held.demands.length)) return [];
    const claimed = await tx
      .update(reconciles)
      .set({
        dueAt: null,
        claimToken: sql`gen_random_uuid()::text`,
        claimUntil: new Date(at.getTime() + REMOTE_HOOK_LEASE_MS),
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
      row: boundJob(row),
      now: at,
      expired: rows.some(({ id, expired }) => id === row.remoteId && expired),
    }));
  });
}

function remoteHookCleanupCandidates(
  limit: number,
  at: Date | SQL,
  target?: RemoteRef,
  lock = true,
) {
  const clock = sql`${at}::timestamptz`;
  const due = effectiveDueAtSql(cleanups.dueAt, cleanups.retryNotBefore);
  const ready = sql`${cleanups.claimToken} IS NULL AND ${cleanups.dueAt} IS NOT NULL AND ${due} <= ${clock}`;
  const expired = sql`${cleanups.claimUntil} <= ${clock}`;
  const scope = and(
    target && eq(cleanups.accountId, target.accountId),
    target && eq(cleanups.projectId, target.projectId),
    target && eq(cleanups.remoteId, target.remoteId),
    isNotNull(cleanups.remoteId),
    isNull(cleanups.deletionRequestId),
    isNull(cleanups.completedAt),
    isNull(cleanups.retryGaveUpAt),
    sql`${cleanups.retryLastError} IS DISTINCT FROM 'deletion_dispatch_unknown'`,
  );
  const range = (predicate: SQL, order: SQL) => sql`(SELECT ${cleanups}.ctid AS row_tid,
    ${cleanups.dueAt} AS original_due, ${cleanups.id} AS id FROM ${cleanups}
    WHERE ${predicate} AND ${scope} ORDER BY ${order})`;
  // Keep the FIFO order above discovery and below SKIP LOCKED. A lock conflict
  // or failed exact owner check must not consume the batch limit.
  return sql`SELECT candidate.id, candidate.interrupted, candidate.expired FROM (
    SELECT row_tid, original_due, id FROM (
      ${range(ready, sql`${due}, ${cleanups.id}`)}
      UNION ALL
      ${range(expired, sql`${cleanups.claimUntil}`)}
    ) AS ranges ORDER BY original_due, id OFFSET 0
  ) AS work
  CROSS JOIN LATERAL (
    SELECT ${cleanups}.ctid AS row_tid, ${cleanups.id} AS id,
      (${cleanups.registrationId} IS NULL AND ${cleanups.claimToken} IS NOT NULL
        AND ${cleanups.providerDispatchStartedAt} IS NOT NULL) AS interrupted,
      (${expired}) IS TRUE AS expired
    FROM ${cleanups}
    JOIN ${remotes} ON ${remotes.id} = ${cleanups.remoteId}
    JOIN ${projects} ON ${projects.id} = ${cleanups.projectId}
    JOIN ${accounts} ON ${accounts.id} = ${cleanups.accountId}
    WHERE ${cleanups}.ctid = work.row_tid
      AND ${remotes.state} IN ('attached','retiring')
      AND ${projects.canvasDeletionStartedAt} IS NULL AND ${accounts.deletionStartedAt} IS NULL
      AND (SELECT (${scope} AND (${ready} OR ${expired})
        AND (${cleanups.providerDispatchLeaseUntil} IS NULL
          OR ${cleanups.providerDispatchLeaseUntil} <= clock_timestamp()))) IS TRUE
    LIMIT 1 ${lock ? sql`FOR UPDATE OF ${cleanups} SKIP LOCKED` : sql.empty()}
  ) AS candidate WHERE candidate.row_tid = work.row_tid
  ORDER BY work.original_due, work.id LIMIT ${limit}`;
}

export async function claimRemoteHookCleanups(
  db: AppDb,
  { limit, now, target }: { limit: number; now?: Date; target?: RemoteRef },
  signal?: AbortSignal,
) {
  // An idle miss is read-only. A hit grants no authority; claim against fresh
  // eligibility under the row lock, including interrupted dispatch recovery.
  if (
    idleClaimProbe(db) &&
    !(await db.execute(remoteHookCleanupCandidates(1, now ?? dbNow(), target, false))).rows.length
  )
    return [];
  signal?.throwIfAborted();
  return withoutJit(db, async (tx) => {
    const at = await dueWorkTime(tx, now);
    const { rows } = await tx.execute<{ id: string; interrupted: boolean; expired: boolean }>(
      remoteHookCleanupCandidates(limit, at, target),
    );
    if (!rows.length) return [];
    // Keep the reservation token so a delayed reply can still prove its outcome.
    for (const row of rows) {
      if (!row.interrupted) continue;
      await tx
        .update(cleanups)
        .set({
          dueAt: null,
          retryLastError: "deletion_dispatch_unknown",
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
        claimUntil: new Date(at.getTime() + REMOTE_HOOK_LEASE_MS),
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
    await limitLockWaits(tx);
    await lockProjectCoverage(tx, snapshot.accountId, [row.projectId]);
    const remote = await liveRemote(tx, {
      ...snapshot,
      projectId: row.projectId,
      remoteId: row.remoteId,
    });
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

function wait(now: Date, notBefore: Date | null = null) {
  return {
    next: new Date(Math.max(now.getTime() + WAIT_MS, notBefore?.getTime() ?? 0)),
    preserveRetry: true,
  };
}

const contentionWait = (now: Date) => ({ ...wait(now), contention: true as const });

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

function runtimeOnly(row: typeof reconciles.$inferSelect) {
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
): Promise<HookWorkOutcome> {
  const { row, now } = item;
  if (isPending(error)) return wait(now, error.notBefore);
  if (isHookContention(error)) return contentionWait(now);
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
): Promise<HookWorkOutcome> {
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

async function completeReconcile(db: AppDb, item: ClaimItem<Reconcile>, outcome: HookWorkOutcome) {
  if (!outcome.contention) {
    try {
      await settleReconcile(db, item, outcome);
      return;
    } catch (error) {
      if (!(error instanceof Error) || !isHookContention(error)) throw error;
    }
    if (await chargeDemand(db, item, outcome)) return;
  }
  // Repeating the pass is safe: a registered hook leaves it nothing to do.
  const { row, now } = item;
  const { next } = contentionWait(now);
  await db
    .update(reconciles)
    .set({
      claimToken: null,
      claimUntil: null,
      // A demand that arrived during the pass already set its own due time.
      dueAt: sql`CASE WHEN ${reconciles.demandGeneration} = ${row.demandGeneration}
        THEN ${next}::timestamptz ELSE ${reconciles.dueAt} END`,
      updatedAt: dbNow(),
    })
    .where(liveClaim(row, now));
}

/** The retry state a failure builds on. A wait for a compatible runtime ends with any other outcome. */
function demandRetry(current: typeof reconciles.$inferSelect, outcome: DueWorkOutcome) {
  const leaveRuntimeWait =
    runtimeOnly(current) &&
    (!("retryable" in outcome) ||
      (outcome.retryable !== NO_COMPATIBLE_RUNTIME && outcome.retryable !== "retry_exhausted_24h"));
  return {
    leaveRuntimeWait,
    state: {
      attempts: current.retryAttempts,
      firstFailedAt: leaveRuntimeWait ? null : current.retryFirstFailedAt,
    },
  };
}

/**
 * Charge a failure on the demand alone while other work holds the repository. The shared cause
 * and giving up need the repository, so the next pass decides them.
 */
async function chargeDemand(
  db: AppDb,
  { row, now }: ClaimItem<Reconcile>,
  outcome: HookWorkOutcome,
) {
  if (!("retryable" in outcome)) return false;
  // A runtime wait or an already blocked cause means that the pass did not ask the forge.
  const { external } = outcome;
  if (external?.failure.disposition === "wait" || external?.admission.blocked) return false;
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(reconciles)
      .where(and(liveClaim(row, now), eq(reconciles.demandGeneration, row.demandGeneration)))
      .for("update");
    if (!current) return false;
    const at = await dueWorkTime(tx);
    const charge = retryAfterFailure(demandRetry(current, outcome).state, at);
    if (charge.gaveUpAt) return false;
    await tx
      .update(reconciles)
      .set({
        claimToken: null,
        claimUntil: null,
        dueAt: charge.notBefore,
        retryAttempts: charge.attempts,
        retryFirstFailedAt: charge.firstFailedAt,
        retryNotBefore: charge.notBefore,
        retryLastError: outcome.retryable,
        updatedAt: at,
      })
      .where(eq(reconciles.remoteId, row.remoteId));
    return true;
  });
}

async function settleReconcile(
  db: AppDb,
  { row, now }: ClaimItem<Reconcile>,
  outcome: DueWorkOutcome,
) {
  await db.transaction(async (tx) => {
    await limitLockWaits(tx);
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
      ? await liveRemote(
          tx,
          { ...snapshot, projectId: row.projectId, remoteId: row.remoteId },
          "share",
        )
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
    const { state, leaveRuntimeWait } = demandRetry(current, outcome);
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
              workKind: "remote_hook_reconcile",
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

async function releaseUnstartedHookReconcile(tx: Tx, { row }: ClaimItem<Reconcile>): Promise<void> {
  if (!row.claimToken) return;
  await tx
    .update(reconciles)
    .set({
      claimToken: null,
      claimUntil: null,
      dueAt: sql`coalesce(least(${reconciles.dueAt}, ${dbNow()}), ${dbNow()})`,
    })
    .where(and(eq(reconciles.remoteId, row.remoteId), eq(reconciles.claimToken, row.claimToken)));
}

/** @public Installed only by the post-cutover scheduler. */
export function createRemoteHookReconcileJob(
  db: AppDb,
  dependencies: { registration: RemoteHookJobsRegistration; cleanup: RemoteHookCleanupApi },
  held?: HeldRemoteHookScope,
): DueWorkJob<ClaimItem<Reconcile>> {
  return {
    name: jobs[1],
    pollMs: 1_000,
    concurrency: 2,
    planCases: () => [
      {
        key: "remote-hook-reconcile:claim",
        selectiveOn: ["project_hook_reconciles.due_at", "project_hook_reconciles.claim_until"],
        build: () => remoteHookReconcileCandidates(2, new Date()),
      },
      {
        key: "remote-hook-reconcile:candidate",
        selectiveOn: ["project_hook_reconciles.due_at", "project_hook_reconciles.claim_until"],
        build: () => remoteHookReconcileCandidates(1, new Date(), false),
      },
    ],
    claim: (connection, { limit, now }, signal) =>
      claimReconciles(connection, limit, now, signal, held),
    release: (item) => [(tx) => releaseUnstartedHookReconcile(tx, item)],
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
    row.outcome === "deleted" ||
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
    await limitLockWaits(tx);
    await lockProjectCoverage(tx, row.accountId, [target.projectId]);
    const remote = await liveRemote(tx, target);
    if (
      !remote?.webhookCutoverIntegrationId ||
      remote.gitProvider !== target.provider ||
      hookEndpoint(remote).repoUrl !== target.repoUrl ||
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

async function releaseUnstartedHookCleanup(tx: Tx, { row }: ClaimItem<Cleanup>): Promise<void> {
  if (!row.claimToken) return;
  await tx
    .update(cleanups)
    .set({ claimToken: null, claimUntil: null, dueAt: dbNow() })
    .where(
      and(
        eq(cleanups.id, row.id),
        eq(cleanups.claimToken, row.claimToken),
        isNull(cleanups.providerDispatchStartedAt),
        isNull(cleanups.completedAt),
        sql`${cleanups.retryLastError} IS DISTINCT FROM 'deletion_dispatch_unknown'`,
      ),
    );
}

/** @public Installed only by the post-cutover scheduler. */
export function createRemoteHookCleanupJob(
  db: AppDb,
  worker: RemoteHookCleanupWorker,
): DueWorkJob<ClaimItem<Cleanup>> {
  return {
    name: jobs[2],
    pollMs: 1_000,
    concurrency: 2,
    planCases: () => [
      {
        key: "remote-hook-cleanup:claim",
        selectiveOn: ["project_hook_cleanups.due_at", "project_hook_cleanups.claim_until"],
        build: () => remoteHookCleanupCandidates(2, new Date()),
      },
      {
        key: "remote-hook-cleanup:candidate",
        selectiveOn: ["project_hook_cleanups.due_at", "project_hook_cleanups.claim_until"],
        build: () => remoteHookCleanupCandidates(1, new Date(), undefined, false),
      },
    ],
    claim: claimRemoteHookCleanups,
    release: (item) => [(tx) => releaseUnstartedHookCleanup(tx, item)],
    async run({ row, now, expired }) {
      try {
        if (await retainBeforeCleanup(db, row)) return { next: null };
      } catch (error) {
        if (error instanceof Error && isHookContention(error)) return contentionWait(now);
        if (error instanceof CoverageChangedError || error instanceof AccountDeletionStartedError)
          return wait(now);
        throw error;
      }
      return worker.run(db, row, now, expired);
    },
    async complete({ row, now }, outcome) {
      await worker.complete(db, row, outcome, now);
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
  const clock = timestamptzArg(now);
  const cleanupRange = remoteHookReachRanges("project_hook_cleanups", clock);
  const cleanupOwnerScope = and(
    eq(cleanups.accountId, ref.accountId),
    eq(cleanups.projectId, ref.projectId),
    eq(cleanups.remoteId, ref.remoteId),
    // The forge already confirmed this deletion; only local bookkeeping is left.
    isNull(cleanups.outcome),
    deletionRequestId === undefined
      ? isNull(cleanups.deletionRequestId)
      : eq(cleanups.deletionRequestId, deletionRequestId),
  );
  const cleanupQuery = (range: SQL) =>
    db.select().from(cleanups).where(and(cleanupOwnerScope, range));
  const cleanupRows = await cleanupQuery(cleanupRange.ready)
    .unionAll(cleanupQuery(cleanupRange.expired))
    .unionAll(cleanupQuery(cleanupRange.live));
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
  const reconcileRange = remoteHookReachRanges("project_hook_reconciles", clock);
  const [row] = await db
    .select()
    .from(reconciles)
    .where(
      and(
        eq(reconciles.remoteId, ref.remoteId),
        or(reconcileRange.ready, reconcileRange.expired, reconcileRange.live),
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

const remoteHookCleanupExpiry: TasklessExpiryEntry = {
  table: cleanups,
  keyColumns: [cleanups.id],
  createdColumn: cleanups.createdAt,
  // Unresolved operation evidence remains retained. Terminal known deletes/cancellations
  // have no retry authority once both claim and dispatch leases are gone.
  ownerFree: sql`(${cleanups.remoteId} IS NOT NULL) IS TRUE AND ${cleanups.outcome} IN ('deleted', 'cancelled')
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
    planCases: () => tasklessExpiryPlanCases(remoteHookCleanupExpiry, "remote-hook-cleanup-expiry"),
    async claim(db, { now }, signal) {
      const result = await runTasklessExpiry(db, {
        tables: [remoteHookCleanupExpiry],
        now,
        signal,
      });
      return { worked: result.deleted > 0 };
    },
  };
}
