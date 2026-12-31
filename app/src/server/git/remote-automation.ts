import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { projectHookReconciles, projects } from "@/server/db/schema";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { createRemoteDeletion, type RemoteDeletionOwner } from "@/server/engine/remote-deletion";
import {
  publishNoticesToConnectedMembers,
  publishProjectChanged,
} from "@/server/engine/user-signals";
import { createIntegrationLoopSeedJob } from "@/server/integrations/routing/loop-seeds";
import { createGithubAppInstallationReconcileJob } from "@/server/scheduler/due-work-jobs";
import type { DueWorkPassJob } from "@/server/scheduler/due-work";
import { idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { withPublicationBatch } from "@/server/replica/publication-batch";
import { bumpInstallationReconcile } from "./github-app/reconcile-pending";

import { remoteLifecycle } from "./remote-lifecycle";
import { remoteHookDemand } from "./remote-hook-runtime";
import { recoverHookJournals, remoteHookJournalEndQuery } from "./remote-hook-cleanup";
import {
  createRemoteHookChangeConsumerJob,
  createRemoteHookCleanupExpiryJob,
  createRemoteHookCleanupJob,
  createRemoteHookReconcileJob,
  type HeldRemoteHookScope,
} from "./remote-hook-jobs";

const journal: DueWorkPassJob = {
  name: "remote-hook-journal",
  pollMs: 5000,
  concurrency: 1,
  planCases: () => [
    {
      key: "remote-hook-journal:resume",
      selectiveOn: ["project_webhook_registrations.created_at"],
      build: (db) => remoteHookJournalEndQuery(db).getSQL(),
    },
  ],
  async claim(db, { limit }, signal) {
    return { worked: await recoverHookJournals(db, limit, signal) };
  },
};
function permissionRefreshSql(limit: number, lock = true) {
  return sql`
      select i.external_id id from account_integrations i join accounts a on a.id=i.account_id
      left join github_app_installation_reconciles r on r.installation_id=i.external_id
      where i.provider='github_app' and i.external_id is not null and i.disabled_at is null and a.deletion_started_at is null
        and (r.installation_id is null or (r.generation=r.reconciled_generation and r.due_at is null
          and r.claim_token is null and r.retry_gave_up_at is null and r.updated_at < now()-interval '10 minutes'))
        and coalesce(i.config#>>'{capabilities,permissionsCheckedAt}',i.config#>>'{capabilities,checkedAt}','-infinity')::timestamptz < now()-interval '16 hours'
      order by i.external_id limit ${limit}
      ${lock ? sql`for no key update of a skip locked for update of i skip locked` : sql.empty()}`;
}

const permissions: DueWorkPassJob = {
  name: "remote-app-permission-refresh",
  pollMs: 60000,
  concurrency: 1,
  planCases: () => [
    {
      key: "remote-app-permission-refresh:claim",
      selectiveOn: ["account_integrations.provider", "account_integrations.external_id"],
      build: () => permissionRefreshSql(1),
    },
  ],
  async claim(db, { limit }, signal) {
    if (idleClaimProbe(db) && !(await db.execute(permissionRefreshSql(1, false))).rows.length)
      return { worked: false };
    signal?.throwIfAborted();
    return db.transaction(async (tx) => {
      const rows = await tx.execute<{ id: string }>(permissionRefreshSql(limit));
      for (const row of rows.rows)
        await bumpInstallationReconcile(tx, row.id, { inlineReconcile: false });
      return { worked: rows.rows.length > 0 };
    });
  },
};

/** @public Construct only at the joint switch. Does not install any job or route. */
export function createRemoteAutomation<W, P>(db: AppDb, owner?: RemoteDeletionOwner<W, P>) {
  return owner === undefined
    ? composeAutomation(db, repositoryDeletionOwner(db))
    : composeAutomation(db, owner);
}

function reconcileWithPublication(
  db: AppDb,
  dependencies: Parameters<typeof createRemoteHookReconcileJob>[1],
  held?: HeldRemoteHookScope,
) {
  const reconcile = createRemoteHookReconcileJob(db, dependencies, held);
  return {
    ...reconcile,
    async complete(...args: Parameters<typeof reconcile.complete>) {
      await reconcile.complete(...args);
      const { projectId } = args[0].row;
      const [project] = await db
        .select({ accountId: projects.accountId })
        .from(projects)
        .where(eq(projects.id, projectId));
      if (project) await publishNoticesToConnectedMembers(db, project.accountId);
      await publishProjectChanged(db, projectId);
    },
  };
}

export async function runHeldRemoteHookPassesForE2e(db: AppDb, scope: HeldRemoteHookScope) {
  const job = reconcileWithPublication(db, remoteLifecycle(), scope);
  const items = await job.claim(db, { limit: scope.demands.length });
  if (!items.length) return [];
  await withPublicationBatch(db, async () => {
    for (const item of items) await job.complete(item, await job.run(item));
  });
  const settled = await db
    .select({
      remoteId: projectHookReconciles.remoteId,
      demandGeneration: projectHookReconciles.demandGeneration,
    })
    .from(projectHookReconciles)
    .where(
      and(
        eq(projectHookReconciles.projectId, scope.projectId),
        inArray(
          projectHookReconciles.remoteId,
          items.map(({ row }) => row.remoteId),
        ),
        isNull(projectHookReconciles.claimToken),
      ),
    );
  if (
    !items.every(({ row }) =>
      settled.some(
        ({ remoteId, demandGeneration }) =>
          row.remoteId === remoteId && row.demandGeneration === demandGeneration,
      ),
    )
  )
    throw new Error("Held remote hook pass did not settle its generation");
  return items.map(({ row: { remoteId, demandGeneration } }) => ({ remoteId, demandGeneration }));
}

function composeAutomation<W, P>(db: AppDb, owner: RemoteDeletionOwner<W, P>) {
  const deletion = createRemoteDeletion(db, owner);
  const { cleanup, registration } = remoteLifecycle();
  const reconcile = reconcileWithPublication(db, { cleanup, registration });
  const remove = createRemoteHookCleanupJob(db, cleanup.worker);
  return {
    deletion,
    registration,
    cleanup,
    jobs: {
      journal,
      permissions,
      installation: createGithubAppInstallationReconcileJob(db),
      changes: createRemoteHookChangeConsumerJob(),
      expiry: createRemoteHookCleanupExpiryJob(),
      reconcile,
      cleanup: {
        ...remove,
        async complete(...args: Parameters<typeof remove.complete>) {
          await remove.complete(...args);
          await publishNoticesToConnectedMembers(db, args[0].row.accountId);
          if (args[0].row.remoteProjectId)
            await publishProjectChanged(db, args[0].row.remoteProjectId);
        },
      },
      forge: createIntegrationLoopSeedJob(db, "remote-forge"),
      slack: createIntegrationLoopSeedJob(db, "slack"),
      deletion: deletion.job,
    },
    reconnect: async (runtimeId: string, now = new Date()) => {
      if (await db.transaction((tx) => remoteHookDemand(tx, runtimeId, now, false)))
        wakeDueWorkJobs([reconcile.name, remove.name, deletion.job.name]);
    },
  };
}
