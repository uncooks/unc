import { sql, type SQL } from "drizzle-orm";
import { effectiveDueAtSql } from "@/server/db/effective-due";
import { PINNED_GITLAB_CI } from "@/server/runtime/protocol";
import {
  repositoryRuntimeNotHeldSql,
  repositoryRuntimeWaitableSql,
  tagProofNotHeldSql,
} from "@/server/runtime/repository-reach";
import { CI_KEY, REQUEST_KEY } from "./machine-inbox";

const now = sql`statement_timestamp()`;
const due = effectiveDueAtSql(sql`due_at`, sql`retry_not_before`);
const unclaimed = sql`due_at is not null and claim_token is null and retry_gave_up_at is null and ${due}<=${now}`;
const expired = sql`claim_until is not null and claim_until<=${now}`;
const directClock = sql`greatest(next_attempt_at,lease_until,recovery_claim_until,'-infinity'::timestamptz)`;
const stage = sql`connection_key='forge_staged_fact:v1' and access_target#>>'{frozen,completion}' is null`;
const tag = sql`${stage} and access_target#>>'{frozen,version}'='2'`;
const tagClock = sql`greatest((access_target#>>'{frozen,due}')::numeric,(access_target#>>'{frozen,claim,until}')::numeric)`;
const ci = sql`forge_ci_head_states`;
const delivery = sql`integration_inbox_deliveries`;
const inbox = sql`integration_inbox`;
const receipts = sql`webhook_deliveries`;

export type Lane = keyof typeof ranges;
interface Range {
  table: SQL;
  key: SQL;
  predicate: SQL;
}
const ranges = {
  direct: {
    table: receipts,
    key: directClock,
    predicate: sql`scope='remote' and status in ('claimed','failed') and retry_gave_up_at is null and ${directClock}<=${now}`,
  },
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
  ci: { table: ci, key: due, predicate: unclaimed },
  ciLease: { table: ci, key: sql`claim_until`, predicate: expired },
  parked: {
    table: ci,
    key: sql`account_id`,
    predicate: sql`runtime_unplaceable_since is not null and due_at is null and claim_token is null and retry_gave_up_at is null`,
  },
  delivery: { table: delivery, key: due, predicate: unclaimed },
  deliveryLease: { table: delivery, key: sql`claim_until`, predicate: expired },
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
}
export interface Round {
  after: Position;
  end: Position;
}

function ciReady(parked: boolean) {
  const account = sql`forge_ci_head_states.account_id`;
  function available(capability?: typeof PINNED_GITLAB_CI) {
    const wait = repositoryRuntimeWaitableSql(account, now, capability);
    const ready = repositoryRuntimeNotHeldSql(account, now, true, capability);
    return parked ? sql`${wait} and ${ready}` : sql`not ${wait} or ${ready}`;
  }
  return sql`case when provider='gitlab' then (${available(PINNED_GITLAB_CI)}) else (${available()}) end`;
}

// Return the raw keys even for held or foreign rows. Eligibility must not
// push a filter below the page cap or strand the cursor on a rejected page.
export function discover(lane: Lane, round?: Round, hint?: string, retry?: string) {
  const { table, key, predicate } = ranges[lane];
  const fields =
    table === ci
      ? sql`,account_id,provider`
      : table === delivery
        ? sql`,inbox_id,status`
        : lane === "tags"
          ? sql`,account_id,provider,access_target,payload`
          : lane === "facts"
            ? sql`,access_target`
            : lane === "retention"
              ? sql`,scope,status,completed_at,claim_token,recovery_claim_token`
              : sql``;
  const page = (source: Candidate["source"], condition: SQL, reverse = false, limit = 32) => {
    const order = reverse ? sql`desc` : sql`asc`;
    return sql`(select ${source}::text as source,id,${key} as sort_key${fields} from ${table}
 where ${predicate} and ${condition} order by ${key} ${order},id ${order} limit ${limit})`;
  };
  const parts = [
    page(
      "page",
      round
        ? sql`(${key},id)>(${round.after.stamp},${round.after.id}) and (${key},id)<=(${round.end.stamp},${round.end.id})`
        : sql`true`,
    ),
    page("recent", sql`true`, true, lane === "retention" ? 1 : 32),
  ];
  if (round && lane !== "retention") parts.push(page("front", sql`true`));
  if (hint)
    parts.push(
      page("hint", lane === "parked" ? sql`account_id=${hint}` : sql`id=${hint}`, false, 1),
    );
  if (retry) parts.push(page("retry", sql`id=${retry}`, false, 1));
  let eligible = sql`true`;
  if (table === ci) eligible = ciReady(lane === "parked");
  if (lane === "tags") eligible = tagProofNotHeldSql(now);
  // A reserved stage belongs to the transport through its retry deadline.
  // Recovery repeats this orphan check under the coverage and stage locks.
  const open = sql`d.scope='remote' and d.status<>'done' and d.retry_gave_up_at is null`;
  const binding = sql`d.retry_repo_snapshot#>>'{forgeRouting,machine,binding}'`;
  if (lane === "reservations")
    eligible = sql`(select 1 from webhook_deliveries d where ${open}
      and ${binding}=integration_inbox.id::text limit 1) is null`;
  if (lane === "facts")
    eligible = sql`access_target#>>'{frozen,machine,state}'='admitted' or
      (select 1 from webhook_deliveries d where ${open}
       and d.remote_id=integration_inbox.access_target#>>'{frozen,target,remoteId}'
       and ${binding}=any(array(select jsonb_array_elements_text(integration_inbox.access_target#>'{frozen,machine,copies}'))) limit 1) is null`;
  if (lane === "retention")
    eligible = sql`scope='remote' and status='done' and completed_at<=${now}-interval '23 hours' and claim_token is null and recovery_claim_token is null`;
  const action =
    table === delivery
      ? sql`case when status='pending' then
 (select connection_key from integration_inbox i where i.id=inbox_id
 and i.connection_key in (${REQUEST_KEY},${CI_KEY}) and i.access_target#>>'{frozen,mode}'='pinned_machine') end`
      : sql`case when ${eligible} then ${lane}::text end`;
  return sql`with raw as materialized (${sql.join(parts, sql` union all `)})
 select source,id,sort_key::text stamp,${action} as action from raw as ${table}
 order by source,sort_key,id`;
}
