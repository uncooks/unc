import { PINNED_PR_PREFIX } from "@/server/engine/results/pinned-pr-key";
import { recoveryVersion } from "./repository-conflict";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull, sql, or, inArray, isNotNull } from "drizzle-orm";

import {
  agents,
  tasks,
  taskStates,
  projects,
  projectGitRemotes as remotes,
} from "@/server/db/schema";
import { readCodeTargetRecoveryClosedOwner } from "@/server/engine/code-target-launch";
import type { Tx } from "@/server/task-state/tx";
import { outstandingTaskWork } from "./backfill-evidence";
import { pendingWork } from "./backfill-fence";
import { digest, matchesClone } from "./legacy-authority";
import { executionGitRepository } from "./verified-repository-owner";
import { effectiveGitRepoUrl } from "./repo-url";
import { remoteConnections } from "./remote-connection";

export function stale(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: "Repository setup changed. Reload and verify again.",
  });
}

export async function lockRemoteSettings(
  tx: Tx,
  owner: { accountId: string; projectId: string },
  expected?: string,
) {
  const [project] = await tx
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.id, owner.projectId),
        eq(projects.accountId, owner.accountId),
        isNull(projects.canvasDeletionStartedAt),
      ),
    )
    .for("update");
  if (!project) throw new TRPCError({ code: "NOT_FOUND" });
  const rows = await tx
    .select()
    .from(remotes)
    .where(and(eq(remotes.accountId, owner.accountId), eq(remotes.projectId, owner.projectId)))
    .orderBy(remotes.id)
    .for("update");
  const version = settingsVersion(owner.projectId, rows);
  if (expected !== undefined && version !== expected) stale();
  return {
    project,
    rows: rows.filter((r) => r.state !== "retired"),
    history: rows.filter((r) => r.state === "retired"),
    version,
  };
}

type Remote = typeof remotes.$inferSelect;
type Settings = Awaited<ReturnType<typeof lockRemoteSettings>>;

// Tombstones advance the version even on an empty → attached → empty round trip.
function settingsVersion(projectId: string, rows: Remote[]) {
  return digest([
    projectId,
    rows.map((r) => [
      r.id,
      r.name,
      r.state,
      r.isDefault,
      r.defaultBranch,
      r.repoUrl,
      r.forgeRepoId,
      r.updatedAt,
    ]),
  ]);
}

export async function remoteViews(
  tx: Tx,
  accountId: string,
  allowRecovery: boolean,
  projectId?: string,
) {
  const owners = await tx
    .select({ id: projects.id, slug: projects.slug })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, accountId),
        projectId ? eq(projects.id, projectId) : undefined,
        isNull(projects.canvasDeletionStartedAt),
      ),
    )
    .orderBy(projects.position, projects.id);
  if (!owners.length && projectId) throw new TRPCError({ code: "NOT_FOUND" });
  const rows = await tx
    .select()
    .from(remotes)
    .where(
      and(
        eq(remotes.accountId, accountId),
        inArray(
          remotes.projectId,
          owners.map((p) => p.id),
        ),
      ),
    )
    .orderBy(remotes.id);
  const visible = rows.filter((r) => r.state !== "retired");
  const connections = await remoteConnections(
    tx,
    visible.map(({ accountId, projectId, id }) => ({ accountId, projectId, remoteId: id })),
  );
  const byId = new Map(visible.map((r, i) => [r.id, connections[i]]));
  const groups = Map.groupBy(rows, (r) => r.projectId);
  return owners.map((project) => {
    const all = groups.get(project.id) ?? [];
    const active = all.filter((r) => r.state !== "retired");
    return {
      projectId: project.id,
      slug: project.slug,
      version: settingsVersion(project.id, all),
      defaultRemoteId: active.find((r) => r.isDefault)?.id ?? null,
      remotes: active.map((remote) => {
        const {
          id,
          name,
          repoUrl,
          gitProvider,
          origin,
          forgeRepoId,
          defaultBranch,
          state,
          isDefault,
        } = remote;
        const conflicted = remote.repositoryConflictRevision !== null;
        const connection = byId.get(id) ?? null;
        return {
          id,
          name,
          repoUrl,
          gitProvider,
          origin,
          forgeRepoId,
          defaultBranch,
          state,
          isDefault,
          conflicted,
          recoveryVersion: allowRecovery ? recoveryVersion(remote) : null,
          connection:
            conflicted && connection
              ? { ...connection, ready: false, sshReady: false }
              : connection,
        };
      }),
    };
  });
}

function hookOwned(r: Remote | typeof projects.$inferSelect) {
  return (
    r.webhookId !== null ||
    r.webhookSecret !== null ||
    r.webhookIntegrationId !== null ||
    r.webhookReplacementPendingAt !== null ||
    r.webhookCutoverIntegrationId !== null ||
    r.webhookSetupFailure !== null ||
    r.webhookBotDenied !== null ||
    r.webhookEventsVersion !== 0
  );
}

// Reuse the offline unresolved-work predicates. A project-scoped journal with
// no repository key blocks the project. Account-wide work without an owner
// blocks that account until repository-scoped reconciliation is available.
function pendingScope({ projectId, accountId, origin, repoUrl, forgeRepoId, gitProvider }: Remote) {
  const host = new URL(origin).host;
  const publicationHost = new URL(effectiveGitRepoUrl(repoUrl)).host;
  return sql`with installations as (select external_id from account_integrations where account_id=${accountId} and provider='github_app'),
    project_hook_cleanups as (select * from project_hook_cleanups where project_id=${projectId}),
    github_app_installation_reconciles as (select * from github_app_installation_reconciles where installation_id in (select * from installations)),
    integration_change_events as (select * from integration_change_events where account_id=${accountId}),
    project_hook_reconciles as (select * from project_hook_reconciles where project_id=${projectId}),
    project_webhook_reconciles as (select * from project_webhook_reconciles where project_id=${projectId}),
    project_webhook_registrations as (select * from project_webhook_registrations where project_id=${projectId}),
    webhook_deliveries as (select * from webhook_deliveries where project_id=${projectId} or installation_id in (select * from installations)),
    integration_inbox_deliveries as (select * from integration_inbox_deliveries where account_id=${accountId}),
    integration_outbox as (select * from integration_outbox where account_id=${accountId}),
    forge_identity_prompts as (select * from forge_identity_prompts where account_id=${accountId} and host=${host} and repo_id=${forgeRepoId}),
    forge_tag_confirmations as (select * from forge_tag_confirmations where account_id=${accountId}),
    forge_ci_head_states as (select * from forge_ci_head_states where account_id=${accountId} and host=${host} and forge_repo_id=${forgeRepoId}),
    pr_reconciles as (select * from pr_reconciles where project_id=${projectId}),
    provider_event_receipts as (select * from provider_event_receipts where project_id=${projectId}),
    result_member_merge_commands as (select * from result_member_merge_commands where project_id=${projectId}),
    forge_self_operations as (select op.* from forge_self_operations op where op.account_id=${accountId} and op.repo_id=${forgeRepoId}
      and ((op.host=${host} and coalesce(op.owner_key,'') not like ${PINNED_PR_PREFIX + "%"}) or
        (op.host=${publicationHost} and op.owner_key like ${PINNED_PR_PREFIX + "%"} and op.provider=${gitProvider} and not exists (
          select 1 from tasks t where t.id=op.task_id and t.project_id=op.pr_evidence->>'projectId'
          and t.project_id<>${projectId}))))`;
}

// Home project and execution owner differ on linked read-only checkouts.
async function executionClaims(tx: Tx, remote: Remote) {
  const candidates = await tx
    .select({
      taskId: agents.taskId,
      snapshot: agents.executionRepo,
      worktree: agents.worktreePath,
      pid: agents.pid,
      pending: agents.workspaceCleanClaimId,
      unconfirmed: agents.processUnconfirmedAt,
    })
    .from(agents)
    .where(
      or(
        eq(agents.executionProjectId, remote.projectId),
        sql`${agents.executionRepo}->>'projectId'=${remote.projectId}`,
      ),
    )
    .orderBy(agents.id);
  return candidates.filter(({ snapshot }) => {
    if (!snapshot) return true;
    if (snapshot.kind === "scratch") return false;
    const owner = executionGitRepository(snapshot)?.verifiedOwner;
    if (owner)
      return (
        owner.provider === remote.gitProvider &&
        owner.forgeOrigin === remote.origin &&
        owner.repositoryId === remote.forgeRepoId
      );
    if (snapshot.verifiedOwner) return true;
    try {
      return matchesClone(remote, effectiveGitRepoUrl(snapshot.repoUrl), snapshot.gitProvider);
    } catch {
      // Ambiguous historical ownership must be reconciled before retirement.
      return true;
    }
  });
}

async function taskBlocker(tx: Tx, remote: Remote) {
  const claims = await executionClaims(tx, remote);
  const related = or(
    eq(tasks.remoteId, remote.id),
    and(
      eq(tasks.projectId, remote.projectId),
      isNull(tasks.remoteId),
      or(eq(tasks.deliveryCode, "required"), isNotNull(tasks.codeTarget)),
    ),
    inArray(
      tasks.id,
      claims.map((c) => c.taskId),
    ),
  );
  // Take the locks before reading dependent rows in a fresh statement.
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(related)
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK);
  const work = await tx
    .select({
      id: tasks.id,
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      archived: tasks.errorArchivedAt,
      codeTarget: tasks.codeTarget,
      outstanding: outstandingTaskWork,
      pending: sql<boolean>`exists(select from git_push_requests where task_id=${tasks.id} and (state not in ('succeeded','failed') or link_change_pending))
      or exists(select from artifacts where task_id=${tasks.id} and
        (ci_next_check_at is not null or ci_claim_token is not null or mergeability_next_check_at is not null or mergeability_claim_token is not null))
      -- Match task-repository-preflight.sql: a root send can outlive its subscription.
      or exists(select from integration_outbox where task_id=${tasks.id} and op='create_root'
        and status not in ('sent','superseded') and resolution is distinct from 'dismissed')
      or exists(select from task_subscriptions where task_id=${tasks.id} and (status='pending_root' or
        (status in ('open','reopenable') and least(expires_at,hard_expires_at)>now())))`,
    })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(related);
  for (const t of work) {
    if (t.outstanding || t.pending)
      return "Settle pending task publication, effects, subscriptions and cleanup first.";
    if (
      t.phase !== "closed" ||
      !(t.outcome === "abandoned" || (t.outcome === "error" && t.archived)) ||
      (t.codeTarget && (await readCodeTargetRecoveryClosedOwner(tx, t.id)))
    )
      return "Close live, queued or resumable tasks using this repository, including linked work.";
  }
  if (
    claims.some(
      (c) => c.worktree !== "" || c.pid !== null || c.pending !== null || c.unconfirmed !== null,
    )
  )
    return "Finish workspace cleanup for this repository, including linked agents.";
  return null;
}

export async function removalBlockers(tx: Tx, settings: Settings, row: Remote) {
  const blockers: string[] = [];
  if (row.isDefault && settings.rows.some((r) => r.state === "attached" && r.id !== row.id))
    blockers.push("Choose another default remote first.");
  if (row.forgeAutomation || settings.project.forgeAutomation)
    blockers.push("Disconnect Forge automation before removal.");
  if (hookOwned(row) || hookOwned(settings.project))
    blockers.push("Resolve webhook registration and teardown before removal.");
  const task = await taskBlocker(tx, row);
  if (task) blockers.push(task);
  const [pending] = (await pendingWork(tx, pendingScope(row))).rows;
  if (pending) blockers.push("Finish or reconcile pending " + pending.kind + " before removal.");
  return blockers;
}
