import { sql, type SQL } from "drizzle-orm";
import type { RequestProof } from "./request-fence";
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

type Scope = { head: CiHandoffHead; linkedOnly?: boolean } | { task: SQL; review?: boolean };

// Candidate lookup only. The caller still checks liveRequestOwnerSql. A
// designated PR can keep reading its head after the linked task moves on.
export function currentRequests(scope: Scope) {
  const head = "head" in scope ? scope.head : undefined;
  const review = "task" in scope && scope.review;
  const linkedOnly = "task" in scope ? !review : scope.linkedOnly;
  const occurrence = requestOccurrence({
    taskId: sql`owner.id`,
    remoteId: sql`pin.id`,
    projectId: sql`owner.project_id`,
    repoId: sql`pin.forge_repo_id`,
    base: sql`owner.base_branch`,
    artifactId: sql`candidate.artifact`,
    designationId: sql`candidate.designation`,
    number: sql`candidate.mr`,
    requestId: sql`candidate.request`,
    url: sql`candidate.url`,
    branch: sql`candidate.branch`,
    sha: sql`candidate.sha`,
  });
  return sql`(
    select current_request.* from project_git_remotes pin
    join tasks owner on owner.remote_id=pin.id and owner.project_id=pin.project_id
    cross join lateral (
      select pub.id designation, source.artifact, pub.provider_pull_request_number mr,
        pub.provider_pull_request_id request, pub.provider_pull_request_url url,
        pub.head_branch branch, pub.submitted_head_sha sha
      from task_results cr join result_attempt_publications pub
        on pub.attempt_id=cr.current_attempt_id and pub.task_id=cr.task_id
      cross join lateral (
        select null::text artifact where lower(owner.code_target_remote_head_sha)=pub.submitted_head_sha
        ${
          linkedOnly
            ? sql.empty()
            : sql`union all select a.id from artifacts a where a.task_id=owner.id and a.type='pr'
          and a.pr_number=pub.provider_pull_request_number and a.pr_url=pub.provider_pull_request_url and lower(a.ref_data->>'headSha')=pub.submitted_head_sha`
        }
      ) source
      where cr.task_id=owner.id and cr.state='open'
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
      where current_request.account_id=pin.account_id and current_request.provider=pin.git_provider
        and current_request.connection_key='forge_machine:request:v1'
        and current_request.occurrence_id=${occurrence}
      offset 0
    ) current_request
    where pin.state='attached' and ${
      "task" in scope
        ? sql`owner.id=${scope.task}`
        : sql`
      pin.account_id=${scope.head.accountId} and pin.git_provider=${scope.head.provider}
      and pin.forge_repo_id=${scope.head.forgeRepoId} and split_part(pin.origin,'://',2)=${scope.head.host}
      ${scope.linkedOnly ? sql`and lower(owner.code_target_remote_head_sha)=${scope.head.headSha.toLowerCase()}` : sql.empty()}`
    }
    offset 0
  )`;
}
