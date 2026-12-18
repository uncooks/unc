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
  await session.query(`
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
const page = /select page.id, page.sort_key/i;
const lease = /claimed as\s*\(/i;
const blocks = (p: PlanNode) =>
  p["Shared Hit Blocks"] +
  p["Shared Read Blocks"] +
  (p["Local Hit Blocks"] ?? 0) +
  (p["Local Read Blocks"] ?? 0);
function checkBounds(plans: Measurement[], discovery: boolean, sources = 1) {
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
  expect(total).toBeLessThanOrEqual(discovery ? 2048 * sources : 256);
  for (const [name, count] of visits)
    expect(count, name).toBeLessThanOrEqual(discovery ? 200 * sources : 100);
  for (const [name, count] of probes)
    expect(count, name).toBeLessThanOrEqual(discovery ? 200 * sources : 8);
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
  scope: "worker" | "prompt" | "mutation" = "worker",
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
  const planIssues: string[] = [];
  interface Row {
    "QUERY PLAN": [{ Plan: PlanNode; Planning: { "Memory Used": number } }];
  }
  const explain = async (sql: string, binds: QueryParam[]) => {
    const nested = client.getTransactionStatus() === "T";
    await raw(nested ? "SAVEPOINT pre_action" : "BEGIN");
    try {
      // Scalar claim includes the returned row lookup. Record the subsequent
      // provider, task and settlement work separately from its planner budget.
      const leased = plans.findIndex((p) => lease.test(p.sql));
      const inClaim = leased === -1 || plans.length === leased + 1;
      const memory =
        inClaim && relations && sql.includes("task_input_mailbox")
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
      const result = await raw<Row>("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + sql, binds);
      plans.push({ sql, binds, memory, plan: must(result.rows[0], "plan")["QUERY PLAN"][0].Plan });
    } finally {
      await raw(nested ? "ROLLBACK TO pre_action; RELEASE SAVEPOINT pre_action" : "ROLLBACK");
    }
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
        if (item.memory !== undefined) {
          // The ad hoc per-task claim uses the unregistered statement limits.
          const hot = lease.test(sql) && !label.includes("per-task");
          expect(Buffer.byteLength(sql)).toBeLessThanOrEqual(hot ? 5093 : 143471);
          expect(item.memory).toBeLessThanOrEqual(hot ? 441 : 32768);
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
