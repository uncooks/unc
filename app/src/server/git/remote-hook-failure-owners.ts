import { and, eq, isNull, or, sql } from "drizzle-orm";
import {
  accounts,
  externalFailureCauses,
  hardDeletionRequests,
  projectGitRemotes as remotes,
  projectHookCleanups as cleanups,
  projects,
  remoteHookReconciles as reconciles,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { linkBlockedWork } from "@/server/external-failure/cause";
import { lockOwnersSkipLocked, markUnblockPending } from "@/server/external-failure/locking";
import type { BlockedExternalWork, ExternalCause } from "@/server/external-failure/registry";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { CoverageChangedError } from "./coverage-changed-error";
import { requireRemoteSelection } from "./remote-connection";
import { remoteHookFailureKey, type RemoteHookFailureOperation } from "./remote-hook-failure";
import type { RemoteHookCredentialWitness, RemoteHookTarget } from "./remote-hook-contracts";
import { z } from "zod";

const scopeSchema = z.tuple([
  z.literal("remote-hook-v1"),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
]);

interface Scope {
  accountId: string;
  projectId: string;
  remoteId: string;
  origin: string;
  forgeRepoId: string;
  operation: RemoteHookFailureOperation;
}
function scopeOf(cause: ExternalCause): Scope | null {
  if (!cause.scopeKey.startsWith('["remote-hook-v1",') || !cause.accountId) return null;
  try {
    const parsed = scopeSchema.safeParse(JSON.parse(cause.scopeKey));
    if (!parsed.success) return null;
    const [, projectId, remoteId, origin, forgeRepoId] = parsed.data;
    const operation = cause.workKind.split(":")[1];
    if (
      operation !== "registerWebhook" &&
      operation !== "updateWebhookEvents" &&
      operation !== "findWebhookRegistration" &&
      operation !== "deleteWebhook"
    )
      return null;
    return { accountId: cause.accountId, projectId, remoteId, origin, forgeRepoId, operation };
  } catch {
    return null;
  }
}

export function isRemoteHookFailureCause(cause: ExternalCause) {
  return scopeOf(cause) !== null;
}

export function isRemoteHookFailureLink(link: BlockedExternalWork) {
  return link.workKind === "remote_hook_reconciles" || link.workKind === "remote_hook_cleanups";
}

function matches(
  cause: ExternalCause,
  target: RemoteHookTarget,
  witness: RemoteHookCredentialWitness,
  operation: RemoteHookFailureOperation,
) {
  const key = remoteHookFailureKey(target, witness, operation);
  return (
    cause.accountId === key.accountId &&
    cause.system === key.system &&
    cause.scopeKey === key.scopeKey &&
    cause.workKind === key.workKind &&
    cause.credentialKey === key.credentialKey
  );
}

async function currentReconcileKey(tx: AppDbOrTx, scope: Scope, cause: ExternalCause) {
  const [remote] = await tx
    .select()
    .from(remotes)
    .where(
      and(
        eq(remotes.id, scope.remoteId),
        eq(remotes.accountId, scope.accountId),
        eq(remotes.projectId, scope.projectId),
        eq(remotes.origin, scope.origin),
        eq(remotes.forgeRepoId, scope.forgeRepoId),
        eq(remotes.state, "attached"),
      ),
    );
  if (!remote) return false;
  try {
    if (remote.gitProvider === "github") {
      const current = await requireRemoteSelection(tx, scope).catch((error: Error) => {
        if (!(error instanceof CoverageChangedError)) throw error;
        return null;
      });
      if (current?.anchor.kind === "github_app") return false;
    }
    const { anchor } = await requireRemoteSelection(tx, scope, "webhook_admin");
    return (
      anchor.kind !== "github_app" &&
      !!anchor.slot &&
      matches(
        cause,
        {
          ...scope,
          repoUrl: remote.repoUrl,
          provider: remote.gitProvider,
        },
        {
          kind: anchor.kind === "pat" ? "git_pat" : "gitlab_bot",
          integrationId: anchor.integrationId,
          lifecycleRevision: anchor.lifecycleRevision,
          accessRevision: anchor.accessRevision,
          slot: anchor.slot,
        },
        scope.operation,
      )
    );
  } catch (error) {
    if (!(error instanceof CoverageChangedError)) throw error;
    return false;
  }
}

function cleanupMatches(row: typeof cleanups.$inferSelect, scope: Scope, cause: ExternalCause) {
  return (
    row.remoteId === scope.remoteId &&
    row.forgeRepoId === scope.forgeRepoId &&
    row.remoteProjectId === scope.projectId &&
    row.accountId === scope.accountId &&
    new URL(row.repoUrl).origin === scope.origin &&
    row.credentialWitness &&
    (scope.operation === "deleteWebhook" ||
      (scope.operation === "findWebhookRegistration" && row.registrationId)) &&
    matches(
      cause,
      { ...scope, provider: row.provider, repoUrl: row.repoUrl },
      row.credentialWitness,
      scope.operation,
    )
  );
}

/** Cause-first only links candidates; claimed workers settle domain outcomes under their CAS. */
export async function settleOutstandingRemoteHookFailure(tx: AppDbOrTx, cause: ExternalCause) {
  const scope = scopeOf(cause);
  if (!scope) return;
  if (scope.operation === "registerWebhook" || scope.operation === "updateWebhookEvents") {
    const [row] = await tx
      .select({ id: reconciles.remoteId })
      .from(reconciles)
      .where(
        and(
          eq(reconciles.remoteId, scope.remoteId),
          eq(reconciles.projectId, scope.projectId),
          or(
            sql`${reconciles.dueAt} IS NOT NULL`,
            sql`${reconciles.claimUntil} > clock_timestamp()`,
          ),
        ),
      );
    if (row && (await currentReconcileKey(tx, scope, cause)))
      await linkBlockedWork(
        tx,
        cause.id,
        { workKind: "remote_hook_reconciles", workId: row.id, projectId: scope.projectId },
        cause.blockedAt ?? new Date(),
      );
    return;
  }
  const rows = await tx
    .select()
    .from(cleanups)
    .where(
      and(
        eq(cleanups.remoteId, scope.remoteId),
        eq(cleanups.accountId, scope.accountId),
        eq(cleanups.remoteProjectId, scope.projectId),
        isNull(cleanups.completedAt),
      ),
    );
  for (const row of rows)
    if (cleanupMatches(row, scope, cause))
      await linkBlockedWork(
        tx,
        cause.id,
        { workKind: "remote_hook_cleanups", workId: row.id, projectId: row.projectId },
        cause.blockedAt ?? new Date(),
      );
}

const causeById = (tx: AppDbOrTx, id: string) =>
  tx.select().from(externalFailureCauses).where(eq(externalFailureCauses.id, id));

export async function lockRemoteHookFailureOwners(
  tx: AppDbOrTx,
  links: readonly BlockedExternalWork[],
) {
  const locked: BlockedExternalWork[] = [],
    skipped: BlockedExternalWork[] = [];
  for (const link of links) {
    const [cause] = await causeById(tx, link.causeId);
    const scope = cause && scopeOf(cause);
    if (!scope) {
      locked.push(link);
      continue;
    }
    const [owner] = await tx
      .select({ id: remotes.id })
      .from(remotes)
      .where(
        and(
          eq(remotes.id, scope.remoteId),
          eq(remotes.projectId, scope.projectId),
          eq(remotes.accountId, scope.accountId),
        ),
      );
    if (!owner) {
      locked.push(link);
      continue;
    }
    if (
      !(await lockOwnersSkipLocked(tx, accounts, [scope.accountId], { rowLock: "no key update" }))
        .locked.length ||
      !(await lockOwnersSkipLocked(tx, projects, [scope.projectId], { rowLock: "no key update" }))
        .locked.length ||
      !(await lockOwnersSkipLocked(tx, remotes, [scope.remoteId], { rowLock: "no key update" }))
        .locked.length
    ) {
      skipped.push(link);
      continue;
    }
    if (link.workKind === "remote_hook_reconciles") {
      if (link.workId !== scope.remoteId) {
        locked.push(link);
        continue;
      }
      const [row] = await tx
        .select({ id: reconciles.remoteId })
        .from(reconciles)
        .where(eq(reconciles.remoteId, link.workId));
      if (!row) {
        locked.push(link);
        continue;
      }
      const result = await lockOwnersSkipLocked(tx, reconciles, [link.workId], {
        idColumn: reconciles.remoteId,
      });
      (result.skipped.length ? skipped : locked).push(link);
    } else {
      const [row] = await tx
        .select({ deletionRequestId: cleanups.deletionRequestId })
        .from(cleanups)
        .where(and(eq(cleanups.id, link.workId), eq(cleanups.remoteId, scope.remoteId)));
      if (!row) {
        locked.push(link);
        continue;
      }
      if (
        row.deletionRequestId &&
        !(await lockOwnersSkipLocked(tx, hardDeletionRequests, [row.deletionRequestId])).locked
          .length
      ) {
        skipped.push(link);
        continue;
      }
      const result = await lockOwnersSkipLocked(tx, cleanups, [link.workId]);
      (result.skipped.length ? skipped : locked).push(link);
    }
  }
  return { locked, skipped };
}

export async function unblockRemoteHookFailureOwners(
  tx: AppDbOrTx,
  links: readonly BlockedExternalWork[],
) {
  const { locked, skipped } = await lockRemoteHookFailureOwners(tx, links);
  await markUnblockPending(tx, skipped);
  const retry = {
    dueAt: dbNow(),
    retryAttempts: 0,
    retryFirstFailedAt: null,
    retryNotBefore: null,
    retryGaveUpAt: null,
    retryLastError: null,
    updatedAt: dbNow(),
  };
  for (const link of locked) {
    const [cause] = await causeById(tx, link.causeId);
    const scope = cause && scopeOf(cause);
    if (!scope) continue;
    if (link.workKind === "remote_hook_reconciles") {
      if (link.workId !== scope.remoteId || !(await currentReconcileKey(tx, scope, cause)))
        continue;
      const [row] = await tx
        .select({ live: sql<boolean>`(${reconciles.claimUntil} > clock_timestamp()) IS TRUE` })
        .from(reconciles)
        .where(eq(reconciles.remoteId, scope.remoteId));
      if (row?.live) {
        await markUnblockPending(tx, [link]);
        continue;
      }
      await tx
        .update(reconciles)
        .set({ ...retry, claimToken: null, claimUntil: null })
        .where(
          and(
            eq(reconciles.remoteId, scope.remoteId),
            eq(reconciles.retryLastError, "external_cause_blocked"),
          ),
        );
      wakeDueWorkJobs(["remote-hook-reconcile"]);
    } else {
      const [row] = await tx
        .select({
          row: cleanups,
          live: sql<boolean>`
        (greatest(${cleanups.claimUntil}, ${cleanups.providerDispatchLeaseUntil}) > clock_timestamp()) IS TRUE`,
        })
        .from(cleanups)
        .where(eq(cleanups.id, link.workId));
      if (
        !row ||
        !cleanupMatches(row.row, scope, cause) ||
        row.row.manualBlock ||
        row.row.manualResolution
      )
        continue;
      if (row.live) {
        await markUnblockPending(tx, [link]);
        continue;
      }
      await tx
        .update(cleanups)
        .set({ ...retry, claimToken: null, claimUntil: null, completedAt: null, outcome: null })
        .where(
          and(
            eq(cleanups.id, link.workId),
            eq(cleanups.retryLastError, "external_cause_blocked"),
            or(eq(cleanups.outcome, "gave_up"), isNull(cleanups.outcome)),
          ),
        );
      wakeDueWorkJobs(["remote-hook-cleanup"]);
    }
  }
}
