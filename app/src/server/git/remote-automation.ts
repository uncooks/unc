import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { replyDeletionDemand } from "@/server/integrations/forge/deletion-replies";
import { accountDeletionProcedure } from "@/server/trpc/routers/account";
import { projectDeletionProcedure } from "@/server/trpc/routers/project";
import { deletionHooks } from "@/server/trpc/routers/deletion-hooks";
import { router } from "@/server/trpc/init";
import type { HardDeletionInput } from "@/server/engine/hard-deletion";
import { projects } from "@/server/db/schema";
import { eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { createRemoteDeletion, type RemoteDeletionOwner } from "@/server/engine/remote-deletion";
import {
  publishNoticesToConnectedMembers,
  publishProjectChanged,
} from "@/server/engine/user-signals";
import {
  createIntegrationLoopSeedJob,
  createSeedCatchUp,
} from "@/server/integrations/routing/loop-seeds";
import { runtimeInAccountSql } from "@/server/runtime/ownership";
import { repositoryIdlePoll } from "@/server/runtime/idle";
import { REPOSITORY_BOUND_HOOKS_CAPABILITY as capability } from "@/server/runtime/protocol";
import { repositoryServingRuntimeSql } from "@/server/runtime/repository-reach";
import { createGithubAppInstallationReconcileJob } from "@/server/scheduler/due-work-jobs";
import type { DueWorkPassJob } from "@/server/scheduler/due-work";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import type { Tx } from "@/server/task-state/tx";
import { createProjectRemotesRouter } from "@/server/trpc/routers/project-remotes";
import { bumpInstallationReconcile } from "./github-app/reconcile-pending";
import { inspectOriginalHook } from "./backfill-hook";
import { cleanup, registration } from "./remote-lifecycle";
import { resolveRemoteHookCleanupWitness } from "./remote-hook-dispatch";
import { recoverHookJournals } from "./remote-hook-cleanup";
import {
  createRemoteHookChangeConsumerJob,
  createRemoteHookCleanupExpiryJob,
  createRemoteHookCleanupJob,
  createRemoteHookReconcileJob,
  remoteHookRuntimeDemand,
  seedRemoteHookReconciles,
} from "./remote-hook-jobs";

const witness = { resolveCleanupWitness: resolveRemoteHookCleanupWitness };

async function hookDemand(tx: Tx, runtimeId: string, now: Date, quiet: boolean) {
  const candidates = await tx.execute<{
    accountId: string;
    projectId: string;
    remoteId: string;
    request: string | null;
    busy: boolean;
  }>(sql`
    with demand as (
      select remote_id, null::text request, claim_until > ${now} busy
        from remote_hook_reconciles where due_at is not null or claim_token is not null
      union all select remote_id,deletion_request_id, greatest(claim_until,provider_dispatch_lease_until) > ${now}
        from project_hook_cleanups where remote_id is not null and (completed_at is null or provider_dispatch_lease_until > ${now})
      union all select remote_id,null::text,true from project_webhook_registrations
        where remote_id is not null and provider_dispatch_lease_until > ${now}
    )
    select r.account_id "accountId",r.project_id "projectId",r.id "remoteId",d.request,d.busy
    from demand d join project_git_remotes r on r.id=d.remote_id join projects p on p.id=r.project_id
    where ((p.git_upgrade is null or d.request is not null) and ${repositoryServingRuntimeSql(sql`r.account_id`, null, now, capability)}=${runtimeId})
      or (${quiet} and d.busy and exists (select from runtimes sender
          where sender.id=${runtimeId} and ${runtimeInAccountSql("sender", sql`r.account_id`)}
          and ${capability}=any(sender.capabilities)))
  `);
  for (const { accountId, projectId, remoteId, request, busy } of candidates.rows) {
    if (quiet && busy) return true;
    if (
      await remoteHookRuntimeDemand(tx, { accountId, projectId, remoteId }, now, {
        ...witness,
        deletionRequestId: request ?? undefined,
      })
    )
      return true;
  }
  return replyDeletionDemand(tx, runtimeId, now, quiet);
}

const journal: DueWorkPassJob = {
  name: "remote-hook-journal",
  pollMs: 5000,
  concurrency: 1,
  planCases: () => [],
  async claim(db, { limit }) {
    return { worked: await recoverHookJournals(db, limit) };
  },
};
const permissions: DueWorkPassJob = {
  name: "remote-app-permission-refresh",
  pollMs: 60000,
  concurrency: 1,
  planCases: () => [],
  claim: (db, { limit }) =>
    db.transaction(async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
      select i.external_id id from account_integrations i join accounts a on a.id=i.account_id
      left join github_app_installation_reconciles r on r.installation_id=i.external_id
      where i.provider='github_app' and i.external_id is not null and i.disabled_at is null and a.deletion_started_at is null
        and (r.installation_id is null or (r.generation=r.reconciled_generation and r.due_at is null
          and r.claim_token is null and r.retry_gave_up_at is null and r.updated_at < now()-interval '10 minutes'))
        and coalesce(i.config#>>'{capabilities,permissionsCheckedAt}',i.config#>>'{capabilities,checkedAt}','-infinity')::timestamptz < now()-interval '16 hours'
      order by i.external_id limit ${limit} for no key update of a skip locked for update of i skip locked`);
      for (const row of rows.rows)
        await bumpInstallationReconcile(tx, row.id, { inlineReconcile: false });
      return { worked: rows.rows.length > 0 };
    }),
};

/** @public Construct after stopped-writer verification. Does not install any job or route. */
export function createRemoteAutomation<W, P>(db: AppDb, owner?: RemoteDeletionOwner<W, P>) {
  return owner === undefined
    ? composeAutomation(db, repositoryDeletionOwner(db))
    : composeAutomation(db, owner);
}
function composeAutomation<W, P>(db: AppDb, owner: RemoteDeletionOwner<W, P>) {
  const deletion = createRemoteDeletion(db, owner);
  const removeTenant = (connection: AppDb, input: HardDeletionInput) => {
    if (connection !== db) throw new Error("Deletion database mismatch");
    return deletion.remove(input);
  };
  const procedures = {
    project: router({ deleteForAccount: projectDeletionProcedure(removeTenant) }),
    account: router({ delete: accountDeletionProcedure(removeTenant) }),
    hooks: router(deletionHooks),
  };
  const reconcile = createRemoteHookReconcileJob(db, { cleanup, registration });
  const remove = createRemoteHookCleanupJob(db, cleanup.worker, witness);
  const idle = repositoryIdlePoll(hookDemand);
  return {
    router: createProjectRemotesRouter((tx, ref) => owner.pending(tx, ref)),
    deletion: { ...deletion, procedures },
    registration,
    cleanup,
    idle,
    inspectOriginalHook,
    seed: (accountId: string) => db.transaction((tx) => seedRemoteHookReconciles(tx, accountId)),
    catchUp: {
      forge: createSeedCatchUp(db, "remote-forge"),
      slack: createSeedCatchUp(db, "slack"),
    },
    jobs: {
      journal,
      permissions,
      installation: createGithubAppInstallationReconcileJob(db),
      changes: createRemoteHookChangeConsumerJob(witness),
      expiry: createRemoteHookCleanupExpiryJob(),
      reconcile: {
        ...reconcile,
        async complete(...args: Parameters<typeof reconcile.complete>) {
          await reconcile.complete(...args);
          const [project] = await db
            .select({ accountId: projects.accountId })
            .from(projects)
            .where(eq(projects.id, args[0].row.projectId));
          if (project) await publishNoticesToConnectedMembers(db, project.accountId);
          await publishProjectChanged(db, args[0].row.projectId);
        },
      },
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
      if (await db.transaction((tx) => hookDemand(tx, runtimeId, now, false)))
        wakeDueWorkJobs([reconcile.name, remove.name, deletion.job.name]);
    },
  };
}
