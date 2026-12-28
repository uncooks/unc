import { sql, type SQL } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { repositoryRuntimeWaitableSql } from "@/server/runtime/repository-reach";
import { PINNED_GITLAB_CI } from "@/server/runtime/protocol";
import { remoteCandidateJoins } from "@/server/git/remote-automation-winner";
import { loopWitnessSql, remoteOnHeadSql, settledCiHeadSql } from "./ci-loop-heads";
import { participantWitnessSql } from "./ci-pinned-owners";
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

export interface Attachment {
  projectId: string;
  remoteId: string;
  accountId: string;
  provider: "github" | "gitlab";
  host: string;
  forgeRepoId: string;
}

export async function accessChanged(tx: Tx, r: Attachment, hint?: (id: string) => void) {
  await refresh(
    tx,
    r.accountId,
    sql`select id remote_id,project_id,null::text sha from project_git_remotes
   where id=${r.remoteId} and project_id=${r.projectId} and account_id=${r.accountId}
   and git_provider=${r.provider} and forge_repo_id=${r.forgeRepoId} and split_part(origin,'://',2)=${r.host}`,
    hint,
    r,
  );
}

export async function grantAccessChanged(tx: Tx, account: string, ids: string[]) {
  if (!ids.length) return;
  await refresh(
    tx,
    account,
    sql`select id remote_id,project_id,null::text sha from project_git_remotes
    where account_id=${account} and id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`,
  );
}

async function refresh(
  tx: Tx,
  account: string,
  affected: SQL,
  hint?: (id: string) => void,
  repo?: Attachment,
) {
  let after: string | undefined;
  for (;;) {
    const page: { id: string }[] = (
      await tx.execute<{ id: string }>(sql`
     with affected as (${affected})
     select h.id from forge_ci_head_states h where h.account_id=${account} and h.claim_token is null
       ${repo ? sql`and h.provider=${repo.provider} and h.host=${repo.host} and h.forge_repo_id=${repo.forgeRepoId}` : sql.empty()}
       and (exists (select from affected t
         join project_git_remotes r on r.id=t.remote_id and r.project_id=t.project_id
         join tasks on tasks.project_id=r.project_id and tasks.remote_id=r.id
         join task_states ts on ts.task_id=tasks.id and ts.phase<>'closed'
         where t.project_id=any(h.project_ids) and (t.sha is null or t.sha=h.head_sha)
           and ${remoteOnHeadSql(sql`h`)} and ${participantWitnessSql(sql`h.head_sha`)})
         or (not ${settledCiHeadSql(sql`h`)} and exists (select from affected t
           join project_git_remotes r on r.id=t.remote_id and r.project_id=t.project_id
           where t.project_id=any(h.project_ids) and (t.sha is null or t.sha=h.head_sha)
             and ${remoteOnHeadSql(sql`h`)} and ${loopWitnessSql()})))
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
     with affected as (${affected})
     select d.id from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
     join project_git_remotes r on r.id=i.payload->>'remoteId' and r.project_id=i.payload->>'projectId'
     where i.account_id=${account} and i.provider=r.git_provider and i.connection_key=${REQUEST_KEY}
       and r.account_id=i.account_id and r.state='attached' and i.payload->>'repoId'=r.forge_repo_id
       and exists (select from affected t where t.remote_id=r.id and t.project_id=r.project_id
         and (t.sha is null or t.sha=i.payload->>'sha'))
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
  if (!ids.length) return;
  const changed = sql`(${sql.join(
    [...new Set(ids)].map((id) => sql`${id}`),
    sql`,`,
  )})`;
  await refresh(
    tx,
    account,
    sql`with attachments as (
   select r.account_id,r.project_id,r.id remote_id,r.repo_url,r.origin,r.git_provider provider,
    r.repo_url_key url_key,r.forge_repo_id
   from project_git_remotes r where r.account_id=${account} and r.state='attached' and r.forge_repo_id is not null
 )
   select t.remote_id,t.project_id,null::text sha
   from attachments t ${remoteCandidateJoins()}
   where c.integration_id in ${changed}
   union
   select t.remote_id,t.project_id,h.head_sha from forge_ci_head_states h
   join attachments t on t.provider=h.provider and t.forge_repo_id=h.forge_repo_id and split_part(t.origin,'://',2)=h.host
     and t.project_id=any(h.project_ids)
   where h.account_id=${account} and (
    exists(select from jsonb_array_elements(h.candidate_authorities || jsonb_build_array(h.authority)) a
      where a#>>'{config,integrationId}' in ${changed}
        or (a#>>'{config,projectId}'=t.project_id and (a->>'secretId'=${removedSlot ?? null} or a->>'secretId' in (
        select id from secrets where account_id=${account} and scope='account' and scope_id in ${changed}))))
    or exists(select from external_failure_blocked_work w join external_failure_causes f on f.id=w.cause_id
      where w.work_kind='forge_ci_head_states' and w.work_id=h.id::text and f.integration_id in ${changed})
   )
`,
  );
}
