import { requestRuntimeReady } from "./request-fence";
import { liveRequestOwnerSql } from "@/server/scheduler/due-owner-liveness";
import { ASLEEP_RUNTIME_STATUSES } from "@/server/runtime/presence";
import { loopWitnessSql, remoteOnHeadSql } from "./ci-loop-heads";
import { factWitnessSql, participantWitnessSql } from "./ci-pinned-owners";
import { sql, type SQL } from "drizzle-orm";
import { effectiveDueAtSql } from "@/server/db/effective-due";
import { PINNED_GITLAB_CI } from "@/server/runtime/protocol";
import {
  forgeCiHeadCheckedSql,
  repositoryRuntimeNotHeldSql,
  repositoryRuntimeWaitableSql,
  tagProofNotHeldSql,
} from "@/server/runtime/repository-reach";
import { CI_KEY, REQUEST_KEY } from "./machine-inbox";

const now = sql`statement_timestamp()`;
const due = effectiveDueAtSql(sql`due_at`, sql`retry_not_before`);
const unclaimed = sql`due_at is not null and claim_token is null and retry_gave_up_at is null and ${due}<=${now}`;
const expired = sql`claim_until is not null and claim_until<=${now}`;
const noDirectDeadline = sql`'-infinity'::timestamptz`;
const directReady = sql`greatest(next_attempt_at,lease_until,recovery_claim_until,${noDirectDeadline})<=${now}`;
const stage = sql`connection_key='forge_staged_fact:v1' and access_target#>>'{frozen,completion}' is null`;
const tag = sql`${stage} and access_target#>>'{frozen,version}'='2'`;
const tagClock = sql`greatest((access_target#>>'{frozen,due}')::numeric,(access_target#>>'{frozen,claim,until}')::numeric)`;
const ci = sql`forge_ci_head_states`;
const delivery = sql`integration_inbox_deliveries`;
const inbox = sql`integration_inbox`;
const receipts = sql`webhook_deliveries`;
const directScope = sql`scope='remote' and retry_gave_up_at is null`;

export type Lane = "direct" | keyof typeof ranges;
interface Range {
  table: SQL;
  key: SQL;
  predicate: SQL;
}
const ranges = {
  facts: {
    table: inbox,
    key: sql`created_at`,
    predicate: sql`${stage} and access_target#>>'{frozen,machine,state}' in ('reserved','admitted')`,
  },
  reservations: {
    table: inbox,
    key: sql`created_at`,
    predicate: sql`${tag} and access_target#>>'{frozen,state}'='reserved'`,
  },
  tags: {
    table: inbox,
    key: tagClock,
    predicate: sql`${tag} and access_target#>>'{frozen,state}'='admitted' and ${tagClock}<=extract(epoch from ${now})*1000`,
  },
  ciWake: { table: ci, key: due, predicate: unclaimed },
  ciLeaseWake: { table: ci, key: sql`claim_until`, predicate: expired },
  ci: { table: ci, key: due, predicate: unclaimed },
  ciLease: { table: ci, key: sql`claim_until`, predicate: expired },
  parked: {
    table: ci,
    key: sql`account_id`,
    predicate: sql`runtime_unplaceable_since is not null and due_at is null and claim_token is null and retry_gave_up_at is null`,
  },
  delivery: {
    table: delivery,
    key: due,
    predicate: sql`status='pending' and machine_kind in ('request','ci') and ${unclaimed}`,
  },
  deliveryLease: {
    table: delivery,
    key: sql`claim_until`,
    // A statement cutoff as an InitPlan keeps PG18 from preferring an
    // incremental sort of the shared lease index on clustered foreign clocks.
    predicate: sql`status='pending' and machine_kind='request' and claim_token is not null
      and claim_until is not null and claim_until <= (select ${now})`,
  },
  retention: {
    table: receipts,
    key: sql`created_at`,
    predicate: sql`created_at<=${now}-interval '23 hours'`,
  },
} satisfies Record<string, Range>;

interface Position {
  id: string;
  stamp: string;
}
export interface Candidate extends Position, Record<string, string | null> {
  source: "front" | "recent" | "page" | "hint" | "retry";
  action: string | null;
  readers: string | null;
}
export interface Round {
  after: Position;
  end: Position;
}

function notSleeping(account: SQL, provider: SQL) {
  function available(capability?: typeof PINNED_GITLAB_CI) {
    return sql`not ${repositoryRuntimeWaitableSql(account, now, capability)} or ${repositoryRuntimeNotHeldSql(account, now, true, capability)}`;
  }
  return sql`case when ${provider}='gitlab' then (${available(PINNED_GITLAB_CI)}) else (${available()}) end`;
}

const parkedPredicate = ranges.parked.predicate;
const parkedFields = sql`,account_id,provider,host,forge_repo_id,head_sha,project_ids,eligible_checked_at,runtime_unplaceable_since,due_at`;
function parkedWaitable(account: SQL, provider: SQL) {
  return sql`case when ${provider}='gitlab' then ${repositoryRuntimeWaitableSql(account, now, PINNED_GITLAB_CI)}
    else ${repositoryRuntimeWaitableSql(account, now)} end`;
}

// Reserve half of the front window for the other side of the intersection.
// Limit *before* probing the parked index, including on an empty poll.
function servingFront() {
  const statuses = ["connected", ...ASLEEP_RUNTIME_STATUSES];
  const windows = statuses.map(
    (status) => sql`(select account_id as serving from runtimes
    where status=${status} order by account_id limit ${status === "connected" ? 8 : 4})`,
  );
  return sql`(select 'front'::text as source,picked.* from
    (select distinct serving from (${sql.join(windows, sql` union all `)}) samples) ready
    cross join lateral (
      select id,account_id as sort_key${parkedFields} from forge_ci_head_states
      where account_id>=serving and account_id<=serving and ${parkedPredicate}
      order by account_id,id limit 1
    ) picked where (select count(*)=32 from recent_heads))`;
}

// Durable placement handoff: the account is fixed, never discovered by
// walking all serving runtimes.
export function parkedForAccount(account: string) {
  return sql`account_id>=${account} and account_id<=${account} and ${parkedPredicate}`;
}

function discoverDirect(round?: Round, hint?: string, retry?: string) {
  const cutoff = sql`(select ${now})`;
  const attempt = sql`next_attempt_at`;
  const lease = sql`lease_until`;
  // Remote claimReceipt clears retry and recovery clocks; fail clears the
  // primary lease and sets the retry clock. Legacy recovery cannot own remote
  // rows. The native clock is therefore the served order; all clocks still
  // fence eligibility, including on an inconsistent retained row.
  const clocks = [
    { key: attempt, status: sql`status='failed'` },
    { key: lease, status: sql`status='claimed'` },
  ];
  const scope = (status: SQL) => sql`${directScope} and ${status}`;

  const page = (source: Candidate["source"], reverse = false, window?: Round) => {
    const order = reverse ? sql`desc` : sql`asc`;
    const bounds = (key: SQL) =>
      window
        ? sql`and ${key}>=${window.after.stamp} and ${key}<=${window.end.stamp}
        and (${key},id)>(${window.after.stamp},${window.after.id})
        and (${key},id)<=(${window.end.stamp},${window.end.id})`
        : sql.empty();
    const native = clocks.map(({ key, status }) => {
      // The clock index does not contain id. Include the boundary cohort
      // before applying the existing id tiebreaker to the bounded windows.
      return sql`(select id,${key} as sort_key from ${receipts}
        where ${scope(status)} and ${key}<=${cutoff} and ${directReady} ${bounds(key)}
        order by ${key} ${order} fetch first 32 rows with ties)`;
    });
    const unscheduled = sql`(select id,${noDirectDeadline} as sort_key from (
      select id from ${receipts} where ${scope(sql`status='failed'`)}
        and ${attempt} is null and ${directReady} ${bounds(noDirectDeadline)}
      order by ${attempt} offset 0
    ) missing_deadline order by id ${order} limit 32)`;
    return sql`(select ${source}::text as source,id,sort_key from (
      ${sql.join([...native, unscheduled], sql` union all `)}
    ) ready order by sort_key ${order},id ${order} limit 32)`;
  };
  const point = (source: "hint" | "retry", id: string) => sql`(select ${source}::text as source,id,
    case when status='claimed' then ${lease} else coalesce(${attempt},${noDirectDeadline}) end as sort_key
    from ${receipts}
    where id=${id} and ${directScope} and status in ('claimed','failed') and ${directReady} limit 1)`;
  const windows = [
    page("page", false, round),
    page("recent", true),
    ...(round ? [page("front")] : []),
    ...(hint ? [point("hint", hint)] : []),
    ...(retry ? [point("retry", retry)] : []),
  ];
  return sql`select source,id,sort_key::text stamp,'direct'::text as action,null::text as readers
    from (${sql.join(windows, sql` union all `)}) samples order by source,sort_key,id`;
}

// Return the raw keys even for held or foreign rows. Eligibility must not
// push a filter below the page cap or strand the cursor on a rejected page.
export function discover(lane: Lane, round?: Round, hint?: string, retry?: string) {
  if (lane === "direct") return discoverDirect(round, hint, retry);
  const { table, key, predicate } = ranges[lane];
  const fields =
    table === ci
      ? parkedFields
      : table === delivery
        ? sql`,inbox_id,machine_kind`
        : lane === "tags"
          ? sql`,account_id,provider,access_target,payload`
          : lane === "facts" || lane === "reservations"
            ? sql`,access_target`
            : lane === "retention"
              ? sql`,scope,status,completed_at,claim_token,recovery_claim_token`
              : sql``;
  const page = (source: Candidate["source"], condition: SQL, reverse = false, limit = 32) => {
    const order = reverse ? sql`desc` : sql`asc`;
    // A scalar limit favors low startup cost on uneven machine clocks,
    // where PG18 can otherwise filter the entire shared range before sorting.
    const cap = table === delivery ? sql`(select ${limit}::int)` : limit;
    return sql`(select ${source}::text as source,id,${key} as sort_key${fields} from ${table}
 where ${predicate} and ${condition} ${lane === "parked" && (!round || source !== "page") ? sql`and account_id >= ''` : sql.empty()} order by ${key} ${order},id ${order} limit ${cap})`;
  };
  const recent = page("recent", sql`true`, true, lane === "retention" ? 1 : 32);
  const sampling = lane === "parked" ? sql`with recent_heads as materialized (${recent})` : sql``;
  const parts = [
    page(
      "page",
      round
        ? sql`(${key},id)>(${round.after.stamp},${round.after.id}) and (${key},id)<=(${round.end.stamp},${round.end.id})`
        : sql`true`,
    ),
    lane === "parked" ? sql`(select * from recent_heads)` : recent,
  ];
  if (lane === "parked") parts.push(page("front", sql`true`, false, 16), servingFront());
  else if (round && lane !== "retention") parts.push(page("front", sql`true`));
  if (hint)
    parts.push(
      page(
        "hint",
        lane === "parked" ? sql`account_id>=${hint} and account_id<=${hint}` : sql`id=${hint}`,
        false,
        1,
      ),
    );
  if (retry) parts.push(page("retry", sql`id=${retry}`, false, 1));
  let eligible = sql`true`;
  let readers = sql`null::text`;
  if (table === ci) {
    const awake = notSleeping(
      sql`forge_ci_head_states.account_id`,
      sql`forge_ci_head_states.provider`,
    );
    const offline = lane === "ciWake" || lane === "ciLeaseWake";
    eligible = lane === "parked" ? sql`placeable` : offline ? sql`not (${awake})` : awake;
    readers = sql`coalesce(refs,loop_refs)`;
    if (offline)
      readers = sql`case when ${forgeCiHeadCheckedSql(now)} then
        case when ${readers} is not null then '[]' end else ${readers} end`;
  }
  if (lane === "facts")
    readers = sql`case when access_target#>>'{frozen,machine,state}'='admitted'
    and exists(select from jsonb_array_elements(access_target#>'{frozen,machine,recipients}') recipient
      join tasks on tasks.id=recipient->>'taskId' join task_states ts on ts.task_id=tasks.id and ts.phase<>'closed'
      where tasks.remote_id=integration_inbox.access_target#>>'{frozen,target,remoteId}' and ${factWitnessSql(sql`(recipient->>'sha')`)})
    then json_build_array(access_target#>'{frozen,target}')::text end`;
  if (lane === "tags") eligible = tagProofNotHeldSql(now);
  // A reserved stage belongs to the transport through its retry deadline.
  // Recovery repeats this orphan check under the coverage and stage locks.
  const open = sql`d.scope='remote' and d.status<>'done' and d.retry_gave_up_at is null`;
  const binding = sql`d.retry_repo_snapshot#>>'{forgeRouting,machine,binding}'`;
  if (lane === "reservations")
    eligible = sql`(select 1 from webhook_deliveries d where ${open}
      and d.remote_id=integration_inbox.access_target#>>'{frozen,target,remoteId}'
      and ${binding}=integration_inbox.id::text limit 1) is null`;
  if (lane === "facts")
    eligible = sql`access_target#>>'{frozen,machine,state}'='admitted' or
      (select 1 from webhook_deliveries d where ${open}
       and d.remote_id=integration_inbox.access_target#>>'{frozen,target,remoteId}'
       and ${binding}=any(array(select jsonb_array_elements_text(integration_inbox.access_target#>'{frozen,machine,copies}'))) limit 1) is null`;
  if (lane === "retention")
    eligible = sql`scope='remote' and status='done' and completed_at<=${now}-interval '23 hours' and claim_token is null and recovery_claim_token is null`;
  const input =
    lane === "parked"
      ? sql`(select * from raw join placement using(account_id,provider))`
      : sql`raw`;
  const placement =
    lane === "parked"
      ? sql`, placement as materialized (
    select *,${parkedWaitable(sql`owners.account_id`, sql`owners.provider`)} as placeable
    from (select distinct account_id,provider from raw) owners)`
      : sql``;
  const raw = sql`with raw as materialized (${sampling} ${sql.join(parts, sql` union all `)})${placement}`;
  if (table === delivery) {
    // Only live requests need a reader. Keep obsolete rows visible for
    // retirement, even when neither credentials nor placement are available.
    return sql`${raw}, scoped as materialized (
      select d.*, i.connection_key, i.account_id, i.provider, i.payload,
        case when i.connection_key=${REQUEST_KEY} then ${liveRequestOwnerSql(sql`i`)} else false end as live
      from raw d left join lateral (
        select * from integration_inbox i where i.id=d.inbox_id
          and i.connection_key=case d.machine_kind when 'request' then ${REQUEST_KEY} when 'ci' then ${CI_KEY} end
          and i.access_target#>>'{frozen,mode}'='pinned_machine' limit 1
      ) i on true
    )
    select source,id,sort_key::text stamp,
      case when not live or ${requestRuntimeReady(sql`scoped.account_id`, sql`scoped.provider`)} then connection_key end as action,
      case when live then json_build_array(json_build_object('accountId',account_id,
        'projectId',payload->>'projectId','remoteId',payload->>'remoteId'))::text end as readers
    from scoped order by source,sort_key,id`;
  }
  if (table === ci) {
    // Share participant joins across all windows. A correlated aggregate
    // can scan the same account's tasks and remotes once per candidate.
    return sql`${raw}, visible as materialized (
      select *,${eligible} as actionable from ${input} as forge_ci_head_states
    ), members as materialized (
      select h.id,h.account_id,h.provider,h.host,h.forge_repo_id,h.head_sha,unnest(h.project_ids) as project_id
      from (select distinct on (id) * from visible where actionable) h
    ), witnesses as materialized (
      select h.id,json_agg(distinct jsonb_build_object('accountId',h.account_id,'projectId',tasks.project_id,'remoteId',tasks.remote_id))::text refs
      from members h
      join lateral (select id,account_id,canvas_deletion_started_at from projects
        where id>=h.project_id order by id limit 1) p
        on p.id=h.project_id and p.account_id=h.account_id and p.canvas_deletion_started_at is null
      join lateral (select * from tasks where project_id=p.id offset 0) tasks on true
      join lateral (select task_id,phase from task_states where task_id>=tasks.id order by task_id limit 1) ts
        on ts.task_id=tasks.id and ts.phase<>'closed'
      join lateral (select * from project_git_remotes where id>=tasks.remote_id order by id limit 1) r
        on r.id=tasks.remote_id and r.project_id=p.id and r.account_id=h.account_id
        and r.state='attached' and r.git_provider=h.provider and r.forge_repo_id=h.forge_repo_id and split_part(r.origin,'://',2)=h.host
      where ${participantWitnessSql(sql`h.head_sha`)}
      group by h.id
    ), loops as materialized (
      select h.id,json_agg(distinct jsonb_build_object('accountId',h.account_id,'projectId',r.project_id,'remoteId',r.id))::text loop_refs
      from (select m.* from members m where not exists (select from witnesses w where w.id=m.id)) h
      join lateral (select id,account_id,canvas_deletion_started_at from projects
        where id>=h.project_id order by id limit 1) p
        on p.id=h.project_id and p.account_id=h.account_id and p.canvas_deletion_started_at is null
      join lateral (select * from project_git_remotes where project_id=p.id offset 0) r
        on ${remoteOnHeadSql(sql`h`)}
      where ${loopWitnessSql()}
      group by h.id
    )
    select source,id,sort_key::text stamp,case when actionable then ${lane}::text end as action,case when runtime_unplaceable_since is not null and due_at is not null then null else ${readers} end as readers
    from visible as forge_ci_head_states left join witnesses using(id) left join loops using(id) order by source,sort_key,id`;
  }
  return sql`${raw}
 select source,id,sort_key::text stamp,case when ${eligible} then ${lane}::text end as action,${lane === "facts" ? sql`case when ${eligible} then ${readers} end` : sql`null::text`} as readers from raw as ${table}
 order by source,sort_key,id`;
}
