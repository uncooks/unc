import { pendingRepositoryPushSql } from "@/server/engine/retention/task-retention-gate";
import { PINNED_PR_PREFIX, pinnedWritePendingSql } from "@/server/engine/results/pinned-pr-key";
import { recoveryVersion } from "./repository-conflict";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull, sql, or, inArray } from "drizzle-orm";

import {
  projectHookCleanups as cleanups,
  agents,
  tasks,
  taskStates,
  projects,
  projectGitRemotes as remotes,
} from "@/server/db/schema";
import { readCodeTargetRecoveryClosedOwner } from "@/server/engine/code-target-launch";
import type { Tx } from "@/server/task-state/tx";

import { liveRecoveryBinding } from "./forge-due-sql";
import { pendingWork } from "./pending-repository-work";
import { legacyOriginId, matchesClone } from "./legacy-authority";
import { executionGitRepository } from "./verified-repository-owner";
import {
  effectiveGitRepoUrl,
  repositoryCoordinates,
  repositoryIdentityKey,
  sameRepositoryUrl,
} from "./repo-url";
import { assertRemoteCoverageHeld, remoteConnections } from "./remote-connection";
import { hasPendingForgeRepositoryFacts } from "@/server/integrations/forge/staged-repository-facts";
import { settingsVersion, type lockRemoteSettings } from "./remote-settings-lock";

export { lockRemoteSettings, stale } from "./remote-settings-lock";

type Remote = typeof remotes.$inferSelect;
type Settings = Awaited<ReturnType<typeof lockRemoteSettings>>;

/** The reservation key of a URL, or null when it names no repository. */
function urlKey({ repoUrl, gitProvider }: Pick<Remote, "repoUrl" | "gitProvider">) {
  return repositoryIdentityKey(repoUrl, gitProvider)?.toLowerCase() ?? null;
}

/** URL comparison for rows without a repository ID. It finds work to settle, never proves identity. */
function namesRepository(remote: Remote, repoUrl: string) {
  if (repoUrl === remote.repoUrl) return true;
  const key = urlKey(remote);
  return key !== null && key === urlKey({ repoUrl, gitProvider: remote.gitProvider });
}

/** Conversion stores the row ID as the origin of a URL it cannot parse. Work checks need the real one. */
function withTransportOrigin(remote: Remote): Remote {
  if (remote.forgeRepoId) return remote;
  try {
    const { origin } = repositoryCoordinates(effectiveGitRepoUrl(remote.repoUrl));
    return { ...remote, origin };
  } catch {
    return remote;
  }
}

/** Every spelling of the repository URL that work in this project recorded. */
async function recordedUrls(tx: Tx, remote: Remote) {
  if (remote.forgeRepoId) return [remote.repoUrl];
  const legacy = sql`t.project_id=${remote.projectId} and t.remote_id is null`;
  const { rows } = await tx.execute<{ url: string }>(sql`
    select code_target#>>'{repository,repoUrl}' url from tasks t where ${legacy}
    union select p.repo_url from git_push_requests p join tasks t on t.id=p.task_id where ${legacy}
    union select e.payload->>'repoUrl' from task_effects e join tasks t on t.id=e.task_id where ${legacy}
    union select e.payload#>>'{repository,repoUrl}' from task_effects e join tasks t on t.id=e.task_id where ${legacy}
    union select repo_id from pr_reconciles where project_id=${remote.projectId}`);
  const urls = rows.map((row) => row.url).filter((url) => url && namesRepository(remote, url));
  return [...new Set([remote.repoUrl, ...urls])];
}

/**
 * Removed rows whose work must settle before their repository is attached again.
 * `repo` is the proven repository, or a row without a repository ID.
 */
export function matchingHistory(
  history: Remote[],
  repo: Pick<Remote, "repoUrl" | "gitProvider" | "origin" | "forgeRepoId">,
) {
  const key = urlKey(repo);
  return history.filter(
    (r) =>
      (key !== null && (r.repoUrlKey === key || (!r.forgeRepoId && urlKey(r) === key))) ||
      (repo.forgeRepoId !== null &&
        r.origin === repo.origin &&
        r.gitProvider === repo.gitProvider &&
        r.forgeRepoId === repo.forgeRepoId),
  );
}

export async function orphanedHooks(
  tx: Tx,
  accountId: string,
  projectIds: string[],
  rows: Remote[],
) {
  const remoteIds = new Set<string>();
  const historicalProjects = new Set<string>();
  if (!projectIds.length) return { remoteIds, historicalProjects };
  const abandoned = await tx
    .select({
      remoteId: cleanups.remoteId,
      projectId: cleanups.projectId,
      repoUrl: cleanups.repoUrl,
      provider: cleanups.provider,
    })
    .from(cleanups)
    .where(
      and(
        eq(cleanups.accountId, accountId),
        inArray(cleanups.projectId, projectIds),
        eq(cleanups.outcome, "gave_up"),
      ),
    );
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const item of abandoned) {
    if (item.remoteId) {
      remoteIds.add(item.remoteId);
      continue;
    }
    if (!item.projectId) continue;
    // Unbound custody belongs to the original conversion, never a later
    // attachment that happens to use the same path or name.
    const original = byId.get(legacyOriginId({ accountId, projectId: item.projectId }));
    if (
      original &&
      original.gitProvider === item.provider &&
      (original.repoUrl === item.repoUrl ||
        sameRepositoryUrl(original.repoUrl, item.repoUrl, item.provider))
    )
      remoteIds.add(original.id);
    else historicalProjects.add(item.projectId);
  }
  return { remoteIds, historicalProjects };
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
  const orphaned = await orphanedHooks(
    tx,
    accountId,
    owners.map((p) => p.id),
    rows,
  );
  const visible = rows.filter((r) => r.state !== "retired");
  const connections = await remoteConnections(
    tx,
    visible.map(({ accountId, projectId, id }) => ({ accountId, projectId, remoteId: id })),
  );
  const byId = new Map(visible.map((r, i) => [r.id, connections[i]]));
  const groups = Map.groupBy(rows, (r) => r.projectId);
  return owners.map((project) => {
    const all = groups.get(project.id) ?? [];
    const warnings = all
      .filter(
        (r) =>
          r.state === "retired" &&
          // Any member can verify a quarantined row, so any member sees what that left behind.
          (allowRecovery || !r.forgeRepoId) &&
          orphaned.remoteIds.has(r.id),
      )
      .map((r) =>
        all.some((other) => other.id !== r.id && other.name === r.name)
          ? r.name + " (previous attachment)"
          : r.name,
      );
    if (allowRecovery && orphaned.historicalProjects.has(project.id))
      warnings.push("historical project hooks");
    const active = all.filter((r) => r.state !== "retired");
    return {
      projectId: project.id,
      slug: project.slug,
      version: settingsVersion(project.id, all),
      ...(warnings.length ? { orphanedHooks: warnings } : {}),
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

function matchesPublication(remote: Remote) {
  const route = URL.parse(remote.origin) ? effectiveGitRepoUrl(remote.repoUrl) : remote.repoUrl;
  const root = route.replace(/(\.git)?\/?$/i, "");
  const prefix = root + (remote.gitProvider === "github" ? "/pull/" : "/-/merge_requests/");
  return remote.gitProvider === "github"
    ? sql`starts_with(lower(p.provider_pull_request_url),lower(${prefix}::text))`
    : sql`starts_with(p.provider_pull_request_url,${prefix})`;
}

// The coverage/account fence makes ownership stable across receipt, inbox and outbox handoffs.
export function pendingScope(row: Remote, deletion = false, urls = [row.repoUrl]) {
  const { id, projectId, accountId, origin, forgeRepoId, gitProvider } = row;
  // An isolated route can own local work without identifying a provider endpoint.
  const host = URL.parse(origin)?.host ?? null;
  const publicationHost = host;
  const ref = JSON.stringify({ projectId, remoteId: id });
  const array = (value: ReturnType<typeof sql>) => sql`
    jsonb_array_elements(case when jsonb_typeof(${value})='array' then ${value} else '[]'::jsonb end)
  `;
  const ownedRoute = (route: ReturnType<typeof sql>) => sql`(
    ${route}->'owner' @> ${ref}::jsonb
    or (coalesce(jsonb_typeof(${route}->'owner'), 'null')='null'
      and ${route}->>'createProjectId'=${projectId}
      and exists (select from ${array(sql`${route}->'destinations'`)} as destination
        where destination->'anchor' @> ${ref}::jsonb))
  )`;
  const transportRoute = (snapshot: ReturnType<typeof sql>) => sql`exists (
    select from ${array(sql`${snapshot}->'occurrences'`)} as occurrence
    where ${ownedRoute(sql`(occurrence->'routing')`)}
  )`;
  const pin = (taskId: ReturnType<typeof sql>) => sql`exists (
    select from tasks t where t.id=${taskId} and t.project_id=${projectId} and t.remote_id=${id}
  )`;
  const noPin = (taskId: ReturnType<typeof sql>) => sql`not exists (
    select from tasks t where t.id=${taskId} and t.remote_id is not null
  )`;
  // A publication is stronger evidence than sharing a project. With no publication,
  // keep the conservative blocker until its task or original route is known.
  const mergeOwner = (member: boolean) => {
    const publication = sql`p.project_id=r.project_id and p.provider=r.provider and
      (p.id=r.result_publication_id or (r.result_publication_id is null and
       ${member ? sql`p.task_id=r.task_id and p.attempt_id=r.attempt_id` : sql`(r.task_id is null or p.task_id=r.task_id) and p.provider_pull_request_id=r.provider_subject_id`}))`;
    return sql`(${pin(sql`r.task_id`)} or (${noPin(sql`r.task_id`)} and
      (not exists(select from result_attempt_publications p where ${publication})
      or exists(select from result_attempt_publications p where ${publication} and ${matchesPublication(row)}))))`;
  };
  // Taskless CI has no legacy repository key. Only narrow complete frozen recipient sets.
  const recipients = sql`i.access_target#>'{frozen,recipients}'`;
  const machine = sql`((i.connection_key='forge_machine:ci:v1' or i.payload->>'kind'='ci')
    and i.access_target#>>'{frozen,mode}'='pinned_machine'
    and exists(select from ${array(recipients)})
    and not exists(select from ${array(recipients)} r where
      nullif(r->>'projectId','') is null or nullif(r->>'remoteId','') is null))`;
  // Legacy evidence may have no attachment at all. Narrow it by immutable
  // repository fields when available; otherwise keep its actual historical scope.
  const legacyRepo = (repository: ReturnType<typeof sql>) => sql`
    (${repository}->>'id' is null or ${repository}->>'id'=${forgeRepoId})
    and (${repository}->>'host' is null or ${repository}->>'host'=${host})
  `;
  // Legacy receipts can outlive coverage. Independent maintenance owns no attachment.
  const githubApp = gitProvider === "github" && host === "github.com";
  return sql`with
    installations as (
      select external_id, id, access_mode from account_integrations
      where ${githubApp} and account_id=${accountId} and provider='github_app'
    ),
    webhook_deliveries as (
      select * from webhook_deliveries
      where (scope='remote' and (
        (project_id=${projectId} and remote_id=${id})
        or (retry_repo_snapshot#>>'{target,accountId}'=${accountId}
          and ${transportRoute(sql`(retry_repo_snapshot->'forgeRouting')`)})
      )) or (scope='project' and project_id=${projectId}
        and (retry_repo_snapshot->>'forgeRepoId' is null or retry_repo_snapshot->>'forgeRepoId'=${forgeRepoId}))
        or (scope='installation' and installation_id in (select external_id from installations) and ${liveRecoveryBinding()}
        )
    ),
    integration_inbox_deliveries as (
      select d.* from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id
      where d.account_id=${accountId} and (
        case when d.identity_key like 'forge-hold:%' and d.destination_project_id is not null then
          d.destination_project_id=${projectId} and exists(select from ${array(sql`i.access_target#>'{frozen,routing,destinations}'`)} as destination where destination->'anchor' @> ${ref}::jsonb)
        else ${ownedRoute(sql`(i.access_target#>'{frozen,routing}')`)} end
        or i.access_target#>'{frozen,authority,anchor}' @> ${ref}::jsonb
        or i.access_target#>'{frozen,anchor}' @> ${ref}::jsonb
        or ${pin(sql`d.task_id`)}
        or (${machine} and exists(select from ${array(recipients)} r where r @> ${ref}::jsonb and (not ${deletion} or r->>'disposition' is null or r->>'disposition' not in ('served','stale') or r ? 'inputId')))
        or (i.connection_key='forge_machine:request:v1' and i.payload @> ${ref}::jsonb)
        or (${machine} is not true and i.connection_key<>'forge_machine:request:v1' and i.access_target#>'{frozen,routing}' is null
          and i.access_target#>'{frozen,authority,anchor}' is null
          and i.access_target#>'{frozen,anchor}' is null
          and ${noPin(sql`d.task_id`)}
          and i.provider=${gitProvider}
          and ${legacyRepo(sql`i.access_target#>'{frozen,repository}'`)}
          and (coalesce(d.destination_project_id,d.create_project_id) is null
            or ${projectId}=coalesce(d.destination_project_id,d.create_project_id)))
      )
    ),
    integration_outbox as (
      select o.* from integration_outbox o where account_id=${accountId} and (
        o.destination#>'{coordinates,authority,anchor}' @> ${ref}::jsonb
        or o.destination#>'{coordinates,sourceAuthority,anchor}' @> ${ref}::jsonb
        or (o.destination#>'{coordinates,authority,anchor}' is null and ${pin(sql`o.task_id`)})
        or (o.destination#>'{coordinates,authority,anchor}' is null
          and ${noPin(sql`o.task_id`)}
          and o.destination->>'provider'=${gitProvider} and (o.project_id is null or o.project_id=${projectId})
          and (o.destination#>>'{coordinates,repoId}' is null or o.destination#>>'{coordinates,repoId}'=${forgeRepoId})
          and (o.destination#>>'{coordinates,host}' is null or o.destination#>>'{coordinates,host}'=${host}))
      )
    ),
    forge_identity_prompts as (
      select * from forge_identity_prompts where account_id=${accountId}
        and host=${host} and repo_id=${forgeRepoId}
        and (coordinates->'prompt' is null or coordinates#>'{authority,anchor}' @> ${ref}::jsonb or coordinates#>'{sourceAuthority,anchor}' @> ${ref}::jsonb)
    ),
    forge_tag_confirmations as (
      select * from forge_tag_confirmations where account_id=${accountId} and provider=${gitProvider}
        and (${pin(sql`task_id`)} or (${noPin(sql`task_id`)} and ${legacyRepo(sql`authority->'repository'`)}))
    ),
    forge_ci_head_states as (
      select * from forge_ci_head_states where account_id=${accountId} and provider=${gitProvider}
        and host=${host} and forge_repo_id=${forgeRepoId}
        and (${projectId}=any(project_ids) or cardinality(project_ids)=0)
    ),
    pr_reconciles as (
      select * from pr_reconciles where project_id=${projectId}
        and (${pin(sql`task_id`)} or (${noPin(sql`task_id`)} and (repo_id=${forgeRepoId} or ${inArray(sql`repo_id`, urls)})))
    ),
    provider_event_receipts as (
      select * from provider_event_receipts r where project_id=${projectId} and r.provider=${gitProvider}
        and ${mergeOwner(false)}
    ),
    result_member_merge_commands as (
      select * from result_member_merge_commands r where r.project_id=${projectId} and r.provider=${gitProvider}
        and ${mergeOwner(true)}
    ),
    forge_self_operations as (select op.* from forge_self_operations op where op.account_id=${accountId} and op.provider=${gitProvider} and op.repo_id=${forgeRepoId}
      and ((op.host=${host} and coalesce(op.owner_key,'') not like ${PINNED_PR_PREFIX + "%"}) or
        (op.host=${publicationHost} and op.owner_key like ${PINNED_PR_PREFIX + "%"} and not exists (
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
    if (owner && remote.forgeRepoId)
      return (
        owner.provider === remote.gitProvider &&
        owner.forgeOrigin === remote.origin &&
        owner.repositoryId === remote.forgeRepoId
      );
    if (!owner && snapshot.verifiedOwner) return true;
    try {
      if (!remote.forgeRepoId)
        return namesRepository(remote, effectiveGitRepoUrl(snapshot.repoUrl));
      return matchesClone(remote, effectiveGitRepoUrl(snapshot.repoUrl), snapshot.gitProvider);
    } catch {
      // Ambiguous historical ownership must be reconciled before retirement.
      return true;
    }
  });
}

async function taskBlocker(tx: Tx, remote: Remote, urls: string[], recovering: boolean) {
  const claims = await executionClaims(tx, remote);
  const related = or(
    eq(tasks.remoteId, remote.id),
    and(
      eq(tasks.projectId, remote.projectId),
      isNull(tasks.remoteId),
      sql`(${inArray(sql`${tasks.codeTarget}#>>'{repository,repoUrl}'`, urls)}
         or (${tasks.codeTarget}#>>'{repository,forgeRepoId}' = ${remote.forgeRepoId} and ${tasks.codeTarget}#>>'{repository,provider}'=${remote.gitProvider}
            and split_part(${tasks.codeTarget}#>>'{repository,repoUrl}','/',3)=${URL.parse(remote.origin)?.host ?? null})
         or exists(select from git_push_requests p where p.task_id=${tasks.id} and ${inArray(sql`p.repo_url`, urls)})
         or exists(select from result_attempt_publications p where p.task_id=${tasks.id} and ${matchesPublication(remote)})
         or exists(select from forge_self_operations op where op.task_id=${tasks.id} and op.host=${URL.parse(remote.origin)?.host ?? null} and op.repo_id=${remote.forgeRepoId})
         or exists(select from task_effects e where e.task_id=${tasks.id}
           and (${inArray(sql`e.payload->>'repoUrl'`, urls)} or e.payload#>>'{pinned,remoteId}'=${remote.id}
             or ${inArray(sql`e.payload#>>'{repository,repoUrl}'`, urls)} or e.payload->>'remoteId'=${remote.id})))`,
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
      pending: sql<boolean>`exists(select from git_push_requests where task_id=${tasks.id} and ${pendingRepositoryPushSql})
      or exists(select from artifacts where task_id=${tasks.id} and
        (ci_next_check_at is not null or ci_claim_token is not null or mergeability_next_check_at is not null or mergeability_claim_token is not null))
      -- A root send can outlive its subscription.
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
      (!recovering &&
        (!(t.outcome === "abandoned" || (t.outcome === "error" && t.archived)) ||
          (t.codeTarget && (await readCodeTargetRecoveryClosedOwner(tx, t.id)))))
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

// Mailbox handoff settles the delivery. Keep the sources that drain reauthorizes:
// the current input, its canonical original and the winning staged edit.
export function forgeMailScope(row: Pick<Remote, "accountId" | "projectId" | "id">) {
  const ref = JSON.stringify({ projectId: row.projectId, remoteId: row.id });
  // A close can swap the pending row for its slot in one commit. Read both in one snapshot.
  return sql`    from task_input_mailbox m
    left join pending_agent_inputs p on p.task_id=m.task_id and p.integration_delivery_id=m.delivery_id
    join integration_inbox_deliveries d on d.id=m.delivery_id
    join integration_inbox i on i.id=d.inbox_id
    join tasks t on t.id=m.task_id
    left join integration_subjects s on s.task_id=m.task_id and s.mailbox_entry_id=m.id
    left join integration_inbox_deliveries original on original.id=coalesce((m.presentation#>>'{obligation,originalId}')::uuid,s.canonical_delivery_id)
    left join integration_inbox oi on oi.id=original.inbox_id
    where (m.drained_at is null or p.id is not null) and d.account_id=${row.accountId}
      and i.provider in ('github','gitlab')
      and ((t.project_id=${row.projectId} and t.remote_id=${row.id})
        or exists (
          select from (values (i.access_target), (oi.access_target),
            (m.presentation#>'{obligation,stagedSource}'),(s.winning_content->'stagedAccessTarget')) as source(evidence)
          where evidence#>'{frozen,authority,anchor}' @> ${ref}::jsonb
            or (d.destination_project_id=${row.projectId} and
              evidence#>'{frozen,routing,destinations}' @> jsonb_build_array(jsonb_build_object('anchor',${ref}::jsonb)))
        ))
    `;
}

async function forgeMailHolds(tx: Tx, row: Remote) {
  const result = await tx.execute<{ queued: boolean | null; pending: boolean | null }>(sql`
  select bool_or(m.drained_at is null) queued,bool_or(p.id is not null) pending ${forgeMailScope(row)}`);
  return result.rows[0];
}

/** The assignment is owed independently of a Code pin, including for scratch work. */
export function forgeStartScope(row: Pick<Remote, "accountId" | "projectId" | "id">) {
  const ref = JSON.stringify({ projectId: row.projectId, remoteId: row.id });
  return sql`
 from integration_inbox i
 join integration_inbox_deliveries d on d.inbox_id=i.id
 join tasks t on t.inbox_delivery_id=d.id and t.id=d.task_id
 where i.account_id=${row.accountId} and i.access_target#>>'{frozen,mode}'='remote_ingress'
 and d.decision='created' and d.destination_project_id=t.project_id
 and t.integration_provenance#>>'{forgeStart,deliveryId}'=d.id::text
 and (t.auto_start_requested_at is not null or
  (t.initial_assignment_handed_off_at is null and t.integration_provenance->'forgeAssignment' is not null
   and t.integration_provenance#>>'{forgeAssignment,refused}' is distinct from 'true'))
 and (t.integration_provenance#>'{forgeStart,edit,accessTarget,frozen,authority,anchor}' @> ${ref}::jsonb or
 i.access_target#>'{frozen,authority,anchor}' @> ${ref}::jsonb or
 (t.project_id=${row.projectId} and i.access_target#>'{frozen,routing,destinations}' @>
 jsonb_build_array(jsonb_build_object('anchor',${ref}::jsonb))))`;
}
async function hasForgeStartDemand(tx: Tx, row: Remote) {
  const result = await tx.execute(sql`select 1 ${forgeStartScope(row)} limit 1`);
  return result.rows.length > 0;
}

/**
 * `recovering` lets closed tasks pass: a task without a proven repository never
 * resumes, so it would hold its quarantined repository forever.
 */
export async function removalBlockers(
  tx: Tx,
  settings: Settings,
  stored: Remote,
  recovering = !stored.forgeRepoId,
) {
  const row = withTransportOrigin(stored);
  const urls = await recordedUrls(tx, row);
  const blockers: string[] = [];
  if (row.isDefault && settings.rows.some((r) => r.state === "attached" && r.id !== row.id))
    blockers.push("Choose another default remote first.");
  assertRemoteCoverageHeld(tx, row.accountId);
  if (row.forgeAutomation && row.state !== "quarantined")
    blockers.push("Disconnect Forge automation before removal, even if it is suspended.");
  if (
    await hasPendingForgeRepositoryFacts(tx, {
      accountId: row.accountId,
      projectId: row.projectId,
      remoteId: row.id,
    })
  )
    blockers.push("Finish pending repository observations before removal.");
  const task = await taskBlocker(tx, row, urls, recovering);
  if (task) blockers.push(task);
  blockers.push(...(await remoteWorkBlockers(tx, row, false, urls)));
  return blockers;
}

export async function remoteWorkBlockers(tx: Tx, row: Remote, deletion = false, urls?: string[]) {
  const blockers: string[] = [];
  if (await hasForgeStartDemand(tx, row))
    blockers.push("Finish or cancel the pending Forge assignment before removal.");
  const mail = await forgeMailHolds(tx, row);
  if (mail?.queued) blockers.push("Drain or cancel queued Forge mailbox input before removal.");
  if (mail?.pending) blockers.push("Settle pending Forge agent input before removal.");
  const [pending] = (await pendingWork(tx, pendingScope(row, deletion, urls))).rows;
  if (
    !pending &&
    (
      await tx.execute(
        sql`${pendingScope(row, deletion, urls)} select 1 from forge_self_operations op where ${pinnedWritePendingSql()} limit 1`,
      )
    ).rows.length
  )
    blockers.push("Finish or reconcile pending PR operation before removal.");
  if (pending) blockers.push("Finish or reconcile pending " + pending.kind + " before removal.");
  return blockers;
}

const outstandingTaskWork = sql<boolean>`exists(select from task_effects e where e.task_id = ${tasks.id} and e.state <> 'succeeded'
     -- task-pause.cancelUnsent terminates pending or leased starts without a send.
     and not (e.state='dead' and e.last_error is not distinct from 'Task paused by user.'
       and e.effect_kind in ('runtime_spawn','runtime_wake','agent_spawn_request','runtime_input')
       and e.dispatched_at is null and e.ambiguous_at is null and e.ambiguity_detail is null
       and e.lease_token is null and e.lease_expires_at is null
       and (e.attempt_state is null or e.attempt_state='claimed')))
   or exists(select from task_results r where r.task_id = ${tasks.id} and r.state='open')
   or exists(select from task_agent_resume_owners o where o.task_id = ${tasks.id})`;
