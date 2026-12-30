import { must } from "./assert";
import { expect } from "vitest";
import type { PostgresSession, QueryParam } from "./postgres";
import {
  duePlanViolations,
  expectBoundedScans,
  relationCatalog,
  nodes,
  type PlanNode,
} from "./postgres-plan";

// Isolated worker fixtures can exercise the exact predicates before rollout.
export async function installRepairIndexes(session: PostgresSession) {
  // A background ANALYZE between two measurements can make a sequential scan of
  // these small tables cheaper than the index. The fixture owns their statistics.
  await session.query(`
    ALTER TABLE integration_inbox SET (autovacuum_enabled=false);
    ALTER TABLE integration_inbox_deliveries SET (autovacuum_enabled=false);
    ALTER TABLE task_input_mailbox SET (autovacuum_enabled=false);
    ALTER TABLE pending_agent_inputs SET (autovacuum_enabled=false);
    ALTER TABLE task_states SET (autovacuum_enabled=false);
    CREATE INDEX IF NOT EXISTS task_input_mailbox_repair_idx ON task_input_mailbox (sequence,id)
      WHERE presentation->'obligation' IS NOT NULL AND drained_at IS NULL AND due_at IS NULL AND retry_gave_up_at IS NULL;
    CREATE INDEX IF NOT EXISTS integration_inbox_deliveries_hold_expiry_idx ON integration_inbox_deliveries (identity_expires_at,id)
      WHERE identity_key LIKE 'forge-hold:%' AND status IN ('pending','held','awaiting_identity') AND input_rearmed_at IS NULL AND task_id IS NULL AND identity_expires_at IS NOT NULL;
    ANALYZE integration_inbox; ANALYZE integration_inbox_deliveries;
    ANALYZE task_input_mailbox; ANALYZE pending_agent_inputs; ANALYZE task_states;`);
}

interface Measurement {
  sql: string;
  binds: QueryParam[];
  plan: PlanNode;
  memory?: number;
}
// The smallest block limit below. Only a sample above it needs confirming.
const CONFIRMED_BLOCKS = 100;
const CONFIRMING_SAMPLES = 4;
const page = /select page.id, page.sort_key/i;
const lease = /claimed as\s*\(/i;
const blocks = (p: PlanNode) =>
  p["Shared Hit Blocks"] +
  p["Shared Read Blocks"] +
  (p["Local Hit Blocks"] ?? 0) +
  (p["Local Read Blocks"] ?? 0);
function checkBounds(plans: Measurement[], discovery: boolean, sources = 1, publication = false) {
  const visits = new Map<string, number>();
  const probes = new Map<string, number>();
  let total = 0;
  for (const { plan } of plans) {
    total += blocks(plan);
    expect(Reflect.get(plan, "Temp Read Blocks")).toBe(0);
    expect(Reflect.get(plan, "Temp Written Blocks")).toBe(0);
    for (const node of nodes(plan)) {
      // Bitmap leaves can walk dead entries invisible to the heap scan.
      const relation = node["Relation Name"] ?? node["Index Name"];
      const loops = node["Actual Loops"];
      if (!loops) continue;
      expect(
        (Number(Reflect.get(node, "Rows Removed by Join Filter")) || 0) * loops,
      ).toBeLessThanOrEqual(200);
      if (!relation || !node["Node Type"].endsWith("Scan")) continue;
      const examined =
        (node["Actual Rows"] +
          (node["Rows Removed by Filter"] ?? 0) +
          (node["Rows Removed by Index Recheck"] ?? 0)) *
        loops;
      visits.set(relation, (visits.get(relation) ?? 0) + examined);
      probes.set(
        relation,
        (probes.get(relation) ?? 0) +
          Math.max(loops, Number(Reflect.get(node, "Index Searches")) || 0),
      );
    }
  }
  // Exhaustion includes task publication, which has its own projection costs.
  // The exhaustion gate counts all physical visits, including publication.
  if (!publication)
    expect(total, plans.map((p) => p.sql.slice(0, 200)).join("\n")).toBeLessThanOrEqual(
      discovery ? 2048 * sources : 256,
    );
  for (const [name, count] of visits)
    expect(count, name).toBeLessThanOrEqual(discovery ? 200 * sources : 100);
  for (const [name, count] of probes)
    expect(count, name).toBeLessThanOrEqual(discovery ? 200 * sources : 8);
}

export function reportCoverage(plans: Measurement[], label: string) {
  const summary: Record<string, { visits: number; probes: number; blocks: number; peak: number }> =
    {};
  for (const { plan } of plans)
    for (const node of nodes(plan)) {
      const name = node["Relation Name"];
      if (
        !name ||
        !["account_integration_projects", "projects", "project_git_remotes"].includes(name) ||
        !node["Actual Loops"]
      )
        continue;
      const stats = (summary[name] ??= { visits: 0, probes: 0, blocks: 0, peak: 0 });
      const loops = node["Actual Loops"];
      const visits =
        loops *
        (node["Actual Rows"] +
          (node["Rows Removed by Filter"] ?? 0) +
          (node["Rows Removed by Index Recheck"] ?? 0));
      stats.visits += visits;
      stats.peak = Math.max(stats.peak, visits);
      stats.probes += Math.max(loops, Number(Reflect.get(node, "Index Searches")) || 0);
      stats.blocks += blocks(node);
    }
  console.info("hosted coverage", label, JSON.stringify(summary));
  expect(summary.account_integration_projects?.probes).toBeGreaterThan(0);
  for (const [name, stats] of Object.entries(summary)) {
    expect(stats.visits, name).toBeLessThanOrEqual(100);
    expect(stats.probes, name).toBeLessThanOrEqual(100);
  }
}

function scans(item: Measurement, relation: string) {
  return nodes(item.plan).filter(
    (n) => n["Relation Name"] === relation && n["Node Type"].endsWith("Scan") && n["Actual Loops"],
  );
}

export function expectMailboxRanges(item: Measurement, fallback: boolean, resumed: boolean) {
  const ranges = scans(item, "task_input_mailbox");
  expect(ranges.length).toBeGreaterThan(0);
  for (const [i, n] of ranges.entries()) {
    expect(n["Index Name"]).toBe(
      fallback ? "task_input_mailbox_pkey" : "task_input_mailbox_repair_idx",
    );
    if (resumed) {
      expect(n["Index Cond"]).toContain(fallback ? "id" : "ROW(sequence, id)");
      expect(n["Index Cond"]).toContain(i ? " <= " : " > ");
    }
  }
}

export function expectTupleLock(item: Measurement, relation: string, busy = false) {
  const reads = scans(item, relation);
  expect(reads).toHaveLength(2);
  expect(reads.find((n) => n["Index Name"] === relation + "_pkey")?.["Index Cond"]).toContain(
    "id >=",
  );
  const target = must(
    reads.find((n) => n["Node Type"] === "Tid Scan"),
    "exact tuple",
  );
  expect(target["TID Cond"]).toContain("ctid =");
  expect(target["Actual Rows"]).toBe(1);
  expect(item.plan["Node Type"]).toBe("LockRows");
  expect(item.plan["Actual Rows"]).toBe(busy ? 0 : 1);
}

export function expectExpiryAction(plans: Measurement[]) {
  const delivery = "integration_inbox_deliveries";
  const inbox = "integration_inbox";
  const lock = must(
    plans.find(
      (p) =>
        p.plan["Node Type"] === "LockRows" && /identity_expires_at.*clock_timestamp/i.test(p.sql),
    ),
    "expiry lock",
  );
  for (const table of [delivery, inbox]) {
    const load = must(
      plans.find(
        (p) =>
          p.plan["Node Type"] !== "LockRows" &&
          !page.test(p.sql) &&
          /^select/i.test(p.sql) &&
          scans(p, table).length,
      ),
      table,
    );
    expect(load.plan["Actual Rows"]).toBe(1);
    expect(scans(load, table).some((n) => n["Index Cond"]?.includes("id >="))).toBe(true);
    checkBounds([load], false);
  }
  expectTupleLock(lock, delivery);
  expect(scans(lock, inbox)[0]?.["Index Cond"]).toContain("id >=");
  checkBounds([lock], false);
  for (const table of [delivery, "integration_receipts"]) {
    const write = must(
      plans.find((p) => p.sql.startsWith('update "' + table + '"')),
      table,
    );
    expect(
      scans(write, table).some((n) => n["Node Type"] === "Tid Scan" && n["Actual Rows"] === 1),
    ).toBe(true);
    checkBounds([write], false);
  }
}

function expectPromptReads(plans: Measurement[], retry: boolean) {
  const prompts = plans.filter((p) =>
    /from "integration_outbox" where .*"identity_hold_id" >=/i.test(p.sql),
  );
  expect(prompts).toHaveLength(1);
  const prompt = must(prompts[0], "prompt");
  const lookup = must(scans(prompt, "integration_outbox")[0], "prompt probe");
  expect(lookup["Index Name"]).toBe("integration_outbox_identity_hold_idx");
  expect(lookup["Index Cond"]).toContain("identity_hold_id >=");
  if (retry) expect(lookup["Actual Rows"]).toBe(1);
  const origins = plans.filter((p) =>
    /from "integration_inbox_deliveries" inner join "integration_inbox".*where "integration_inbox_deliveries"."id" = \$1 limit/i.test(
      p.sql,
    ),
  );
  expect(origins.length).toBeGreaterThan(0);
  for (const item of origins) {
    expect(item.plan["Actual Rows"]).toBe(1);
    checkBounds([item], false);
  }
  const anchor = must(plans[plans.indexOf(prompt) - 1], "prompt anchor");
  expect(anchor.sql).toContain('from "integration_inbox_deliveries" where ctid=');
  expect(anchor.plan["Actual Rows"]).toBe(1);
  if (retry)
    expect(plans.filter((p) => /identity_expires_at.*clock_timestamp/i.test(p.sql))).toHaveLength(
      1,
    );
}

/** Explain on the worker's own connection before each action, including
 * uncommitted changes from earlier statements. Never replay a cleared queue. */
export async function measureRepair<T>(
  session: PostgresSession,
  label: string,
  run: () => Promise<T>,
  scope: "worker" | "prompt" | "mutation" | "delivery" = "worker",
  grantObserver?: PostgresSession,
  beforeReceipt?: () => Promise<void>,
) {
  const client = await session.db.$client.connect();
  const raw = client.query.bind(client);
  const relations = label.includes("scalar")
    ? await relationCatalog(client).catch((error: Error) => {
        client.release();
        throw error;
      })
    : undefined;
  const plans: Measurement[] = [];
  const observedLocks: { account_integration_id: string; project_id: string }[][] = [];
  const planIssues: string[] = [];
  interface Row {
    "QUERY PLAN": [{ Plan: PlanNode; Planning: { "Memory Used": number } }];
  }
  const explain = async (sql: string, binds: QueryParam[]) => {
    const nested = client.getTransactionStatus() === "T";
    if (grantObserver && sql.startsWith('update "integration_receipts"')) {
      // The preceding EXPLAIN has rolled back. Only the worker's real
      // statement can keep these grants unavailable to an independent writer.
      expect(nested).toBe(true);
      const held = await grantObserver.query<{
        account_integration_id: string;
        project_id: string;
      }>(`WITH free AS MATERIALIZED (
        SELECT account_integration_id,project_id FROM account_integration_projects FOR UPDATE SKIP LOCKED)
        SELECT account_integration_id,project_id FROM account_integration_projects
        EXCEPT SELECT * FROM free ORDER BY project_id`);
      observedLocks.push(held);
      await beforeReceipt?.();
    }
    const isolated = async (work: () => Promise<void>) => {
      await raw(nested ? "SAVEPOINT pre_action" : "BEGIN");
      try {
        await work();
      } finally {
        await raw(nested ? "ROLLBACK TO pre_action; RELEASE SAVEPOINT pre_action" : "ROLLBACK");
      }
    };
    const analyze = async () => {
      const result = await raw<Row>("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + sql, binds);
      return must(result.rows[0], "plan")["QUERY PLAN"][0].Plan;
    };
    await isolated(async () => {
      // Scalar claim includes the returned row lookup. Record the subsequent
      // provider, task and settlement work separately from its planner budget.
      const leased = plans.findIndex((p) => lease.test(p.sql));
      const inClaim = leased === -1 || plans.length === leased + 1;
      const memory =
        (inClaim && relations && sql.includes("task_input_mailbox")) ||
        (scope === "delivery" && lease.test(sql))
          ? must(
              (await raw<Row>("EXPLAIN (GENERIC_PLAN,MEMORY,FORMAT JSON) " + sql)).rows[0],
              "generic",
            )["QUERY PLAN"][0].Planning["Memory Used"]
          : undefined;
      if (relations && inClaim) {
        // Replay the reached binds with the structural guard independently
        // of the default-planner execution, including the ad hoc task claim.
        await raw("SAVEPOINT structural; SET LOCAL enable_seqscan=off; SET LOCAL jit=off");
        const structural = await raw<Row>("EXPLAIN (VERBOSE,FORMAT JSON) " + sql, binds);
        await raw("ROLLBACK TO structural; RELEASE SAVEPOINT structural");
        const exhausted = /"retry_gave_up_at" is not null/i.test(sql);
        const candidate = lease.test(sql) || /^\s*SELECT 1 FROM/i.test(sql);
        const issues = duePlanViolations(
          must(structural.rows[0], "structural")["QUERY PLAN"][0].Plan,
          {
            relations,
            ...(exhausted ? { exactEligibilityIndex: "task_input_mailbox_exhausted_idx" } : {}),
            ...(candidate
              ? {
                  selectiveOn: [
                    "task_input_mailbox.due_at",
                    "task_input_mailbox.claim_until",
                    "task_input_mailbox.sequence",
                  ],
                }
              : {}),
          },
        );
        planIssues.push(...issues);
      }
      plans.push({ sql, binds, memory, plan: await analyze() });
    });
    // DDL anywhere on the server can reset this backend's catalog caches, and
    // EXPLAIN charges the reload to the running statement. A reload only adds
    // blocks, so the smallest sample is the closest to the plan's own cost and
    // a plan that is over its limit stays over it in every sample.
    const measured = must(plans.at(-1), "measurement");
    for (let n = 1; n < CONFIRMING_SAMPLES && blocks(measured.plan) > CONFIRMED_BLOCKS; n += 1)
      await isolated(async () => {
        const plan = await analyze();
        if (blocks(plan) < blocks(measured.plan)) measured.plan = plan;
      });
  };
  client.query = new Proxy(raw, {
    apply(target, receiver, args: [string | { text: string }, QueryParam[]]) {
      const input = args[0];
      const sql = typeof input === "string" ? input : input.text;
      const invoke = () =>
        Reflect.apply(target, receiver, args) as Promise<import("pg").QueryResult> | undefined;
      if (
        !/^\s*(select|update|with|insert|delete)/i.test(sql) ||
        (label !== "exhaustion" &&
          label !== "hosted" &&
          !/integration_inbox|integration_outbox|task_input_mailbox|identity_hold_id|integration_receipts|accounts|advisory/i.test(
            sql,
          ))
      )
        return invoke();
      const probing = explain(sql, Array.isArray(args[1]) ? args[1] : []);
      const callback = args.at(-1);
      if (typeof callback === "function") {
        void probing.then(invoke, callback);
        return;
      }
      return probing.then(invoke);
    },
  });
  client.release();
  try {
    const result = await run();
    expect(plans.length, label).toBeGreaterThan(0);
    if (relations) {
      expect(planIssues, label).toEqual([]);
      expect(plans.filter((p) => lease.test(p.sql))).toHaveLength(1);
      const claimEnd = plans.findIndex((p) => lease.test(p.sql)) + 2;
      if (label.endsWith("hit")) {
        // Exhaustion miss, optional idle witness, lease and returned head.
        expect(
          plans.slice(0, claimEnd).map((p) => p.plan["Actual Rows"]),
          label,
        ).toEqual(label.includes("idle") ? [0, 1, 1, 1] : [0, 1, 1]);
      } else expect(plans.length).toBe(label.endsWith("late") || label.endsWith("idle") ? 3 : 2);
      const queues = ["task_input_mailbox", "integration_inbox_deliveries", "integration_inbox"];
      for (const { plan, sql } of plans.slice(0, claimEnd)) {
        expect(blocks(plan), label).toBeLessThanOrEqual(100);
        if (!label.startsWith("100 ")) expectBoundedScans(plan, queues, 20);
        else {
          // A 100-row fixture may fit a sequential scan; allow one
          // small-table pass per candidate, never an unbounded nested loop.
          for (const node of nodes(plan)) {
            if (
              !queues.includes(node["Relation Name"] ?? "") ||
              !node["Node Type"].endsWith("Scan")
            )
              continue;
            const visited =
              (node["Actual Rows"] +
                (node["Rows Removed by Filter"] ?? 0) +
                (node["Rows Removed by Index Recheck"] ?? 0)) *
              node["Actual Loops"];
            expect(visited, label).toBeLessThanOrEqual(200);
          }
        }
        if (lease.test(sql)) {
          for (const relation of queues.slice(1)) {
            const matches = nodes(plan)
              .filter((n) => n["Relation Name"] === relation)
              .reduce((n, scan) => n + scan["Actual Rows"] * scan["Actual Loops"], 0);
            expect(matches, relation).toBeGreaterThanOrEqual(label.endsWith("late") ? 2 : 1);
          }
        }
      }
    }
    if (scope === "prompt") expectPromptReads(plans, label.endsWith("unlinked retry"));
    if (scope === "mutation") {
      const locked = must(
        plans.find((p) => p.sql.includes("ctid=") && p.sql.endsWith("for update")),
        "singleton lock",
      );
      expectTupleLock(locked, "integration_inbox_deliveries");
      expect(scans(locked, "integration_inbox")[0]?.["Index Cond"]).toContain("id >=");
      if (label.endsWith("deleted")) {
        for (const table of ["integration_inbox_deliveries", "integration_receipts"])
          expect(
            plans.filter(
              (p) => p.sql.startsWith('update "' + table + '"') && p.sql.includes("ctid="),
            ),
          ).toHaveLength(2);
      }
    }
    const pages = new Map<string, Measurement[]>();
    // Exhaustion precedes repair; inspect that inherited path separately.
    const repairStart = label === "exhaustion" ? plans.findIndex((p) => page.test(p.sql)) : 0;
    if (label === "exhaustion") {
      expect(repairStart).toBeGreaterThan(0);
      if (grantObserver)
        expect(observedLocks).toEqual([
          [{ account_integration_id: "installation", project_id: "a" }],
        ]);
      for (const [index, item] of plans.slice(0, repairStart).entries())
        checkBounds(
          [item],
          index === 0,
          1,
          item.sql.startsWith('select "tasks"."id", "tasks"."project_id", "tasks"."number"'),
        );
    }
    for (const item of plans.slice(repairStart)) {
      const sql = item.sql;
      // Cohort reads predicate on the key without the occurrence ID.
      if (/where \(*"integration_inbox_deliveries"\."identity_key" =/i.test(sql))
        throw new Error("unexpected cohort lookup for staged occurrence");
      if (page.test(sql)) {
        const source = sql.includes(" AS missing")
          ? "fallback"
          : sql.includes("identity_expires_at")
            ? "expiry"
            : "mail";
        pages.set(source, [...(pages.get(source) ?? []), item]);
      } else if (lease.test(sql) || item.memory !== undefined) {
        if (item.memory !== undefined && scope !== "delivery") {
          // The ad hoc per-task claim uses the unregistered statement limits.
          // Hot limits are the integration-mailbox-drain:claim budget in due-work-plans.postgres.test.ts.
          const hot = lease.test(sql) && !label.includes("per-task");
          expect(Buffer.byteLength(sql)).toBeLessThanOrEqual(hot ? 5093 : 143471);
          expect(item.memory).toBeLessThanOrEqual(hot ? 446 : 32768);
        }
      } else if (
        /ctid=\(SELECT CASE WHEN id=|UPDATE task_input_mailbox m SET due_at|"identity_hold_id" (?:=|>=)|identity_expires_at.*clock_timestamp/i.test(
          sql,
        )
      ) {
        checkBounds([item], false);
      } else if (
        // Existing worker controls additionally cap the surrounding routing,
        // lease and authority statements. Singleton audits record these separately.
        scope === "worker" &&
        /where \(*"integration_inbox_deliveries"\."id" = \$|^update "integration_(inbox_deliveries|receipts)" set/i.test(
          sql,
        )
      )
        checkBounds([item], false);
    }
    for (const items of pages.values()) {
      expect(items).toHaveLength(1);
      expect(items.reduce((n, q) => n + q.plan["Actual Rows"], 0)).toBeLessThanOrEqual(100);
      checkBounds(items, true);
    }
    if (pages.has("mail") && pages.has("fallback"))
      checkBounds([...pages.values()].flat(), true, 2);
    return { result, plans, pages };
  } finally {
    client.query = raw;
  }
}

type DeliveryJob = import("@/server/scheduler/due-work").DueWorkJob<
  import("@/server/integrations/routing/registry").InboxDelivery
>;

export async function measureDelivery(
  session: PostgresSession,
  job: DeliveryJob,
  proofReads: 0 | 1 = 0,
  history?: { size: number; foreign: boolean },
) {
  const staged = job.name === "staged-forge-inbox-delivery";
  const { result, plans } = await measureRepair(
    session,
    job.name,
    () => job.claim(session.db, { limit: 4 }),
    "delivery",
  );
  // Lease and reload (or inline sweep on a miss), plus staged identity discovery.
  expect(plans).toHaveLength(staged ? 3 : 2);
  const claims = plans.filter((p) => lease.test(p.sql));
  expect(claims).toHaveLength(1);
  const item = must(claims[0], "lease");
  expect(Buffer.byteLength(item.sql)).toBeLessThanOrEqual(staged ? 143471 : 14669);
  expect(item.memory).toBeLessThanOrEqual(staged ? 32768 : 1451);
  const all = nodes(item.plan);
  const scans = all.filter((n) => n["Relation Name"] === "integration_inbox");
  expect(scans.filter((n) => n.Alias !== "tag_binding")).toHaveLength(1);
  const proof = scans.filter((n) => n.Alias === "tag_binding");
  expect(proof).toMatchObject(
    staged
      ? [
          {
            "Index Name": "integration_inbox_pkey",
            "Actual Loops": proofReads,
            "Actual Rows": proofReads,
          },
        ]
      : [],
  );
  if (history) {
    const visits = scans.reduce(
      (sum, n) =>
        sum +
        (n["Actual Rows"] +
          (n["Rows Removed by Filter"] ?? 0) +
          (n["Rows Removed by Index Recheck"] ?? 0)) *
          n["Actual Loops"],
      0,
    );
    expect(visits).toBeLessThanOrEqual(history.size + 1);
    expect(blocks(item.plan)).toBeLessThanOrEqual(history.foreign ? 100 + 8 * history.size : 100);
    if (history.size === 10000 && !history.foreign)
      expectBoundedScans(item.plan, ["integration_inbox", "integration_inbox_deliveries"], 16);
    for (const node of all) {
      if (
        node["Relation Name"] === "external_failure_causes" ||
        node["Relation Name"] === "external_failure_blocked_work"
      )
        expect(node["Actual Loops"]).toBeLessThanOrEqual(result.length);
    }
  }
  if (staged) expect(proof[0]?.["Index Cond"]).toContain("id >=");
  if (proofReads) expect(blocks(must(proof[0], "binding"))).toBeLessThanOrEqual(8);
  expect(item.plan["Actual Rows"]).toBe(result.length);
  expect(item.plan).toMatchObject({ "Temp Written Blocks": 0, "Temp Read Blocks": 0 });
  return result;
}

export async function deliveryHistory(
  session: PostgresSession,
  createJob: (db: PostgresSession["db"]) => DeliveryJob,
  accountId: string,
  id: string,
  size: number,
  foreign: boolean,
) {
  let job = createJob(session.db);
  const staged = job.name === "staged-forge-inbox-delivery";
  if (staged) await installRepairIndexes(session);
  const mode = staged !== foreign ? "remote_ingress" : "scalar";
  await session.query(
    `with originals as (
    insert into integration_inbox(id,account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
    select md5('history'||n)::uuid,$1,'fixture','history',n::text,'hash','fresh','other','{}','{}','{}',
      jsonb_build_object('frozen',jsonb_build_object('mode',$3::text)),now() from generate_series(1,$2::int)n returning id,account_id)
    insert into integration_inbox_deliveries(id,account_id,inbox_id,due_at,retry_not_before)
    select id,account_id,id,'2020-01-01',case when not $4 then timestamptz '2100-01-01' end from originals`,
    [accountId, size, mode, foreign],
  );
  await session.query(
    "update integration_inbox_deliveries set retry_not_before='2100-01-01' where id=$1",
    [id],
  );
  await session.query("analyze integration_inbox; analyze integration_inbox_deliveries");
  expect(await measureDelivery(session, job, 0, { size, foreign })).toEqual([]);
  await session.query(
    "update integration_inbox_deliveries set retry_not_before=null,due_at='2021-01-01' where id=$1 and claim_token is null returning id",
    [id],
  );
  const batch = await measureDelivery(session, job, 0, { size, foreign });
  expect(batch.map((row) => row.id)).toEqual([id]);
  expect(batch[0]?.claimToken).toBeTruthy();
  let row = must(batch[0], "leased");
  if (size === 100 && !foreign) {
    // Restart after a committed lease. Expiry reconciles the stranded
    // attempt without dispatching it or immediately consuming its retry.
    const token = row.claimToken;
    await session.query(
      "update integration_inbox_deliveries set claim_until='2020-01-01' where id=$1",
      [id],
    );
    job = createJob(session.db);
    expect(await job.claim(session.db, { limit: 4 })).toEqual([]);
    expect(
      await session.query(
        "select claim_token,retry_last_error,retry_attempts,decision from integration_inbox_deliveries where id=$1",
        [id],
      ),
    ).toEqual([
      { claim_token: null, retry_last_error: "lease_expired", retry_attempts: 1, decision: null },
    ]);
    await session.query(
      "update integration_inbox_deliveries set retry_not_before=null,due_at='2021-01-01' where id=$1",
      [id],
    );
    row = must((await measureDelivery(session, job, 0, { size, foreign }))[0], "restart");
    expect(row.id).toBe(id);
    expect(row.claimToken).not.toBe(token);
  }
  await job.complete(row, await job.run(row));
  expect(
    await session.query(
      `select d.status,d.claim_token,r.decision from integration_inbox_deliveries d join integration_receipts r on r.id=d.receipt_id where d.id=$1`,
      [id],
    ),
  ).toEqual([{ status: "settled", claim_token: null, decision: "created" }]);
  expect(
    await session.query(
      `select count(*)::int from integration_inbox_deliveries where id=inbox_id and status='pending' and claim_token is null and due_at='2020-01-01'`,
    ),
  ).toEqual([{ count: size }]);
}

export async function exhaustionHistory(
  session: PostgresSession,
  taskId: string,
  accountId: string,
  size: number,
  wrap: boolean,
) {
  await session.query(
    `insert into tasks(id,slug,project_id,number,execution_policy,title,content,created_by)
    select 'foreign-mail','foreign-mail',project_id,100000,execution_policy,title,content,created_by from tasks where id=$1`,
    [taskId],
  );
  await session.query(
    `with origins as (
    insert into integration_inbox(id,account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
    select lpad(n::text,32,'0')::uuid,$1,'github','history',n::text,'hash','fresh','other','{}','{}','{}',
      case when n=1 then '{"frozen":{"mode":"pinned_machine"}}'::jsonb else '{}'::jsonb end,now() from generate_series(1,$2::int)n returning id,account_id,occurrence_id::int n),
    deliveries as (insert into integration_inbox_deliveries(id,account_id,inbox_id,status) select id,account_id,id,'settled' from origins),
    receipts as (insert into integration_receipts(account_id,provider,connection_key,occurrence_id,payload_hash)
      select account_id,'github','history',n::text,'hash' from origins),
    subjects as (insert into integration_subjects(account_id,provider,connection_key,subject_key,task_id)
      select account_id,'github','history',n::text,$3 from origins)
    insert into task_input_mailbox(id,task_id,delivery_id,sequence,payload,sender,drained_at,retry_gave_up_at)
    select id,'foreign-mail',id,-1,'other','{}',case when n>$4 then now() end,now() from origins`,
    [accountId, size, taskId, wrap ? 33 : 32],
  );
  await session.query("analyze integration_subjects;analyze integration_receipts");
  await installRepairIndexes(session);
}

export function reportAdmission(plans: Measurement[], label: string, checkPoints = false) {
  const summary: Record<string, { visits: number; probes: number; blocks: number; peak: number }> =
    {};
  for (const { plan } of plans) {
    const statement = new Map<string, number>();
    for (const n of nodes(plan)) {
      const name = n["Relation Name"] ?? n["Index Name"];
      const loops = n["Actual Loops"];
      if (!name || !loops || !n["Node Type"].endsWith("Scan")) continue;
      const stats = (summary[name] ??= { visits: 0, probes: 0, blocks: 0, peak: 0 });
      const count =
        loops *
        (n["Actual Rows"] +
          (n["Rows Removed by Filter"] ?? 0) +
          (n["Rows Removed by Index Recheck"] ?? 0));
      stats.visits += count;
      stats.blocks += blocks(n);
      stats.probes += Math.max(loops, Number(Reflect.get(n, "Index Searches")) || 0);
      statement.set(name, (statement.get(name) ?? 0) + count);
      stats.peak = Math.max(stats.peak, statement.get(name) ?? 0);
    }
  }
  console.info(
    "admission",
    label,
    plans.length,
    plans.reduce((n, p) => n + blocks(p.plan), 0),
    JSON.stringify(summary),
  );
  if (checkPoints)
    for (const [name, stats] of Object.entries(summary))
      expect(stats.peak, label + " " + name).toBeLessThanOrEqual(100);
  return summary;
}
