import { scalarHookOwner } from "@/server/git/forge-due-sql";
import {
  runForgeDueUnit,
  forgeDueCall,
  forgeDueAdmission,
  settleForgeDueCandidate,
} from "@/server/git/forge-retry";
import {
  isRepositoryRuntimeAsleepOnly,
  isRepositoryRuntimeWaitable,
  ordinaryHookCleanupPredicateSql,
  repositoryReachAccounts,
  repositoryRuntimeNotHeldSql,
} from "@/server/runtime/repository-reach";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import { publicErrorMessage } from "@/server/public-error";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  integrationChangeEvents,
  projectHookCleanups,
  projectHookReconciles,
  projects,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { withoutJit } from "@/server/db/jit";
import { assertCoverageFence } from "@/server/git/connection";
import { pendingIntegrationChangeQuery } from "@/server/integrations/change-events";
import { readProjectPat, type ResolvedGitCredential } from "@/server/git/credentials";
import {
  NoHookCredentialError,
  completeHookCleanup,
  recordHookCleanupTarget,
} from "@/server/git/hook-cleanup";
import { projectHookMode, projectHookSelection } from "./project-hook-mode";
import { createGitProviderForSnapshot } from "@/server/git/provider";
import { reportOrphanedWebhook, setupProjectWebhook } from "@/server/git/webhook-setup";
import {
  captureWebhookSetupAttempt,
  classifyWebhookSetupFailure,
  recordWebhookSetupFailure,
  refineWebhookSetupAttempt,
} from "@/server/git/webhook-setup-failure";
import {
  publishNoticesToConnectedMembers,
  publishProjectChanged,
} from "@/server/engine/user-signals";
import { armProjectHookReconcile } from "./project-hook-demand";
import {
  claimDueRows,
  defineDueClaim,
  completeDueRow,
  type DueWorkJob,
  type DueWorkOutcome,
} from "@/server/scheduler/due-work";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { dueWorkTime } from "@/server/scheduler/due-work-time";

export { armProjectHookReconcile } from "./project-hook-demand";

type HookReconcile = typeof projectHookReconciles.$inferSelect;
type HookCleanup = typeof projectHookCleanups.$inferSelect;
export { loadProjectHookMode } from "./project-hook-mode";

export const projectHookReconcileColumns = {
  externalAdmission: (db: AppDbOrTx, row: HookReconcile, options: { now: Date }) =>
    forgeDueAdmission(db, "project_hook_reconciles", row.projectId, options.now),
  table: projectHookReconciles,
  idColumn: projectHookReconciles.projectId,
  dueColumn: projectHookReconciles.dueAt,
  claimTokenColumn: projectHookReconciles.claimToken,
  rowLock: "update" as const,
  claimUntilColumn: projectHookReconciles.claimUntil,
  retryAttemptsColumn: projectHookReconciles.retryAttempts,
  retryNotBeforeColumn: projectHookReconciles.retryNotBefore,
  retryLastErrorColumn: projectHookReconciles.retryLastError,
  retryFirstFailedAtColumn: projectHookReconciles.retryFirstFailedAt,
  retryGaveUpAtColumn: projectHookReconciles.retryGaveUpAt,
};
export const projectHookCleanupColumns = {
  externalAdmission: (db: AppDbOrTx, row: HookCleanup, options: { now: Date }) =>
    forgeDueAdmission(db, "project_hook_cleanups", row.id, options.now),
  table: projectHookCleanups,
  idColumn: projectHookCleanups.id,
  dueColumn: projectHookCleanups.dueAt,
  claimTokenColumn: projectHookCleanups.claimToken,
  rowLock: "update" as const,
  claimUntilColumn: projectHookCleanups.claimUntil,
  retryAttemptsColumn: projectHookCleanups.retryAttempts,
  retryNotBeforeColumn: projectHookCleanups.retryNotBefore,
  retryLastErrorColumn: projectHookCleanups.retryLastError,
  retryFirstFailedAtColumn: projectHookCleanups.retryFirstFailedAt,
};

/** Consume integration demand and arm affected projects in the same short transaction. */
function githubAppCutoverCandidatesQuery(db: AppDbOrTx, limit: number) {
  return db
    .select()
    .from(integrationChangeEvents)
    .where(
      and(
        eq(integrationChangeEvents.provider, "github_app"),
        isNull(integrationChangeEvents.consumedAt),
      ),
    )
    .orderBy(integrationChangeEvents.id)
    .limit(limit)
    .for("update", { skipLocked: true });
}

export async function consumeGithubAppCutovers(db: AppDb, limit = 100): Promise<number> {
  return db.transaction(async (tx) => {
    const changes = await githubAppCutoverCandidatesQuery(tx, limit);
    const accounts = [...new Set(changes.map((row) => row.accountId))].sort();
    for (const accountId of accounts) {
      const affected = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.accountId, accountId),
            eq(projects.gitProvider, "github"),
            sql`${projects.repoUrl} IS NOT NULL`,
          ),
        )
        .orderBy(projects.id);
      await armProjectHookReconcile(
        tx,
        affected.map((row) => row.id),
      );
    }
    for (const row of changes)
      await tx
        .update(integrationChangeEvents)
        .set({ consumedAt: dbNow() })
        .where(eq(integrationChangeEvents.id, row.id));
    return changes.length;
  });
}

/** A held PAT hook restore rechecks for its runtime this often. */
const HOOK_RESTORE_RUNTIME_WAIT_MS = 10_000;
/** A cleanup whose runtime disappeared mid-call retries this soon, uncharged. */
const HOOK_CLEANUP_RUNTIME_WAIT_MS = 5_000;

/** Commit App cutover under the selected integration fence and the current project identity. */
async function reconcileProjectHookInner(
  db: AppDb,
  row: HookReconcile,
  now?: Date,
): Promise<DueWorkOutcome> {
  const [snapshot] = await db
    .select(projectHookSelection())
    .from(projects)
    .where(eq(projects.id, row.projectId));
  if (!snapshot) return { next: null };
  const desired = await projectHookMode(db, snapshot);
  if (desired.mode === "app") {
    const cleared = await db.transaction(async (tx) => {
      await assertCoverageFence(tx, desired.connection.fence);
      const [project] = await tx
        .select(projectHookSelection())
        .from(projects)
        .where(eq(projects.id, row.projectId))
        .for("no key update");
      if (
        !project ||
        project.repoUrl !== snapshot.repoUrl ||
        project.gitProvider !== snapshot.gitProvider ||
        project.webhookId !== snapshot.webhookId ||
        project.webhookCutoverIntegrationId !== snapshot.webhookCutoverIntegrationId
      )
        return;
      const current = await projectHookMode(tx, project);
      if (
        current.mode !== "app" ||
        current.connection.integrationId !== desired.connection.integrationId ||
        current.connection.fence?.lifecycleRevision !==
          desired.connection.fence?.lifecycleRevision ||
        current.connection.fence?.accessRevision !== desired.connection.fence?.accessRevision
      )
        return;
      const at = await dueWorkTime(tx, now);
      const [claim] = await tx
        .select()
        .from(projectHookReconciles)
        .where(
          and(
            eq(projectHookReconciles.projectId, row.projectId),
            eq(projectHookReconciles.claimToken, row.claimToken ?? ""),
            eq(projectHookReconciles.demandGeneration, row.demandGeneration),
            sql`${projectHookReconciles.claimUntil} > greatest(clock_timestamp(), ${at}::timestamptz)`,
          ),
        )
        .for("update");
      if (!claim) return;
      if (project.webhookId && project.repoUrl && project.gitProvider)
        await recordHookCleanupTarget(tx, {
          accountId: project.accountId,
          projectId: project.id,
          repoUrl: project.repoUrl,
          provider: project.gitProvider,
          hookId: project.webhookId,
        });
      await tx
        .update(projects)
        .set({
          webhookSetupFailure: null,
          webhookCutoverIntegrationId: current.connection.integrationId,
          forgeRepoId: project.forgeRepoId ?? current.connection.forgeRepoId,
        })
        .where(eq(projects.id, project.id));
      return project.webhookSetupFailure !== null;
    });
    if (cleared) await publishNoticesToConnectedMembers(db, snapshot.accountId);
  } else if (desired.mode === "restore") {
    // Restoring the PAT hook reaches the forge through a runtime; App mode above is DB-only.
    const wait = async () => ({
      next: new Date((await dueWorkTime(db, now)).getTime() + HOOK_RESTORE_RUNTIME_WAIT_MS),
      preserveRetry: true,
    });
    if (await isRepositoryRuntimeAsleepOnly(db, snapshot.accountId)) return wait();
    const reconcile = {
      claimToken: row.claimToken ?? "",
      demandGeneration: row.demandGeneration,
      cutoverIntegrationId: snapshot.webhookCutoverIntegrationId,
      now,
    };
    const attempt = await captureWebhookSetupAttempt(db, snapshot, { restore: reconcile });
    let installed;
    try {
      installed = await setupProjectWebhook(db, snapshot, null, {
        credential: "pat",
        reconcile,
        onRepositoryResolved: refineWebhookSetupAttempt(attempt),
      });
    } catch (error) {
      if (
        error instanceof Error &&
        isRuntimeAbsentError(error) &&
        (await isRepositoryRuntimeWaitable(db, snapshot.accountId))
      )
        return wait();
      const code = classifyWebhookSetupFailure(error as Error);
      if (code) {
        await recordWebhookSetupFailure(db, attempt, code);
        await publishProjectChanged(db, snapshot.id);
      }
      throw error;
    }
    await recordWebhookSetupFailure(db, attempt, classifyWebhookSetupFailure(installed));
    await publishProjectChanged(db, snapshot.id);
    if (installed !== "registered") return { retryable: "Public webhook origin is not configured" };
  }
  return { next: null };
}

async function completeHookReconcile(
  db: AppDb,
  row: HookReconcile,
  outcome: DueWorkOutcome,
  now?: Date,
) {
  await db.transaction(async (tx) => {
    const at = await dueWorkTime(tx, now);
    const [current] = await tx
      .select()
      .from(projectHookReconciles)
      .where(
        and(
          eq(projectHookReconciles.projectId, row.projectId),
          eq(projectHookReconciles.claimToken, row.claimToken ?? ""),
          sql`${projectHookReconciles.claimUntil} > greatest(clock_timestamp(), ${at}::timestamptz)`,
        ),
      )
      .for("update");
    if (!current) return;
    await completeDueRow(tx, {
      ...projectHookReconcileColumns,
      id: row.projectId,
      token: row.claimToken ?? "",
      now: at,
      outcome: current.demandGeneration === row.demandGeneration ? outcome : { next: at },
    });
  });
}

/** Delete only the frozen repository's hook. Ambiguous deletes remain retryable. */
async function cleanupProjectHookInner(
  db: AppDb,
  row: HookCleanup,
  now?: Date,
  credential?: ResolvedGitCredential,
): Promise<DueWorkOutcome> {
  try {
    const at = await dueWorkTime(db, now);
    const [live] = await db
      .select({ id: projectHookCleanups.id })
      .from(projectHookCleanups)
      .where(
        and(
          eq(projectHookCleanups.id, row.id),
          isNull(projectHookCleanups.deletionRequestId),
          eq(projectHookCleanups.claimToken, row.claimToken ?? ""),
          sql`${projectHookCleanups.claimUntil} > greatest(clock_timestamp(), ${at}::timestamptz)`,
        ),
      );
    if (!live) return { next: null };
    const resolved = credential ?? (row.projectId ? await readProjectPat(db, row.projectId) : null);
    const provider = await forgeDueCall(
      () => {
        if (!resolved) throw new NoHookCredentialError();
        return createGitProviderForSnapshot(db, {
          accountId: row.accountId,
          provider: row.provider,
          repoUrl: row.repoUrl,
          envelope: resolved.envelope,
          credential: resolved,
          actor: null,
          hookCleanup: { id: row.id, claimToken: row.claimToken ?? "", projectId: row.projectId },
        });
      },
      () => false,
      undefined,
      "deleteWebhook",
    );
    const result = await forgeDueCall(
      () => provider.deleteWebhook(row.hookId),
      (result) => !result.notFound,
    );
    if (result.notFound) throw new Error("Provider did not confirm that the webhook was deleted");
    return { next: null };
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error));
    // A lost runtime is no failure: release the claim and keep the hook pending.
    if (isRuntimeAbsentError(cause) && (await isRepositoryRuntimeWaitable(db, row.accountId)))
      return {
        next: new Date((await dueWorkTime(db, now)).getTime() + HOOK_CLEANUP_RUNTIME_WAIT_MS),
        preserveRetry: true,
      };
    reportOrphanedWebhook(row.projectId ?? "<deleted>", row.repoUrl, row.hookId, cause);
    return { retryable: publicErrorMessage(cause), error: cause };
  }
}

export function createProjectHookReconcileJob(
  db: AppDb,
): DueWorkJob<{ row: HookReconcile; now?: Date }> {
  const claim = defineDueClaim({
    ...projectHookReconcileColumns,
    name: "project-hook-reconcile",
    extraPredicate: sql`${projectHookReconciles.remoteId} is null and ${scalarHookOwner(sql`${projectHookReconciles.projectId}`)}`,
  });
  return {
    planCases: () => claim.planCases(),
    name: "project-hook-reconcile",
    pollMs: 1000,
    concurrency: 2,
    claim: async (connection, { limit, now }) =>
      (await claimDueRows(connection, claim, { limit, now, leaseMs: 180_000 })).map((row) => ({
        row,
        now,
      })),
    run: ({ row, now }) => reconcileProjectHook(db, row, now),
    complete: ({ row, now }, outcome) => completeHookReconcile(db, row, outcome, now),
  };
}
export function createProjectHookCleanupJob(
  db: AppDb,
): DueWorkJob<{ row: HookCleanup; now?: Date; expired: boolean }> {
  const claim = defineDueClaim({
    ...projectHookCleanupColumns,
    name: "project-hook-cleanup",
    // Suppression and repository reach read the claim instant, as the statement does.
    clockBinding: "claim",
    // Hard deletion owns its project's targets once its clock starts, and its registration recoveries.
    // The wake arm in `runtime/repository-reach.ts` shares this predicate.
    extraPredicate: (at) => sql`${ordinaryHookCleanupPredicateSql()}
              AND ${repositoryRuntimeNotHeldSql(repositoryReachAccounts.projectHookCleanup, at)}`,
  });
  return {
    planCases: () => claim.planCases(),
    name: "project-hook-cleanup",
    pollMs: 1000,
    concurrency: 2,
    claim: async (connection, { limit, now }) => {
      if (await claim.idleMiss(connection, now)) return [];
      const result = await withoutJit(connection, async (tx) => {
        const at = await dueWorkTime(tx, now);
        // Cleanup owns expired-lease settlement and clears the frozen hook CAS on abandonment.
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The shared claim SQL writes only this cleanup job's due and lease metadata.
        const claimed = await tx.execute<{
          id: string;
          expired: boolean;
          external_settlement: boolean;
        }>(claim.query(tx, { limit, now, at, leaseMs: 180_000 }));
        if (claimed.rows.length === 0) return [];
        const rows = await tx
          .select()
          .from(projectHookCleanups)
          .where(
            inArray(
              projectHookCleanups.id,
              claimed.rows.map((row) => row.id),
            ),
          );
        const expired = new Set(claimed.rows.filter((row) => row.expired).map((row) => row.id));
        const slow = new Set(
          claimed.rows.filter((row) => row.external_settlement).map((row) => row.id),
        );
        return {
          normal: rows
            .filter((row) => !slow.has(row.id))
            .map((row) => ({ row, now, expired: expired.has(row.id) })),
          slow: [...slow],
          at,
        };
      });
      if (Array.isArray(result)) return result;
      for (const id of result.slow)
        await settleForgeDueCandidate(connection, "project_hook_cleanups", id, result.at);
      // Domain exhaustion settles the frozen hook CAS without synthesizing a provider failure.
      const ready: typeof result.normal = [];
      for (const item of result.normal) {
        if (
          item.row.retryFirstFailedAt &&
          result.at.getTime() >= item.row.retryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS
        ) {
          const error = new Error("Webhook cleanup retries exhausted after 24 hours");
          if (
            await completeHookCleanup(
              connection,
              item.row,
              { retryable: error.message, error },
              result.at,
            )
          )
            reportOrphanedWebhook(
              item.row.projectId ?? "<deleted>",
              item.row.repoUrl,
              item.row.hookId,
              error,
            );
        } else ready.push(item);
      }
      return ready;
    },
    run: ({ row, now, expired }) => {
      if (expired) {
        const error = new Error("Webhook cleanup lease expired without confirmed deletion");
        reportOrphanedWebhook(row.projectId ?? "<deleted>", row.repoUrl, row.hookId, error);
        return Promise.resolve({ retryable: error.message, error });
      }
      return cleanupProjectHook(db, row, now);
    },
    complete: async ({ row, now }, outcome) => {
      await completeHookCleanup(db, row, outcome, now);
    },
  };
}
export function createGithubAppCutoverConsumerJob(db: AppDb): DueWorkJob<{ limit: number }> {
  return {
    planCases: () => [
      {
        key: "github-app-cutover-consumer:probe",
        selectiveOn: ["provider"],
        build: (db) => pendingIntegrationChangeQuery(db, "github_app").getSQL(),
      },
      {
        key: "github-app-cutover-consumer:claim",
        selectiveOn: ["provider"],
        build: (db) => githubAppCutoverCandidatesQuery(db, 4).getSQL(),
      },
    ],
    name: "github-app-cutover-consumer",
    pollMs: 1000,
    concurrency: 1,
    // Run only when demand exists, so an idle tick opens no transaction.
    claim: async (connection, { limit }) => {
      const [pending] = await pendingIntegrationChangeQuery(connection, "github_app");
      return pending ? [{ limit }] : [];
    },
    run: async ({ limit }) => {
      await consumeGithubAppCutovers(db, limit);
      return { next: null };
    },
    complete: async () => {
      /* Consumption commits with the producer demand. */
    },
  };
}

export async function reconcileProjectHook(
  db: AppDb,
  row: HookReconcile,
  now?: Date,
): Promise<DueWorkOutcome> {
  return runForgeDueUnit(
    db,
    "project_hook_reconciles",
    row.projectId,
    () => reconcileProjectHookInner(db, row, now),
    now,
    {
      leaseToken: row.claimToken ?? undefined,
      generation: row.demandGeneration,
    },
  );
}

export async function cleanupProjectHook(
  db: AppDb,
  row: HookCleanup,
  now?: Date,
  credential?: ResolvedGitCredential,
): Promise<DueWorkOutcome> {
  return runForgeDueUnit(
    db,
    "project_hook_cleanups",
    row.id,
    () => cleanupProjectHookInner(db, row, now, credential),
    now,
    {
      leaseToken: row.claimToken ?? undefined,
    },
  );
}
