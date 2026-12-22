import { liveRequestOwnerSql } from "@/server/scheduler/due-owner-liveness";
import { sql, type SQL } from "drizzle-orm";
import type { RequestProof } from "./request-schema";
import type { CiHandoffHead } from "./ci-handoff";

// SQL twin of hashTaskStatePayload for the flat, scalar RequestProof.
// Encode each value separately: jsonb text adds spaces and reorders keys.
function requestOccurrence(fields: Record<keyof RequestProof, SQL>) {
  const members = Object.entries(fields)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([key, value]) => sql`${sql.raw(`'"${key}":'`)} || coalesce(to_json(${value})::text,'null')`,
    );
  return sql`encode(sha256(convert_to('{' || ${sql.join(members, sql` || ',' || `)} || '}', 'UTF8')), 'hex')`;
}

type Scope = { head: CiHandoffHead; linkedOnly?: boolean } | { projection: "review" | "linked" };

// Head callers check liveness separately. Task projections can use the
// candidate's task and attached remote for the independent receipt/publication check.
export function currentRequests(scope: Scope) {
  const head = "head" in scope ? scope.head : undefined;
  const review = "projection" in scope && scope.projection === "review";
  const linkedOnly = "projection" in scope ? !review : scope.linkedOnly;
  const occurrence = requestOccurrence({
    taskId: sql`rt.id`,
    remoteId: sql`rm.id`,
    projectId: sql`rt.project_id`,
    repoId: sql`rm.forge_repo_id`,
    base: sql`rt.base_branch`,
    artifactId: sql`candidate.artifact`,
    designationId: sql`candidate.designation`,
    number: sql`candidate.mr`,
    requestId: sql`candidate.request`,
    url: sql`candidate.url`,
    branch: sql`candidate.branch`,
    sha: sql`candidate.sha`,
  });
  return sql`(
    select ${
      head
        ? sql`current_request.*`
        : sql`current_request.account_id, current_request.provider, current_request.connection_key,
      current_request.task_id, current_request.access_target, current_request.payload,
      rm.origin, rm.forge_repo_id, rm.git_provider`
    } from project_git_remotes rm
    ${
      head
        ? sql`join tasks rt on rt.remote_id=rm.id and rt.project_id=rm.project_id`
        : sql`cross join lateral (
      select tasks.id, tasks.project_id, tasks.remote_id, tasks.base_branch,
        tasks.delivery_code, tasks.code_target_remote_head_sha, tasks.inbox_delivery_id, tasks.code_target
    ) rt`
    }
    cross join lateral (
      select pub.id designation, source.artifact, pub.provider_pull_request_number mr,
        pub.provider_pull_request_id request, pub.provider_pull_request_url url,
        pub.head_branch branch, pub.submitted_head_sha sha
      from ${head ? sql`task_results` : sql`ci_open`} cr join result_attempt_publications pub
        on pub.attempt_id=cr.current_attempt_id and pub.task_id=cr.task_id
      cross join lateral (
        select null::text artifact where lower(rt.code_target_remote_head_sha)=pub.submitted_head_sha
        ${
          linkedOnly
            ? sql.empty()
            : sql`union all select a.id from artifacts a where a.task_id=rt.id and a.type='pr'
          and a.pr_number=pub.provider_pull_request_number and a.pr_url=pub.provider_pull_request_url and lower(a.ref_data->>'headSha')=pub.submitted_head_sha`
        }
      ) source
      where cr.task_id=rt.id and cr.state='open'
      ${head ? sql`and pub.submitted_head_sha=${head.headSha.toLowerCase()}` : sql.empty()}
      ${
        review
          ? sql`and pub.id=designation.designation_id
        union all select null,pr.id,pr.pr_number,pr.ref_data->>'providerId',pr.pr_url,
        pr.ref_data->>'headBranch',lower(pr.ref_data->>'headSha') where designation.designation_id is null and pr.retained`
          : sql.empty()
      }
    ) candidate
    cross join lateral (
      select * from integration_inbox current_request
      where current_request.account_id=rm.account_id and current_request.provider=rm.git_provider
        and current_request.connection_key='forge_machine:request:v1'
        and current_request.occurrence_id=${occurrence}
      offset 0
    ) current_request
    where rm.state='attached' and ${
      "projection" in scope
        ? sql`rt.remote_id=rm.id and rt.project_id=rm.project_id AND task_states.phase<>'closed'
          AND ${liveRequestOwnerSql(sql`current_request`, scope.projection)}`
        : sql`
      rm.account_id=${scope.head.accountId} and rm.git_provider=${scope.head.provider}
      and rm.forge_repo_id=${scope.head.forgeRepoId} and split_part(rm.origin,'://',2)=${scope.head.host}
      ${scope.linkedOnly ? sql`and lower(rt.code_target_remote_head_sha)=${scope.head.headSha.toLowerCase()}` : sql.empty()}`
    }
    offset 0
  )`;
}
