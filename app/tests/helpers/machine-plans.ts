import { expect } from "vitest";
import { must } from "./assert";
import { nodes, type ExplainRow, type PlanNode } from "./postgres-plan";
import type { PostgresSession, QueryParam } from "./postgres";

// Isolated throwaway database only. These probes are prerequisites, not migrations.
const receiptProbe = `create index probe_receipt on integration_inbox(account_id,(access_target#>>'{frozen,head}'),(access_target#>>'{frozen,mr}'),(access_target#>>'{frozen,requestId}'))
 where access_target#>>'{frozen,head}' is not null;
 analyze integration_inbox`;

export const branchProbe = `create index probe_push on git_push_requests(task_id,branch,git_provider,created_at desc,id desc) where state='succeeded';`;
export const tagReservationProbes = `
create index probe_tag_reserved on integration_inbox(created_at,id)
where connection_key='forge_staged_fact:v1' and access_target#>>'{frozen,completion}' is null and access_target#>>'{frozen,version}'='2' and access_target#>>'{frozen,state}'='reserved';
create index probe_binding on webhook_deliveries ((retry_repo_snapshot#>>'{forgeRouting,machine,binding}')) where scope='remote' and status<>'done' and retry_gave_up_at is null;
create index probe_tag_window on integration_inbox(account_id,provider,connection_key,(access_target#>>'{frozen,target,origin}'),(access_target#>>'{frozen,target,forgeRepoId}'),(payload->>'tag'),id)
where payload->>'tag' is not null;
`;
export const machineProbes = `
${receiptProbe};
${branchProbe}
${tagReservationProbes}
create index probe_tag_clock on integration_inbox ((greatest((access_target#>>'{frozen,due}')::numeric,(access_target#>>'{frozen,claim,until}')::numeric)),id)
where connection_key='forge_staged_fact:v1' and access_target#>>'{frozen,completion}' is null and access_target#>>'{frozen,version}'='2' and access_target#>>'{frozen,state}'='admitted';
create index probe_fact on integration_inbox(created_at,id)
where connection_key='forge_staged_fact:v1' and access_target#>>'{frozen,completion}' is null and access_target#>>'{frozen,machine,state}' in ('reserved','admitted');
create index probe_direct on webhook_deliveries ((greatest(next_attempt_at,lease_until,recovery_claim_until,'-infinity'::timestamptz)),id) where scope='remote' and status in ('claimed','failed') and retry_gave_up_at is null;
create index probe_tag_route on integration_inbox ((access_target#>>'{frozen,routing,tagProof,binding}')) where access_target#>>'{frozen,routing,tagProof,binding}' is not null;
create index probe_hint on integration_inbox ((access_target#>>'{frozen,machine,ciHint,head}')) where access_target#>>'{frozen,machine,ciHint,head}' is not null;
create index probe_recipient on integration_inbox using gin ((access_target#>'{frozen,recipients}') jsonb_path_ops) where access_target#>'{frozen,recipients}' @> '[{"disposition":"pending"}]'::jsonb;
analyze integration_inbox; analyze webhook_deliveries; analyze integration_inbox_deliveries; analyze forge_ci_head_states; analyze git_push_requests;`;

export async function machineHistory(db: PostgresSession, account: string, size: number) {
  await db.query(
    `with history as (
 insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at,created_at)
 select $1,case when n%2=0 then 'github' else 'gitlab' end,'forge_staged_fact:v1',n::text,'hash','provider_state_fact','github.tag.state','{}','{}',
 jsonb_build_object('tag','other-'||n),
 '{"frozen":{"version":2,"state":"admitted","target":{"origin":"https://github.com","forgeRepoId":"100"},"completion":{"kind":"handed_off"}}}',now(),to_timestamp(1) from generate_series(1,$2::int)n returning id,account_id)
 insert into integration_inbox_deliveries(account_id,inbox_id,due_at,status,settled_at,decision)
 select account_id,id,null,'settled',now(),'ignored' from history`,
    [account, size],
  );
  await db.query(
    `insert into webhook_deliveries(id,scope,delivery_id,event,body_sha256,status,next_attempt_at)
 select 'app'||n,'app','app'||n,'push',repeat('0',64),'failed',to_timestamp(1) from generate_series(1,$1::int)n`,
    [size],
  );
  await db.query(
    "analyze integration_inbox;analyze webhook_deliveries;analyze integration_inbox_deliveries",
  );
}

function countVisits(scans: PlanNode[]) {
  return scans.reduce(
    (sum, n) =>
      sum +
      (n["Actual Rows"] +
        (n["Rows Removed by Filter"] ?? 0) +
        (n["Rows Removed by Index Recheck"] ?? 0)) *
        n["Actual Loops"],
    0,
  );
}

// Explain reached reads before the operation changes its own eligibility.
export async function machinePlans(session: PostgresSession, run: () => Promise<void>) {
  const client = await session.db.$client.connect();
  const raw = client.query.bind(client);
  const costs: Record<string, number> = {};
  async function explain(q: string, binds: QueryParam[], key: string) {
    const { rows } = await raw<ExplainRow>("explain (analyze,buffers,format json) " + q, binds);
    const root = must(rows[0]?.["QUERY PLAN"][0], "plan").Plan;
    const scans = nodes(root).filter((n) => n["Relation Name"] ?? n["Index Name"]);
    const visits = countVisits(scans);
    if (key === "priorWitness") {
      costs.pages = (costs.pages ?? 0) + 1;
      costs.priorTotal = (costs.priorTotal ?? 0) + visits;
    }
    costs[key] = Math.max(costs[key] ?? 0, visits);
    expect(Number(Reflect.get(root, "Temp Written Blocks"))).toBe(0);
  }
  client.query = new Proxy(raw, {
    apply(target, receiver, args: [string | { text: string }, QueryParam[]]) {
      const q = typeof args[0] === "string" ? args[0] : args[0].text;
      const invoke = () =>
        Reflect.apply(target, receiver, args) as Promise<import("pg").QueryResult> | undefined;
      if (/^with ready as materialized/i.test(q) && q.includes("runtime_unplaceable_since")) {
        // Probe the reached locked selector, never run the UPDATE twice.
        const selection = q.slice(q.indexOf("(") + 1, q.indexOf(") update forge_ci_head_states"));
        return explain(selection, args[1], "placement").then(invoke);
      }
      if (!/^\s*(select|with raw as materialized|with affected as|with pins as)/i.test(q))
        return invoke();
      const key = /with pins as/i.test(q)
        ? q.includes("and lower(g.head_sha)=")
          ? "headWitness"
          : "priorWitness"
        : q.includes("frozen,repo") &&
            q.includes("frozen,completion") &&
            !q.includes("frozen,owner")
          ? "priorExpiry"
          : /^select id from forge_ci_head_states\s+where account_id>=/i.test(q)
            ? "placement"
            : /^with raw as materialized/i.test(q)
              ? "discovery"
              : /join integration_inbox s on s.account_id/i.test(q)
                ? "retention"
                : q.includes("frozen,target,forgeRepoId") && /payload"?\s*->>'tag'/.test(q)
                  ? "observations"
                  : /frozen,recipients.*@>/.test(q)
                    ? "fifo"
                    : q.includes("frozen,machine,ciHint,head")
                      ? "hints"
                      : q.includes("frozen,head") && q.includes("d.status<>")
                        ? "expiry"
                        : /from "git_push_requests".*order by/i.test(q)
                          ? "push"
                          : /AS id FROM "forge_ci_head_states".*account_id.*IS NOT NULL OR/i.test(q)
                            ? "failure"
                            : q.includes("retry_last_error='external_cause_blocked'")
                              ? "blocked"
                              : q.includes("payload->>'cut'") && q.includes("frozen,interval")
                                ? "interval"
                                : null;
      if (!key) return invoke();
      const inspection = explain(q, args[1], key);
      const callback = args.at(-1);
      if (typeof callback === "function") {
        void inspection.then(invoke, callback);
        return;
      }
      return inspection.then(invoke);
    },
  });
  client.release();
  try {
    await run();
    return costs;
  } finally {
    const current = await session.db.$client.connect();
    current.query = raw;
    current.release();
  }
}

interface Captured {
  sql: string;
  parameters?: QueryParam[];
}

async function measured(
  db: PostgresSession,
  q: Captured,
  checkScans?: (scans: PlanNode[]) => void,
) {
  const [row] = await db.query<ExplainRow>(
    "explain (analyze,buffers,format json) " + q.sql,
    q.parameters,
  );
  const plan = must(row?.["QUERY PLAN"][0], "machine query").Plan;
  const scans = nodes(plan).filter((n) => n["Relation Name"] ?? n["Index Name"]);
  checkScans?.(scans);
  expect(Number(Reflect.get(plan, "Temp Written Blocks"))).toBe(0);
  const requests = scans.filter(
    (n) =>
      n["Relation Name"] === "integration_inbox" &&
      [n.Filter, n["Index Cond"], n["Recheck Cond"]].join(" ").includes("forge_machine:request:v1"),
  );
  if (q.sql.includes("current_request.occurrence_id")) expect(requests.length).toBeGreaterThan(0);
  return {
    results: plan["Actual Rows"],
    total: countVisits(scans),
    req: countVisits(requests),
    inbox: countVisits(scans.filter((n) => n["Relation Name"] === "integration_inbox")),
    buffers: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"],
  };
}

export async function probeRequestCard(
  db: PostgresSession,
  query: Captured,
  fixture: { size: number; provider: string; designated: boolean },
  review?: Captured,
) {
  async function measure() {
    const card = await measured(db, query);
    expect(card.results).toBe(1);
    const parked = review && (await measured(db, review));
    if (parked) expect(parked.req).toBe(1);
    return { card, parked };
  }
  const baseline = await measure();
  await db.query(receiptProbe);
  const indexed = await measure();
  console.info("Forge task card", JSON.stringify({ ...fixture, baseline, indexed }));
  for (const plan of [baseline.card, baseline.parked, indexed.card, indexed.parked])
    if (plan) {
      expect(plan.total).toBeLessThan(200);
      expect(plan.req).toBeLessThanOrEqual(1);
    }
}

export async function probeLinkedHandoff(db: PostgresSession, size: number, query: Captured) {
  async function measure() {
    const card = await measured(db, query, (scans) => {
      // The matching PR can also show Sending. The linked arm must win first.
      const fallback = scans.filter((n) => n.Alias === "handoff_pr");
      expect(fallback.length).toBeGreaterThan(0);
      for (const scan of fallback) expect(scan["Actual Loops"]).toBe(0);
    });
    expect(card.results).toBe(1);
    expect(card.req).toBe(1);
    expect(card.total).toBeLessThan(200);
    return card;
  }
  const baseline = await measure();
  // Keep the delivery tick and its own baseline free of probe DDL.
  await db.query("begin");
  try {
    await db.query(receiptProbe);
    const indexed = await measure();
    console.info("Forge linked handoff", JSON.stringify({ size, baseline, indexed }));
  } finally {
    await db.query("rollback");
  }
}

export async function armLinkedPublication(
  session: PostgresSession,
  accountId: string,
  taskId: string,
  repoUrl: string,
) {
  const { resultAttemptPublications, tasks, projectGitRemotes } =
    await import("@/server/db/schema");
  const { eq } = await import("drizzle-orm");
  const { armOwnedRequest } = await import("@/server/integrations/forge/request-work");
  const [row] = await session.db
    .select({ pub: resultAttemptPublications, pin: projectGitRemotes })
    .from(resultAttemptPublications)
    .innerJoin(tasks, eq(tasks.id, resultAttemptPublications.taskId))
    .innerJoin(projectGitRemotes, eq(projectGitRemotes.id, tasks.remoteId))
    .where(eq(tasks.id, taskId));
  const { pub, pin } = must(row, "publication");
  const request = {
    taskId,
    remoteId: pin.id,
    projectId: pin.projectId,
    repoId: must(pin.forgeRepoId, "repo"),
    sha: pub.submittedHeadSha,
    base: pub.baseBranch,
    branch: pub.headBranch,
    artifactId: null,
    designationId: pub.id,
    number: pub.providerPullRequestNumber,
    requestId: pub.providerPullRequestId,
    url: pub.providerPullRequestUrl,
  };
  await session.query(
    `with src as (
      insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
      values($1,'gitlab','source','trigger','hash','provider_state_fact','gitlab.mr','{}','{}',jsonb_build_object('target',jsonb_build_object('number',$4::int)),'{}',now()) returning id,account_id),
      link as (insert into integration_inbox_deliveries(inbox_id,account_id,task_id,status,decision,settled_at,due_at)
        select id,account_id,$2,'settled','created',now(),null from src returning id)
      update tasks set inbox_delivery_id=link.id,code_target_remote_head_sha=$3,code_target=$5::jsonb from link where tasks.id=$2`,
    [
      accountId,
      taskId,
      request.sha,
      request.number,
      JSON.stringify({
        kind: "trigger_pr_head",
        branch: request.branch,
        baseBranch: request.base,
        initialHeadSha: request.sha,
        repository: { provider: "gitlab", forgeRepoId: request.repoId, repoUrl },
      }),
    ],
  );
  const id = await session.db.transaction((tx) =>
    armOwnedRequest(tx, request, { accountId, provider: "gitlab" }, true),
  );
  if (!id) throw Error("missing linked work");
  return id;
}

export async function seedGitlabHistory(db: PostgresSession, size: number, request: string) {
  await db.query(
    `insert into integration_inbox(account_id,task_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
    select i.account_id,i.task_id,i.provider,i.connection_key,'past-'||n,i.payload_hash,i.event_class,i.event_type,i.actor,i.envelope,
    i.payload || jsonb_build_object('designationId','old-'||n,'sha',case when n<=$2 then i.payload->>'sha' else md5(n::text)||'12345678' end),i.access_target,i.received_at
    from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
    cross join generate_series(1,2*$2::int)n where d.id=$1`,
    [request, size],
  );
  await db.query(
    `insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
    select i.account_id,'gitlab','forge_machine:ci:v1','episode-'||n,i.payload_hash,i.event_class,i.event_type,i.actor,i.envelope,
    jsonb_build_object('settlement',jsonb_build_object('headStateId','other-'||n,'generation',1)),
    jsonb_build_object('frozen',jsonb_build_object('head','other-'||n,'fingerprint','old','mr',7)),i.received_at
    from integration_inbox i join integration_inbox_deliveries d on d.inbox_id=i.id
    cross join generate_series(1,$2::int)n where d.id=$1`,
    [request, size],
  );
  await db.query("analyze integration_inbox");
}

export async function probeGitlabOwners(
  db: PostgresSession,
  size: number,
  request: string,
  proof: Captured,
  prior: Captured,
  current: Captured,
  handoff: Captured,
  artifact: string,
) {
  const [linked] = await db.query<{ id: string }>(
    "select inbox_id id from integration_inbox_deliveries where id=$1",
    [request],
  );
  async function compare() {
    const initial = await measured(db, prior),
      delivery = await measured(db, current),
      owners = await measured(db, proof),
      readers = await measured(db, handoff);
    expect(initial.results).toBe(0);
    expect(delivery.results).toBe(1);
    expect(readers.results).toBe(1);
    const rows = await db.query<{ id: string; linked: boolean }>(proof.sql, proof.parameters);
    expect(rows.filter((r) => r.linked).map((r) => r.id)).toEqual([linked?.id]);
    expect(rows.filter((r) => !r.linked).map((r) => r.id)).toEqual([artifact]);
    return { initial, delivery, owners, readers };
  }
  const base = await compare();
  for (const plan of [base.initial, base.delivery]) {
    if (plan.total >= 200 || plan.inbox >= 5)
      console.info("Default episode budget miss", size, plan);
  }
  await db.query(receiptProbe);
  const indexed = await compare();
  expect(indexed.owners.results).toBe(base.owners.results);
  await db.query(
    "update tasks set code_target_remote_head_sha=null where inbox_delivery_id is not null",
  );
  const absent = await measured(db, proof);
  expect(absent.results).toBe(indexed.owners.results - 1);
  console.info("Forge GitLab", JSON.stringify({ size, base, indexed, absent }));
  for (const plan of [base.owners, base.readers, ...Object.values(indexed), absent]) {
    expect(plan.inbox).toBeLessThan(5);
    expect(plan.total).toBeLessThan(200);
  }
}

// Bracket the target (second 5) in both shared orders. Include machine
// history on both sides of the partial-index predicates and clock cutoffs.
export async function deliveryBacklog(
  db: PostgresSession,
  account: string,
  size: number,
  deadlines: number,
  leases: number,
) {
  await db.query(
    `with history as (
      insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
      select $1,case when bucket<=2 and n%2=0 then 'slack' else 'github' end,
        case when bucket<=2 then 'human' when bucket=3 then 'forge_machine:ci:v1' else 'forge_machine:request:v1' end,
        bucket||':'||n,'hash','fresh','other','{}','{}','{}',
        case when bucket<=2 then '{}'::jsonb else '{"frozen":{"mode":"pinned_machine"}}'::jsonb end,now()
      from generate_series(1,$2::int)n cross join generate_series(1,5)bucket
      where n<=case bucket when 4 then $3::int when 5 then $4::int else $2 end
      returning id,account_id,occurrence_id)
    insert into integration_inbox_deliveries(account_id,inbox_id,machine_kind,due_at,retry_not_before,claim_token,claim_until,status,settled_at,decision)
    select account_id,id,
      case when b=3 then 'ci' when b>3 then 'request' end,
      -- Equal populations exercise retry floors; uneven ones use ordinary deadlines.
      case when b=1 or (b=4 and $3=$4) then edge when b=4 then now()+interval '30 seconds' end,
      case when b=4 and $3=$4 then now()+interval '1 day' end,
      case when b in (2,5) then gen_random_uuid() end,
      case when b=2 then edge when b=5 then now()+interval '60 seconds' end,
      case when b=3 then 'settled' else 'pending' end::integration_delivery_status,
      case when b=3 then now() end,
      case when b=3 then 'ignored' end::integration_decision
    from (select *,split_part(occurrence_id,':',1)::int b,
      to_timestamp(case when split_part(occurrence_id,':',2)::int<=$2/2 then 1 else 9 end) edge from history) d`,
    [account, size, deadlines, leases],
  );
  // Flush this backend's pending insert counters first. Flushed after the
  // ANALYZE, they re-arm autoanalyze mid-case, and statistics refreshed after
  // the target rows land can move the delivery range to the shared due index.
  await db.query("select pg_stat_force_next_flush()");
  await db.query("vacuum (analyze) integration_inbox, integration_inbox_deliveries");
}

export async function measureDeliveryClaim<T>(
  session: PostgresSession,
  label: string,
  claim: () => Promise<T>,
  hits: 0 | 1,
  requestRemote?: string,
  after?: string,
) {
  const { instrumentPostgresPool } = await import("./postgres");
  const recorder = instrumentPostgresPool(session.db.$client, { captureParameters: () => true });
  recorder.start();
  const result = await claim().finally(() => {
    recorder.stop();
    recorder.restore();
  });
  const statements = recorder.queries.length;
  expect(statements).toBeLessThanOrEqual(4);
  const batches = recorder.queries.filter((q) => q.sql.includes("WITH targets AS"));
  expect(batches).toHaveLength(requestRemote ? 1 : 0);
  if (requestRemote) {
    const refs = batches[0]?.parameters?.[0];
    if (typeof refs !== "string") throw Error("missing reader targets");
    expect(JSON.parse(refs)).toMatchObject([{ remoteId: requestRemote }]);
  }
  const discovery = recorder.queries.filter((q) => q.sql.includes("with raw as materialized"));
  expect(discovery).toHaveLength(1);
  for (const q of recorder.queries) {
    const [row] = await session.query<ExplainRow>(
      "explain (analyze,buffers,format json) " + q.sql,
      q.parameters,
    );
    const plan = must(row?.["QUERY PLAN"][0], "claim plan").Plan;
    const scans = nodes(plan).filter((n) => n["Relation Name"] ?? n["Index Name"]);
    const visits = countVisits(scans);
    const buffers = plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
    const range = q === discovery[0];
    console.info("Forge delivery", { label, range, statements, visits, buffers });
    expect(nodes(plan).some((n) => n["Node Type"] === "LockRows")).toBe(false);
    expect(visits).toBeLessThanOrEqual(64);
    if (range) {
      if (after) {
        expect(q.parameters).toContain("front");
        expect(q.parameters).toContain(after);
        expect(q.sql).toContain(",id)>(");
      }
      const rawRows = (after ? 3 : 2) * hits;
      expect(plan["Actual Rows"]).toBe(rawRows);
      expect(
        countVisits(scans.filter((n) => n["Relation Name"] === "integration_inbox")),
      ).toBeLessThanOrEqual(rawRows);
    }
  }
  return result;
}
