import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { randomBytes } from "node:crypto";
import { eq, sql, type Query, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, integer, text, timestamp } from "drizzle-orm/pg-core";
import { Client, Pool } from "pg";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runMigrations } from "../../scripts/db-migrate";
import {
  hasRuntimeDueWork,
  isRuntimeQuiet,
  markRuntimeIdleIfQuiet,
  exactRuntimeQuietSql,
  runtimeHasDueWorkSql,
} from "@/server/runtime/idle";
import { setTestDb } from "@/server/db/client";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { dialectOf } from "@/server/db/compiled-sql";
import {
  appRelations,
  artifacts,
  forgeCiHeadStates,
  integrationInboxDeliveries,
  projectGitRemotes,
  runtimes,
  validations,
} from "@/server/db/schema";
import { prepareRemoteHookAdmin } from "@/server/git/remote-credentials";
import { retireProjectRemote } from "@/server/git/project-remotes";
import { REPOSITORY_BOUND_HOOKS_CAPABILITY } from "@/server/runtime/protocol";
import { lockedCiTask } from "@/server/integrations/forge/ci-pinned-owners";
import { requestsFor } from "@/server/integrations/forge/request-fence";
import { armRequest } from "@/server/integrations/forge/request-work";
import { discover } from "@/server/integrations/forge/machine-discovery";
import {
  defineDueClaim,
  idleDueWorkTurnForTests,
  registeredDueWorkJobs,
  registeredDueWorkPlanCases,
  runDueWorkJobBatch,
  type PlanCase,
} from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { PENDING_PLAN_CASES } from "../helpers/pending-plan-cases";
import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
import {
  runtimeHasReservationSql,
  runtimeReservationCountSql,
} from "@/server/task-state/runtime-capacity";
import { runtimeSlotWakeCandidatesSql } from "@/server/task-state/runtime-slot-wake";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedSchedulerRuntime } from "../helpers/scheduler-foundation";
import { seedVerifiedCi } from "../helpers/task-review-state";
import { scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";
import {
  relationCatalog,
  duePlanViolations,
  expectBoundedScans,
  nodes,
  planRoot,
  type DuePlanRules,
  type ExplainRow,
  type PlanNode,
} from "../helpers/postgres-plan";
import {
  describePostgres,
  instrumentPostgresPool,
  postgresTestUrl,
  runPostgresCleanup,
  scratchDatabasePrefix,
  trackPostgresPoolClosure,
  withDatabase,
  type QueryParam,
} from "../helpers/postgres";

const AT = new Date("2030-01-01T00:00:00.000Z");
const BATCH = 5;
const WORK_BLOCK_LIMIT = 100;
const PLAN_RUNTIME = "due-work-plan-runtime";
const OTHER_RUNTIME = "due-work-plan-other-runtime";
const PLAN_COHORT_ROOT = "00000000-0000-4000-8000-000000000001";
// Largest rendered statement observed in the matched main DORM/onboarding profile.
const DEFAULT_SQL_SIZE_BYTES = 143_471;
const DEFAULT_PLANNING_MEMORY_KIB = 32 * 1024;
// The exact quiet fallback alone may exceed the default planning cap: it decides
// reservations, due work and in-flight work in one snapshot. 35,093 KiB measured, plus 5%.
const QUIET_FALLBACK_BUDGET = { sqlBytes: 105_000, planningKiB: 36_847 };

interface StatementBudget {
  sqlBytes: number;
  planningKiB: number;
}

const RUNTIME_SLOT_WAKE_PLAN_KEY = "runtime-pass:slot-wake";

// PG18 generic-plan calibration on the migrated guard fixture. Values are
// rendered UTF-8 bytes and Planning/Memory Used (KiB), before 15% headroom.
// A family covers its colon-delimited variants unless a variant has its own row.
const HOT_STATEMENT_BASELINES = new Map<string, readonly [sqlBytes: number, planningKiB: number]>([
  ["account-key-reseal:claim", [3_980, 302]],
  ["conversation-retention:claim", [4_381, 531]],
  ["email-outbox:claim", [6_578, 646]],
  ["file-storage-maintenance:claim", [3_972, 268]],
  ["followup-recovery:claim", [4_000, 440]],
  ["fork-slot-admission:claim", [15_068, 4_510]],
  ["fork-spawn-reissue:claim", [15_068, 4_510]],
  ["github-app-installation-reconcile:claim", [8_672, 847]],
  ["goalie-owner-intents:claim", [5_072, 309]],
  ["hard-deletion-completion:claim", [4_194, 294]],
  ["integration-decision-group:claim", [5_200, 434]],
  ["integration-inbox-delivery:claim", [12_755, 1_261]],
  ["integration-mailbox-drain:claim", [4_428, 387]],
  ["mcp-config-delivery:claim", [4_112, 286]],
  ["memory-graph-refresh:claim", [4_160, 290]],
  ["notification-subject-conditions:claim", [4_780, 373]],
  ["null-runtime-stranded-repair:claim", [4_075, 528]],
  ["obsolete-validation-round-repair:claim", [4_334, 316]],
  ["poll-guardrail-history-retention:claim", [3_843, 247]],
  ["project-quota-policy-publication:claim", [4_624, 289]],
  ["provider-merge-binding-repair:claim", [22_989, 5_660]],
  ["review-ready-notification:claim", [3_967, 531]],
  ["runtime-pass:effect-deadline", [18_900, 8_562]],
  ["runtime-pass:maintenance", [37_040, 12_789]],
  ["runtime-pass:repository-demand", [115_356, 26_478]],
  ["runtime-pass:safety", [20_918, 6_979]],
  ["runtime-pass:safety:db-clock", [20_845, 7_119]],
  ["runtime-pass:slot-release", [31_021, 9_889]],
  ["runtime-pass:slot-wake", [17_802, 7_443]],
  ["runtime-safety-check:claim", [3_599, 336]],
  ["slack-binding-teardown:claim", [5_120, 431]],
  ["slack-canvas-sync-drain:claim", [4_231, 296]],
  ["slack-installation-teardown:claim", [5_020, 410]],
  ["slack-roster-scan:claim", [4_856, 410]],
  ["task-data-retention:claim", [4_236, 537]],
  ["task-notification-conditions:claim", [4_059, 531]],
  ["task-quiescence:claim", [5_545, 1_271]],
  ["telemetry-heartbeat:claim", [3_972, 267]],
  ["unc-cloud-sync:claim", [3_752, 269]],
]);

function statementBudget(key: string): StatementBudget {
  let scope = key;
  while (scope) {
    const baseline = HOT_STATEMENT_BASELINES.get(scope);
    if (baseline) {
      return {
        sqlBytes: Math.min(DEFAULT_SQL_SIZE_BYTES, Math.ceil((baseline[0] * 115) / 100)),
        planningKiB: Math.min(DEFAULT_PLANNING_MEMORY_KIB, Math.ceil((baseline[1] * 115) / 100)),
      };
    }
    const separator = scope.lastIndexOf(":");
    if (separator < 0) break;
    scope = scope.slice(0, separator);
  }
  return { sqlBytes: DEFAULT_SQL_SIZE_BYTES, planningKiB: DEFAULT_PLANNING_MEMORY_KIB };
}

function sqlSizeViolation(sqlText: string, limit: number): string | undefined {
  const bytes = Buffer.byteLength(sqlText, "utf8");
  return bytes > limit ? `SQL text ${bytes} bytes exceeds ${limit} bytes` : undefined;
}

function planningMemoryViolation(usedKiB: number, limitKiB: number): string | undefined {
  return usedKiB > limitKiB
    ? `planning memory used ${usedKiB} KiB exceeds ${limitKiB} KiB`
    : undefined;
}

type PlanSource = Pick<
  PlanCase,
  "key" | "selectiveOn" | "exactEligibilityIndex" | "orderedWorklistIndex"
>;

// In these two exact statements $1 is the already-selected victim's ID.
// Discovery/batch still need their creation-time range or a guarded outer.
const OUTBOX_VICTIM_VARIANTS = new Set([
  "taskless-expiry:integration_outbox:lock",
  "taskless-expiry:integration_outbox:delete",
]);

function guardRulesFor(
  relations: DuePlanRules["relations"],
  item: PlanSource | undefined,
  values?: readonly QueryParam[],
): DuePlanRules {
  const victimId = values?.[0];
  return {
    ...item,
    relations,
    ...(item?.key === "integration-inbox-delivery:exhausted-resume-candidate"
      ? { exactCursorSeek: { column: "id", bind: 1 } }
      : {}),
    ...(item && OUTBOX_VICTIM_VARIANTS.has(item.key)
      ? {
          scalarVictimProbe: {
            relation: "public.integration_outbox",
            alias: "expiry_outbox_child",
            column: "depends_on_op_id",
            index: "integration_outbox_dependency_idx",
            bind: 1,
            ...(typeof victimId === "string" ? { value: victimId } : {}),
          },
        }
      : {}),
  };
}

interface ForeignKeyIndexRow {
  constraint_name: string;
  child_table: string;
  fk_columns: string[];
  predicates: (string | null)[];
}

async function missingFkIndexes(client: Client, rootTables: string[]): Promise<string[]> {
  const { rows } = await client.query<ForeignKeyIndexRow>(
    `
    WITH RECURSIVE owners(relid) AS (
      SELECT t::regclass::oid FROM unnest($1::text[]) roots(t)
      UNION
      SELECT f.conrelid FROM pg_constraint f JOIN owners o ON f.confrelid = o.relid
      WHERE f.contype = 'f' AND f.confdeltype = 'c'
    )
    SELECT f.conname AS constraint_name, f.conrelid::regclass::text AS child_table,
      ARRAY(SELECT a.attname::text FROM pg_attribute a
        WHERE a.attrelid = f.conrelid AND a.attnum = ANY(f.conkey) ORDER BY a.attnum) AS fk_columns,
      ARRAY(
        SELECT pg_get_expr(i.indpred, i.indrelid)
        FROM pg_index i JOIN pg_class idx ON idx.oid = i.indexrelid
          JOIN pg_am am ON am.oid = idx.relam
        WHERE i.indrelid = f.conrelid AND i.indisvalid AND i.indisready AND i.indislive
          AND am.amname = 'btree'
          AND (
            ARRAY(SELECT k.attnum FROM unnest(i.indkey) WITH ORDINALITY k(attnum, ord)
              WHERE k.ord <= LEAST(i.indnkeyatts, cardinality(f.conkey)) ORDER BY k.attnum)
              = ARRAY(SELECT unnest(f.conkey) ORDER BY 1)
            OR (i.indisunique AND ARRAY(SELECT k.attnum
              FROM unnest(i.indkey) WITH ORDINALITY k(attnum, ord)
              WHERE k.ord <= i.indnkeyatts) <@ f.conkey)
          )
      ) AS predicates
    FROM pg_constraint f JOIN owners o ON f.confrelid = o.relid
    WHERE f.contype = 'f' ORDER BY child_table, constraint_name
  `,
    [rootTables],
  );
  return rows.flatMap(({ constraint_name, child_table, fk_columns, predicates }) => {
    const supportsEquality = predicates.some(
      (predicate) =>
        predicate === null ||
        predicate
          .replaceAll("(", "")
          .replaceAll(")", "")
          .split(/\s+AND\s+/i)
          .every((term) => {
            const match = /^(?:"([^"]+)"|([a-z_][\w$]*)) IS NOT NULL$/i.exec(term.trim());
            const column = match?.[1] ?? match?.[2];
            return column !== undefined && fk_columns.includes(column);
          }),
    );
    return supportsEquality ? [] : [`${child_table}.${constraint_name} (${fk_columns.join(", ")})`];
  });
}

interface ExplainOptions {
  analyzed?: boolean;
  values?: Readonly<Query["params"]>;
  defaultPlanner?: boolean;
  withinTransaction?: boolean;
}

interface ExplainMemoryRow extends ExplainRow {
  "QUERY PLAN": {
    Plan: PlanNode;
    "Planning Time": number;
    "Execution Time": number;
    Planning?: { "Memory Used"?: number };
  }[];
}

async function queryExplain(
  client: Client,
  statement: string,
  options: ExplainOptions & { memory?: boolean },
) {
  await client.query(options.withinTransaction ? "SAVEPOINT due_plan" : "BEGIN");
  try {
    await client.query("SET LOCAL jit=off");
    if (!options.defaultPlanner) await client.query("SET LOCAL enable_seqscan=off");
    const mode = options.analyzed
      ? "ANALYZE, BUFFERS, "
      : options.values === undefined
        ? "GENERIC_PLAN, "
        : "";
    const details = options.memory ? "MEMORY" : "VERBOSE";
    return (
      await client.query<ExplainMemoryRow>(
        `EXPLAIN (${mode}${details}, FORMAT JSON) ${statement}`,
        options.values === undefined ? undefined : [...options.values],
      )
    ).rows;
  } finally {
    if (options.withinTransaction) {
      await client.query("ROLLBACK TO SAVEPOINT due_plan");
      await client.query("RELEASE SAVEPOINT due_plan");
    } else {
      await client.query("ROLLBACK");
    }
  }
}

async function explain(client: Client, statement: string, options: ExplainOptions = {}) {
  return planRoot(await queryExplain(client, statement, options));
}

async function planningMemoryKiB(client: Client, statement: string, withinTransaction = false) {
  // The generic planner-memory witness uses normal access choices. MEMORY
  // without ANALYZE never executes a modifying statement.
  const [row] = await queryExplain(client, statement, {
    memory: true,
    defaultPlanner: true,
    withinTransaction,
  });
  const usedKiB = row?.["QUERY PLAN"][0]?.Planning?.["Memory Used"];
  if (typeof usedKiB !== "number" || !Number.isFinite(usedKiB) || usedKiB <= 0)
    throw new Error("EXPLAIN (MEMORY) must report positive finite planning memory");
  return usedKiB;
}

async function checkPlanningMemory(
  client: Client,
  sqlText: string,
  budget: StatementBudget,
  cache: Map<string, number>,
) {
  const usedKiB = cache.get(sqlText) ?? (await planningMemoryKiB(client, sqlText, true));
  cache.set(sqlText, usedKiB);
  return planningMemoryViolation(usedKiB, budget.planningKiB);
}

function catchableSql(statement: string): boolean {
  return /^\s*(?:(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)\s*)*(?:WITH|SELECT|UPDATE|DELETE)\b/i.test(
    statement,
  );
}

type PlanRoot = Awaited<ReturnType<typeof explain>>;

function planBlocks(node: PlanRoot): number {
  // Temporary claim-shape tables use session-local rather than shared blocks.
  return (
    node["Shared Hit Blocks"] +
    node["Shared Read Blocks"] +
    (node["Local Hit Blocks"] ?? 0) +
    (node["Local Read Blocks"] ?? 0)
  );
}

function exclusiveWriteBlocks(root: PlanRoot): number {
  return nodes(root)
    .filter((node) => node["Node Type"] === "ModifyTable")
    .reduce(
      (sum, node) =>
        sum +
        planBlocks(node) -
        (node.Plans ?? []).reduce((childBlocks, child) => childBlocks + planBlocks(child), 0),
      0,
    );
}

/** Blocks this transaction has fetched from the decision queue's heap and indexes. */
async function deliveryBlocksFetched(client: Client): Promise<number> {
  const { rows } = await client.query<{ blocks: string }>(`
    SELECT sum(pg_stat_get_xact_blocks_fetched(oid))::text AS blocks FROM pg_class
    WHERE oid = 'integration_inbox_deliveries'::regclass
      OR oid IN (SELECT indexrelid FROM pg_index
        WHERE indrelid = 'integration_inbox_deliveries'::regclass)
  `);
  return Number(rows[0]?.blocks);
}

function expectWorkBound(root: PlanRoot, queues: string[], limit = BATCH, writeBlocks = 0) {
  const scans = nodes(root).filter(
    (n) => queues.includes(n["Relation Name"] ?? "") && n["Node Type"].includes("Scan"),
  );
  expect(scans.length, "expected queue relation in the plan").toBeGreaterThan(0);
  for (const scan of scans) {
    expect(scan["Node Type"], JSON.stringify(scan)).not.toBe("Seq Scan");
    const discarded =
      ((scan["Rows Removed by Filter"] ?? 0) + (scan["Rows Removed by Index Recheck"] ?? 0)) *
      scan["Actual Loops"];
    expect(discarded, scan["Index Name"] ?? scan["Relation Name"]).toBeLessThanOrEqual(4 * limit);
  }
  const blocks = planBlocks(root) - writeBlocks;
  const detail = () =>
    nodes(root).flatMap((node) => {
      const reads = node["Shared Hit Blocks"] + node["Shared Read Blocks"];
      if (!reads) return [];
      const childReads = (node.Plans ?? []).reduce(
        (total, child) => total + child["Shared Hit Blocks"] + child["Shared Read Blocks"],
        0,
      );
      return [
        [
          node["Subplan Name"],
          node["Node Type"],
          node["Index Name"] ?? node["Relation Name"],
          `rows=${node["Actual Rows"]}`,
          `loops=${node["Actual Loops"]}`,
          `blocks=${reads}`,
          `self=${reads - childReads}`,
        ]
          .filter(Boolean)
          .join(" "),
      ];
    });
  expect(blocks, blocks > WORK_BLOCK_LIMIT ? detail().join("\n") : undefined).toBeLessThanOrEqual(
    WORK_BLOCK_LIMIT,
  );
}

function requiredFixtureCases(cases: PlanCase[], keys: readonly string[]): PlanCase[] | undefined {
  const byKey = new Map(cases.map((item) => [item.key, item]));
  const selected = keys.flatMap((key) => {
    const item = byKey.get(key);
    return item ? [item] : [];
  });
  // Integration removes the pending set; after that, deleting a hot case
  // cannot silently remove its data-dependent witness.
  if (selected.length === 0 && PENDING_PLAN_CASES.size > 0) return;
  expect(selected.map((item) => item.key)).toEqual(keys);
  return selected;
}

async function seedSlotCoordinatorTasks(
  client: Client,
  fixture: Awaited<ReturnType<typeof scaffoldTask>>,
  cohort: {
    local: number;
    foreign: number;
    localActive: number;
    foreignActive: number;
    workersPerTask?: number;
  },
) {
  await client.query(
    `INSERT INTO tasks (id, slug, project_id, number, workflow_id, title, content, execution_policy,
      created_by, updated_at)
    SELECT 'guard-slot-task-' || n, 'guard-slot-task-' || n, t.project_id, n + 1,
      t.workflow_id, t.title, t.content, jsonb_set(t.execution_policy, '{dormancy}', '"enabled"'),
      t.created_by, CASE WHEN n <= $2 THEN timestamptz '2029-12-31 23:55:00Z'
        ELSE timestamptz '2029-12-31 23:01:00Z' END
    FROM tasks t CROSS JOIN generate_series(1, $2::integer + $3::integer) n
    WHERE t.id = $1`,
    [fixture.taskId, cohort.local, cohort.foreign],
  );
  await client.query(
    `WITH population AS MATERIALIZED (
      SELECT n, 'guard-slot-task-' || n AS task_id,
        CASE WHEN n <= $2 THEN $4::text ELSE $5::text END AS runtime_id,
        CASE WHEN n <= $2 THEN n ELSE n - $2 END AS runtime_ordinal,
        CASE WHEN n > $6 AND NOT (n > $2 AND n <= $2 + $7) THEN 'closed'
          WHEN n % 2 = 0 THEN 'assess' ELSE 'execute' END AS phase,
        CASE WHEN n <= $2 THEN timestamptz '2029-12-31 23:55:00Z'
          ELSE timestamptz '2029-12-31 23:01:00Z' END AS updated_at
      FROM generate_series(1, $2::integer + $3::integer) n
    ), lifecycle AS (
      INSERT INTO events (id, task_id, event_type, source, payload, lifecycle_subject_kind, lifecycle_task_id)
      SELECT lpad((1000000 + p.n)::text, 26, '0'), p.task_id, 'TaskStateChanged', 'system', '{}', 'task', p.task_id
      FROM population p
      RETURNING task_id, id
    ), coordinators AS (
      INSERT INTO agents (task_id, runtime_id, role_id, state, agent_config, worktree_path, branch_name, wire_name)
      SELECT p.task_id, p.runtime_id, $1, 'idle', '{"type":"claude","model":"opus"}', '', '', 'coordinator'
      FROM population p
      ORDER BY p.runtime_ordinal, p.n
    ), workers AS (
      INSERT INTO agents (task_id, runtime_id, role_id, state, agent_config, worktree_path, branch_name, wire_name)
      SELECT p.task_id, p.runtime_id, $8, 'errored', '{"type":"claude","model":"opus"}', '', '', 'worker-' || i
      FROM population p
      CROSS JOIN generate_series(1, $9) i
      ORDER BY p.runtime_ordinal, p.n, i
    )
    INSERT INTO task_states (task_id, lifecycle_version, cycle, phase, outcome, closure_cause, plan_gate,
      assess_mode, phase_changed_at, finished_at, last_lifecycle_event_id, last_lifecycle_subject_kind)
    SELECT p.task_id, 1, 1, p.phase, CASE WHEN p.phase = 'closed' THEN 'success' END,
      CASE WHEN p.phase = 'closed' THEN 'completed' END, 'none',
      CASE WHEN p.phase = 'assess' THEN 'deliverable' ELSE 'none' END, p.updated_at,
      CASE WHEN p.phase = 'closed' THEN p.updated_at END, e.id, 'task'
    FROM population p JOIN lifecycle e ON e.task_id = p.task_id`,
    [
      fixture.coordinatorRoleId,
      cohort.local,
      cohort.foreign,
      PLAN_RUNTIME,
      OTHER_RUNTIME,
      cohort.localActive,
      cohort.foreignActive,
      fixture.workerRoleId,
      cohort.workersPerTask ?? 0,
    ],
  );
}

/** Mixed eligibility populations stop empty-relation estimates dominating the structural guard. */
async function seedStructuralBacklog(
  client: Client,
  fixture: Awaited<ReturnType<typeof scaffoldTask>>,
) {
  await client.query(
    `
    INSERT INTO tasks (id, slug, project_id, number, workflow_id, title, content, execution_policy,
      created_by, task_data_retention_due_at, conversation_retention_due_at, review_notify_due_at,
      quiescence_due_at, condition_check_due_at, auto_start_requested_at)
    SELECT 'guard-struct-task-' || n, 'guard-struct-' || n, project_id, n+1, workflow_id, title,
      content, execution_policy, created_by, due, due, due, due, due,
      -- Unrouted auto-start requests: a runtime's probe must not scan them.
      CASE WHEN n % 10 = 0 THEN timestamptz '2020-01-01' END
    FROM tasks CROSS JOIN generate_series(1,2000) n
    CROSS JOIN LATERAL (SELECT CASE
      WHEN n % 20 = 0 THEN timestamptz '2020-01-01'
      WHEN n % 4 = 0 THEN timestamptz '2100-01-01'
    END AS due) dates
    WHERE tasks.id=$1
  `,
    [fixture.taskId],
  );
  await client.query(
    `
    INSERT INTO events (id, task_id, event_type, source, payload, followup_repair_at,
      followup_retry_not_before, followup_retry_gave_up_at, followup_repair_claim_token,
      followup_repair_claim_until)
    SELECT lpad(n::text, 26, '0'), $1, 'SystemInput', 'system', '{}',
      CASE WHEN n % 5 IN (0, 1, 2) THEN timestamptz '2020-01-01' END,
      CASE WHEN n % 5 = 1 THEN timestamptz '2100-01-01' END,
      CASE WHEN n % 5 = 2 THEN timestamptz '2020-01-01' END,
      CASE WHEN n % 5 = 3 THEN 'guard-existing-lease' END,
      CASE WHEN n % 5 = 3 THEN timestamptz '2100-01-01' END
    FROM generate_series(1,2000) n
  `,
    [fixture.taskId],
  );
  await client.query(`
    INSERT INTO document_sync_drains (document_id, due_at, retry_not_before, retry_gave_up_at,
      claim_token, claim_until)
    SELECT 'guard-struct-drain-' || n,
      CASE WHEN n % 5 IN (0, 1, 2) THEN timestamptz '2020-01-01' END,
      CASE WHEN n % 5 = 1 THEN timestamptz '2100-01-01' END,
      CASE WHEN n % 5 = 2 THEN timestamptz '2020-01-01' END,
      CASE WHEN n % 5 = 3 THEN 'guard-existing-lease' END,
      CASE WHEN n % 5 = 3 THEN timestamptz '2100-01-01' END
    FROM generate_series(1,2000) n
  `);
  await client.query(
    `
    INSERT INTO pr_reconciles (id, project_id, repo_id, pr_number, task_id, due_at,
      retry_not_before, retry_gave_up_at, claim_token, claim_until)
    SELECT 'guard-struct-pr-' || n, $1, 'fixture-repo', n, $2,
      CASE WHEN n % 5 IN (0, 1, 2) THEN timestamptz '2020-01-01' END,
      CASE WHEN n % 5 = 1 THEN timestamptz '2100-01-01' END,
      CASE WHEN n % 5 = 2 THEN timestamptz '2020-01-01' END,
      CASE WHEN n % 5 = 3 THEN 'guard-existing-lease' END,
      CASE WHEN n % 5 = 3 THEN timestamptz '2100-01-01' END
    FROM generate_series(1,2000) n
  `,
    [fixture.projectId, fixture.taskId],
  );
  await client.query(
    `
    INSERT INTO user_notifications
      (id, user_id, account_id, task_id, severity, category, subject_ref, title, body, url, state,
        push_due_at, condition_check_at)
    SELECT 'guard-struct-notification-' || n, $1, $2, $3, 'amber', 'task',
      'guard-struct-subject-' || n, 'fixture', 'fixture', '/fixture', 'resolved',
      CASE WHEN n % 5 = 0 THEN timestamptz '2020-01-01' END,
      CASE WHEN n % 5 = 1 THEN timestamptz '2100-01-01' END
    FROM generate_series(1,2000) n
  `,
    [fixture.userId, fixture.accountId, fixture.taskId],
  );
  // Standalone Library rows share the orphan sweep's null task links; every
  // twentieth row is an orphaned task document.
  await client.query(
    `
    INSERT INTO documents (id, project_id, placement, state, seq, source_task_number,
      source_task_title)
    SELECT 'guard-struct-document-' || n, $1, CASE WHEN n % 20 = 0 THEN 'task' ELSE 'library' END,
      'reserved', 100000 + n, CASE WHEN n % 20 = 0 THEN 1 END,
      CASE WHEN n % 20 = 0 THEN 'fixture' END
    FROM generate_series(1,2000) n
  `,
    [fixture.projectId],
  );
  await seedInboxBacklog(client, fixture.accountId, "guard-struct", 2_000);
  await client.query(`
    ANALYZE tasks; ANALYZE events; ANALYZE document_sync_drains; ANALYZE pr_reconciles;
    ANALYZE user_notifications; ANALYZE integration_receipts; ANALYZE integration_inbox;
    ANALYZE integration_inbox_deliveries; ANALYZE documents
  `);
}

async function reclaimStructuralBacklog(client: Client) {
  // Rollback restores visibility, not the heap/index pages read by EXPLAIN.
  // Later read budgets must not measure this separate statistics fixture.
  await client.query(`VACUUM (ANALYZE) tasks, events, document_sync_drains, pr_reconciles,
    user_notifications, integration_receipts, integration_inbox, integration_inbox_deliveries,
    documents`);
}

async function seedInboxBacklog(
  client: Client,
  accountId: string,
  prefix: string,
  backlog: number,
  root?: string,
  fixedDecisionFixture = false,
  staged = false,
) {
  // Give both decision scale fixtures the same first five identities and insertion order.
  // Expiry fixtures instead place the eligible rows at the back of the heap.
  await client.query(
    `
    WITH slots AS (
      SELECT n, CASE WHEN $6::boolean THEN n <= $5 ELSE n > $3 END AS eligible
      FROM generate_series(1,$3::int + $5::int) n
    ), rows AS (
      SELECT n, eligible,
        CASE WHEN $6 THEN timestamptz '2020-01-01'
          WHEN eligible THEN statement_timestamp() - interval '25 hours'
          ELSE statement_timestamp() END AS created_at
      FROM slots
    ), receipts AS (
      INSERT INTO integration_receipts(id,account_id,provider,connection_key,occurrence_id,payload_hash,created_at)
      SELECT md5($2 || '-receipt-' || n)::uuid,$1,'fixture',$2,'occ-' || n,repeat('a',64),created_at
      FROM rows ORDER BY n
    ), inbox AS (
      INSERT INTO integration_inbox(id,account_id,provider,connection_key,occurrence_id,payload_hash,
        event_class,event_type,actor,envelope,payload,access_target,received_at,created_at)
      SELECT md5($2 || '-inbox-' || n)::uuid,$1,'fixture',$2,'occ-' || n,repeat('a',64),
        'fresh','message','{}','{}','{}',$7::jsonb,created_at,created_at FROM rows ORDER BY n
    )
    INSERT INTO integration_inbox_deliveries(id,inbox_id,account_id,receipt_id,decision_due_at,
      decision_retry_not_before,decision_state,admitted_at)
    SELECT CASE WHEN n = $3 + 1 AND $4::uuid IS NOT NULL THEN $4::uuid
      ELSE md5($2 || '-delivery-' || n)::uuid END,md5($2 || '-inbox-' || n)::uuid,$1,
      md5($2 || '-receipt-' || n)::uuid,timestamptz '2020-01-01',
      CASE WHEN NOT eligible THEN timestamptz '2100-01-01' END,
      '{"phase":"awaiting","nextSequence":1,"drainedThrough":0,"runtimeThrough":0,"fallbackThrough":0}',created_at
    FROM rows ORDER BY n
  `,
    [
      accountId,
      prefix,
      backlog,
      root ?? null,
      BATCH,
      fixedDecisionFixture,
      JSON.stringify(staged ? { frozen: { mode: "remote_ingress" } } : {}),
    ],
  );
}

/** Exercise publication reads with independent live owners. */
async function seedPublicationBacklog(
  client: Client,
  fixture: Awaited<ReturnType<typeof scaffoldTask>>,
) {
  await client.query(`INSERT INTO task_input_mailbox(task_id,delivery_id,payload,sender,drained_at,retry_gave_up_at)
    SELECT id,md5(id)::uuid,'guard','{}',case when number%2=0 then now() end,
      case when number%5=0 then now() end FROM tasks WHERE id like 'guard-struct-task-%'`);
  await client.query(
    `INSERT INTO user_notifications(id,user_id,account_id,task_id,severity,category,subject_ref,title,body,url,state)
    SELECT 'pending-'||id,$1,$2,id,'amber','task','episode-'||id,'guard','guard','/','pending'
    FROM tasks WHERE id like 'guard-struct-task-%'`,
    [fixture.userId, fixture.accountId],
  );
  await client.query(`INSERT INTO task_results(id,project_id,task_id,cycle,number)
    SELECT 'result-'||id,project_id,id,1,number+50000 FROM tasks WHERE id like 'guard-struct-task-%';
    INSERT INTO result_attempts(id,project_id,task_id,result_id,cycle,attempt_number,command_id,summary,request_hash,validation_required)
    SELECT 'attempt-'||id,project_id,id,'result-'||id,1,1,'cmd-'||id,'guard',repeat('a',64),true
    FROM tasks WHERE id like 'guard-struct-task-%';
    INSERT INTO validation_rounds(id,project_id,task_id,target_kind,result_id,attempt_id,status)
    SELECT 'round-'||id,project_id,id,'result','result-'||id,'attempt-'||id,'running'
    FROM tasks WHERE id like 'guard-struct-task-%';
    WITH backlog AS (
      SELECT id, project_id, number, row_number() OVER (PARTITION BY project_id ORDER BY number)::int AS n
      FROM tasks WHERE id like 'guard-struct-task-%'
    ), reserved AS (
      INSERT INTO project_artifact_serials(project_id, value)
      SELECT project_id, count(*)::int FROM backlog GROUP BY project_id
      ON CONFLICT (project_id) DO UPDATE SET value = project_artifact_serials.value + excluded.value
      RETURNING project_id, value
    )
    INSERT INTO artifacts(id,task_id,project_id,seq,type,ref_data)
    SELECT 'pr-'||id,id,project_id,value-n+1,'pr',jsonb_build_object('number',number)
    FROM backlog JOIN reserved USING (project_id);
    ANALYZE task_input_mailbox; ANALYZE user_notifications; ANALYZE task_results;
    ANALYZE result_attempts; ANALYZE artifacts; ANALYZE validation_rounds`);
}

async function seedRetentionHistory(client: Client) {
  // An exact retention owner should be cheap even when the instance has many
  // unrelated effects, push receipts and Canvas grants. Spread the history over
  // the existing structural tasks so task-key selectivity is realistic.
  await client.query(`
    INSERT INTO task_effects (id, task_id, effect_kind, target, origin_cycle, state)
    SELECT 'retention-effect-' || id || '-' || n, id, 'db_repair', id, 1, 'succeeded'
    FROM tasks CROSS JOIN generate_series(1,10) n WHERE id LIKE 'guard-struct-task-%';
    INSERT INTO git_push_requests (id, task_id, project_id, runtime_id, coordinator_agent_id,
      repo_url, git_provider, default_branch, branch, origin, timeout_seconds, deadline_at,
      completed_at, state)
    SELECT 'retention-push-' || id || '-' || n, id, project_id, 'retention-history', 1,
      'https://github.com/fixture/history', 'github', 'main', 'branch', 'manual', 60, now(),
      now(), 'succeeded'
    FROM tasks CROSS JOIN generate_series(1,10) n WHERE id LIKE 'guard-struct-task-%';
    INSERT INTO slack_canvas_publication_documents
      (request_id, account_id, host_task_id, actor_user_id, document_id, document_project_id,
       document_owner_task_id, lineage_id, provider_scope_id, installation, destination, principal,
       materialized_at)
    SELECT md5(t.id || '-' || n)::uuid, p.account_id, t.id, t.created_by,
      'retention-canvas-' || t.id || '-' || n, t.project_id,
      CASE WHEN n % 2 = 0 THEN 'guard-struct-task-' || (t.number % 2000 + 1) END,
      'lineage', 'scope', '{}',
      jsonb_build_object('taskId', 'guard-struct-task-' || ((t.number + 1) % 2000 + 1)),
      '{}', now()
    FROM tasks t JOIN projects p ON p.id = t.project_id
    CROSS JOIN generate_series(1,10) n WHERE t.id LIKE 'guard-struct-task-%';
    ANALYZE task_effects; ANALYZE git_push_requests; ANALYZE slack_canvas_publication_documents
  `);
}

type PlanDatabase = ReturnType<typeof drizzle<typeof appRelations>>;

async function seedPinnedPollTask(
  db: PlanDatabase,
  opts: Parameters<typeof scaffoldVerifiedGitTask>[1],
) {
  const task = await scaffoldVerifiedGitTask(db, { ...opts, withWorker: false });
  const headSha = randomBytes(20).toString("hex");
  const refData = await seedVerifiedCi(db, task.taskId, {
    headSha,
    ci_build: "running",
    providerId: "83",
    headBranch: "b1",
    providerTargetBranch: "main",
  });
  const [head] = await db
    .select()
    .from(forgeCiHeadStates)
    .where(eq(forgeCiHeadStates.headSha, headSha));
  if (!head) throw new Error("Missing exact CI head");
  const [artifact] = await db
    .insert(artifacts)
    .values({
      ...(await allocateProjectArtifactSerial(db, task.taskId)),
      id: ulid(),
      taskId: task.taskId,
      agentId: task.coordinator.id,
      type: "pr",
      title: "Runtime poll PR",
      prNumber: 42,
      prUrl: `${head.authority.repository.url}/pull/42`,
      refData,
    })
    .returning();
  if (!artifact) throw new Error("Missing CI artifact");
  return { ...task, head, artifact };
}

async function seedCiPollHistory(db: Client, headId: string, count: number, delay: number) {
  await db.query(
    `INSERT INTO forge_ci_head_states
      SELECT (jsonb_populate_record(h, jsonb_build_object(
        'id', gen_random_uuid(), 'head_sha', lpad(to_hex(n),40,'0'),
        'due_at', '2020-01-01', 'covered_demand_revision', NULL,
        'eligible_checked_at', $4::timestamptz,
        'retry_not_before', CASE WHEN n <= $3::int THEN '2100-01-01' END
      ))).* FROM forge_ci_head_states h, generate_series(1,$2::int)n WHERE h.id=$1`,
    [headId, count, delay, new Date(AT.getTime() - 1000)],
  );
}

interface PlanClients {
  db: PlanDatabase;
  observer: Client;
  pool: Pool;
}

// Planner statistics and leftover due rows from one workload must not influence the other.
function useMigratedPlanDatabase(
  ready: (clients: PlanClients) => Promise<void> | void,
  stop?: () => void,
) {
  const name = `${scratchDatabasePrefix()}due_plans_${randomBytes(8).toString("hex")}`;
  let admin: Client | undefined;
  let observer: Client | undefined;
  let closePool: (() => Promise<void>) | undefined;
  let databaseCreated = false;
  beforeAll(async () => {
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL test URL is required");
    admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    databaseCreated = true;
    const connectionString = withDatabase(base, name);
    await runMigrations({ databaseUrl: connectionString });
    observer = new Client({ connectionString });
    await observer.connect();
    const pool = new Pool({ connectionString, max: 2 });
    closePool = trackPostgresPoolClosure(pool);
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    setTestDb(db);
    await ready({ db, observer, pool });
  }, 180_000);
  afterAll(async () => {
    await runPostgresCleanup([
      () => stop?.(),
      () => {
        setTestDb(null);
      },
      () => closePool?.(),
      () => observer?.end(),
      async () => {
        if (databaseCreated) await admin?.query(`DROP DATABASE ${name} WITH (FORCE)`);
      },
      () => admin?.end(),
    ]);
  });
}

async function seedForeignAttachments(client: Client, accounts: number, perAccount: number) {
  await client.query(
    `INSERT INTO accounts (id,slug,created_at)
      SELECT 'foreign-'||n,'foreign-'||n,current_timestamp FROM generate_series(1,$1)n`,
    [accounts],
  );
  await client.query(
    `INSERT INTO projects (id,slug,account_id)
      SELECT 'repo-'||lpad(n::text,5,'0'),'repo-'||n,'foreign-'||(1+(n-1)/$1::int) FROM generate_series(1,$2::int)n`,
    [perAccount, accounts * perAccount],
  );
  await client.query(`
      INSERT INTO project_git_remotes
        (id,account_id,project_id,name,repo_url,repo_url_key,git_provider,origin,forge_repo_id,
          default_branch,state,is_default)
      SELECT id,account_id,id,'origin','https://github.com/o/'||slug,'https://github.com/o/'||slug,
        'github','https://github.com',substring(slug from 6),'main','attached',true
      FROM projects WHERE id LIKE 'repo-%'`);
  await client.query("ANALYZE project_git_remotes");
}

async function addForeignHooks(client: Client, previous: number, count: number) {
  const inserted = await client.query(
    `INSERT INTO project_hook_reconciles (project_id,remote_id,due_at)
       SELECT project_id,id,'2020-01-01' FROM project_git_remotes
       JOIN generate_series($1::int,$2::int)n ON id='repo-'||lpad(n::text,5,'0')`,
    [previous + 1, count],
  );
  expect(inserted.rowCount).toBe(count - previous);
  await client.query("ANALYZE project_hook_reconciles");
}

describePostgres("hook polls on the migrated schema", () => {
  let db: PlanDatabase;
  let pool: Pool;
  let observer: Client;
  useMigratedPlanDatabase((clients) => {
    ({ db, pool, observer } = clients);
  });
  it("screens a foreign due hook backlog in one read for an idle hook-capable runtime", async () => {
    const id = "foreign-hook-poll";
    const other = "other-hook-poll";
    for (const runtime of [id, other]) {
      await seedSchedulerRuntime(db, runtime, AT);
      await db
        .update(runtimes)
        .set({
          status: "idle",
          capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY],
        })
        .where(eq(runtimes.id, runtime));
    }
    const local = await scaffoldVerifiedGitTask(db, {
      accountId: id + "-owner-account",
      userId: id + "-owner",
      withWorker: false,
    });
    const [remote] = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.projectId, local.projectId));
    if (!remote) throw new Error("Missing local hook attachment");
    const { credentialWitness } = await prepareRemoteHookAdmin(db, {
      accountId: local.accountId,
      projectId: local.projectId,
      remoteId: remote.id,
    });
    // The registration alone holds the owning runtime until dispatch expires.
    await observer.query(
      `INSERT INTO project_webhook_registrations
       (id,project_id,remote_id,forge_repo_id,callback_url,credential_witness,repo_url,provider,
        state,provider_dispatch_started_at,provider_dispatch_lease_until)
       SELECT 'send',project_id,id,forge_repo_id,'https://unc.test/hook',$2,repo_url,git_provider,
         'creating',$3,$3::timestamptz + interval '1 minute' FROM project_git_remotes WHERE id=$1`,
      [remote.id, JSON.stringify(credentialWitness), AT],
    );
    expect(await isRuntimeQuiet(db, id, AT)).toBe(false);
    expect(await isRuntimeQuiet(db, other, AT)).toBe(true);
    expect(await isRuntimeQuiet(db, id, new Date(AT.getTime() + 60_000))).toBe(true);
    await observer.query("DELETE FROM project_webhook_registrations WHERE id='send'");

    await seedForeignAttachments(observer, 100, 300);
    // A LIMIT on ready rows cannot protect a sequential scan from leading retries.
    const delayed = await observer.query(
      `INSERT INTO project_hook_reconciles (project_id,remote_id,due_at,retry_not_before)
       SELECT project_id,id,'2020-01-01','2100-01-01' FROM project_git_remotes
       WHERE id LIKE 'repo-%' AND id<='repo-20000' ORDER BY id`,
    );
    expect(delayed.rowCount).toBe(20_000);
    await addForeignHooks(observer, 20_000, 30_000);
    const recorder = instrumentPostgresPool(pool, { captureParameters: () => true });
    try {
      for (const variant of ["wake", "wake-bound", "quiet"]) {
        recorder.start();
        const result =
          variant === "quiet"
            ? await isRuntimeQuiet(db, id, AT)
            : await hasRuntimeDueWork(db, id, variant === "wake" ? undefined : AT);
        recorder.stop();
        expect(result).toBe(variant === "quiet");
        const reads = recorder.queries.filter((q) => /^\s*(SELECT|WITH)\b/i.test(q.sql));
        expect(reads).toHaveLength(1);
        const [read] = reads;
        if (!read) throw new Error("Missing runtime poll");
        expect(read.sql).toContain('AS "hookCandidate"');
        const root = await explain(observer, read.sql, {
          analyzed: true,
          defaultPlanner: true,
          values: read.parameters ?? [],
        });
        const tables = ["project_git_remotes", "project_hook_reconciles"];
        const scans = nodes(root).filter(
          (n) => n["Actual Loops"] && tables.includes(n["Relation Name"] ?? ""),
        );
        if (process.env.UNC_POLL_PROFILE)
          console.info(
            "HOOK_PLAN",
            variant,
            planBlocks(root),
            scans.map((n) => [
              n["Index Name"],
              n["Index Cond"],
              n["Actual Rows"],
              n["Actual Loops"],
              planBlocks(n),
            ]),
          );
        expect(planBlocks(root)).toBeLessThanOrEqual(WORK_BLOCK_LIMIT);
        const owners = scans.filter((n) => n["Relation Name"] === "project_git_remotes");
        expect(owners).toHaveLength(1);
        expect(owners[0]?.["Actual Loops"]).toBe(1);
        expect(owners[0]?.["Actual Rows"]).toBe(1);
        // Bitmap heap scans carry the condition on their index child.
        const ownerKeys = owners
          .flatMap(nodes)
          .filter((n) => n["Index Cond"]?.includes("account_id"));
        expect(ownerKeys).toHaveLength(1);
        expect(ownerKeys[0]?.["Actual Loops"]).toBe(1);
        expect(ownerKeys[0]?.["Actual Rows"]).toBe(1);
        const work = scans.filter((n) => n["Relation Name"] === "project_hook_reconciles");
        const sample = work.find((n) => n["Index Name"] === "project_hook_reconciles_due_idx");
        expect(sample?.["Index Cond"]).toMatch(/greatest/i);
        expect(sample?.["Actual Loops"]).toBe(1);
        expect(sample?.["Actual Rows"]).toBe(65);
        const probe = work.find((n) => n["Index Cond"]?.includes("remote_id"));
        expect(probe?.["Actual Loops"]).toBe(1);
        expect(probe?.["Actual Rows"]).toBe(0);
        const visited = work.reduce(
          (sum, n) =>
            sum + n["Actual Loops"] * (n["Actual Rows"] + (n["Rows Removed by Filter"] ?? 0)),
          0,
        );
        expect(visited).toBeLessThanOrEqual(65);
      }
    } finally {
      recorder.restore();
    }
    await observer.query(
      `INSERT INTO project_hook_reconciles (project_id,remote_id,due_at,retry_not_before)
       VALUES ($1,$2,$3,'2100-01-01')`,
      [local.projectId, remote.id, AT],
    );
    expect(await hasRuntimeDueWork(db, id, AT)).toBe(false);
    expect(await isRuntimeQuiet(db, id, AT)).toBe(true);
    await observer.query(
      "UPDATE project_hook_reconciles SET retry_not_before=NULL WHERE remote_id=$1",
      [remote.id],
    );
    expect(await hasRuntimeDueWork(db, id, AT)).toBe(true);
    expect(await isRuntimeQuiet(db, id, AT)).toBe(false);
  }, 120_000);
});

describePostgres("scattered hook owners on the migrated schema", () => {
  let db: PlanDatabase;
  let pool: Pool;
  let observer: Client;
  useMigratedPlanDatabase((clients) => {
    ({ db, pool, observer } = clients);
  });

  it("screens 256 scattered foreign hooks without probing each remote", async () => {
    const sizes = [16, 17, 2001];
    for (const size of sizes) {
      const id = "scatter-" + size;
      await seedSchedulerRuntime(db, id, AT);
      await db
        .update(runtimes)
        .set({ status: "idle", capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY] })
        .where(eq(runtimes.id, id));
    }
    // Scatter both keys independently, including the local projects.
    await observer.query(`
      INSERT INTO accounts (id,slug,created_at)
        SELECT 'foreign-'||n,'foreign-'||n,current_timestamp FROM generate_series(1,300)n;
      INSERT INTO projects (id,slug,account_id)
        SELECT md5((-n)::text)::uuid::text,'scatter-'||n,
          CASE WHEN n<=2001 THEN 'scatter-2001-owner-account'
               WHEN n<=2017 THEN 'scatter-16-owner-account'
               WHEN n<=2034 THEN 'scatter-17-owner-account'
               ELSE 'foreign-'||(1+(n-2035)/100) END
        FROM generate_series(1,32034)n;
      INSERT INTO project_git_remotes
        (id,account_id,project_id,name,repo_url,repo_url_key,git_provider,origin,forge_repo_id,
          default_branch,state,is_default)
        SELECT md5(substring(slug from 9))::uuid::text,account_id,id,'origin',
          'https://github.com/o/'||slug,'https://github.com/o/'||slug,'github',
          'https://github.com',substring(slug from 9),'main','attached',true
        FROM projects WHERE slug LIKE 'scatter-%'`);
    const ready = await observer.query(`
      INSERT INTO project_hook_reconciles (project_id,remote_id,due_at)
        SELECT project_id,id,'2020-01-01' FROM project_git_remotes
        WHERE forge_repo_id::int BETWEEN 2035 AND 2290`);
    expect(ready.rowCount).toBe(256);
    await observer.query("VACUUM (ANALYZE) project_git_remotes, project_hook_reconciles");
    const recorder = instrumentPostgresPool(pool, { captureParameters: () => true });
    try {
      const check = async (size: number) => {
        const id = "scatter-" + size;
        for (const variant of ["hosted", "bound", "quiet"]) {
          recorder.start();
          const answer =
            variant === "quiet"
              ? await isRuntimeQuiet(db, id, AT)
              : await hasRuntimeDueWork(db, id, variant === "hosted" ? undefined : AT);
          recorder.stop();
          expect(answer).toBe(variant === "quiet");
          const reads = recorder.queries.filter((q) => /^\s*(SELECT|WITH)\b/i.test(q.sql));
          expect(reads).toHaveLength(1);
          const [read] = reads;
          if (!read) throw new Error("Missing runtime poll");
          const root = await explain(observer, read.sql, {
            analyzed: true,
            defaultPlanner: true,
            values: read.parameters ?? [],
          });
          if (process.env.UNC_POLL_PROFILE)
            console.info(
              "SCATTERED_HOOKS",
              size,
              variant,
              planBlocks(root),
              nodes(root)
                .filter((n) => n["Relation Name"] === "project_git_remotes" && n["Actual Loops"])
                .map((n) => [n["Index Cond"], planBlocks(n)]),
            );
          expectWorkBound(root, ["project_git_remotes"]);
        }
      };
      for (const size of sizes) await check(size);
      // A routine attachment write clears the visibility bit on the first catalog page.
      const touched = await observer.query(`
        UPDATE project_git_remotes SET updated_at=now() WHERE id=(
          SELECT id FROM project_git_remotes WHERE account_id='scatter-2001-owner-account'
          ORDER BY project_id,id LIMIT 1)`);
      expect(touched.rowCount).toBe(1);
      await check(2001);

      // Move the two highest candidates inside the local project range.
      // The descending lookahead now misses despite substantial overlap.
      const replaced = await observer.query(`
        DELETE FROM project_hook_reconciles WHERE project_id >= (
          SELECT project_id FROM project_git_remotes WHERE account_id='scatter-2001-owner-account'
          ORDER BY project_id DESC OFFSET 1 LIMIT 1)`);
      expect(replaced.rowCount).toBe(2);
      const interior = await observer.query(`
        INSERT INTO project_hook_reconciles (project_id,remote_id,due_at)
        SELECT project_id,id,'2020-01-01' FROM project_git_remotes
        WHERE forge_repo_id::int IN (2291,2292)`);
      expect(interior.rowCount).toBe(2);
      await observer.query("VACUUM (ANALYZE) project_git_remotes, project_hook_reconciles");
      await check(2001);
      const leading = await observer.query(`
        UPDATE project_git_remotes SET updated_at=now() WHERE id=(
          SELECT id FROM project_git_remotes WHERE account_id='scatter-2001-owner-account'
          ORDER BY project_id DESC,id DESC LIMIT 1)`);
      expect(leading.rowCount).toBe(1);
      await check(2001);

      // Keep remote IDs scattered but concentrate the local catalog in eight
      // projects and put all ready work on one project below their range.
      await observer.query("DELETE FROM project_hook_reconciles");
      const grouped = await observer.query(`
        UPDATE project_git_remotes
        SET name='remote-'||forge_repo_id, is_default=false,
          project_id=md5((-1-(forge_repo_id::int % 8))::text)::uuid::text
        WHERE account_id='scatter-2001-owner-account'`);
      expect(grouped.rowCount).toBe(2001);
      const lower = await observer.query(`
        WITH moved AS (
          UPDATE project_git_remotes SET name='remote-'||forge_repo_id, is_default=false,
            (account_id,project_id)=(SELECT account_id,id FROM projects WHERE account_id LIKE 'foreign-%' ORDER BY id LIMIT 1)
          WHERE forge_repo_id::int BETWEEN 2035 AND 2290 RETURNING project_id,id
        )
        INSERT INTO project_hook_reconciles (project_id,remote_id,due_at)
        SELECT project_id,id,'2020-01-01' FROM moved`);
      expect(lower.rowCount).toBe(256);
      await observer.query("VACUUM (ANALYZE) project_git_remotes, project_hook_reconciles");
      await check(2001);
    } finally {
      recorder.restore();
    }

    // A live lease after the ready sample still prevents sleep. Try three
    // distinct owners individually so the two-row catalog probe cannot suffice.
    const local = await observer.query<{ id: string; project_id: string }>(
      "SELECT id,project_id FROM project_git_remotes WHERE account_id='scatter-16-owner-account' ORDER BY id LIMIT 3",
    );
    expect(local.rows).toHaveLength(3);
    for (const remote of local.rows) {
      await observer.query(
        `INSERT INTO project_hook_reconciles (project_id,remote_id,claim_token,claim_until)
         VALUES ($1,$2,'busy','2100-01-01')`,
        [remote.project_id, remote.id],
      );
      expect(await isRuntimeQuiet(db, "scatter-16", AT)).toBe(false);
      await observer.query("DELETE FROM project_hook_reconciles WHERE remote_id=$1", [remote.id]);
    }
  }, 120_000);
});

describePostgres("occupancy polls on the migrated schema", () => {
  let db: PlanDatabase;
  let pool: Pool;
  let observer: Client;
  useMigratedPlanDatabase((clients) => {
    ({ db, pool, observer } = clients);
  });
  it("measures complete active, idle and ambiguous occupancy polls against their exact reads", async () => {
    const client = observer;
    // The oracle connection uses the same JIT policy as the production poll.
    await client.query("SET jit=off");
    const runtimeId = "poll-measure";
    await seedSchedulerRuntime(db, runtimeId, AT);
    const f = await seedPinnedPollTask(db, {
      accountId: runtimeId + "-owner-account",
      userId: runtimeId + "-owner",
      withRuntime: { coordinatorRuntimeId: runtimeId },
      coordinatorState: "unknown",
      withWorker: false,
    });
    const foreign = await seedPinnedPollTask(db, {});
    const recorder = instrumentPostgresPool(pool, {
      captureParameters: (text) => /^SELECT/i.test(text),
    });
    try {
      await seedCiPollHistory(client, foreign.head.id, 2000, 2000);
      await client.query(
        `INSERT INTO external_failure_causes(id, account_id,system,scope_key,credential_key,work_kind,blocked_at)
        SELECT 'poll-ledger-'||n,$1,'github','scope:'||n,'none','forge_ci_read:readCommitChecks','2020-01-01' FROM generate_series(1,2000)n`,
        [f.accountId],
      );
      await client.query(
        `INSERT INTO task_effects(id, task_id, effect_kind, target, state, available_at, origin_cycle)
        SELECT 'poll-settled-'||n,$1,'db_repair','settled-'||n,'succeeded','2020-01-01',1 FROM generate_series(1,2000)n`,
        [foreign.taskId],
      );
      await client.query(
        "ANALYZE forge_ci_head_states; ANALYZE external_failure_causes; ANALYZE task_effects",
      );
      // `busy`: the runtime is not quiet. In-flight work keeps it busy without waking it.
      const measure = async (
        load: string,
        wake: boolean,
        wakeReads: 1 | 2,
        busy = wake,
        quietReads = wakeReads,
      ) => {
        for (const quiet of [false, true]) {
          const readCount = quiet ? quietReads : wakeReads;
          // Exercise the hosted database clock on the settled-delivery regression.
          const now = load === "settled" ? undefined : AT;
          const exact = quiet
            ? exactRuntimeQuietSql(runtimeId, AT)
            : sql`SELECT 1 FROM ${runtimes} WHERE ${runtimes.id} = ${runtimeId}
      AND ${runtimeHasDueWorkSql(runtimeId, now)} LIMIT 1`;
          const before = dialectOf(db).sqlToQuery(exact);
          recorder.start();
          const answer = quiet
            ? await isRuntimeQuiet(db, runtimeId, AT)
            : await hasRuntimeDueWork(db, runtimeId, now);
          recorder.stop();
          const reads = recorder.queries
            .filter((q) => /^SELECT/i.test(q.sql))
            .map((q) => ({ sql: q.sql, params: q.parameters ?? [] }));
          const expected = quiet ? !busy : wake;
          expect(answer, load).toBe(expected);
          const exactResult = await client.query<{ quiet: boolean }>(before.sql, before.params);
          expect(quiet ? exactResult.rows[0]?.quiet : exactResult.rowCount === 1, load).toBe(
            expected,
          );
          const screened = readCount === 1;
          expect(reads.length, load).toBe(readCount);
          if (!screened) expect(reads[1]).toEqual({ sql: before.sql, params: before.params });
          const fallback = quiet ? reads[1]?.sql : undefined;
          if (fallback) {
            const usedKiB = await planningMemoryKiB(client, fallback);
            if (process.env.UNC_POLL_PROFILE)
              console.info(
                JSON.stringify({ load, fallback: Buffer.byteLength(fallback), usedKiB }),
              );
            expect(
              sqlSizeViolation(fallback, QUIET_FALLBACK_BUDGET.sqlBytes),
              load,
            ).toBeUndefined();
            expect(
              planningMemoryViolation(usedKiB, QUIET_FALLBACK_BUDGET.planningKiB),
              load,
            ).toBeUndefined();
          }
          const profile = async (queries: Pick<Query, "sql" | "params">[]) => {
            const total = {
              bytes: 0,
              subplans: 0,
              blocks: 0,
              planningMs: 0,
              executionMs: 0,
              leaseChecks: 0,
            };
            for (const q of queries) {
              const rows = await queryExplain(client, q.sql, {
                analyzed: true,
                defaultPlanner: true,
                values: q.params,
              });
              const plan = rows[0]?.["QUERY PLAN"][0];
              if (!plan) throw new Error("Missing analyzed poll plan");
              const root = plan.Plan;
              total.bytes += Buffer.byteLength(q.sql);
              total.subplans += nodes(root).filter((n) => n["Subplan Name"]).length;
              total.blocks += root["Shared Hit Blocks"] + root["Shared Read Blocks"];
              total.planningMs += plan["Planning Time"];
              total.executionMs += plan["Execution Time"];
              // A live lease is checked per claim, reading its origins, deliveries and
              // inboxes by key rather than walking the retained history. Expired leases
              // share the index, so only the live range identifies this check.
              const leaseCheck = nodes(root).find(
                (n) =>
                  n["Index Name"] === "task_input_mailbox_lease_idx" &&
                  (n["Index Cond"] ?? "").includes("claim_until >=") &&
                  n["Actual Loops"] > 0,
              );
              if (load.endsWith("lease") && leaseCheck) {
                total.leaseChecks++;
                expectBoundedScans(
                  leaseCheck,
                  ["task_input_mailbox", "integration_inbox_deliveries", "integration_inbox"],
                  4,
                );
                const keyed = nodes(leaseCheck)
                  .filter((n) => n["Actual Loops"] > 0 && n["Index Cond"])
                  .map((n) => `${n["Index Name"]} ${n["Index Cond"]}`);
                for (const key of [
                  /\((?:origin\w*\.)?task_id = m\w*\.task_id\)/,
                  /_pkey \((?:d\w*\.)?id = origin\w*\.delivery_id\)/,
                  /_pkey \((?:i\w*\.)?id = d\w*\.inbox_id\)/,
                ])
                  expect(
                    keyed.some((cond) => key.test(cond)),
                    `${load}: ${key} in ${keyed.join("; ")}`,
                  ).toBe(true);
              }
              if (process.env.UNC_POLL_PROFILE && load === "backlog")
                for (const n of nodes(root)) {
                  const table = n["Relation Name"];
                  if (
                    (table === "integration_inbox_deliveries" || table === "task_input_mailbox") &&
                    n["Actual Loops"]
                  )
                    console.info({
                      quiet,
                      poll: queries === reads,
                      table,
                      rows: n["Actual Rows"],
                      filtered: n["Rows Removed by Filter"],
                      loops: n["Actual Loops"],
                      blocks: planBlocks(n),
                    });
                }
              if ((load === "idle" || load === "active") && queries === reads)
                expectWorkBound(root, [
                  "forge_ci_head_states",
                  "external_failure_causes",
                  "task_effects",
                ]);
              if (load === "due" && queries === reads && q === reads[1]) {
                const probes = nodes(root).filter(
                  (n) => n["Relation Name"] === "external_failure_causes" && n["Actual Loops"] > 0,
                );
                expect(probes.length).toBeGreaterThan(0);
                for (const n of probes) {
                  expect(n["Index Name"]).toBe("external_failure_causes_key_uidx");
                  for (const key of [
                    "account_id",
                    "system",
                    "scope_key",
                    "credential_key",
                    "work_kind",
                  ])
                    expect(n["Index Cond"]).toContain(key);
                  expect(n["Actual Rows"] + (n["Rows Removed by Filter"] ?? 0)).toBeLessThanOrEqual(
                    1,
                  );
                }
              }
            }
            return total;
          };
          const baseline = await profile([before]);
          const poll = await profile(reads);
          if (process.env.UNC_POLL_PROFILE)
            console.info(JSON.stringify({ load, quiet, baseline, poll }));
          if (quiet && load.endsWith("lease")) expect(poll.leaseChecks, load).toBeGreaterThan(0);
          if (screened) {
            expect(poll.bytes).toBeLessThan(baseline.bytes * 0.4);
            expect(poll.subplans).toBeLessThan(baseline.subplans);
          }
        }
      };

      await measure("idle", false, 1);
      await client.query("UPDATE agents SET state='working',pid=42 WHERE id=$1", [
        f.coordinator.id,
      ]);
      await measure("active", true, 1);
      await client.query("UPDATE agents SET state='unknown',pid=NULL WHERE id=$1", [
        f.coordinator.id,
      ]);
      // A start waiting on capacity is neither due nor live: only the exact read sees its slot.
      await client.query(
        `INSERT INTO task_effects(id,task_id,effect_kind,target,agent_id,runtime_id,execution_generation,
          spawn_incarnation_id,origin_cycle,available_at,capacity_waiting_since,demand_at)
        SELECT 'poll-waiting-start',task_id,'runtime_spawn',id::text,id::text,runtime_id,execution_generation,
          turn_incarnation_id,1,'2100-01-01','2020-01-01','2020-01-01' FROM agents WHERE id=$1`,
        [f.coordinator.id],
      );
      await measure("reservation", false, 1, true, 2);
      await client.query("DELETE FROM task_effects WHERE id='poll-waiting-start'");
      await client.query(
        "UPDATE forge_ci_head_states SET retry_not_before=NULL WHERE account_id=$1 AND head_sha=lpad('1',40,'0')",
        [foreign.accountId],
      );
      await measure("foreign", false, 2);
      await client.query(
        "UPDATE forge_ci_head_states SET due_at=NULL WHERE account_id=$1 AND head_sha=lpad('1',40,'0')",
        [foreign.accountId],
      );
      await client.query(
        "UPDATE forge_ci_head_states SET due_at='2020-01-01',eligible_checked_at=$2,covered_demand_revision=NULL WHERE id=$1",
        [f.head.id, new Date(AT.getTime() - 1000)],
      );
      await measure("due", true, 2);
      await client.query("UPDATE forge_ci_head_states SET due_at=NULL WHERE id=$1", [f.head.id]);

      await seedInboxBacklog(client, f.accountId, "poll-local", 0);
      await seedInboxBacklog(client, foreign.accountId, "poll-other", 0);
      const wait = JSON.stringify(["forge_runtime_wait", "github", "read", "none", "repo"]);
      const local = "md5('poll-local-delivery-1')::uuid";
      const other = "md5('poll-other-delivery-1')::uuid";
      await client.query(`UPDATE integration_inbox_deliveries SET status='settled',
        settled_at='2020-01-02',due_at='2020-01-01' WHERE id=${local}`);
      await measure("settled", false, 1);
      await client.query(
        `UPDATE integration_inbox_deliveries SET retry_last_error=$1 WHERE id=${local}`,
        [wait],
      );
      await measure("settled-tagged", false, 1);
      await client.query(`UPDATE integration_inbox_deliveries SET due_at=NULL WHERE id=${local}`);
      await client.query(
        `UPDATE integration_inbox_deliveries SET due_at='2020-01-01',retry_last_error=$1 WHERE id=${other}`,
        [wait],
      );
      await measure("foreign-delivery", false, 1);
      await client.query(`UPDATE integration_inbox_deliveries SET due_at=NULL WHERE id=${other}`);
      await client.query(`UPDATE integration_inbox_deliveries SET status='pending',settled_at=NULL,
        due_at='2020-01-01',retry_last_error=NULL WHERE id=${local}`);
      await measure("ordinary", false, 1);
      await client.query(
        `UPDATE integration_inbox_deliveries SET retry_last_error=$1 WHERE id=${local}`,
        [wait],
      );
      await measure("delivery", true, 2);
      await client.query(`UPDATE integration_inbox_deliveries SET due_at=NULL,
        claim_token='expired',claim_until='2020-01-01' WHERE id=${local}`);
      await measure("expired-delivery", true, 2);
      await client.query(
        `UPDATE integration_inbox_deliveries SET claim_token=NULL,claim_until=NULL WHERE id=${local}`,
      );

      await client.query(
        `INSERT INTO task_input_mailbox(task_id,delivery_id,payload,sender,due_at,retry_last_error)
        VALUES ($1,${other},'input','{}','2020-01-01',$2)`,
        [foreign.taskId, wait],
      );
      await measure("foreign-head", false, 1);
      await client.query(`DELETE FROM task_input_mailbox WHERE delivery_id=${other}`);
      await client.query(
        `INSERT INTO task_input_mailbox(task_id,delivery_id,payload,sender,due_at,retry_last_error,drained_at)
        VALUES ($1,${local},'input','{}','2020-01-01',$2,'2020-01-02')`,
        [f.taskId, wait],
      );
      await measure("drained", false, 1);
      await client.query(
        `UPDATE task_input_mailbox SET drained_at=NULL WHERE delivery_id=${local}`,
      );
      await measure("head", true, 2);
      await client.query(`UPDATE task_input_mailbox SET due_at=NULL,
        claim_token='expired',claim_until='2020-01-01' WHERE delivery_id=${local}`);
      await measure("expired-head", true, 2);
      await client.query(`DELETE FROM task_input_mailbox WHERE delivery_id=${local}`);

      // Deleted foreign deliveries outlive ANALYZE until vacuum: statistics count one
      // live row over every retained page. A live mailbox lease must still be checked
      // by key, never by walking that history. Autovacuum must not reclaim it first.
      const retainedTables =
        "integration_inbox, integration_inbox_deliveries, integration_receipts";
      for (const table of retainedTables.split(", "))
        await client.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
      try {
        await seedInboxBacklog(client, foreign.accountId, "poll-retained", 20_000);
        await client.query(
          `DELETE FROM integration_inbox WHERE connection_key='poll-retained' AND occurrence_id<>'occ-1';
          DELETE FROM integration_receipts WHERE connection_key='poll-retained' AND occurrence_id<>'occ-1'`,
        );
        await client.query("ANALYZE integration_inbox; ANALYZE integration_inbox_deliveries");
        const retained = "md5('poll-retained-delivery-1')::uuid";
        await client.query(`UPDATE integration_inbox SET provider='github' WHERE id IN
          (SELECT inbox_id FROM integration_inbox_deliveries WHERE id IN (${retained},${local}))`);
        const lease = (taskId: string, delivery: string) =>
          client.query(
            `INSERT INTO task_input_mailbox(task_id,delivery_id,payload,sender,claim_token,claim_until)
            VALUES ($1,${delivery},'input','{}','lease','2100-01-01')`,
            [taskId],
          );
        await lease(foreign.taskId, retained);
        await measure("foreign-lease", false, 1);
        await lease(f.taskId, local);
        await measure("lease", false, 1, true);
        // A foreign due head makes the screen ambiguous, so the exact read decides.
        await client.query(
          "UPDATE forge_ci_head_states SET due_at='2020-01-01' WHERE account_id=$1 AND head_sha=lpad('1',40,'0')",
          [foreign.accountId],
        );
        await measure("fallback-lease", false, 2, true);
        await client.query(
          "UPDATE forge_ci_head_states SET due_at=NULL WHERE account_id=$1 AND head_sha=lpad('1',40,'0')",
          [foreign.accountId],
        );
      } finally {
        await client.query("DELETE FROM task_input_mailbox WHERE claim_token='lease'");
        await client.query(`DELETE FROM integration_inbox WHERE connection_key='poll-retained';
          DELETE FROM integration_receipts WHERE connection_key='poll-retained'`);
        await client.query(`VACUUM (ANALYZE) ${retainedTables}`);
        for (const table of retainedTables.split(", "))
          await client.query(`ALTER TABLE ${table} RESET (autovacuum_enabled)`);
      }

      await seedInboxBacklog(client, f.accountId, "poll-backlog", 500);
      await client.query(
        `UPDATE integration_inbox_deliveries SET due_at='2020-01-01', retry_last_error=NULL
        WHERE account_id=$1`,
        [f.accountId],
      );
      await client.query(
        `INSERT INTO task_input_mailbox(task_id,delivery_id,payload,sender,due_at)
        SELECT $1,id,'input','{}','2020-01-01' FROM integration_inbox_deliveries WHERE account_id=$2`,
        [f.taskId, f.accountId],
      );
      await client.query("ANALYZE integration_inbox_deliveries; ANALYZE task_input_mailbox");
      await measure("backlog", false, 1);
    } finally {
      recorder.restore();
      await client.query("DELETE FROM task_input_mailbox WHERE task_id IN ($1,$2)", [
        f.taskId,
        foreign.taskId,
      ]);
      await client.query("DELETE FROM integration_inbox_deliveries WHERE account_id IN ($1,$2)", [
        f.accountId,
        foreign.accountId,
      ]);
      await client.query(
        "DELETE FROM task_effects WHERE id LIKE 'poll-settled-%'; DELETE FROM external_failure_causes WHERE id LIKE 'poll-ledger-%'",
      );
      await client.query("DELETE FROM forge_ci_head_states WHERE account_id IN ($1,$2)", [
        f.accountId,
        foreign.accountId,
      ]);
    }
  }, 120_000);

  it("decides a delayed foreign start backlog without checking its owners", async () => {
    const client = observer;
    await client.query("SET jit=off");
    const runtimeId = "poll-starts";
    await seedSchedulerRuntime(db, runtimeId, AT);
    const local = await seedPinnedPollTask(db, {
      accountId: runtimeId + "-owner-account",
      userId: runtimeId + "-owner",
      withRuntime: { coordinatorRuntimeId: runtimeId },
      coordinatorState: "unknown",
      withWorker: false,
    });
    const foreign = await seedPinnedPollTask(db, {});
    try {
      await client.query(
        `INSERT INTO agents(task_id,role_id,state,agent_config,worktree_path,branch_name,wire_name)
        SELECT task_id,role_id,'unknown',agent_config,'/poll-start-'||n,'poll-start-'||n,'poll-start-'||n
        FROM agents, generate_series(1,2000)n WHERE id=$1`,
        [foreign.coordinator.id],
      );
      await client.query(
        `INSERT INTO task_effects(id,task_id,effect_kind,target,origin_cycle,available_at,retry_not_before,demand_at,payload)
        SELECT 'poll-start-'||id,task_id,'agent_spawn_request',id||':'||execution_generation,1,'2020-01-01','2100-01-01','2020-01-01',
          '{"purpose":"runtime_reconnect","restartBudget":"none"}'
        FROM agents WHERE task_id=$1 AND wire_name LIKE 'poll-start-%'`,
        [foreign.taskId],
      );
      await client.query("ANALYZE agents; ANALYZE task_effects");
      const analyzed = async (query: SQL) => {
        const { sql: text, params } = dialectOf(db).sqlToQuery(sql`SELECT ${query} AS held`);
        const answer = await client.query<{ held: boolean }>(text, params);
        const root = planRoot(
          await queryExplain(client, text, {
            analyzed: true,
            defaultPlanner: true,
            values: params,
          }),
        );
        return { held: answer.rows[0]?.held, root };
      };
      const compare = async (held: boolean) => {
        const exists = await analyzed(runtimeHasReservationSql({ runtimeId, dbNow: AT }));
        const count = await analyzed(
          sql`${runtimeReservationCountSql({ runtimeId, dbNow: AT })} > 0`,
        );
        expect([exists.held, count.held]).toEqual([held, held]);
        expect(await isRuntimeQuiet(db, runtimeId, AT)).toBe(!held);
        const ownerReads = nodes(exists.root)
          .filter((n) => n["Relation Name"] === "agents")
          .reduce((sum, n) => sum + n["Actual Loops"], 0);
        expect(ownerReads).toBeLessThan(20);
        expect(planBlocks(exists.root)).toBeLessThanOrEqual(planBlocks(count.root));
      };
      await compare(false);
      await db.insert(validations).values({
        id: "poll-starts-validation",
        projectId: local.projectId,
        taskId: local.taskId,
        number: 1,
        kind: "result",
        status: "running",
        validatorAgentId: local.coordinator.id,
        validatorExecutionGeneration: 0,
        reservedRuntimeId: runtimeId,
      });
      await compare(true);
    } finally {
      await client.query("DELETE FROM validations WHERE id='poll-starts-validation'");
      await client.query("DELETE FROM task_effects WHERE id LIKE 'poll-start-%'");
      await client.query("DELETE FROM agents WHERE wire_name LIKE 'poll-start-%'");
      await client.query("ANALYZE agents; ANALYZE task_effects");
    }
  }, 60_000);

  it("rechecks quiet after a due CI head is claimed while holding the sleep lock", async () => {
    const other = observer;
    const id = "poll-handoff";
    await seedSchedulerRuntime(db, id, AT);
    const f = await seedPinnedPollTask(db, {
      accountId: id + "-owner-account",
      userId: id + "-owner",
      withWorker: false,
      coordinatorState: "unknown",
    });
    await other.query(
      `UPDATE forge_ci_head_states SET due_at='2020-01-01',eligible_checked_at=$2,
       covered_demand_revision=NULL WHERE id=$1`,
      [f.head.id, new Date(AT.getTime() - 1000)],
    );
    expect(await hasRuntimeDueWork(db, id, AT)).toBe(true);
    const sleeper = await pool.connect();
    const lock = () =>
      other.query("SELECT id FROM runtimes WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [id]);
    const original = sleeper.query.bind(sleeper);
    let handoff = false;
    sleeper.query = new Proxy(original, {
      // oxlint-disable-next-line typescript/no-restricted-types -- Forward all pg driver overloads.
      apply(target, receiver, args: unknown[]) {
        const input = args[0];
        const text =
          typeof input === "string"
            ? input
            : input && typeof input === "object" && "text" in input
              ? String(input.text)
              : "";
        const run = () => Reflect.apply(target, receiver, args) as Promise<object>;
        if (!text.includes("END AS busy")) return run();
        return run().then(async (result) => {
          expect(handoff).toBe(false);
          await expect(lock()).rejects.toMatchObject({ code: "55P03" });
          await other.query(
            "UPDATE forge_ci_head_states SET due_at=NULL,claim_token='claim',claim_until='2100-01-01' WHERE id=$1",
            [f.head.id],
          );
          handoff = true;
          return result;
        });
      },
    });
    try {
      const session = drizzle({ client: sleeper, relations: appRelations });
      await session.transaction(async (tx) => {
        expect(await markRuntimeIdleIfQuiet(tx, id, AT)).toBe(false);
        expect(handoff).toBe(true);
        await expect(lock()).rejects.toMatchObject({ code: "55P03" });
      });
      expect((await lock()).rowCount).toBe(1);
      expect(await hasRuntimeDueWork(db, id, AT)).toBe(false);
      expect(await isRuntimeQuiet(db, id, AT)).toBe(false);
      expect(
        (await other.query<{ status: string }>("SELECT status FROM runtimes WHERE id=$1", [id]))
          .rows[0]?.status,
      ).toBe("connected");
    } finally {
      sleeper.query = original;
      sleeper.release();
      await other.query("DELETE FROM forge_ci_head_states WHERE id=$1", [f.head.id]);
    }
  });

  it("wakes for a pinned request only while its exact artifact still owns the head", async () => {
    const id = "poll-pinned-request";
    await seedSchedulerRuntime(db, id, AT);
    const f = await seedPinnedPollTask(db, {
      accountId: id + "-owner-account",
      userId: id + "-owner",
      coordinatorState: "unknown",
    });
    const delivery = await db.transaction(async (tx) => {
      const owner = await lockedCiTask(tx, f.taskId, f.head.headSha);
      const request = owner && requestsFor(owner, f.head.headSha, "main")[0];
      if (!request) throw new Error("Missing exact PR request proof");
      return armRequest(tx, request, true);
    });
    if (!delivery) throw new Error("Missing pinned request delivery");
    try {
      expect(await hasRuntimeDueWork(db, id, AT)).toBe(true);
      expect(await isRuntimeQuiet(db, id, AT)).toBe(false);
      await db
        .update(artifacts)
        .set({ refData: { ...f.artifact.refData, headSha: "b".repeat(40) } })
        .where(eq(artifacts.id, f.artifact.id));
      expect(await hasRuntimeDueWork(db, id, AT)).toBe(false);
      expect(await isRuntimeQuiet(db, id, AT)).toBe(true);
      const [row] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, delivery));
      expect(row).toMatchObject({ status: "pending", claimToken: null });
      expect(row?.dueAt).toBeInstanceOf(Date);
    } finally {
      await db
        .delete(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, delivery));
    }
  });
});

describePostgres("registered due-work query plans on the migrated schema", () => {
  let db: PlanDatabase;
  let pool: Pool | undefined;
  let observer: Client | undefined;
  let unregister: (() => void) | undefined;
  let cases: PlanCase[];
  let jobs: Set<string>;
  let relations: DuePlanRules["relations"];
  let runtimesSeeded = false;

  async function seedPlanRuntimes() {
    if (runtimesSeeded) return;
    await seedSchedulerRuntime(db, PLAN_RUNTIME, AT);
    await seedSchedulerRuntime(db, OTHER_RUNTIME, AT);
    runtimesSeeded = true;
  }

  async function analyzeCase(item: PlanCase, withinTransaction = false) {
    if (!observer) throw new Error("missing plan observer");
    const rendered = dialectOf(db).sqlToQuery(item.build(db));
    return explain(observer, rendered.sql, {
      analyzed: true,
      values: rendered.params,
      defaultPlanner: true,
      withinTransaction,
    });
  }

  useMigratedPlanDatabase(
    async (clients) => {
      ({ db, pool, observer } = clients);
      unregister = registerSchedulerDueWorkJobs(db, { includePlanCatalog: true });
      jobs = new Set(registeredDueWorkJobs());
      cases = registeredDueWorkPlanCases();
      relations = await relationCatalog(observer);
    },
    () => unregister?.(),
  );

  it("covers every registered job and has no orphan or duplicate case keys", () => {
    const keys = new Set(cases.map(({ key }) => key));
    expect(keys.size).toBe(cases.length);
    for (const { key } of cases) {
      const owner = key.split(":", 1)[0];
      expect(owner === "runtime-pass" || (owner !== undefined && jobs.has(owner)), key).toBe(true);
    }
    for (const job of jobs) {
      if (PENDING_PLAN_CASES.has(job)) continue;
      expect(
        cases.some(({ key }) => key.startsWith(`${job}:`)),
        job,
      ).toBe(true);
    }
    for (const family of HOT_STATEMENT_BASELINES.keys()) {
      if (family === RUNTIME_SLOT_WAKE_PLAN_KEY) continue;
      expect(
        cases.some(({ key }) => key === family || key.startsWith(`${family}:`)),
        `no registered plan for budget family ${family}`,
      ).toBe(true);
    }
    expect([...PENDING_PLAN_CASES], "no registered jobs may bypass the guard").toEqual([]);
  });

  it("keeps the session-JIT idle witnesses read-only and bounded", async () => {
    if (!observer) throw new Error("missing plan observer");
    const fixture = await scaffoldTask(db, { withWorker: false });
    await observer.query("BEGIN");
    try {
      await seedStructuralBacklog(observer, fixture);
      // Keep history and retry-held rows but leave just one orphan eligible for cleanup.
      await observer.query(
        "UPDATE documents SET placement='library' WHERE id LIKE 'guard-struct-document-%' AND id <> 'guard-struct-document-20' AND placement='task'",
      );
      await observer.query("ANALYZE documents");
      await observer.query("SET LOCAL jit=on");
      for (const item of cases.filter(
        ({ key }) =>
          /:(candidate|wake-candidate|exhausted(-resume)?-candidate)$/.test(key) ||
          // These are idle document probes, not the job's locking maintenance writes.
          key === "released-document-cleanup:claim" ||
          key === "released-document-cleanup:orphan-claim" ||
          key.startsWith("released-result-publication-repair:"),
      )) {
        const rendered = dialectOf(db).sqlToQuery(item.build(db));
        const result = await observer.query<ExplainRow>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${rendered.sql}`,
          rendered.params,
        );
        const plan = result.rows[0]?.["QUERY PLAN"][0];
        expect(plan, item.key).toBeDefined();
        if (!plan) throw new Error("missing candidate plan");
        expect(plan, item.key).not.toHaveProperty("JIT");
        expect(
          nodes(plan.Plan).map((n) => n["Node Type"]),
          item.key,
        ).not.toContain("LockRows");
        expect(
          plan.Plan["Shared Hit Blocks"] + plan.Plan["Shared Read Blocks"],
          item.key,
        ).toBeLessThan(128);
      }
    } finally {
      await observer.query("ROLLBACK");
      await reclaimStructuralBacklog(observer);
    }
  });

  it("probes past a runtime-owned stranded agent for a null-runtime agent", async () => {
    if (!observer) throw new Error("missing plan observer");
    const item = cases.find(({ key }) => key === "null-runtime-stranded-repair:candidate");
    if (!item) throw new Error("missing stranded probe");
    const rendered = dialectOf(db).sqlToQuery(item.build(db));
    const fixture = await scaffoldTask(db);
    if (!fixture.worker) throw new Error("missing worker");
    await seedPlanRuntimes();
    await observer.query("BEGIN");
    try {
      await observer.query(
        "UPDATE agents SET stranded_repair_at=NULL, stranded_repair_claim_until=NULL",
      );
      await observer.query(
        "UPDATE agents SET runtime_id=$1, stranded_repair_at='2020-01-01' WHERE id=$2",
        [PLAN_RUNTIME, fixture.coordinator.id],
      );
      expect((await observer.query(rendered.sql, rendered.params)).rowCount).toBe(0);
      await observer.query(
        "UPDATE agents SET runtime_id=NULL, stranded_repair_at='2020-01-02' WHERE id=$1",
        [fixture.worker.id],
      );
      expect((await observer.query(rendered.sql, rendered.params)).rowCount).toBe(1);
    } finally {
      await observer.query("ROLLBACK");
    }
  });

  it("bounds and indexes the actual co-due idle probe turn", async () => {
    if (!observer || !pool) throw new Error("missing probe turn clients");
    const recorder = instrumentPostgresPool(pool, { captureParameters: catchableSql });
    let participating: ReadonlyMap<string, boolean>;
    try {
      recorder.start();
      const turn = await idleDueWorkTurnForTests(db, new Date(0), (_name, poll) => poll());
      participating = turn.verdicts;
    } finally {
      recorder.restore();
    }
    const [statement] = recorder.queries;
    expect(recorder.queries.map(({ kind }) => kind)).toEqual(["statement"]);
    expect(recorder.checkouts).toHaveLength(1);
    expect(participating.size).toBe(16);
    if (!statement) throw new Error("missing co-due idle statement");
    const key = "idle-probe-turn";
    const budget = statementBudget(key);
    expect(sqlSizeViolation(statement.sql, budget.sqlBytes)).toBeUndefined();
    const selectiveOn = [...participating.keys()].flatMap(
      (job) => cases.find((item) => item.key === `${job}:candidate`)?.selectiveOn ?? [],
    );
    const fixture = await scaffoldTask(db, { withWorker: false });
    await observer.query("BEGIN");
    try {
      await seedStructuralBacklog(observer, fixture);
      const usedKiB = await planningMemoryKiB(observer, statement.sql, true);
      expect(planningMemoryViolation(usedKiB, budget.planningKiB)).toBeUndefined();
      const rules = guardRulesFor(relations, { key, selectiveOn });
      const generic = await explain(observer, statement.sql, { withinTransaction: true });
      const reached = await explain(observer, statement.sql, {
        values: statement.parameters ?? [],
        withinTransaction: true,
      });
      expect(duePlanViolations(generic, rules)).toEqual([]);
      expect(duePlanViolations(reached, rules)).toEqual([]);
      expect(nodes(reached).map((node) => node["Node Type"])).not.toContain("LockRows");
      console.info("IDLE_PROBE_TURN_PLAN", { bytes: Buffer.byteLength(statement.sql), usedKiB });
    } finally {
      await observer.query("ROLLBACK");
      await reclaimStructuralBacklog(observer);
    }
  }, 120_000);

  it("uses index-driven discovery in every registered generic plan", async () => {
    if (!observer) throw new Error("missing plan observer");
    const problems = new Set<string>();
    const memoryBySql = new Map<string, number>();
    const fixture = await scaffoldTask(db, { withWorker: false });
    await observer.query("BEGIN");
    try {
      await seedStructuralBacklog(observer, fixture);
      for (const item of cases) {
        const name = item.key.split(":", 1)[0];
        if (name && PENDING_PLAN_CASES.has(name)) continue;
        try {
          const rendered = dialectOf(db).sqlToQuery(item.build(db));
          const budget = statementBudget(item.key);
          const oversize = sqlSizeViolation(rendered.sql, budget.sqlBytes);
          if (oversize) {
            problems.add(`${item.key}: ${oversize}`);
            continue;
          }
          const memory = await checkPlanningMemory(observer, rendered.sql, budget, memoryBySql);
          if (memory) problems.add(`${item.key}: ${memory}`);
          const root = await explain(observer, rendered.sql, { withinTransaction: true });
          for (const issue of duePlanViolations(root, guardRulesFor(relations, item)))
            problems.add(`${item.key}: ${issue}`);
        } catch (error) {
          problems.add(`${item.key}: ${String(error)}`);
        }
      }
    } finally {
      await observer.query("ROLLBACK");
      await reclaimStructuralBacklog(observer);
    }
    expect([...problems]).toEqual([]);
  }, 120_000);

  it("bounds SQL size and generic planning memory for runtime slot wake", async () => {
    if (!observer) throw new Error("missing plan observer");
    // This wake runs in the runtime pass, not in the socket-free job registry.
    // Exercise the production weighted demand builder, without waking anything.
    const statement = dialectOf(db).sqlToQuery(
      runtimeSlotWakeCandidatesSql({ runtimeId: PLAN_RUNTIME, now: AT, limit: 8, free: 8 }),
    ).sql;
    const budget = statementBudget(RUNTIME_SLOT_WAKE_PLAN_KEY);
    expect(sqlSizeViolation(statement, budget.sqlBytes)).toBeUndefined();
    expect(
      planningMemoryViolation(await planningMemoryKiB(observer, statement), budget.planningKiB),
    ).toBeUndefined();
  });

  it("indexes foreign-key checks through each owner and expiry cascade", async () => {
    if (!observer) throw new Error("missing plan observer");
    const roots = new Set(["public.tasks"]);
    for (const { key } of cases) {
      const [lane, table] = key.split(":");
      if (lane !== "taskless-expiry") continue;
      if (!table || !relations.has(`public.${table}`))
        throw new Error(`bad expiry table key: ${key}`);
      roots.add(`public.${table}`);
    }
    expect(await missingFkIndexes(observer, [...roots])).toEqual([]);
  });

  it("checks reached reads and writes in a recorded batch per registered job", async () => {
    if (!observer || !pool) throw new Error("missing recorded-batch clients");
    const fixture = await scaffoldTask(db, { withWorker: false });
    const recorder = instrumentPostgresPool(pool, { captureParameters: catchableSql });
    const problems = new Set<string>();
    const captured = [];
    const bySql = new Map<string, PlanSource>();
    const memoryBySql = new Map<string, number>();
    for (const item of cases) bySql.set(dialectOf(db).sqlToQuery(item.build(db)).sql, item);
    try {
      for (const job of jobs) {
        if (PENDING_PLAN_CASES.has(job)) continue;
        recorder.start();
        try {
          const result = await runDueWorkJobBatch(db, job, { limit: BATCH });
          for (const error of result.errors)
            problems.add(`${job}: handler failed: ${String(error)}`);
        } catch (error) {
          problems.add(`${job}: batch failed: ${String(error)}`);
        } finally {
          recorder.stop();
        }
        const seen = new Set<string>();
        for (const entry of recorder.queries) {
          if (!catchableSql(entry.sql)) continue;
          // A captured statement can have different custom plans for different parameters.
          const fingerprint = JSON.stringify([entry.sql, entry.parameters]);
          if (seen.has(fingerprint)) continue;
          seen.add(fingerprint);
          captured.push({ ...entry, key: `${job} #${seen.size}` });
        }
      }
    } finally {
      recorder.restore();
    }
    expect(captured.length).toBeGreaterThan(0);

    // The recorder does not run handlers against the synthetic backlog. Seed it
    // only on the plan observer, to measure the real reached SQL against mixed data.
    await observer.query("BEGIN");
    try {
      await seedStructuralBacklog(observer, fixture);
      await seedPublicationBacklog(observer, fixture);
      await seedRetentionHistory(observer);
      let witnessedCanvasEdges = false;
      for (const entry of captured) {
        try {
          const item = bySql.get(entry.sql);
          const budget = statementBudget(item?.key ?? entry.key);
          const oversize = sqlSizeViolation(entry.sql, budget.sqlBytes);
          if (oversize) {
            problems.add(`${entry.key}: ${oversize}`);
            continue;
          }
          const memory = await checkPlanningMemory(observer, entry.sql, budget, memoryBySql);
          if (memory) problems.add(`${entry.key}: ${memory}`);
          const root = await explain(observer, entry.sql, {
            values: entry.parameters ?? [],
            withinTransaction: true,
          });
          if (
            !witnessedCanvasEdges &&
            entry.key.startsWith("task-data-retention ") &&
            entry.sql.includes('from "slack_canvas_publication_documents" where') &&
            entry.parameters?.length === 3
          ) {
            const canvas = await explain(observer, entry.sql, {
              values: Array.from({ length: 3 }, () => "guard-struct-task-20"),
              withinTransaction: true,
              defaultPlanner: true,
              analyzed: true,
            });
            expect(canvas["Actual Rows"]).toBe(25);
            expect(
              nodes(canvas)
                .find((node) => node["Node Type"] === "BitmapOr")
                ?.Plans?.map((node) => node["Index Name"]),
            ).toEqual(
              expect.arrayContaining([
                "slack_canvas_publication_documents_host_idx",
                "slack_canvas_publication_documents_owner_task_idx",
                "slack_canvas_publication_documents_destination_task_idx",
              ]),
            );
            witnessedCanvasEdges = true;
          }
          for (const issue of duePlanViolations(
            root,
            guardRulesFor(relations, item, entry.parameters),
          ))
            problems.add(`${entry.key}: ${issue}`);
        } catch (error) {
          problems.add(`${entry.key}: ${String(error)}`);
        }
      }
      expect(witnessedCanvasEdges, "real retention Canvas OR plan").toBe(true);
    } finally {
      await observer.query("ROLLBACK");
      await reclaimStructuralBacklog(observer);
      await observer.query(
        "VACUUM (ANALYZE) task_effects, git_push_requests, slack_canvas_publication_documents",
      );
    }
    expect([...problems]).toEqual([]);
  }, 120_000);

  it("shares one indexed inbox lookup between lane and suppression for each due row", async () => {
    if (!observer) throw new Error("missing plan observer");
    const claim = cases.find(({ key }) => key === "integration-inbox-delivery:claim");
    if (!claim) throw new Error("missing inbox claim plan");
    const { accountId } = await scaffoldTask(db, { withWorker: false });
    for (const size of [100, 10_000]) {
      await observer.query("BEGIN");
      try {
        await seedInboxBacklog(observer, accountId, "due-scalar", size - BATCH);
        await observer.query(
          "UPDATE integration_inbox_deliveries SET due_at='2020-01-01' WHERE account_id=$1",
          [accountId],
        );
        await observer.query(
          "ANALYZE integration_inbox; ANALYZE integration_inbox_deliveries; ANALYZE external_failure_causes; ANALYZE external_failure_blocked_work",
        );
        const plan = await analyzeCase(claim, true);
        expect(plan["Actual Rows"]).toBe(4);
        const inbox = nodes(plan).filter((node) => node["Relation Name"] === "integration_inbox");
        expect(inbox).toHaveLength(1);
        expectBoundedScans(plan, ["integration_inbox"], size);
      } finally {
        await observer.query("ROLLBACK");
        await reclaimStructuralBacklog(observer);
      }
    }
  }, 120_000);

  it("probes both suppression ledgers by key with the default inbox-claim planner", async () => {
    if (!observer) throw new Error("missing plan observer");
    const claim = cases.find(({ key }) => key === "integration-inbox-delivery:claim");
    if (!claim) throw new Error("missing inbox claim plan");
    const fixture = await scaffoldTask(db, { withWorker: false });
    const ledgerTables = new Set(["external_failure_causes", "external_failure_blocked_work"]);
    const ledgerScans = (root: PlanRoot) =>
      nodes(root).filter((node) => ledgerTables.has(node["Relation Name"] ?? ""));
    await observer.query("BEGIN");
    try {
      // The two provider cause probes execute; an unrelated tenant/scope or an
      // unrelated delivery in the same work kind does not suppress runnable work.
      await seedInboxBacklog(observer, fixture.accountId, "guard-ledger", 0);
      await observer.query(
        `UPDATE integration_inbox_deliveries SET due_at = '2020-01-01' WHERE account_id = $1`,
        [fixture.accountId],
      );
      await observer.query(
        `UPDATE integration_inbox SET provider = 'slack', connection_key = 'guard-slack'
          WHERE account_id = $1 AND occurrence_id = 'occ-1'`,
        [fixture.accountId],
      );
      await observer.query(
        `UPDATE integration_inbox SET provider = 'github', connection_key = 'pat:guard-project',
          payload = '{"kind":"pr"}',
          access_target = jsonb_build_object('frozen', jsonb_build_object(
            'accountId', $1::text, 'provider', 'github', 'secretId', 'guard-token',
            'repository', '{"host":"github.com","id":"guard-repo"}'::jsonb,
            'config', '{"via":"pat","projectId":"guard-project"}'::jsonb))
          WHERE account_id = $1 AND occurrence_id = 'occ-2'`,
        [fixture.accountId],
      );
      await observer.query(
        `INSERT INTO external_failure_causes
           (id, account_id, system, scope_key, credential_key, work_kind, blocked_at)
         SELECT 'guard-unrelated-' || n, $1, 'slack', 'integration:' || n, 'slack:' || n,
           'slack_inbound_enrichment:conversations.replies', '2020-01-01'
         FROM generate_series(1, 2000) n
         UNION ALL VALUES
           ('guard-slack', $1, 'slack', 'integration:guard-slack', 'slack:guard-slack',
            'slack_inbound_enrichment:conversations.replies', '2020-01-01'::timestamptz),
           ('guard-forge', $1, 'github', 'repo:github:github.com:guard-repo', 'pat:guard-token',
            'forge_inbound_pr_read:getPullRequestTarget', '2020-01-01'::timestamptz)`,
        [fixture.accountId],
      );
      await observer.query(`INSERT INTO external_failure_blocked_work
          (cause_id, work_kind, work_id, blocked_at)
        SELECT 'guard-unrelated-' || n, 'integration_inbox_deliveries',
          md5('unrelated-delivery-' || n)::uuid::text, '2020-01-01'
        FROM generate_series(1, 2000) n
        UNION ALL VALUES ('guard-slack', 'integration_inbox_deliveries',
          md5('guard-ledger-delivery-3')::uuid::text, '2020-01-01'::timestamptz)`);
      await observer.query(`ANALYZE integration_inbox; ANALYZE integration_inbox_deliveries;
        ANALYZE external_failure_causes; ANALYZE external_failure_blocked_work`);
      const root = await analyzeCase(claim, true);
      // Two runnable records and two due settlements; the retained link belongs to the sweep.
      expect(root["Actual Rows"]).toBe(4);
      for (const name of ["CTE candidates", "CTE external_slow"]) {
        expect(nodes(root).find((node) => node["Subplan Name"] === name)?.["Actual Rows"]).toBe(2);
      }
      const ledger = ledgerScans(root);
      expect(ledger.every((node) => node["Node Type"] !== "Seq Scan")).toBe(true);
      for (const [name, minimumProbes] of [
        ["external_failure_blocked_work_owner_idx", 1],
        ["external_failure_causes_key_uidx", 2],
      ] as const) {
        const probes = ledger.filter(
          (node) => node["Index Name"] === name && node["Actual Loops"] > 0,
        );
        expect(probes.length, name).toBeGreaterThanOrEqual(minimumProbes);
        for (const probe of probes) {
          expect(probe["Actual Rows"] + (probe["Rows Removed by Filter"] ?? 0)).toBeLessThanOrEqual(
            1,
          );
        }
      }
      const broad = await explain(
        observer,
        `SELECT id FROM integration_inbox_deliveries
        WHERE id::text NOT IN (SELECT work_id FROM external_failure_blocked_work)
          AND id::text NOT IN (SELECT credential_key FROM external_failure_causes)`,
        {
          analyzed: true,
          defaultPlanner: true,
          withinTransaction: true,
        },
      );
      expect(
        new Set(
          ledgerScans(broad)
            .filter((node) => node["Node Type"] === "Seq Scan")
            .map((node) => node["Relation Name"]),
        ),
      ).toEqual(ledgerTables);
    } finally {
      await observer.query("ROLLBACK");
      await reclaimStructuralBacklog(observer);
    }
  }, 120_000);

  it("rejects a status/id-only crawl as an inbox exhaustion page", async () => {
    if (!observer) throw new Error("missing plan observer");
    const sweep = cases.find(({ key }) => key === "integration-inbox-delivery:exhausted-page");
    if (!sweep) throw new Error("missing inbox exhaustion page plan");
    const broad = await explain(
      observer,
      `SELECT id FROM integration_inbox_deliveries
      WHERE status = 'pending' AND id > '00000000-0000-0000-0000-000000000000'::uuid
      ORDER BY id LIMIT 5`,
    );
    expect(duePlanViolations(broad, guardRulesFor(relations, sweep)).join("\n")).toMatch(
      /integration_inbox_deliveries.*lacks a work-driving column/,
    );
  });

  it("bounds decision claims and the exhaustion sweep over 20,000 retry-delayed deliveries", async () => {
    if (!observer) throw new Error("missing plan observer");
    const claim = cases.find(({ key }) => key === "integration-decision-group:claim");
    const sweep = cases.find(({ key }) => key === "integration-decision-group:exhausted");
    if (!claim) throw new Error("missing decision claim plan");
    if (!sweep && PENDING_PLAN_CASES.size === 0) throw new Error("missing decision exhaust plan");
    const fixture = await scaffoldTask(db, { withWorker: false });
    const clear = async (client: Client) => {
      await client.query("DELETE FROM integration_inbox WHERE account_id=$1", [fixture.accountId]);
      await client.query("DELETE FROM integration_receipts WHERE account_id=$1", [
        fixture.accountId,
      ]);
      // Drop dead pages from the previous physical layout, including the
      // stamped tuples rolled back by EXPLAIN. Inbox and receipt TTL witnesses
      // should not have to traverse the expired rows from this fixture either.
      await client.query("VACUUM (FULL, ANALYZE) integration_inbox_deliveries");
      await client.query("VACUUM (ANALYZE) integration_inbox, integration_receipts");
    };
    const measure = async (client: Client, backlog: number) => {
      await seedInboxBacklog(client, fixture.accountId, "guard-decision", backlog, undefined, true);
      // Warm the first claim's execution metadata, then rewrite away every
      // tuple and index-page change from the rolled-back warmup.
      await analyzeCase(claim);
      await client.query("VACUUM (FULL, ANALYZE) integration_inbox_deliveries");
      await client.query("REINDEX TABLE integration_inbox_deliveries");
      // EXPLAIN's node buffers also count catalog reads, so a catalog cache
      // reset (another database's DDL can overflow the cluster-wide
      // invalidation queue) inflates them. Growth compares this backend's
      // fetches of the queue table and its indexes, which no reset changes.
      await client.query("BEGIN");
      try {
        const before = await deliveryBlocksFetched(client);
        const root = await analyzeCase(claim, true);
        const fetched = (await deliveryBlocksFetched(client)) - before;
        expect(root["Actual Rows"]).toBe(4);
        const write = exclusiveWriteBlocks(root);
        expect(write, "the full claim must stamp locked tuples").toBeGreaterThan(0);
        expectWorkBound(root, ["integration_inbox_deliveries"], 4, write);
        return fetched;
      } finally {
        await client.query("ROLLBACK");
      }
    };
    await clear(observer);
    try {
      const small = await measure(observer, 2_000);
      await clear(observer);
      const large = await measure(observer, 20_000);
      expect(
        large,
        `claim blocks on the queue must not grow with backlog: 2,000 = ${small}; 20,000 = ${large}`,
      ).toBeLessThanOrEqual(small * 1.1);

      if (sweep) {
        await observer.query(
          `UPDATE integration_inbox_deliveries
          SET decision_retry_gave_up_at = timestamptz '2020-01-01'
          WHERE account_id=$1 AND decision_retry_not_before IS NULL`,
          [fixture.accountId],
        );
        await observer.query("ANALYZE integration_inbox_deliveries");
        const exhausted = await analyzeCase(sweep);
        expect(exhausted["Actual Rows"]).toBe(BATCH);
        expectWorkBound(exhausted, ["integration_inbox_deliveries"], 16);
      }
    } finally {
      await clear(observer);
    }
  }, 120_000);

  it.each(["wrong-runtime", "retry-delayed"] as const)(
    "bounds runtime effect discovery over 20,000 %s effects",
    async (backlog) => {
      if (!observer) throw new Error("missing plan observer");
      const probes = requiredFixtureCases(cases, [
        "runtime-pass:effect-due",
        "runtime-pass:effect-deadline",
        "runtime-pass:safety",
        "runtime-pass:maintenance",
      ]);
      if (!probes) return;

      await seedPlanRuntimes();
      const fixture = await scaffoldTask(db, { withWorker: false });
      const prefix = `guard-effects-${backlog}-`;
      await observer.query("BEGIN");
      try {
        await observer.query(
          `INSERT INTO task_effects
          (id, task_id, effect_kind, target, state, available_at, retry_not_before, origin_cycle, runtime_id,
            agent_id, execution_generation, spawn_incarnation_id)
          SELECT $1 || n, $2, 'runtime_stop', $1 || n, 'pending',
            CASE WHEN n > 20005 THEN timestamptz '2030-01-02' ELSE timestamptz '2020-01-01' END,
            CASE WHEN n <= 20000 AND $3 = $4 THEN timestamptz '2100-01-01' END,
            1, CASE WHEN n <= 20000 THEN $3 ELSE $4 END, $5, 0, $1 || n
          FROM generate_series(1,20010) n`,
          [
            prefix,
            fixture.taskId,
            backlog === "wrong-runtime" ? OTHER_RUNTIME : PLAN_RUNTIME,
            PLAN_RUNTIME,
            String(fixture.coordinator.id),
          ],
        );
        await observer.query("ANALYZE task_effects");
        for (const probe of probes) {
          const root = await analyzeCase(probe, true);
          expectWorkBound(root, ["task_effects"]);
          if (probe.key === "runtime-pass:effect-due")
            expect(
              nodes(root).some(
                (node) =>
                  node["Relation Name"] === "task_effects" &&
                  node["Actual Rows"] > 0 &&
                  node["Actual Loops"] > 0,
              ),
            ).toBe(true);
        }
      } finally {
        await observer.query("ROLLBACK");
        await observer.query("VACUUM (ANALYZE) task_effects");
      }
    },
    120_000,
  );

  it("arms a follow-up without reading the payloads of a task's other events", async () => {
    if (!observer || !pool) throw new Error("missing plan clients");
    const history = 2_000;
    const fixture = await scaffoldTask(db, { withWorker: false });
    const statements: Query[] = [];
    const recorder = withDispatchCollection(
      drizzle({
        client: pool,
        relations: appRelations,
        logger: { logQuery: (sql, params) => statements.push({ sql, params }) },
      }),
    );
    try {
      // Incompressible bodies are stored out of line, so reading one costs extra blocks.
      await observer.query(
        `INSERT INTO events (id, task_id, event_type, source, payload)
         SELECT lpad((30000000 + n)::text, 26, '0'), $1, 'AgentOutput', 'system',
           jsonb_build_object('type', 'AgentOutput', 'body',
             (SELECT string_agg(md5(n || ':' || part), '') FROM generate_series(1, 200) part))
         FROM generate_series(1, $2) n`,
        [fixture.taskId, history],
      );
      const followupId = ulid();
      await observer.query(
        `INSERT INTO events (id, task_id, event_type, source, payload)
         VALUES ($1, $2, 'UserChat', 'user', $3)`,
        [
          followupId,
          fixture.taskId,
          { type: "UserChat", followupIntent: { kind: "closed_success_followup", cycle: 1 } },
        ],
      );
      await observer.query("ANALYZE events");
      await armTaskDueWork(recorder, fixture.taskId, { now: AT });
      const armed = await observer.query<{ id: string }>(
        "SELECT id FROM events WHERE task_id = $1 AND followup_repair_at IS NOT NULL",
        [fixture.taskId],
      );
      expect(armed.rows).toEqual([{ id: followupId }]);

      const batch = statements.filter(({ sql }) => /due_work_(lock|update)_0/.test(sql));
      expect(batch).toHaveLength(2);
      const analyzed = { analyzed: true, defaultPlanner: true };
      for (const statement of batch) {
        const root = await explain(observer, statement.sql, {
          ...analyzed,
          values: statement.params,
        });
        expect(planBlocks(root)).toBeLessThan(history);
      }
      // The same rows cost at least one more block each once the payload is read.
      const control = await explain(
        observer,
        `SELECT id FROM events WHERE task_id = $1
           AND payload->'followupIntent'->>'kind' = 'closed_success_followup'`,
        { ...analyzed, values: [fixture.taskId] },
      );
      expect(control["Actual Rows"]).toBe(1);
      expect(planBlocks(control)).toBeGreaterThan(2 * history);
    } finally {
      await observer.query(
        "DELETE FROM events WHERE task_id = $1 AND event_type IN ('AgentOutput', 'UserChat')",
        [fixture.taskId],
      );
      await observer.query("VACUUM (ANALYZE) events");
    }
  });

  it("bounds service removal safety with unrelated and delayed backlogs", async () => {
    if (!observer) throw new Error("missing plan observer");
    const probes = requiredFixtureCases(cases, [
      "runtime-pass:service-safety",
      "runtime-pass:service-safety:no-sweep",
    ]);
    if (!probes) return;
    await seedPlanRuntimes();
    await observer.query("BEGIN");
    try {
      await observer.query("UPDATE runtimes SET worktree_sweep_due_at='2100-01-01' WHERE id=$1", [
        PLAN_RUNTIME,
      ]);
      await observer.query(
        `INSERT INTO agent_data_removals (runtime_id,agent_id,scope,retry_at)
         SELECT CASE WHEN n < 20001 THEN $1 ELSE $2 END, n, 'agent',
           CASE WHEN n < 20001 THEN timestamptz '2100-01-01' ELSE timestamptz '2020-01-01' END
         FROM generate_series(1,40000) n`,
        [PLAN_RUNTIME, OTHER_RUNTIME],
      );
      await observer.query("ANALYZE agent_data_removals");
      for (const probe of probes) {
        const idle = await analyzeCase(probe, true);
        expect(idle["Actual Rows"]).toBe(0);
        expectWorkBound(idle, ["agent_data_removals"]);
      }
      await observer.query(
        "INSERT INTO agent_data_removals (runtime_id,agent_id,scope,retry_at) VALUES ($1,40001,'agent','2020-01-01')",
        [PLAN_RUNTIME],
      );
      for (const probe of probes) {
        const active = await analyzeCase(probe, true);
        expect(active["Actual Rows"]).toBe(1);
        expectWorkBound(active, ["agent_data_removals"]);
        expect(
          nodes(active).some(
            (node) => node["Index Name"] === "agent_data_removals_runtime_retry_idx",
          ),
        ).toBe(true);
      }
    } finally {
      await observer.query("ROLLBACK");
      await observer.query("VACUUM (ANALYZE) agent_data_removals");
    }
  });

  it("bounds slot-release over 20,000 foreign idle agents and 20,000 foreign active tasks", async () => {
    if (!observer) throw new Error("missing plan observer");
    const [probe] = requiredFixtureCases(cases, ["runtime-pass:slot-release"]) ?? [];
    if (!probe) return;
    await seedPlanRuntimes();
    const fixture = await scaffoldTask(db, { withWorker: false });
    await observer.query("BEGIN");
    try {
      await observer.query(
        `
        WITH candidates AS (
          INSERT INTO agents (task_id,runtime_id,role_id,state,agent_config,worktree_path,branch_name,
            wire_name,instance_index,runtime_observed_state,runtime_observed_at)
          SELECT $1,CASE WHEN n <= 20000 THEN $2 ELSE $3 END,$4,'idle',
            '{"type":"claude","model":"opus"}','','','guard-idle-' || n,n,'idle',TIMESTAMPTZ '2029-12-31 22:00:00Z'
          FROM generate_series(1,20005) n RETURNING id,instance_index,wire_name
        )
        INSERT INTO todos (id,task_id,seq,content,kind,target_type,target_agent_id)
        SELECT wire_name,$1,instance_index,'fixture','todo','agent',id FROM candidates
      `,
        [fixture.taskId, OTHER_RUNTIME, PLAN_RUNTIME, fixture.workerRoleId],
      );
      await seedSlotCoordinatorTasks(observer, fixture, {
        local: 1,
        foreign: 20_000,
        localActive: 1,
        foreignActive: 20_000,
      });
      await observer.query("ANALYZE agents; ANALYZE todos; ANALYZE task_states");
      const plan = await analyzeCase(probe, true);
      expectWorkBound(plan, ["agents", "todos", "task_states"]);
      const touchedStates = nodes(plan)
        .filter((node) => node["Relation Name"] === "task_states")
        .reduce(
          (total, node) => total + Math.max(node["Actual Rows"], 1) * node["Actual Loops"],
          0,
        );
      expect(touchedStates).toBeLessThanOrEqual(BATCH);
      const { sql: statement, params } = dialectOf(db).sqlToQuery(probe.build(db));
      const { rows } = await observer.query<{
        stranded_todos: boolean;
        dormancy: boolean;
        dormancy_at: string | null;
      }>(statement, params);
      expect(rows[0]).toMatchObject({ stranded_todos: true, dormancy: false });
      expect(new Date(rows[0]?.dormancy_at ?? 0)).toEqual(new Date("2030-01-01T00:55:00.000Z"));

      // A fenced phase-first semi-join probes foreign owners even though it
      // returns only the one local task. It must exceed the same work bound.
      const broad = await explain(
        observer,
        `SELECT task_id FROM task_states s
         WHERE s.phase IN ('execute','assess') AND (s.phase = 'execute' OR s.assess_mode = 'deliverable')
           AND EXISTS (SELECT 1 FROM agents c
             WHERE c.task_id = s.task_id AND c.runtime_id = $1 AND c.wire_name = 'coordinator' OFFSET 0)`,
        { analyzed: true, values: [PLAN_RUNTIME], defaultPlanner: true, withinTransaction: true },
      );
      expect(broad["Actual Rows"]).toBe(1);
      expect(planBlocks(broad)).toBeGreaterThan(WORK_BLOCK_LIMIT);
      expect(
        nodes(broad).some(
          (node) => node["Relation Name"] === "agents" && node["Actual Loops"] > 20_000,
        ),
      ).toBe(true);
    } finally {
      await observer.query("ROLLBACK");
      // The following dense-runtime fixture measures a different physical
      // population, not the heap and index pages left by 40,000 foreign rows.
      await observer.query("VACUUM (FULL, ANALYZE) tasks, events, agents, todos, task_states");
    }
  }, 120_000);

  it("bounds slot-release on a dense runtime with a small active-phase cohort", async () => {
    if (!observer) throw new Error("missing plan observer");
    const [probe] = requiredFixtureCases(cases, ["runtime-pass:slot-release"]) ?? [];
    if (!probe) return;
    await seedPlanRuntimes();
    const fixture = await scaffoldTask(db, { withWorker: false });
    await observer.query("BEGIN");
    try {
      await seedSlotCoordinatorTasks(observer, fixture, {
        local: 200,
        foreign: 150,
        localActive: 1,
        foreignActive: 13,
        workersPerTask: 4,
      });
      await observer.query("ANALYZE agents; ANALYZE task_states");
      // This fixture has no todo backlog. The whole statement still shares
      // the 100-block budget, including any probes of empty relations.
      expectWorkBound(await analyzeCase(probe, true), ["agents", "task_states"]);
      const { sql: statement, params } = dialectOf(db).sqlToQuery(probe.build(db));
      const { rows } = await observer.query<{ dormancy: boolean; dormancy_at: string | null }>(
        statement,
        params,
      );
      expect(rows[0]?.dormancy).toBe(false);
      expect(new Date(rows[0]?.dormancy_at ?? 0)).toEqual(new Date("2030-01-01T00:55:00.000Z"));
    } finally {
      await observer.query("ROLLBACK");
      await observer.query("VACUUM (ANALYZE) tasks, events, agents, task_states");
    }
  }, 120_000);

  // Make a catalog scan visible even when just one due owner needs its credential.
  async function seedProjectCatalog(client: Client, accountId: string, credentialSecretId: string) {
    await client.query(
      `INSERT INTO projects (id,slug,account_id)
      SELECT $1||'-catalog-'||n,'catalog-'||n,$1 FROM generate_series(1,2000)n`,
      [accountId],
    );
    await client.query(
      `INSERT INTO project_git_remotes
        (id,account_id,project_id,name,repo_url,repo_url_key,git_provider,origin,forge_repo_id,
          default_branch,state,is_default)
      SELECT p.id,p.account_id,p.id,'origin','https://github.com/catalog/'||p.slug,
        'https://github.com/catalog/'||p.slug,'github','https://github.com',substring(p.slug from 9),
        'main','attached',true FROM projects p WHERE p.account_id=$1 AND p.slug LIKE 'catalog-%'`,
      [accountId],
    );
    await client.query(
      `INSERT INTO secrets (id,account_id,scope,scope_id,name,kid,ciphertext,bind_purpose,bind_target,bind_label)
      SELECT 'catalog-pat:'||$2||':'||n,s.account_id,s.scope,$2||'-catalog-'||n,s.name,s.kid,
        s.ciphertext,s.bind_purpose,s.bind_target,s.bind_label
      FROM secrets s, generate_series(1,2000)n WHERE s.id=$1`,
      [credentialSecretId, accountId],
    );
    await client.query("ANALYZE projects; ANALYZE project_git_remotes; ANALYZE secrets");
  }

  function expectLookupByExactKey(roots: PlanRoot[], relation: string, key: RegExp) {
    const executed = roots.flatMap((root) =>
      nodes(root).filter((n) => n["Relation Name"] === relation && n["Actual Loops"] > 0),
    );
    expect(executed.length, relation).toBeGreaterThan(0);
    for (const node of executed) {
      expect(node["Index Cond"], relation).toMatch(key);
      expect(node["Actual Loops"] * node["Actual Rows"]).toBeLessThanOrEqual(BATCH);
    }
  }

  it.each(["ordinary", "retiring", "deletion"] as const)(
    "bounds %s cleanup repository demand over delayed, duplicate and completed history",
    async (owner) => {
      if (!observer || !pool) throw new Error("Missing plan observer or driver pool");
      const client = observer;
      const id = `cleanup-poll-${owner}`;
      await seedSchedulerRuntime(db, id, AT);
      const f = await scaffoldVerifiedGitTask(db, {
        accountId: id + "-owner-account",
        userId: id + "-owner",
        withWorker: false,
      });
      const [remote] = await db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.projectId, f.projectId));
      if (!remote) throw new Error("Missing exact cleanup attachment");
      const { target, credentialWitness } = await prepareRemoteHookAdmin(db, {
        accountId: f.accountId,
        projectId: f.projectId,
        remoteId: remote.id,
      });
      await db
        .update(runtimes)
        .set({
          status: "idle",
          capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY],
        })
        .where(eq(runtimes.id, id));
      const { runtimeId: sibling } = await createTestRuntime(db, {
        accountId: f.accountId,
        id: id + "-sibling",
      });
      await db
        .update(runtimes)
        .set({
          status: "idle",
          assigneeUserId: f.userId,
          capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY],
        })
        .where(eq(runtimes.id, sibling));
      if (owner === "retiring")
        await db.transaction((tx) => retireProjectRemote(tx, remote, "retiring"));
      const requestId = owner === "deletion" ? f.projectId : null;
      if (requestId) {
        await client.query("UPDATE projects SET canvas_deletion_started_at=$2 WHERE id=$1", [
          f.projectId,
          AT,
        ]);
        await client.query(
          "INSERT INTO hard_deletion_requests (id,kind,account_id,project_id) VALUES ($1,'project',$2,$3)",
          [requestId, f.accountId, f.projectId],
        );
      }
      const recorder = instrumentPostgresPool(pool, { captureParameters: () => true });
      const measure = async (
        runtimeId: string,
        quiet: boolean,
        expected: boolean,
        dbClock = false,
      ) => {
        recorder.start();
        try {
          const outcome = quiet
            ? await isRuntimeQuiet(db, runtimeId, AT)
            : await hasRuntimeDueWork(db, runtimeId, dbClock ? undefined : AT);
          expect(outcome).toBe(expected);
        } finally {
          recorder.stop();
        }
        expect(recorder.checkouts).toHaveLength(1);
        return recorder.queries.map((q) => ({ sql: q.sql, params: q.parameters ?? [] }));
      };
      const attachmentReads = (queries: Pick<Query, "sql" | "params">[]) =>
        queries.filter(
          (q) =>
            /from "project_git_remotes" inner join "projects"/i.test(q.sql) &&
            q.params.includes(target.remoteId),
        );
      const credentialReads = (queries: Pick<Query, "sql" | "params">[]) =>
        queries.filter((q) => /with targets as/i.test(q.sql));
      const analyzeRead = (query: Pick<Query, "sql" | "params">) =>
        explain(client, query.sql, { analyzed: true, defaultPlanner: true, values: query.params });
      try {
        await seedProjectCatalog(client, f.accountId, credentialWitness.slot.secretId);
        // Keep heap layout independent of the preceding owner's backlog. After a DELETE,
        // VACUUM FULL can keep dead rows for an older write transaction elsewhere on the server.
        await client.query("TRUNCATE project_hook_cleanups");
        await client.query(
          `INSERT INTO project_hook_cleanups
            (id,account_id,project_id,remote_project_id,remote_id,provider,repo_url,forge_repo_id,
              callback_url,credential_witness,hook_id,deletion_request_id,completed_at,outcome,due_at,retry_not_before)
          SELECT $4||':'||n,$1,$2,$2,$3,$5,$6,$7,$8,$9::jsonb,n::text,$10::text,
            CASE WHEN n <= 10000 THEN TIMESTAMPTZ '2020-01-02' END,
            CASE WHEN n <= 10000 THEN 'deleted' END,
            CASE WHEN n > 10000 THEN TIMESTAMPTZ '2020-01-01' END,
            CASE WHEN n > 10000 THEN TIMESTAMPTZ '2100-01-01' END
          FROM generate_series(1,30005)n`,
          [
            f.accountId,
            f.projectId,
            target.remoteId,
            id,
            target.provider,
            target.repoUrl,
            target.forgeRepoId,
            `https://unc.test/api/webhooks/${f.projectId}/${target.remoteId}`,
            JSON.stringify(credentialWitness),
            requestId,
          ],
        );
        await client.query("VACUUM (FULL, ANALYZE) project_hook_cleanups");

        const assertDelayed = async (quiet: boolean, dbClock = false, foreign = 0) => {
          const reads = await measure(id, quiet, quiet, dbClock);
          expect(attachmentReads(reads)).toEqual([]);
          expect(credentialReads(reads)).toEqual([]);
          const cleanupReads = reads.filter((q) => /project_hook_cleanups/i.test(q.sql));
          if (process.env.UNC_POLL_PROFILE) {
            // The whole reached poll as [bytes, blocks, cleanup read], logged before the
            // assertions so a poll over budget is still captured in full.
            const poll = [];
            for (const query of reads.filter((q) => /^\s*(?:select|with)\b/i.test(q.sql)))
              poll.push([
                Buffer.byteLength(query.sql),
                planBlocks(await analyzeRead(query)),
                cleanupReads.includes(query),
              ]);
            console.info(
              "DELAYED_CLEANUP",
              owner,
              dbClock ? "hosted" : quiet ? "quiet" : "bound",
              foreign,
              JSON.stringify(poll),
            );
          }
          let blocks = 0;
          for (const query of cleanupReads) {
            const root = await analyzeRead(query);
            expectWorkBound(root, ["project_hook_cleanups"]);
            if (foreign === BATCH) {
              expectLookupByExactKey([root], "project_git_remotes", /project_id = ANY/);
            }
            blocks += planBlocks(root);
          }
          expect(cleanupReads.length).toBeGreaterThan(0);
          expect(blocks).toBeLessThanOrEqual(WORK_BLOCK_LIMIT);
        };
        await assertDelayed(false);
        await assertDelayed(true);

        if (owner === "ordinary") {
          // Grow only the ready queue; keep both attachment catalogs fixed.
          await seedForeignAttachments(client, 1, 256);
          try {
            let previous = 0;
            for (const count of [BATCH, 9, 63, 64, 65, 128, 256]) {
              await addForeignHooks(client, previous, count);
              previous = count;
              await assertDelayed(false, false, count);
              await assertDelayed(true, false, count);
              await assertDelayed(false, true, count);
            }
          } finally {
            await client.query("DELETE FROM projects WHERE account_id='foreign-1'");
            await client.query("DELETE FROM accounts WHERE id='foreign-1'");
          }
          for (const key of ["remote-hook-cleanup:candidate", "remote-hook-cleanup:claim"]) {
            const scheduled = cases.find((item) => item.key === key);
            if (!scheduled) throw new Error(`Missing registered cleanup query: ${key}`);
            const root = await analyzeCase(scheduled);
            expect(root["Actual Rows"], key).toBe(0);
            expectWorkBound(root, ["project_hook_cleanups"]);
            for (const [index, column] of [
              ["project_hook_cleanups_due_idx", /greatest/i],
              ["project_hook_cleanups_claim_idx", /claim_until/],
            ] as const) {
              const scan = nodes(root).find((node) => node["Index Name"] === index);
              expect(scan?.["Index Cond"], key).toMatch(column);
            }
          }
        }

        // All five due hooks share the same exact owner. Their old registrar cannot authorize a wake.
        await client.query(
          `UPDATE project_hook_cleanups SET retry_not_before=NULL,
             credential_witness=jsonb_set(credential_witness,'{integrationId}','"removed-registrar"')
           WHERE remote_id=$1 AND hook_id::int > 30000`,
          [target.remoteId],
        );
        for (const quiet of [false, true]) {
          const reads = await measure(id, quiet, quiet);
          expect(attachmentReads(reads)).toHaveLength(1);
          expect(credentialReads(reads).length).toBeGreaterThan(0);
          expect(credentialReads(reads).length).toBeLessThanOrEqual(BATCH);
        }

        // A single eligible hook wakes the elected runtime, not a capable alternative.
        await client.query(
          `UPDATE project_hook_cleanups
             SET credential_witness=CASE WHEN hook_id='30001' THEN $2::jsonb ELSE credential_witness END,
                 retry_not_before=CASE WHEN hook_id<>'30001' THEN TIMESTAMPTZ '2100-01-01' END
            WHERE remote_id=$1 AND hook_id::int > 30000`,
          [target.remoteId, JSON.stringify(credentialWitness)],
        );
        const eligible = await measure(id, false, true);
        await measure(id, true, false);
        await measure(sibling, false, false);
        await measure(sibling, true, true);
        const roots = [];
        let exactBlocks = 0;
        const exactPlanReads = [];
        for (const query of eligible.filter((q) =>
          /project_hook_cleanups|with targets as|from "project_git_remotes"/i.test(q.sql),
        )) {
          const root = await analyzeRead(query);
          if (/project_hook_cleanups/i.test(query.sql))
            expectWorkBound(root, ["project_hook_cleanups"]);
          if (!/\bAS "hookCandidate"/.test(query.sql)) {
            exactBlocks += planBlocks(root);
            exactPlanReads.push(
              `${planBlocks(root)} blocks: ${query.sql.trimStart().slice(0, 100)}`,
            );
          }
          roots.push(root);
        }
        expect(exactBlocks, exactPlanReads.join("\n")).toBeLessThanOrEqual(WORK_BLOCK_LIMIT);
        expectLookupByExactKey(roots, "projects", /\bid =/);
        expectLookupByExactKey(roots, "secrets", /\bscope_id =|\bid =/);

        // A completed row still retains its live send, including for a non-elected sibling.
        await client.query(
          `UPDATE project_hook_cleanups SET retry_not_before='2100-01-01',
            completed_at=CASE WHEN hook_id='30001' THEN $2::timestamptz END,
            outcome=CASE WHEN hook_id='30001' THEN 'deleted' END,
            provider_dispatch_started_at=CASE WHEN hook_id='30001' THEN $2::timestamptz END,
            provider_dispatch_lease_until=CASE WHEN hook_id='30001' THEN TIMESTAMPTZ '2100-01-01' END
            WHERE remote_id=$1 AND completed_at IS NULL`,
          [target.remoteId, AT],
        );
        await measure(sibling, false, false);
        await measure(sibling, true, false);
        await db.update(runtimes).set({ capabilities: [] }).where(eq(runtimes.id, sibling));
        await measure(sibling, true, true);
      } finally {
        recorder.restore();
        await client.query("DELETE FROM project_hook_cleanups WHERE remote_id=$1", [
          target.remoteId,
        ]);
        if (requestId)
          await client.query("DELETE FROM hard_deletion_requests WHERE id=$1", [requestId]);
        await client.query("DELETE FROM projects WHERE account_id=$1 AND slug LIKE 'catalog-%'", [
          f.accountId,
        ]);
        await client.query("DELETE FROM secrets WHERE account_id=$1 AND id LIKE 'catalog-pat:%'", [
          f.accountId,
        ]);
      }
    },
    120_000,
  );

  it("bounds direct signed-receipt discovery over 20,000 delayed retries and leases", async () => {
    if (!observer) throw new Error("Missing plan observer");
    const probe = cases.find((item) => item.key === "forge-pinned-direct:discover");
    if (!probe) throw new Error("Missing registered direct signed-receipt discovery");
    const f = await scaffoldVerifiedGitTask(db, { withWorker: false });
    const [remote] = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.projectId, f.projectId));
    if (!remote) throw new Error("Missing signed receipt attachment");
    await observer.query("BEGIN");
    try {
      await observer.query(
        `INSERT INTO webhook_deliveries
          (id,scope,project_id,remote_id,delivery_id,body_sha256,event,status,claim_token,lease_until,next_attempt_at)
         SELECT 'plan-direct-'||n,'remote',$1,$2,'plan-direct-'||n,repeat('a',64),'push',
           CASE WHEN n <= 10000 THEN 'failed' ELSE 'claimed' END,
           CASE WHEN n > 10000 THEN 'original' END,
           CASE WHEN n > 10000 THEN TIMESTAMPTZ '2100-01-01' END,
           CASE WHEN n <= 10000 THEN TIMESTAMPTZ '2100-01-01' END
         FROM generate_series(1,20000)n`,
        [f.projectId, remote.id],
      );
      await observer.query("ANALYZE webhook_deliveries");
      const root = await analyzeCase(probe, true);
      expect(root["Actual Rows"]).toBe(0);
      expectWorkBound(root, ["webhook_deliveries"]);
      for (const [index, column] of [
        ["webhook_deliveries_failed_due_idx", /next_attempt_at/],
        ["webhook_deliveries_claimed_lease_idx", /lease_until/],
      ] as const) {
        expect(nodes(root).find((node) => node["Index Name"] === index)?.["Index Cond"]).toMatch(
          column,
        );
      }

      // An active recovery deadline hides a due receipt, while an expired
      // one does not change the native order or cursor.
      await observer.query(`UPDATE webhook_deliveries SET
        next_attempt_at=CASE id WHEN 'plan-direct-1' THEN TIMESTAMPTZ '2020-01-01'
          WHEN 'plan-direct-2' THEN TIMESTAMPTZ '2020-01-02'
          WHEN 'plan-direct-4' THEN TIMESTAMPTZ '2020-01-02'
          WHEN 'plan-direct-10002' THEN TIMESTAMPTZ '2100-01-01' END,
        lease_until=CASE id WHEN 'plan-direct-10001' THEN TIMESTAMPTZ '2020-01-03'
          WHEN 'plan-direct-10002' THEN TIMESTAMPTZ '2020-01-01'
          WHEN 'plan-direct-4' THEN TIMESTAMPTZ '2100-01-01' END,
        recovery_claim_token=CASE WHEN id IN ('plan-direct-2','plan-direct-10001') THEN 'recovery' END,
        recovery_claim_until=CASE id WHEN 'plan-direct-2' THEN TIMESTAMPTZ '2100-01-01'
          WHEN 'plan-direct-10001' THEN TIMESTAMPTZ '2020-01-02' END
        WHERE id IN ('plan-direct-1','plan-direct-2','plan-direct-3','plan-direct-4',
          'plan-direct-10001','plan-direct-10002')`);
      const statement = dialectOf(db).sqlToQuery(probe.build(db));
      const { rows } = await observer.query<{ source: string; id: string; stamp: string }>(
        statement.sql,
        statement.params,
      );
      const ordered = ["plan-direct-3", "plan-direct-1", "plan-direct-10001"];
      const page = rows.filter((row) => row.source === "page");
      expect(page.map((row) => row.id)).toEqual(ordered);
      expect(rows.filter((row) => row.source === "recent").map((row) => row.id)).toEqual(ordered);
      const [nullable, after, end] = page;
      if (!nullable || !after || !end) throw new Error("Missing native-clock cursor bounds");
      expect(nullable.stamp).toBe("-infinity");
      const next = dialectOf(db).sqlToQuery(
        discover("direct", { after, end }, nullable.id, end.id),
      );
      const follow = await observer.query<{ source: string; id: string; stamp: string }>(
        next.sql,
        next.params,
      );
      expect(follow.rows.filter((row) => row.source === "page")).toEqual([end]);
      expect(follow.rows.filter((row) => row.source === "hint")).toEqual([
        { ...nullable, source: "hint" },
      ]);
      expect(follow.rows.filter((row) => row.source === "retry")).toEqual([
        { ...end, source: "retry" },
      ]);
    } finally {
      await observer.query("ROLLBACK");
      await observer.query("VACUUM (ANALYZE) webhook_deliveries");
    }
  }, 120_000);

  it("limits both native clock windows over 20,000 due direct signed receipts", async () => {
    if (!observer) throw new Error("Missing plan observer");
    const probe = cases.find((item) => item.key === "forge-pinned-direct:discover");
    if (!probe) throw new Error("Missing registered direct signed-receipt discovery");
    const f = await scaffoldVerifiedGitTask(db, { withWorker: false });
    const [remote] = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.projectId, f.projectId));
    if (!remote) throw new Error("Missing signed receipt attachment");
    const size = 20_000;
    const id = (n: number) => `due-direct-${String(n).padStart(5, "0")}`;
    const ids = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => id(from + i));
    await observer.query("BEGIN");
    try {
      await observer.query(
        `INSERT INTO webhook_deliveries
          (id,scope,project_id,remote_id,delivery_id,body_sha256,event,status,next_attempt_at)
         SELECT id,'remote',$1,$2,id,repeat('a',64),'push','failed',
           statement_timestamp()-interval '10 minutes' + ((n-1)/5)*interval '73 milliseconds'
         FROM generate_series(1,$3)n
         CROSS JOIN LATERAL (SELECT 'due-direct-'||lpad(n::text,5,'0') AS id) receipt`,
        [f.projectId, remote.id, size],
      );
      await observer.query("ANALYZE webhook_deliveries");
      const statement = dialectOf(db).sqlToQuery(probe.build(db));
      const root = await analyzeCase(probe, true);
      const scans = nodes(root).filter((node) => node["Relation Name"] === "webhook_deliveries");
      expect(scans.some((node) => node["Index Name"] === "webhook_deliveries_failed_due_idx")).toBe(
        true,
      );
      const totalVisits = scans.reduce(
        (total, node) =>
          total +
          (node["Actual Rows"] +
            (node["Rows Removed by Filter"] ?? 0) +
            (node["Rows Removed by Index Recheck"] ?? 0)) *
            node["Actual Loops"],
        0,
      );
      // Each window can read the entire five-way boundary tie and one row
      // to end it; count the entire statement, including rejected rows.
      expect(totalVisits).toBeLessThanOrEqual(2 * (32 + 5));
      expectWorkBound(root, ["webhook_deliveries"]);
      const { rows } = await observer.query<{ source: string; id: string; stamp: string }>(
        statement.sql,
        statement.params,
      );
      const page = rows.filter((row) => row.source === "page");
      const recent = rows.filter((row) => row.source === "recent");
      expect(page.map((row) => row.id)).toEqual(ids(1, 32));
      expect(recent.map((row) => row.id)).toEqual(ids(size - 31, size));
      const after = page.at(-1),
        end = recent.at(-1);
      if (!after || !end) throw new Error("Missing production cursor samples");
      const next = dialectOf(db).sqlToQuery(discover("direct", { after, end }, id(1), id(size)));
      const follow = await observer.query<{ source: string; id: string }>(next.sql, next.params);
      expect(follow.rows.filter((row) => row.source === "page").map((row) => row.id)).toEqual(
        ids(33, 64),
      );
      expect(follow.rows.filter((row) => row.source === "front").map((row) => row.id)).toEqual(
        ids(1, 32),
      );
      expect(follow.rows.filter((row) => row.source === "hint").map((row) => row.id)).toEqual([
        id(1),
      ]);
      expect(follow.rows.filter((row) => row.source === "retry").map((row) => row.id)).toEqual([
        id(size),
      ]);

      await observer.query(
        `UPDATE webhook_deliveries SET recovery_claim_token='live',
          recovery_claim_until=statement_timestamp()+interval '10 minutes'
        WHERE (id>=$1 AND id<=$2) OR (id>=$3 AND id<=$4)`,
        [id(1), id(35), id(size - 34), id(size)],
      );
      const eligible = await observer.query<{ source: string; id: string }>(
        statement.sql,
        statement.params,
      );
      expect(eligible.rows.filter((row) => row.source === "page").map((row) => row.id)).toEqual(
        ids(36, 67),
      );
      expect(eligible.rows.filter((row) => row.source === "recent").map((row) => row.id)).toEqual(
        ids(size - 66, size - 35),
      );
    } finally {
      await observer.query("ROLLBACK");
      await observer.query("VACUUM (ANALYZE) webhook_deliveries");
    }
  }, 120_000);

  it("never rechecks exact hook cleanup owners for retained unbound work", async () => {
    if (!observer) throw new Error("Missing plan observer");
    const f = await scaffoldTask(db, { withWorker: false });
    await observer.query("BEGIN");
    try {
      await observer.query(
        `INSERT INTO project_hook_cleanups
          (id,account_id,project_id,provider,repo_url,hook_id,due_at,claim_until,claim_token)
         SELECT 'unbound-cleanup-'||n,$1,$2,'github','https://github.com/history/repo',n::text,
           CASE WHEN n<=5000 THEN TIMESTAMPTZ '2020-01-01' END,
           CASE WHEN n>5000 THEN TIMESTAMPTZ '2020-01-01' END,
           CASE WHEN n>5000 THEN 'retained' END
          FROM generate_series(1,10000)n`,
        [f.accountId, f.projectId],
      );
      await observer.query("ANALYZE project_hook_cleanups");
      for (const key of ["remote-hook-cleanup:candidate", "remote-hook-cleanup:claim"]) {
        const query = cases.find((item) => item.key === key);
        if (!query) throw new Error(`Missing registered cleanup query: ${key}`);
        const root = await analyzeCase(query, true);
        expect(root["Actual Rows"], key).toBe(0);
        const rechecks = nodes(root).filter(
          (node) =>
            node["Node Type"] === "Tid Scan" || node["Relation Name"] === "project_git_remotes",
        );
        expect(rechecks.length).toBeGreaterThan(0);
        expect(rechecks.every((node) => node["Actual Loops"] === 0)).toBe(true);
      }
      const retained = await observer.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM project_hook_cleanups WHERE project_id=$1 AND remote_id IS NULL",
        [f.projectId],
      );
      expect(retained.rows[0]?.count).toBe(10_000);
    } finally {
      await observer.query("ROLLBACK");
      await observer.query("VACUUM (ANALYZE) project_hook_cleanups");
    }
  }, 120_000);

  it("drives scheduled hook reconciliation from empty and delayed owner queues", async () => {
    if (!observer) throw new Error("Missing plan observer");
    const f = await scaffoldVerifiedGitTask(db, { withWorker: false });
    const [remote] = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.projectId, f.projectId));
    if (!remote) throw new Error("Missing reconciliation attachment");
    const { credentialWitness } = await prepareRemoteHookAdmin(db, {
      accountId: f.accountId,
      projectId: f.projectId,
      remoteId: remote.id,
    });
    await observer.query("BEGIN");
    try {
      await seedProjectCatalog(observer, f.accountId, credentialWitness.slot.secretId);
      const check = async (populated: boolean) => {
        for (const key of ["remote-hook-reconcile:candidate", "remote-hook-reconcile:claim"]) {
          const query = cases.find((item) => item.key === key);
          if (!query) throw new Error(`Missing registered reconcile query: ${key}`);
          const root = await analyzeCase(query, true);
          expect(root["Actual Rows"], key).toBe(0);
          expect(planBlocks(root), key).toBeLessThanOrEqual(WORK_BLOCK_LIMIT);
          const owners = nodes(root).filter(
            (node) => node["Relation Name"] === "project_git_remotes",
          );
          expect(owners.length).toBeGreaterThan(0);
          expect(owners.every((node) => node["Actual Loops"] === 0)).toBe(true);
          // On an empty heap PG can read zero pages without visiting an index.
          if (populated) {
            expectWorkBound(root, ["project_hook_reconciles"]);
            for (const [index, column] of [
              ["project_hook_reconciles_due_idx", /greatest/i],
              ["project_hook_reconciles_claim_idx", /claim_until/],
            ] as const) {
              expect(
                nodes(root).find((node) => node["Index Name"] === index)?.["Index Cond"],
              ).toMatch(column);
            }
          }
        }
      };
      await check(false);
      await observer.query(
        `INSERT INTO project_hook_reconciles
        (project_id,remote_id,due_at,claim_until,claim_token,retry_not_before)
        SELECT project_id,id,CASE WHEN forge_repo_id::int<=1000 THEN TIMESTAMPTZ '2020-01-01' END,
          CASE WHEN forge_repo_id::int>1000 THEN TIMESTAMPTZ '2100-01-01' END,
          CASE WHEN forge_repo_id::int>1000 THEN 'live' END,
          CASE WHEN forge_repo_id::int<=1000 THEN TIMESTAMPTZ '2100-01-01' END
        FROM project_git_remotes WHERE account_id=$1 AND project_id LIKE $1||'-catalog-%'`,
        [f.accountId],
      );
      await observer.query("ANALYZE project_hook_reconciles");
      await check(true);
    } finally {
      await observer.query("ROLLBACK");
      await observer.query(
        "VACUUM (ANALYZE) project_hook_reconciles, project_git_remotes, projects, secrets",
      );
    }
  }, 120_000);

  it("bounds account repository demand over 20,000 retry-delayed work items", async () => {
    if (!observer) throw new Error("Missing plan observer");
    const [probe] = requiredFixtureCases(cases, ["runtime-pass:repository-demand"]) ?? [];
    if (!probe) return;
    await seedPlanRuntimes();
    const fixture = await seedPinnedPollTask(db, {
      accountId: `${PLAN_RUNTIME}-owner-account`,
      userId: `${PLAN_RUNTIME}-owner`,
      withRuntime: { coordinatorRuntimeId: PLAN_RUNTIME },
    });
    // Measure the single PR independently of rolled-back publication history.
    await observer.query("VACUUM (FULL, ANALYZE) artifacts");
    await observer.query("BEGIN");
    try {
      await seedCiPollHistory(observer, fixture.head.id, 20005, 20000);
      await observer.query(
        `INSERT INTO external_failure_causes (id,account_id,system,scope_key,credential_key,work_kind,blocked_at)
         SELECT 'ci-catalog:'||n,$1,'github','scope:'||n,'none','forge_ci_read:readCommitChecks','2020-01-01'
         FROM generate_series(1,2000)n`,
        [fixture.accountId],
      );
      await observer.query("ANALYZE forge_ci_head_states; ANALYZE external_failure_causes");
      const { sql: statement, params } = dialectOf(db).sqlToQuery(probe.build(db));
      const client = observer;
      const budget = statementBudget(probe.key);
      expect(sqlSizeViolation(statement, budget.sqlBytes)).toBeUndefined();
      const checkDemand = async () => {
        expect(await checkPlanningMemory(client, statement, budget, new Map())).toBeUndefined();
        const root = await analyzeCase(probe, true);
        expectWorkBound(root, ["forge_ci_head_states"]);
        expectLookupByExactKey([root], "external_failure_causes", /\bscope_key =/);
        const result = await client.query<Record<string, boolean>>(statement, params);
        expect(Object.values(result.rows[0] ?? {})).toContain(true);
        return planBlocks(root);
      };
      const sparse = await checkDemand();

      // One PR makes an unqualified task index walk competitive with a head
      // lookup. Exercise the structural guard with real, unrelated PRs too.
      const history = await observer.query(
        `WITH reserved AS (
           UPDATE project_artifact_serials SET value=value+2000 WHERE project_id=$1 RETURNING value
         )
         INSERT INTO artifacts(id,task_id,project_id,seq,type,pr_number,ref_data)
         SELECT 'ci-pr-'||n,a.task_id,a.project_id,value-n+1,'pr',1000+n,
           jsonb_build_object('repository',a.ref_data->'repository','number',1000+n,
             'headSha',lpad(to_hex(n),40,'f'))
         FROM artifacts a, reserved, generate_series(1,2000)n WHERE a.id=$2`,
        [fixture.projectId, fixture.artifact.id],
      );
      expect(history.rowCount).toBe(2000);
      await observer.query("ANALYZE artifacts");
      const rules = guardRulesFor(relations, probe);
      const generic = await explain(observer, statement, { withinTransaction: true });
      expect(duePlanViolations(generic, rules)).toEqual([]);
      const populated = await checkDemand();

      // A raw JSON comparison cannot use the normalized owner-head key.
      const walk = await explain(
        observer,
        "SELECT task_id FROM artifacts WHERE ref_data->>'headSha'=$1",
        {
          analyzed: true,
          defaultPlanner: true,
          withinTransaction: true,
          values: [fixture.head.headSha],
        },
      );
      expect(walk["Actual Rows"]).toBe(1);
      expect(walk["Rows Removed by Filter"]).toBeGreaterThanOrEqual(2000);
      expect(duePlanViolations(walk, rules)).toContainEqual(
        expect.stringMatching(/artifacts.*(Seq Scan|without Index Cond)/),
      );
      if (process.env.UNC_POLL_PROFILE)
        console.info(
          "CI_OWNER",
          sparse,
          populated,
          nodes(generic)
            .filter((n) => n["Index Name"] === "artifacts_forge_head_sha_idx")
            .map((n) => n["Index Cond"]),
          walk["Rows Removed by Filter"],
        );
    } finally {
      await observer.query("ROLLBACK");
      await observer.query("VACUUM (FULL, ANALYZE) artifacts");
    }
  }, 120_000);

  it("bounds runtime demand and intake claims over retry-delayed inbox history", async () => {
    if (!observer) throw new Error("missing plan observer");
    await seedPlanRuntimes();
    const [probe, claim] =
      requiredFixtureCases(cases, [
        "runtime-pass:repository-demand",
        "integration-inbox-delivery:claim",
      ]) ?? [];
    if (!probe || !claim) return;
    // Reclaim rolled-back CI history before measuring the inbox arm.
    await observer.query("VACUUM (FULL, ANALYZE) forge_ci_head_states");
    await observer.query(
      "VACUUM (ANALYZE) external_failure_blocked_work, external_failure_causes, secrets, projects, integration_inbox_deliveries, integration_inbox",
    );
    await observer.query("BEGIN");
    try {
      await seedInboxBacklog(
        observer,
        `${PLAN_RUNTIME}-owner-account`,
        "guard-runtime-intake",
        20000,
      );
      await observer.query(
        `UPDATE integration_inbox_deliveries SET due_at = decision_due_at,
        retry_not_before = decision_retry_not_before WHERE account_id = $1`,
        [`${PLAN_RUNTIME}-owner-account`],
      );
      await observer.query("ANALYZE integration_inbox_deliveries; ANALYZE integration_inbox");
      const queues = ["integration_inbox_deliveries", "integration_inbox"];
      expectWorkBound(await analyzeCase(probe, true), queues);
      const full = await analyzeCase(claim, true);
      expect(full["Actual Rows"]).toBe(4);
      // Bound the admission and locking reads, independently of heap/index writes.
      for (const cte of ["CTE eligible", "CTE candidates"]) {
        const discovery = nodes(full).find((node) => node["Subplan Name"] === cte);
        if (!discovery) throw new Error(`missing ${cte}`);
        expectWorkBound(discovery, queues);
      }
    } finally {
      await observer.query("ROLLBACK");
    }
  }, 120_000);

  it("bounds inbox expiry discovery and decision-cohort lookups over 20,000 unrelated deliveries", async () => {
    if (!observer) throw new Error("missing plan observer");
    const [discover, batch, members] =
      requiredFixtureCases(cases, [
        "taskless-expiry:integration_inbox:discover",
        "taskless-expiry:integration_inbox:batch",
        "taskless-expiry:integration_inbox:decision-members",
      ]) ?? [];
    if (!discover || !batch || !members) return;
    const fixture = await scaffoldTask(db, { withWorker: false });
    const prefix = "guard-inbox-expiry";
    await observer.query("BEGIN");
    try {
      await seedInboxBacklog(observer, fixture.accountId, prefix, 20_000, PLAN_COHORT_ROOT);
      await observer.query(
        `
        UPDATE integration_inbox_deliveries SET decision_group_id=$1
        WHERE account_id=$2 AND id<>$1 AND decision_retry_not_before IS NULL
      `,
        [PLAN_COHORT_ROOT, fixture.accountId],
      );
      await observer.query("ANALYZE integration_inbox; ANALYZE integration_inbox_deliveries");
      expectWorkBound(await analyzeCase(discover, true), [
        "integration_inbox",
        "integration_inbox_deliveries",
      ]);
      const expired = await analyzeCase(batch, true);
      expect(expired["Actual Rows"]).toBe(BATCH);
      expectWorkBound(expired, ["integration_inbox", "integration_inbox_deliveries"]);
      const cohort = await analyzeCase(members, true);
      expect(cohort["Actual Rows"]).toBe(BATCH);
      expectWorkBound(cohort, ["integration_inbox_deliveries"]);

      // Retained and ordinary rows must not walk past each other, whichever is older.
      // Each stage moves rows further back, so its scans start before the versions it replaced.
      const age = async (retained: boolean, backlogHours: number, expiredHours?: number) => {
        const mode = (pinned: boolean) =>
          JSON.stringify(pinned ? { frozen: { mode: "pinned_machine" } } : {});
        await observer?.query(
          `UPDATE integration_inbox i SET access_target=CASE WHEN backlog THEN $2::jsonb ELSE $3::jsonb END,
            created_at=CASE WHEN backlog THEN now()-make_interval(hours=>$4)
              ELSE coalesce(now()-make_interval(hours=>$5),i.created_at) END
          FROM (SELECT inbox_id,decision_retry_not_before IS NOT NULL AS backlog
            FROM integration_inbox_deliveries WHERE account_id=$1) d
          WHERE i.id=d.inbox_id`,
          [fixture.accountId, mode(retained), mode(!retained), backlogHours, expiredHours ?? null],
        );
        await observer?.query("ANALYZE integration_inbox");
      };
      await age(true, 48);
      expectWorkBound(await analyzeCase(discover, true), ["integration_inbox"]);
      const behindRetained = await analyzeCase(batch, true);
      expect(behindRetained["Actual Rows"]).toBe(BATCH);
      expectWorkBound(behindRetained, ["integration_inbox", "integration_inbox_deliveries"]);
      await age(false, 96, 72);
      expectWorkBound(await analyzeCase(discover, true), ["integration_inbox"]);
    } finally {
      await observer.query("ROLLBACK");
      await observer.query(
        "VACUUM (ANALYZE) integration_inbox, integration_inbox_deliveries, integration_receipts",
      );
    }
  }, 120_000);

  it("seeks the expired delivery continuation by exact lease time and id inside a dense tie", async () => {
    if (!observer) throw new Error("missing plan observer");
    const { exhaustedRoutingDeliveryCandidates } =
      await import("@/server/integrations/routing/processor");
    const { accountId } = await scaffoldTask(db, { withWorker: false });
    await observer.query("BEGIN");
    try {
      await seedInboxBacklog(observer, accountId, "expired-prefix", 10_000 - BATCH);
      await observer.query(
        `UPDATE integration_inbox_deliveries SET retry_gave_up_at='2020-01-01',
           claim_token=id::text, claim_until='2020-01-02 00:00:00.123456+00', due_at=NULL
           WHERE account_id=$1`,
        [accountId],
      );
      await observer.query("ANALYZE integration_inbox_deliveries; ANALYZE integration_inbox");
      // Start near the tail and use the exact cursor returned by a full worker page.
      const {
        rows: [start],
      } = await observer.query<{ id: string; at: string }>(
        "SELECT id,claim_until::text AS at FROM integration_inbox_deliveries WHERE account_id=$1 ORDER BY id OFFSET 9799 LIMIT 1",
        [accountId],
      );
      if (!start) throw new Error("missing expired lease prefix");
      const page = exhaustedRoutingDeliveryCandidates(db, {
        after: { id: start.id, claimUntil: start.at },
        limit: 100,
      }).toSQL();
      // The first two columns are the inspected key even for a missing owner.
      const { rows } = await observer.query<[string, string]>({
        rowMode: "array",
        text: page.sql,
        values: page.params,
      });
      expect(rows).toHaveLength(100);
      const last = rows.at(-1);
      if (!last) throw new Error("missing expired lease cursor");
      const [id, claimUntil] = last;
      expect(claimUntil).toContain(".123456");
      const continuation = exhaustedRoutingDeliveryCandidates(db, {
        after: { id, claimUntil },
        limit: 100,
      });
      const { sql: statement, params } = continuation.toSQL();
      const plan = await explain(observer, statement, {
        values: params,
        analyzed: true,
        defaultPlanner: true,
        withinTransaction: true,
      });
      const seek = nodes(plan).find(
        (n) => n["Index Name"] === "integration_inbox_deliveries_exhausted_lease_idx",
      );
      if (!seek) throw new Error("missing exhausted lease index seek");
      const condition = seek["Index Cond"] ?? "";
      expect(condition).toMatch(/ROW\((?:\w+\.)?claim_until, (?:\w+\.)?id\) > ROW\(/);
      expect(condition).toContain(".123456");
      expect(condition).toContain(id);
      expect(plan["Actual Rows"]).toBe(100);
      expectBoundedScans(plan, ["integration_inbox_deliveries", "integration_inbox"], 100);
      console.info("EXPIRED_LEASE_SEEK", condition, seek["Actual Rows"], planBlocks(seek));
    } finally {
      await observer.query("ROLLBACK");
      await reclaimStructuralBacklog(observer);
    }
  }, 120_000);

  it("bounds delivery discovery over 10,000 sequenced suppression witnesses with no or late matches", async () => {
    if (!observer) throw new Error("missing plan observer");
    const sweep = cases.find(({ key }) => key === "integration-inbox-delivery:exhausted");
    if (!sweep) throw new Error("missing delivery sweep");
    const { accountId } = await scaffoldTask(db, { withWorker: false });
    await observer.query("BEGIN");
    try {
      await seedInboxBacklog(observer, accountId, "witness-prefix", 10_000 - BATCH);
      await observer.query(
        "UPDATE integration_inbox_deliveries SET decision_sequence=1 WHERE account_id=$1",
        [accountId],
      );
      await observer.query(
        `INSERT INTO external_failure_causes
          (id,account_id,system,scope_key,credential_key,work_kind,blocked_at)
          VALUES ('witness-prefix',$1,'slack','integration:witness','slack:witness',
            'slack_inbound_enrichment:conversations.replies',now())`,
        [accountId],
      );
      await observer.query(
        `INSERT INTO external_failure_blocked_work(cause_id,work_kind,work_id,blocked_at)
          SELECT 'witness-prefix','integration_inbox_deliveries',id::text,now()
          FROM integration_inbox_deliveries WHERE account_id=$1`,
        [accountId],
      );
      await observer.query(
        "ANALYZE external_failure_blocked_work; ANALYZE integration_inbox_deliveries; ANALYZE integration_inbox",
      );
      for (const late of [false, true]) {
        if (late)
          await observer.query(
            `UPDATE integration_inbox_deliveries SET decision_sequence=NULL WHERE id=(
             SELECT id FROM integration_inbox_deliveries WHERE account_id=$1 ORDER BY id DESC LIMIT 1)`,
            [accountId],
          );
        const page = await analyzeCase(sweep, true);
        expect(page["Actual Rows"]).toBe(100);
        expectBoundedScans(
          page,
          ["external_failure_blocked_work", "integration_inbox_deliveries", "integration_inbox"],
          100,
        );
      }
    } finally {
      await observer.query("ROLLBACK");
    }
  }, 120_000);

  it.each(["scalar", "staged-forge"] as const)(
    "filters 100,000 due foreign deliveries before buffering or suppressing %s claims",
    async (lane) => {
      if (!observer) throw new Error("missing plan observer");
      const staged = lane === "staged-forge";
      const { createStagedForgeDeliveryJob } =
        await import("@/server/integrations/routing/processor");
      const claim = staged
        ? createStagedForgeDeliveryJob(db)
            .planCases()
            .find((item) => item.key === "staged-forge-inbox-delivery:claim")
        : cases.find((item) => item.key === "integration-inbox-delivery:claim");
      if (!claim) throw new Error("missing lane claim plan");
      const { accountId } = await scaffoldTask(db, { withWorker: false });
      await observer.query("BEGIN");
      try {
        await seedInboxBacklog(
          observer,
          accountId,
          "foreign",
          100_000 - BATCH,
          undefined,
          false,
          !staged,
        );
        await observer.query(
          "UPDATE integration_inbox_deliveries SET due_at='2020-01-01' WHERE account_id=$1",
          [accountId],
        );
        for (const matches of [0, 4]) {
          if (matches) {
            await seedInboxBacklog(observer, accountId, "local", 0, undefined, false, staged);
            await observer.query(`UPDATE integration_inbox_deliveries SET due_at='2020-01-02'
              WHERE id IN (SELECT md5('local-delivery-' || n)::uuid FROM generate_series(1,4) n)`);
          }
          await observer.query(
            "ANALYZE integration_inbox; ANALYZE integration_inbox_deliveries; ANALYZE external_failure_causes; ANALYZE external_failure_blocked_work",
          );
          const plan = await analyzeCase(claim, true);
          expect(plan["Actual Rows"]).toBe(matches);
          expect(plan).toMatchObject({ "Temp Written Blocks": 0, "Temp Read Blocks": 0 });
          const all = nodes(plan);
          for (const name of ["CTE eligible", "CTE candidates", "CTE claimed"]) {
            expect(all.find((n) => n["Subplan Name"] === name)?.["Actual Rows"], name).toBe(
              matches,
            );
          }
          const scans = all.filter((n) => n["Relation Name"] === "integration_inbox");
          const proof = scans.filter((n) => n.Alias === "tag_binding");
          expect(proof).toMatchObject(
            staged
              ? [
                  {
                    "Index Name": "integration_inbox_pkey",
                    "Actual Loops": 0,
                  },
                ]
              : [],
          );
          if (staged) expect(proof[0]?.["Index Cond"]).toContain("id >=");
          const laneScans = scans.filter((n) => n.Alias !== "tag_binding");
          expect(laneScans).toHaveLength(1);
          const [scan] = laneScans;
          if (!scan) throw new Error("missing inbox scan");
          const visits =
            (scan["Actual Rows"] + (scan["Rows Removed by Filter"] ?? 0)) * scan["Actual Loops"];
          expect(visits).toBeLessThanOrEqual(100_000 + BATCH);
          if (staged) expect(scan["Actual Loops"]).toBe(1);
          else expectBoundedScans(plan, ["integration_inbox"], 100_000 + BATCH);
          for (const n of all) {
            if (n["Node Type"] === "Sort") expect(n["Actual Rows"]).toBeLessThanOrEqual(matches);
            if (
              n["Relation Name"] === "external_failure_causes" ||
              n["Relation Name"] === "external_failure_blocked_work"
            )
              expect(n["Actual Loops"]).toBeLessThanOrEqual(matches);
          }
        }
      } finally {
        await observer.query("ROLLBACK");
        await reclaimStructuralBacklog(observer);
      }
    },
    120_000,
  );
});

describePostgres("due-work plan guard negative controls", () => {
  let client: Client | undefined;
  let relations: DuePlanRules["relations"];
  beforeAll(async () => {
    client = new Client({ connectionString: postgresTestUrl() });
    await client.connect();
    await client.query(`
      CREATE TEMP TABLE guard_heap (id int, due_at timestamptz);
      CREATE TEMP TABLE guard_resume (id int PRIMARY KEY, due_at timestamptz, retry_after timestamptz);
      CREATE INDEX guard_resume_due ON guard_resume(due_at, id) WHERE due_at IS NOT NULL;
      CREATE INDEX guard_resume_broad ON guard_resume(id) WHERE due_at IS NOT NULL;
      INSERT INTO guard_resume SELECT n, '2031-01-01'::timestamptz, '2032-01-01'::timestamptz
        FROM generate_series(1, 100) n;
      INSERT INTO guard_resume SELECT n, NULL, NULL FROM generate_series(101, 20100) n;
      ANALYZE guard_resume;
      CREATE TEMP TABLE guard_outer (
        due_at timestamptz, unindexed_due_at timestamptz, payload jsonb,
        parent_a int, parent_b int, parent_c int, parent_ids int[]
      );
      CREATE INDEX guard_outer_due ON guard_outer(due_at) WHERE due_at IS NOT NULL;
      INSERT INTO guard_outer
      SELECT CASE WHEN n <= 5 THEN '2031-01-01'::timestamptz END,
        '2031-01-01'::timestamptz, jsonb_build_object('locator', concat(n, ':suffix')),
        n, n+1, n+2, ARRAY[n,n+1,n+2]
      FROM generate_series(1,20005) n;
      ANALYZE guard_outer;
      CREATE TEMP TABLE guard_dependents (owner_key int, due_at timestamptz);
      CREATE INDEX guard_dependents_owner ON guard_dependents(owner_key);
      INSERT INTO guard_dependents SELECT n/2, NULL FROM generate_series(1,20005) n;
      ANALYZE guard_dependents;
      CREATE TEMP TABLE guard_locators (id int PRIMARY KEY, due_at timestamptz, retry_after timestamptz);
      CREATE INDEX guard_locators_due ON guard_locators (due_at) WHERE due_at IS NOT NULL;
      INSERT INTO guard_locators SELECT * FROM guard_resume;
      ANALYZE guard_locators;
    `);
    relations = await relationCatalog(client);
  });
  afterAll(async () => client?.end());

  it("rejects four copies of the same eligibility predicate on SQL size and planner memory", async () => {
    if (!client) throw new Error("missing plan client");
    await client.query(`
      CREATE TEMP TABLE guard_ram_owner (id int PRIMARY KEY, eligible_at timestamptz);
      CREATE TEMP TABLE guard_ram_work (id int PRIMARY KEY, owner_id int, ordinal int);
      CREATE INDEX ON guard_ram_work(owner_id, ordinal);
    `);
    // Each syntactic copy binds the same clock independently, as rendered
    // SQL fragments do. OFFSET 0 keeps the correlated probes as distinct
    // eligibility checks rather than letting the planner flatten them.
    const eligibility = (clockBind: number) =>
      `(${Array.from(
        { length: 256 },
        (_, ordinal) => `EXISTS (
          SELECT 1 FROM guard_ram_work AS candidate
          JOIN guard_ram_owner AS owner ON owner.id = candidate.owner_id
          WHERE candidate.owner_id = anchor.id AND candidate.ordinal = ${ordinal}
            AND owner.eligible_at <= $${clockBind}::timestamptz
          LIMIT 1 OFFSET 0
        )`,
      ).join(" OR ")})`;
    const build = (copies: number) =>
      `SELECT anchor.id FROM guard_ram_owner anchor WHERE ${Array.from(
        { length: copies },
        (_, copy) => eligibility(copy + 1),
      ).join(" AND ")}`;
    const one = build(1);
    const four = build(4);
    expect(sqlSizeViolation(one, DEFAULT_SQL_SIZE_BYTES)).toBeUndefined();
    expect(
      planningMemoryViolation(await planningMemoryKiB(client, one), DEFAULT_PLANNING_MEMORY_KIB),
    ).toBeUndefined();
    expect(sqlSizeViolation(four, DEFAULT_SQL_SIZE_BYTES)).toMatch(/SQL text .* exceeds/);
    // Production catalog checks refuse oversized SQL before EXPLAIN. Measure
    // this synthetic case explicitly to prove the independent memory gate.
    expect(
      planningMemoryViolation(await planningMemoryKiB(client, four), DEFAULT_PLANNING_MEMORY_KIB),
    ).toMatch(/planning memory used .* exceeds/);
  });

  it("rejects a 200 KiB statement even when its character length fits", () => {
    const sqlText = `SELECT 1 /* ${"é".repeat(100 * 1024 - 8)} */;`;
    expect(sqlText.length).toBeLessThan(DEFAULT_SQL_SIZE_BYTES);
    expect(sqlSizeViolation(sqlText, DEFAULT_SQL_SIZE_BYTES)).toBe(
      "SQL text 204800 bytes exceeds 143471 bytes",
    );
  });

  it.each([
    {
      label: "unindexed heap",
      statement: "SELECT id FROM guard_heap WHERE due_at <= $1::timestamptz",
      failure: /Seq Scan/,
    },
    {
      label: "conditionless broad partial",
      statement: "SELECT id FROM guard_resume WHERE due_at IS NOT NULL ORDER BY id LIMIT 5",
      failure: /guard_resume_broad:.*without Index Cond/,
    },
    {
      label: "filtered ordered worklist",
      statement:
        "SELECT id FROM guard_resume WHERE retry_after > $1::timestamptz ORDER BY id LIMIT 5",
      orderedWorklistIndex: "guard_resume_pkey",
      failure: /without Index Cond/,
    },
    {
      label: "plain ID-only resume",
      statement: "SELECT id FROM guard_resume WHERE id > $1 ORDER BY id LIMIT 5",
      failure: /lacks a work-driving column/,
    },
    {
      label: "partial ID-only resume with retry recheck",
      statement:
        "SELECT id FROM guard_resume WHERE due_at IS NOT NULL AND retry_after < $2::timestamptz AND id > $1 ORDER BY id LIMIT 5",
      failure: /guard_resume_broad:.*lacks a work-driving column/,
    },
  ])("rejects $label", async ({ statement, failure, orderedWorklistIndex }) => {
    if (!client) throw new Error("missing plan client");
    const problems = duePlanViolations(await explain(client, statement), {
      relations,
      selectiveOn: ["guard_resume.due_at"],
      orderedWorklistIndex,
    });
    expect(problems.join("\n")).toMatch(failure);
  });

  it("accepts a declared, filter-free ordered worklist only directly below Limit", async () => {
    if (!client) throw new Error("missing plan client");
    const selected = "SELECT id FROM guard_resume ORDER BY id";
    const rules = { relations, orderedWorklistIndex: "guard_resume_pkey" };
    expect(duePlanViolations(await explain(client, selected + " LIMIT 5"), rules)).toEqual([]);
    expect(duePlanViolations(await explain(client, selected), rules)).not.toEqual([]);
  });

  it("accepts a PK lookup joined to a limited CTE, not an ID-only discovery walk", async () => {
    if (!client) throw new Error("missing plan client");
    const rules = { relations, selectiveOn: ["guard_resume.due_at"] };
    const claim = `WITH candidates AS MATERIALIZED (
      SELECT id FROM guard_resume WHERE due_at IS NOT NULL AND due_at <= $1::timestamptz
      ORDER BY due_at, id LIMIT 1
    )
    UPDATE guard_resume SET retry_after = NULL FROM candidates WHERE guard_resume.id = candidates.id`;
    expect(duePlanViolations(await explain(client, claim), rules)).toEqual([]);
  });

  it("resolves each limited CTE only from its owning query branch", async () => {
    if (!client) throw new Error("missing plan client");
    const arm = (alias: string, limit: string) => `(
      WITH candidates AS MATERIALIZED (
        SELECT id FROM guard_locators WHERE due_at <= $1::timestamptz ${limit}
      )
      SELECT probe.id FROM candidates seed CROSS JOIN LATERAL (
        SELECT ${alias}.id FROM guard_locators ${alias} WHERE ${alias}.id=seed.id LIMIT 1
      ) probe
    )`;
    const query = (secondLimit: string) =>
      `${arm("kept", "LIMIT 5")} UNION ALL ${arm("sibling", secondLimit)}`;
    const rules = { relations, selectiveOn: ["guard_locators.due_at"] };
    expect(duePlanViolations(await explain(client, query("LIMIT 5")), rules)).toEqual([]);
    expect(duePlanViolations(await explain(client, query("")), rules)).toEqual([
      expect.stringContaining(
        "guard_locators_pkey: Index Cond lacks a work-driving column (due_at) [sibling;",
      ),
    ]);
  });

  it("accepts a finite correlated result and a fixed scalar array, not arbitrary unnest inputs", async () => {
    if (!client) throw new Error("missing plan client");
    const rules = { relations, selectiveOn: ["guard_outer.due_at", "guard_dependents.due_at"] };
    const joinProbe = (source: string, filter = "") => `SELECT probe.owner_key
      FROM ${source} CROSS JOIN LATERAL (
        SELECT target.owner_key FROM guard_dependents target WHERE target.owner_key=parent.id LIMIT 1
      ) probe ${filter} LIMIT 1`;
    const seed = `SELECT (
      WITH keys AS MATERIALIZED (SELECT driver.parent_a AS id LIMIT 1)
      ${joinProbe("keys parent")}
    ) FROM guard_outer driver WHERE driver.due_at <= $1::timestamptz`;
    expect(duePlanViolations(await explain(client, seed), rules)).toEqual([]);
    const parentProbe = (array: string) => `SELECT (
      ${joinProbe(
        `LATERAL (
          SELECT DISTINCT parent_id.id FROM unnest(${array}) parent_id(id) LIMIT 3
        ) parent`,
        "WHERE parent.id IS DISTINCT FROM driver.parent_a",
      )}
    ) FROM guard_outer driver WHERE driver.due_at <= $1::timestamptz`;
    expect(
      duePlanViolations(
        await explain(
          client,
          parentProbe("ARRAY[driver.parent_a,driver.parent_b,driver.parent_c]"),
        ),
        rules,
      ),
    ).toEqual([]);
    for (const array of [
      "driver.parent_ids",
      "ARRAY[driver.parent_ids]",
      "ARRAY(SELECT id FROM guard_locators WHERE due_at <= driver.due_at)",
    ]) {
      expect(duePlanViolations(await explain(client, parentProbe(array)), rules)).toContainEqual(
        expect.stringContaining("guard_dependents_owner: Index Cond lacks a work-driving column"),
      );
    }
  });

  it("proves a correlated unique point lookup only when its driving relation is bounded", async () => {
    if (!client) throw new Error("missing plan client");
    const rules = { relations, selectiveOn: ["guard_outer.due_at", "guard_resume.due_at"] };
    const probe = (outerColumn: string, operator: string) => `
      SELECT (SELECT inner_row.id FROM guard_resume inner_row
        WHERE inner_row.id ${operator} split_part(driver.payload->>'locator', ':', 1)::int
        LIMIT 1)
      FROM guard_outer driver WHERE driver.${outerColumn} <= $1::timestamptz
    `;
    expect(duePlanViolations(await explain(client, probe("due_at", "=")), rules)).toEqual([]);
    const unindexed = duePlanViolations(
      await explain(client, probe("unindexed_due_at", "=")),
      rules,
    );
    expect(unindexed).toEqual(
      expect.arrayContaining([
        "pg_temp.guard_outer: Seq Scan",
        expect.stringContaining("guard_resume_pkey: Index Cond lacks a work-driving column"),
      ]),
    );
    expect(duePlanViolations(await explain(client, probe("due_at", ">")), rules)).toContainEqual(
      expect.stringContaining("guard_resume_pkey: Index Cond lacks a work-driving column"),
    );
  });

  it("accepts a dependent equality through ordered UNION subquery projections", async () => {
    if (!client) throw new Error("missing plan client");
    const rules = { relations, selectiveOn: ["guard_outer.due_at", "guard_dependents.due_at"] };
    const arm = (alias: string, ordered: string, range: string) => `
      (SELECT split_part(${alias}.payload->>'locator', ':', 1)::int AS id, ${alias}.due_at
       FROM guard_outer ${alias} WHERE ${alias}.${range} ORDER BY ${alias}.${ordered} OFFSET 0)`;
    const statement = (firstRange: string, secondRange: string) => `
      SELECT dep.owner_key FROM (
        ${arm("a", "due_at", firstRange)} UNION ALL ${arm("b", "due_at", secondRange)}
      ) candidate CROSS JOIN LATERAL (
        SELECT d.owner_key FROM guard_dependents d WHERE d.owner_key = candidate.id LIMIT 1
      ) dep ORDER BY candidate.due_at LIMIT 5
    `;
    const valid = await explain(
      client,
      statement("due_at <= $1::timestamptz", "due_at > $2::timestamptz"),
    );
    expect(nodes(valid).filter((node) => node["Node Type"] === "Subquery Scan")).toHaveLength(2);
    expect(duePlanViolations(valid, rules)).toEqual([]);
    for (const [first, second] of [
      ["unindexed_due_at <= $1::timestamptz", "due_at > $2::timestamptz"],
      ["due_at <= $1::timestamptz", "unindexed_due_at > $2::timestamptz"],
    ] as const) {
      expect(duePlanViolations(await explain(client, statement(first, second)), rules)).toEqual(
        expect.arrayContaining([
          "pg_temp.guard_outer: Seq Scan",
          expect.stringContaining("guard_dependents_owner: Index Cond lacks a work-driving column"),
        ]),
      );
    }
  });

  it("accepts scalar Tid only when every indexed UNION arm projects that relation's ctid", async () => {
    if (!client) throw new Error("missing plan client");
    const rules = { relations, selectiveOn: ["guard_locators.due_at", "guard_outer.due_at"] };
    const first =
      "(SELECT ctid AS row_tid, due_at FROM guard_locators WHERE due_at <= $1 OFFSET 0)";
    const plan = (locator: string, table: string, condition: string) =>
      `SELECT probe.id FROM (
        ${first} UNION ALL
        (SELECT ${locator} AS row_tid, due_at FROM ${table} WHERE ${condition} OFFSET 0)
      ) picked
      CROSS JOIN LATERAL (
        SELECT r.id FROM guard_locators r WHERE r.ctid = picked.row_tid LIMIT 1 FOR UPDATE
      ) probe
      ORDER BY picked.due_at LIMIT 5`;
    const good = await explain(client, plan("ctid", "guard_locators", "due_at > $2"));
    expect(nodes(good).some((node) => node["TID Cond"]?.includes("row_tid"))).toBe(true);
    expect(duePlanViolations(good, rules)).toEqual([]);

    for (const [locator, table, condition] of [
      ["'(0,1)'::tid", "guard_locators", "due_at > $2"],
      ["ctid", "guard_outer", "due_at > $2"],
      ["ctid", "guard_locators", "retry_after > $2::timestamptz"],
      ["ctid", "guard_locators", "id > $2::integer"],
    ] as const) {
      expect(
        duePlanViolations(await explain(client, plan(locator, table, condition)), rules),
      ).toContainEqual(expect.stringContaining("Tid Scan without a limited candidate array"));
    }
  });

  const lazyTupleSource = (secondColumn: string) => `WITH eligible_work AS MATERIALIZED (
    SELECT picked.row_tid, picked.due_at, picked.id, policy.allowed
    FROM (
      SELECT row_tid, due_at, id FROM (
        (SELECT ctid AS row_tid, due_at, id FROM guard_locators
          WHERE due_at <= $1::timestamptz
          ORDER BY greatest(due_at, coalesce(retry_after, due_at)), id)
        UNION ALL
        (SELECT ctid AS row_tid, due_at, id FROM guard_locators
          WHERE ${secondColumn} > $2::timestamptz ORDER BY retry_after)
      ) arms ORDER BY due_at, id OFFSET 0
    ) picked
    CROSS JOIN LATERAL (
      SELECT exact.id > 0 AS allowed FROM guard_locators exact
      WHERE exact.ctid = picked.row_tid LIMIT 1
    ) policy
    ORDER BY picked.due_at, picked.id
  )`;
  const lazyTupleClaim = (secondColumn: string, pointLimit: string) => `
    ${lazyTupleSource(secondColumn)}, candidates AS MATERIALIZED (
      SELECT candidate.id FROM eligible_work work CROSS JOIN LATERAL (
        SELECT target.ctid AS locked_tid, target.id FROM guard_locators target
        WHERE target.ctid = work.row_tid AND (SELECT target.id > 0 AND work.allowed) IS TRUE
        ${pointLimit} FOR UPDATE SKIP LOCKED
      ) candidate
      WHERE candidate.locked_tid = work.row_tid
      ORDER BY work.due_at, work.id LIMIT 5
    ), settlements AS MATERIALIZED (
      SELECT work.id FROM eligible_work work WHERE NOT work.allowed
      ORDER BY work.due_at, work.id LIMIT 5
    )
    SELECT id FROM candidates UNION ALL SELECT id FROM settlements
  `;

  it("accepts a guarded lazy CTE tuple stream with bounded point and settlement consumers", async () => {
    if (!client) throw new Error("missing plan client");
    const plan = await explain(client, lazyTupleClaim("due_at", "LIMIT 1"));
    expect(nodes(plan).some((node) => node["TID Cond"]?.includes("work.row_tid"))).toBe(true);
    expect(duePlanViolations(plan, { relations, selectiveOn: ["guard_locators.due_at"] })).toEqual(
      [],
    );
  });

  it.each([
    {
      label: "a producer arm with no due index",
      statement: lazyTupleClaim("retry_after", "LIMIT 1"),
      condition: "work.row_tid",
    },
    {
      label: "a consumer without its per-row limit",
      statement: lazyTupleClaim("due_at", ""),
      condition: "work.row_tid",
    },
    {
      label: "a direct join to a CTE tuple projection outside any limit",
      statement: `${lazyTupleSource("due_at")}
        SELECT target.id FROM eligible_work work
        JOIN guard_locators target ON target.ctid = work.row_tid`,
      condition: "work.row_tid",
    },
    {
      label: "a TID array over the unbounded CTE",
      statement: `${lazyTupleSource("due_at")}
        UPDATE guard_locators SET retry_after = NULL
        WHERE ctid = ANY(ARRAY(SELECT row_tid FROM eligible_work))`,
      condition: "ANY",
    },
  ])("rejects a lazy CTE tuple stream with $label", async ({ statement, condition }) => {
    if (!client) throw new Error("missing plan client");
    const plan = await explain(client, statement);
    const tidCondition = nodes(plan).find((node) => node["TID Cond"]?.includes(condition))?.[
      "TID Cond"
    ];
    expect(tidCondition).toBeDefined();
    const violations = duePlanViolations(plan, {
      relations,
      selectiveOn: ["guard_locators.due_at"],
    });
    expect(violations).toContainEqual(
      expect.stringContaining(
        `Tid Scan without a limited candidate array or proven scalar locator [TID Cond ${tidCondition}]`,
      ),
    );
  });

  it("accepts non-unique equality and bounded arrays, not unrelated or unbounded discovery", async () => {
    if (!client) throw new Error("missing plan client");
    const rules = { relations, selectiveOn: ["guard_dependents.due_at", "guard_outer.due_at"] };
    const locator = "split_part(driver.payload->>'locator', ':', 1)::int";
    const outer = (column: string) =>
      `SELECT ${locator} FROM guard_outer driver WHERE driver.${column} <= $1::timestamptz`;
    const correlated = (column: string) => `
      SELECT (SELECT count(*) FROM guard_dependents d WHERE d.owner_key = ${locator})
      FROM guard_outer driver WHERE driver.${column} <= $1::timestamptz
    `;
    const array = (column: string, limit: string) =>
      `SELECT 1 FROM guard_dependents d WHERE d.owner_key = ANY(ARRAY(${outer(column)} ${limit}))`;
    const failsProbe = expect.stringContaining(
      "guard_dependents_owner: Index Cond lacks a work-driving column",
    ) as string;

    expect(duePlanViolations(await explain(client, correlated("due_at")), rules)).toEqual([]);
    expect(
      duePlanViolations(await explain(client, correlated("unindexed_due_at")), rules),
    ).toContainEqual(failsProbe);
    expect(duePlanViolations(await explain(client, array("due_at", "LIMIT 5")), rules)).toEqual([]);
    expect(duePlanViolations(await explain(client, array("due_at", "")), rules)).toContainEqual(
      failsProbe,
    );
    expect(
      duePlanViolations(await explain(client, array("unindexed_due_at", "LIMIT 5")), rules),
    ).toContainEqual(failsProbe);
  });

  it("accepts Tid Scan only with an InitPlan driven by limited candidates", async () => {
    if (!client) throw new Error("missing plan client");
    const candidates =
      "SELECT ctid FROM guard_resume WHERE due_at <= $1::timestamptz ORDER BY due_at";
    const stamp =
      "UPDATE guard_resume SET retry_after = NULL WHERE ctid = ANY(ARRAY(SELECT ctid FROM candidates))";
    const bounded = `WITH candidates AS MATERIALIZED (${candidates} LIMIT 5) ${stamp}`;
    const unbounded = `WITH candidates AS MATERIALIZED (${candidates}) ${stamp}`;
    const rules = { relations, selectiveOn: ["guard_resume.due_at"] };
    expect(duePlanViolations(await explain(client, bounded), rules)).toEqual([]);
    expect(duePlanViolations(await explain(client, unbounded), rules)).toContainEqual(
      expect.stringContaining("Tid Scan without a limited candidate array"),
    );
  });

  it("requires LIMIT on a direct Tid array and on every arm of a UNION array", async () => {
    if (!client) throw new Error("missing plan client");
    const rules = { relations, selectiveOn: ["guard_resume.due_at"] };
    const arm = (op: string, limit: string) =>
      `(SELECT ctid FROM guard_resume WHERE due_at ${op} $1::timestamptz ORDER BY due_at ${limit})`;
    const statement = (source: string) =>
      `UPDATE guard_resume SET retry_after = NULL WHERE ctid = ANY(ARRAY(${source}))`;
    const reject = expect.stringContaining("Tid Scan without a limited candidate array") as string;
    expect(
      duePlanViolations(await explain(client, statement(arm("<=", "LIMIT 5"))), rules),
    ).toEqual([]);
    expect(
      duePlanViolations(await explain(client, statement(arm("<=", ""))), rules),
    ).toContainEqual(reject);
    const first = arm("<=", "LIMIT 5");
    expect(
      duePlanViolations(
        await explain(client, statement(`${first} UNION ALL ${arm(">", "LIMIT 5")}`)),
        rules,
      ),
    ).toEqual([]);
    expect(
      duePlanViolations(
        await explain(client, statement(`${first} UNION ALL ${arm(">", "")}`)),
        rules,
      ),
    ).toContainEqual(reject);
    const namedBranches = (secondLimit: string) => `
      WITH fresh AS MATERIALIZED ${first},
      expired AS MATERIALIZED ${arm(">", secondLimit)}
      ${statement("SELECT ctid FROM fresh UNION ALL SELECT ctid FROM expired")}
    `;
    expect(duePlanViolations(await explain(client, namedBranches("LIMIT 5")), rules)).toEqual([]);
    expect(duePlanViolations(await explain(client, namedBranches("")), rules)).toContainEqual(
      reject,
    );
  });

  it("scopes a same-table PK SubPlan to its guarded Tid-stamp owner", async () => {
    if (!client) throw new Error("missing plan client");
    const rules = { relations, selectiveOn: ["guard_resume.due_at"] };
    const query = (driver: string) => `
      WITH candidates AS MATERIALIZED (
        SELECT ctid FROM guard_resume WHERE ${driver} <= $1::timestamptz ORDER BY ${driver} LIMIT 5
      )
      UPDATE guard_resume owner SET retry_after = (
        SELECT earlier.due_at FROM guard_resume earlier WHERE earlier.id = owner.id LIMIT 1
      )
      WHERE owner.ctid = ANY(ARRAY(SELECT ctid FROM candidates))
    `;
    expect(duePlanViolations(await explain(client, query("due_at")), rules)).toEqual([]);
    expect(duePlanViolations(await explain(client, query("retry_after")), rules)).toContainEqual(
      expect.stringContaining("guard_resume_pkey: Index Cond lacks a work-driving column"),
    );
  });

  it("scopes a declared scalar equality to the exact victim table, alias, column and bind", async () => {
    if (!client) throw new Error("missing plan client");
    const rules = { relations, selectiveOn: ["pg_temp.guard_dependents@lookup.due_at"] };
    const probe = {
      relation: "pg_temp.guard_dependents",
      alias: "lookup",
      index: "guard_dependents_owner",
      column: "owner_key",
      bind: 1,
    };
    const query = (operator: string, value: string) =>
      `SELECT 1 FROM guard_dependents lookup WHERE lookup.owner_key ${operator} ${value} LIMIT 5`;
    const reject = expect.stringContaining(
      "guard_dependents_owner: Index Cond lacks a work-driving column",
    ) as string;
    const point = await explain(client, query("=", "$1"));
    expect(duePlanViolations(point, { ...rules, scalarVictimProbe: probe })).toEqual([]);
    expect(duePlanViolations(point, rules)).toContainEqual(reject);
    expect(
      duePlanViolations(point, { ...rules, scalarVictimProbe: { ...probe, bind: 2 } }),
    ).toContainEqual(reject);
    expect(
      duePlanViolations(await explain(client, query(">", "$1")), {
        ...rules,
        scalarVictimProbe: probe,
      }),
    ).toContainEqual(reject);
  });

  it("does not count an outer relation's same-named column as a local discovery driver", async () => {
    if (!client) throw new Error("missing plan client");
    const query = `
      SELECT witness.id FROM guard_outer driver
      CROSS JOIN LATERAL (
        SELECT inner_row.id FROM guard_resume inner_row
        WHERE inner_row.id > extract(epoch FROM driver.due_at)::int LIMIT 1
      ) witness WHERE driver.due_at <= $1::timestamptz
    `;
    const root = await explain(client, query);
    expect(
      duePlanViolations(root, {
        relations,
        selectiveOn: ["pg_temp.guard_resume@inner_row.due_at"],
      }),
    ).toContainEqual(
      expect.stringContaining("guard_resume_pkey: Index Cond lacks a work-driving column"),
    );
    expect(
      duePlanViolations(root, {
        relations,
        selectiveOn: ["public.guard_resume@inner_row.due_at", "pg_temp.guard_resume@other.due_at"],
      }),
    ).toEqual([]);
  });

  it("finds a missing non-leading index on a transitive FK", async () => {
    if (!client) throw new Error("missing plan client");
    await client.query(`
      CREATE TEMP TABLE guard_owner(id int PRIMARY KEY);
      CREATE TEMP TABLE guard_child(id int PRIMARY KEY, owner_id int REFERENCES guard_owner ON DELETE CASCADE);
      CREATE INDEX guard_child_owner ON guard_child(owner_id) WHERE owner_id IS NOT NULL;
      CREATE TEMP TABLE guard_grandchild(id int PRIMARY KEY, child_id int REFERENCES guard_child ON DELETE CASCADE);
      CREATE INDEX guard_grandchild_wrong ON guard_grandchild(id, child_id);
    `);
    expect(await missingFkIndexes(client, ["guard_owner"])).toEqual([
      "guard_grandchild.guard_grandchild_child_id_fkey (child_id)",
    ]);
    await client.query("CREATE INDEX guard_grandchild_child ON guard_grandchild(child_id)");
    expect(await missingFkIndexes(client, ["guard_owner"])).toEqual([]);
  });

  it("uses a unique FK subset as a point lookup and ignores INCLUDE columns", async () => {
    if (!client) throw new Error("missing plan client");
    await client.query(`
      CREATE TEMP TABLE guard_pair (id int PRIMARY KEY, group_id int, UNIQUE (id, group_id));
      CREATE TEMP TABLE guard_ref (pair_id int, group_id int, payload text,
        FOREIGN KEY (pair_id, group_id) REFERENCES guard_pair(id, group_id));
      CREATE INDEX guard_ref_wrong ON guard_ref(payload, pair_id, group_id);
      CREATE UNIQUE INDEX guard_ref_wrong_predicate ON guard_ref(pair_id) WHERE payload IS NULL;
    `);
    expect(await missingFkIndexes(client, ["guard_pair"])).toHaveLength(1);
    await client.query(
      "CREATE UNIQUE INDEX guard_ref_pair ON guard_ref(pair_id) INCLUDE (payload)",
    );
    expect(await missingFkIndexes(client, ["guard_pair"])).toEqual([]);
  });
});

describePostgres("due-work default-planner visit budgets", () => {
  let client: Client | undefined;
  let pool: Pool | undefined;
  beforeAll(async () => {
    pool = new Pool({ connectionString: postgresTestUrl() });
    client = new Client({ connectionString: postgresTestUrl() });
    await client.connect();
  });
  afterAll(async () => {
    await client?.end();
    await pool?.end();
  });

  it.each(["plain", "retry", "gave_up"] as const)(
    "bounds the full generic %s claim against 20,000 non-runnable rows",
    async (shape) => {
      if (!client || !pool) throw new Error("missing work-bound client");
      const table = `guard_${shape}`;
      const queue = pgTable(table, {
        id: integer().primaryKey(),
        due: timestamp({ withTimezone: true, mode: "date" }),
        token: text(),
        expiry: timestamp({ withTimezone: true, mode: "date" }),
        attempts: integer().notNull(),
        retry: timestamp({ withTimezone: true, mode: "date" }),
        error: text(),
        gaveUp: timestamp("gave_up", { withTimezone: true, mode: "date" }),
      });
      // Give open, delayed and exhausted rows realistic but unusable due stamps.
      const backlog = shape === "plain" ? "TIMESTAMPTZ '2031-01-01'" : "TIMESTAMPTZ '2029-01-01'";
      await client.query(`
        CREATE TEMP TABLE ${table} (
          id int PRIMARY KEY, due timestamptz, token text, expiry timestamptz,
          attempts int NOT NULL DEFAULT 0, retry timestamptz, error text, gave_up timestamptz
        );
        CREATE INDEX ${table}_due ON ${table} (greatest(due, coalesce(retry,due)), id)
          WHERE due IS NOT NULL AND token IS NULL ${shape === "gave_up" ? "AND gave_up IS NULL" : ""};
        CREATE INDEX ${table}_expiry ON ${table}(expiry) WHERE expiry IS NOT NULL;
        INSERT INTO ${table}(id, due, retry, gave_up)
        SELECT n, ${backlog},
          ${shape === "retry" ? "TIMESTAMPTZ '2031-01-01'" : "NULL"},
          ${shape === "gave_up" ? "TIMESTAMPTZ '2029-01-01'" : "NULL"}
        FROM generate_series(1, 20000) n;
        INSERT INTO ${table}(id, due, token, expiry)
        SELECT n, CASE WHEN n = 20001 THEN NULL ELSE TIMESTAMPTZ '2029-01-01' END,
          CASE WHEN n = 20001 THEN 'expired' END,
          CASE WHEN n = 20001 THEN TIMESTAMPTZ '2029-01-01' END
        FROM generate_series(20001, 20005) n;
        ANALYZE ${table};
      `);
      const db = drizzle({ client: pool, relations: appRelations });
      const claim = defineDueClaim({
        name: table,
        table: queue,
        idColumn: queue.id,
        dueColumn: queue.due,
        claimTokenColumn: queue.token,
        claimUntilColumn: queue.expiry,
        retryAttemptsColumn: queue.attempts,
        retryNotBeforeColumn: queue.retry,
        retryLastErrorColumn: queue.error,
        ...(shape === "gave_up" ? { retryGaveUpAtColumn: queue.gaveUp } : {}),
        rowLock: "update",
      });
      const { sql: statement, params } = dialectOf(db).sqlToQuery(
        claim.query(db, { at: AT, limit: BATCH }),
      );
      const root = await explain(client, statement, {
        analyzed: true,
        values: params,
        defaultPlanner: true,
      });
      expect(root["Actual Rows"]).toBe(BATCH);
      expectWorkBound(root, [table]);

      if (shape === "retry") {
        const metadata = await relationCatalog(client);
        const rule = { relations: metadata, selectiveOn: [`${table}.due`, `${table}.expiry`] };
        expect(duePlanViolations(await explain(client, statement), rule)).toEqual([]);
        await client.query(`DROP INDEX ${table}_expiry`);
        expect(duePlanViolations(await explain(client, statement), rule)).not.toEqual([]);
      }
    },
  );
});
