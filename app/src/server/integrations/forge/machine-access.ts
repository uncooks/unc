import { sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { repositoryRuntimeWaitableSql } from "@/server/runtime/repository-reach";
import { PINNED_GITLAB_CI } from "@/server/runtime/protocol";
import { remoteCandidateJoins } from "@/server/git/remote-automation-winner";
import { taskRepositoryExecutionEnabled } from "@/server/git/task-repository";
import { parkedForAccount } from "./machine-discovery";
import { recheckCiAccess, placementKey } from "./ci-pinned-job";
import { REQUEST_KEY } from "./machine-inbox";
import { recheckRequestAccess } from "./request-work";

/** Mark only a transition. The locked worker publishes the actual rearm. */
export async function placeableAccount(tx: AppDbOrTx, account: string) {
  const key = placementKey(account);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Placement only; park marker keeps presentation unchanged.
  await tx.execute(sql`with ready as materialized (
   select id from forge_ci_head_states where ${parkedForAccount(account)}
     and case when provider='gitlab' then ${repositoryRuntimeWaitableSql(sql`${account}`, undefined, PINNED_GITLAB_CI)}
     else ${repositoryRuntimeWaitableSql(sql`${account}`)} end
     and retry_last_error is distinct from 'external_cause_blocked'
     order by account_id,id for update skip locked
 ) update forge_ci_head_states set due_at=greatest(statement_timestamp(),retry_not_before)
 where id=any(array(select id from ready))`);
}

interface Repository {
  accountId: string;
  provider: "github" | "gitlab";
  host: string;
  forgeRepoId: string;
}

export async function accessChanged(tx: Tx, r: Repository, hint?: (id: string) => void) {
  if (!taskRepositoryExecutionEnabled()) return;
  let after: string | undefined;
  for (;;) {
    const page: { id: string }[] = (
      await tx.execute<{ id: string }>(sql`
     select id from forge_ci_head_states where account_id=${r.accountId} and provider=${r.provider}
       and host=${r.host} and forge_repo_id=${r.forgeRepoId} and claim_token is null
       and (retry_gave_up_at is null or retry_last_error='external_cause_blocked')
       ${after ? sql`and id>${after}` : sql.empty()} order by id limit 32`)
    ).rows;
    for (const { id } of page) {
      await recheckCiAccess(tx, id);
      hint?.(id);
      after = id;
    }
    if (page.length < 32) break;
  }
  after = undefined;
  for (;;) {
    const page: { id: string }[] = (
      await tx.execute<{ id: string }>(sql`
     select d.id from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
     join project_git_remotes r on r.id=i.payload->>'remoteId' and r.project_id=i.payload->>'projectId'
     where i.account_id=${r.accountId} and i.provider=${r.provider} and i.connection_key=${REQUEST_KEY}
       and i.payload->>'repoId'=${r.forgeRepoId} and split_part(r.origin,'://',2)=${r.host}
       and d.status='pending' and d.claim_token is null and d.retry_gave_up_at is null
       ${after ? sql`and d.id>${after}` : sql.empty()} order by d.id limit 32`)
    ).rows;
    for (const { id } of page) {
      await recheckRequestAccess(tx, id);
      after = id;
    }
    if (page.length < 32) break;
  }
}

// Hook ownership is independent. Include the old reader when Selected
// coverage no longer produces a candidate for this attachment.
export async function integrationAccessChanged(
  tx: Tx,
  account: string,
  ids: string[],
  removedSlot?: string,
) {
  if (!taskRepositoryExecutionEnabled() || !ids.length) return;
  const changed = sql`(${sql.join(
    [...new Set(ids)].map((id) => sql`${id}`),
    sql`,`,
  )})`;
  let after: Repository | undefined;
  for (;;) {
    const page: Repository[] = (
      await tx.execute<Repository & Record<string, string>>(sql`
 with attachments as (
   select r.account_id,r.project_id,r.id remote_id,r.repo_url,r.origin,r.git_provider provider,
    r.repo_url_key url_key,r.forge_repo_id
   from project_git_remotes r where r.account_id=${account} and r.state='attached' and r.forge_repo_id is not null
 ), affected as (
   select t.provider,split_part(t.origin,'://',2) host,t.forge_repo_id
   from attachments t ${remoteCandidateJoins()}
   where c.integration_id in ${changed}
   union
   select h.provider,h.host,h.forge_repo_id from forge_ci_head_states h
   join attachments t on t.provider=h.provider and t.forge_repo_id=h.forge_repo_id and split_part(t.origin,'://',2)=h.host
     and t.project_id=any(h.project_ids)
   where h.account_id=${account} and (
    exists(select from jsonb_array_elements(h.candidate_authorities || jsonb_build_array(h.authority)) a
      where a#>>'{config,integrationId}' in ${changed}
        or a->>'secretId'=${removedSlot ?? null} or a->>'secretId' in (
        select id from secrets where account_id=${account} and scope='account' and scope_id in ${changed}))
    or exists(select from external_failure_blocked_work w join external_failure_causes f on f.id=w.cause_id
      where w.work_kind='forge_ci_head_states' and w.work_id=h.id::text and f.integration_id in ${changed})
   )
 )
 select ${account}::text "accountId", provider,host,forge_repo_id "forgeRepoId" from affected
 ${after ? sql`where (provider,host,forge_repo_id)>(${after.provider},${after.host},${after.forgeRepoId})` : sql.empty()}
 order by provider,host,forge_repo_id limit 32`)
    ).rows;
    for (const repo of page) {
      await accessChanged(tx, repo);
      after = repo;
    }
    if (page.length < 32) break;
  }
}
