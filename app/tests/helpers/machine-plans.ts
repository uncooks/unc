import { expect } from "vitest";
import { must } from "./assert";
import { nodes, type ExplainRow } from "./postgres-plan";
import type { PostgresSession, QueryParam } from "./postgres";

// Isolated throwaway database only. These probes are prerequisites, not migrations.
export const machineProbes = `
create index probe_tag_clock on integration_inbox ((greatest((access_target#>>'{frozen,due}')::numeric,(access_target#>>'{frozen,claim,until}')::numeric)),id)
where connection_key='forge_staged_fact:v1' and access_target#>>'{frozen,completion}' is null and access_target#>>'{frozen,version}'='2' and access_target#>>'{frozen,state}'='admitted';
create index probe_tag_reserved on integration_inbox(created_at,id)
where connection_key='forge_staged_fact:v1' and access_target#>>'{frozen,completion}' is null and access_target#>>'{frozen,version}'='2' and access_target#>>'{frozen,state}'='reserved';
create index probe_fact on integration_inbox(created_at,id)
where connection_key='forge_staged_fact:v1' and access_target#>>'{frozen,completion}' is null and access_target#>>'{frozen,machine,state}' in ('reserved','admitted');
create index probe_direct on webhook_deliveries ((greatest(next_attempt_at,lease_until,recovery_claim_until,'-infinity'::timestamptz)),id) where scope='remote' and status in ('claimed','failed') and retry_gave_up_at is null;
create index probe_binding on webhook_deliveries ((retry_repo_snapshot#>>'{forgeRouting,machine,binding}')) where scope='remote' and status<>'done' and retry_gave_up_at is null;
create index probe_delivery_lease on integration_inbox_deliveries(claim_until,id) where claim_until is not null;
create index probe_ci_lease on forge_ci_head_states(claim_until,id) where claim_until is not null;
create index probe_tag_window on integration_inbox(account_id,provider,connection_key,(access_target#>>'{frozen,target,origin}'),(access_target#>>'{frozen,target,forgeRepoId}'),(payload->>'tag'),id)
where payload->>'tag' is not null;
create index probe_tag_route on integration_inbox ((access_target#>>'{frozen,routing,tagProof,binding}')) where access_target#>>'{frozen,routing,tagProof,binding}' is not null;
create index probe_hint on integration_inbox ((access_target#>>'{frozen,machine,ciHint,head}')) where access_target#>>'{frozen,machine,ciHint,head}' is not null;
create index probe_ci_pending on integration_inbox ((access_target#>>'{frozen,head}')) where access_target#>>'{frozen,mode}'='pinned_machine';
create index probe_recipient on integration_inbox using gin ((access_target#>'{frozen,recipients}') jsonb_path_ops) where access_target#>'{frozen,recipients}' @> '[{"disposition":"pending"}]'::jsonb;
create index probe_push on git_push_requests(task_id,branch,project_id,git_provider,forge_repo_id,(lower(substring(repo_url from '^https?://[^/]+'))),created_at desc,id desc) where state='succeeded';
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

// Explain reached reads before the operation changes its own eligibility.
export async function machinePlans(session: PostgresSession, run: () => Promise<void>) {
  const client = await session.db.$client.connect();
  const raw = client.query.bind(client);
  const costs: Record<string, number> = {};
  async function explain(q: string, binds: QueryParam[], key: string) {
    const { rows } = await raw<ExplainRow>("explain (analyze,buffers,format json) " + q, binds);
    const root = must(rows[0]?.["QUERY PLAN"][0], "plan").Plan;
    const scans = nodes(root).filter((n) => n["Relation Name"] ?? n["Index Name"]);
    const visits = scans.reduce(
      (sum, n) =>
        sum +
        (n["Actual Rows"] +
          (n["Rows Removed by Filter"] ?? 0) +
          (n["Rows Removed by Index Recheck"] ?? 0)) *
          n["Actual Loops"],
      0,
    );
    costs[key] = Math.max(costs[key] ?? 0, visits);
    expect(Number(Reflect.get(root, "Temp Written Blocks"))).toBe(0);
  }
  client.query = new Proxy(raw, {
    apply(target, receiver, args: [string | { text: string }, QueryParam[]]) {
      const q = typeof args[0] === "string" ? args[0] : args[0].text;
      const invoke = () =>
        Reflect.apply(target, receiver, args) as Promise<import("pg").QueryResult> | undefined;
      if (!/^\s*(select|with raw as materialized)/i.test(q)) return invoke();
      const key = /^with raw as materialized/i.test(q)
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
