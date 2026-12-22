import * as planOwner from "@/server/engine/plan";
import type { RuntimePassDeps } from "@/server/scheduler/types";
import * as firstStartOwner from "@/server/task-state/seams/first-start";
import { AsyncLocalStorage } from "node:async_hooks";
import { writeFileSync } from "node:fs";
/**
 * SQL round-trip budgets for scheduler and background work, measured on real
 * PostgreSQL through `instrumentPostgresPool`:
 *
 * - one runtime pass (`claimDueWakeups` → `runRuntimePass` → `completeWakeup`)
 *   on the database clock, as the scheduler worker runs it, over a runtime
 *   connected through the real WebSocket handshake: idle at N=1 and N=50 live
 *   agents, and a pass whose every candidate is refused;
 * - due jobs to completion: task-data retention, memory-graph refresh and
 *   socket-free effects attributed by kind.
 *
 * Budgets live in `sql-budgets.ts`. `UNC_SQL_BUDGET_BASELINE=<path>` writes the
 * measured sections of `SQL_BUDGETS.md`.
 */
import { setTestDb, type AppDb } from "@/server/db/client";
import { automaticRecoveryRefusal, RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import {
  agents,
  appRelations,
  memoryChunkNeighbors,
  memoryChunks,
  pendingAgentInputs,
  runtimes,
  schedulerWakeups,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { dbNowPlus, dbNow as sqlDbNow } from "@/server/db/sql-clock";
import * as inputCapability from "@/server/engine/agent-input-capability";
import { flushBackgroundWork } from "@/server/engine/background";
import * as delivery from "@/server/engine/delivery";
import {
  defaultDormancyDeps,
  findRuntimeDormancyCandidates,
  runDormancySweep,
  runDormancySweepForTask,
} from "@/server/engine/dormancy";
import { goalResultReviewRepairKey } from "@/server/engine/goal-result-review";
import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import * as graph from "@/server/engine/memory/embedding/graph";
import {
  clearChunkGraphRefresh,
  MEMORY_GRAPH_RENEW_INTERVAL_MS,
  readChunkGraphClaim,
} from "@/server/engine/memory/embedding/graph-refresh";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { armAgentSpawnRepairInTransaction } from "@/server/engine/spawn-repair";
import { localReadySessions, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { runDueWorkJobBatch } from "@/server/scheduler/due-work";
import {
  registerSchedulerDueWorkJobs,
  taskDataRetentionColumns,
} from "@/server/scheduler/due-work-jobs";
import { armMemoryGraphWork, recordMemoryGraphDirty } from "@/server/scheduler/due-work-producers";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import { claimDueWakeups, completeWakeup, requestDispatch } from "@/server/scheduler/wakeups";
import { DORMANCY_IDLE_TTL_MS } from "@/server/task-state/dormancy-policy";
import * as dispatcher from "@/server/task-state/effects/dispatcher";
import { dbRepairPayloadSchema } from "@/server/task-state/effects/intents";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { must, waitFor } from "../helpers/assert";
import { drainDueJob } from "../helpers/drain-due-job";
import { scaffoldTask, updateTaskPolicy, type ScaffoldResult } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { armForTest, RETENTION_NOW } from "../helpers/retention-due-work";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import WebSocket from "../helpers/runtime-test-websocket";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import {
  accumulateSqlBudgetRuns,
  assertCleanTransactions,
  assertSqlBudget,
  formatSqlReport,
  inSqlPhase,
  normalizeSql,
  setSqlPhase,
  sqlCounts,
  sqlMark,
  sqlPhaseLabel,
  sqlSlice,
  sqlTarget,
  topDuplicatesCell,
  valueRange,
  writeSqlBudgetSection,
  type SqlQuery,
  type SqlSlice,
} from "../helpers/sql-budget";
import {
  seedMemoryGraphRefreshFixture,
  seedSyntheticCorpus,
  shortUndirtiedChunkIds,
} from "../helpers/synthetic-corpus";
import { seedArchivedRetentionTask } from "../helpers/task-retention-due-work";
import {
  BACKGROUND_JOB_BUDGETS,
  BACKGROUND_JOB_SLICE_BUDGETS,
  SCHEDULER_DEMAND_BASELINE,
  SCHEDULER_DEMAND_BUDGETS,
  SCHEDULER_PASS_BUDGETS,
  SCHEDULER_PASS_STAGE_BUDGETS,
  type BackgroundJobFixture,
  type SchedulerPassFixture,
} from "./sql-budgets";

const ADAPTERS = [
  {
    id: "claude" as const,
    name: "Claude",
    models: [
      { efforts: [], id: "opus" },
      { efforts: [], id: "sonnet" },
    ],
  },
];
/** `runRuntimePass` stage order (`deps.stages` default). */
const STAGES = ["maintenance", "slot-release+dormancy", "retry", "future-deadline"] as const;

const sqlOwner = new AsyncLocalStorage<string>();
type Trace = ReturnType<typeof instrumentPostgresPool>;

interface Rig {
  env: PostgresTestEnv;
  pool: Pool;
  trace: Trace;
  db: AppDb;
  server: Awaited<ReturnType<typeof startRuntimeWsTestServer>>;
  sockets: WebSocket[];
  /** SendInput frames written to any runtime socket, by agent id. */
  sendInputs: string[];
  spawnAgents: string[];
  inputTexts: string[];
  measureOwners?: boolean;
}

interface LiveOwner {
  agentId: number;
  taskId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  turnEpoch: number;
  pid: number;
  state: "working" | "idle";
}

interface PassBaseline {
  fixture: SchedulerPassFixture;
  agents: number;
  buckets: Record<string, { statements: number; transactions: number; checkouts: number }>;
  stages: Record<string, { statements: number; transactions: number }>;
  duplicates: string;
}

type TaskEffectPayload = (typeof taskEffects.$inferSelect)["payload"];

interface JobBaseline {
  fixture: BackgroundJobFixture;
  batches: { label: string; statements: number; transactions: number; checkouts: number }[];
  run: { statements: number; transactions: number; checkouts: number };
  total: { statements: number; transactions: number; checkouts: number };
  units: Record<string, number>;
  note: string;
  /** Runtime-lane effects the drain armed and left for a socket (report-only). */
  armed: { effect: string; state: string }[];
  duplicates: string;
}

describePostgres("scheduler pass and background job SQL budgets", () => {
  let rig: Rig;
  const passRows: PassBaseline[] = [];
  const jobRows: JobBaseline[] = [];
  const demandRows: DemandBaseline[] = [];

  beforeEach(async () => {
    const env = await createPostgresTestEnv({
      label: "background-sql-budget",
      schema: { kind: "app" },
    });
    const pool = env.pool(20);
    const trace = instrumentPostgresPool(pool, {
      label: () =>
        sqlPhaseLabel() +
        (rig.measureOwners && sqlOwner.getStore() ? `|owner=${sqlOwner.getStore()}` : ""),
    });
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    setTestDb(db);
    resetRuntimeConnectionsForTests();
    const server = await startRuntimeWsTestServer();
    rig = {
      env,
      pool,
      trace,
      db,
      server,
      sockets: [],
      sendInputs: [],
      spawnAgents: [],
      inputTexts: [],
    };
    const firstStart = firstStartOwner.executeCanonicalFirstStart;
    vi.spyOn(firstStartOwner, "executeCanonicalFirstStart").mockImplementation((...args) =>
      sqlOwner.run("lifecycle", () => firstStart(...args)),
    );
    const release = planOwner.releaseApprovedPlan;
    vi.spyOn(planOwner, "releaseApprovedPlan").mockImplementation((...args) =>
      sqlOwner.run("lifecycle", () => release(...args)),
    );
  }, 180_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const ws of rig.sockets) ws.terminate();
    await rig.server.close();
    resetRuntimeConnectionsForTests();
    setTestDb(null);
    await rig.env.destroy();
  });

  afterAll(() => {
    const totalFor = (name: string) =>
      demandRows.find((row) => row.fixture === name)?.total.statements;
    for (const [small, large, growth] of [
      ["runnableN1", "runnableN100", 5],
      ["mixedDrain49", "mixedDrain99", 2],
    ] as const) {
      const a = totalFor(small),
        b = totalFor(large);
      if (a !== undefined && b !== undefined)
        expect(b - a, `${small} → ${large} growth`).toBeLessThanOrEqual(growth);
    }
    const out = process.env.UNC_SQL_BUDGET_BASELINE;
    if (!out) return;
    const rows = accumulateSqlBudgetRuns<PassBaseline>(
      `${out}.scheduler-pass.runs.jsonl`,
      passRows,
    );
    if (rows.length) writeSqlBudgetSection(out, "scheduler-pass", schedulerPassMarkdown(rows));
    const demand = accumulateSqlBudgetRuns<DemandBaseline>(
      `${out}.scheduler-demand.runs.jsonl`,
      demandRows,
    );
    if (demand.length)
      writeSqlBudgetSection(out, "scheduler-demand", schedulerDemandMarkdown(demand));
    const jobs = accumulateSqlBudgetRuns<JobBaseline>(`${out}.background-jobs.runs.jsonl`, jobRows);
    if (jobs.length) writeSqlBudgetSection(out, "background-jobs", backgroundJobsMarkdown(jobs));
  });

  /* ── fixtures ── */

  async function dbNow(): Promise<Date> {
    const result = await rig.env.readCommitted<{ now: Date }>("SELECT now() AS now");
    return must(result[0], "database clock").now;
  }

  /**
   * `tasks` tasks, each a coordinator plus `workers` workers, all live on one
   * runtime: pid, incarnation and a lifecycle projection through Spawned.
   */
  async function seedLiveTasks(count: number, workers: number) {
    const db = rig.db;
    const first = await scaffoldTask(db, { withoutLifecycle: true, withWorker: false });
    const fixtures: ScaffoldResult[] = [first];
    for (let index = 1; index < count; index++)
      fixtures.push(
        await scaffoldTask(db, {
          accountId: first.accountId,
          userId: first.userId,
          withoutLifecycle: true,
          withWorker: false,
        }),
      );
    const runtime = await createTestRuntime(db, { accountId: first.accountId });
    const owners: LiveOwner[] = [];
    let pid = 4000;
    for (const fixture of fixtures) {
      await db
        .update(tasks)
        .set({ runtimeId: runtime.runtimeId })
        .where(eq(tasks.id, fixture.taskId));
      const ids = [fixture.coordinator.id];
      for (let index = 1; index <= workers; index++) {
        const [worker] = await db
          .insert(agents)
          .values({
            taskId: fixture.taskId,
            roleId: fixture.workerRoleId,
            state: "working",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: `/worktrees/${fixture.taskId}/worker-${String(index)}`,
            branchName: `worker-${String(index)}`,
            wireName: `worker-${String(index)}`,
            instanceIndex: index,
          })
          .returning();
        ids.push(must(worker, "worker").id);
      }
      for (const agentId of ids) {
        const owner: LiveOwner = {
          agentId,
          taskId: fixture.taskId,
          executionGeneration: 1,
          spawnIncarnationId: crypto.randomUUID(),
          turnEpoch: 4,
          pid: pid++,
          state: "working",
        };
        await db
          .update(agents)
          .set({
            state: "working",
            runtimeId: runtime.runtimeId,
            executionGeneration: owner.executionGeneration,
            turnIncarnationId: owner.spawnIncarnationId,
            turnEpoch: owner.turnEpoch,
            pid: owner.pid,
          })
          .where(eq(agents.id, agentId));
        await seedAgentLifecycleProjection(db, agentId);
        owners.push(owner);
      }
    }
    await db
      .update(runtimes)
      .set({ lastUsageProbeAt: new Date(), worktreeSweepDueAt: new Date(Date.now() + 3_600_000) })
      .where(eq(runtimes.id, runtime.runtimeId));
    return { fixtures, runtime, owners };
  }

  /** Real Handshake + ActiveAgents snapshot; the peer ACKs every command. */
  async function connectRuntime(
    runtime: { runtimeId: string; apiKey: string },
    owners: readonly LiveOwner[],
  ) {
    const connectionId = crypto.randomUUID();
    const streamEpoch = crypto.randomUUID();
    const ws = new WebSocket(`ws://127.0.0.1:${String(rig.server.port)}/ws/runtime`);
    rig.sockets.push(ws);
    const completed = new Set<string>();
    let stateSequence = 0;
    ws.on("message", (raw) => {
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
      const frame = JSON.parse(text) as { kind?: string; commandId?: string; signalId?: string };
      if (frame.kind === "signalAck" && frame.signalId) completed.add(frame.signalId);
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(frame);
      if (parsed.success && parsed.data.command.type === "SpawnAgent")
        rig.spawnAgents.push(parsed.data.command.agentId);
      if (parsed.success && parsed.data.command.type === "SendInput") {
        rig.sendInputs.push(parsed.data.command.agentId);
        rig.inputTexts.push(parsed.data.command.text);
      }
      if (frame.kind === "command" && frame.commandId)
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: frame.commandId,
            accepted: true,
            // The sweep reads an empty worktree listing.
            ...(parsed.success && parsed.data.command.type === "ListWorktrees"
              ? { result: { entries: [], unparsed: [], nextCursor: null } }
              : {}),
          }),
        );
      if (parsed.success && parsed.data.command.type === "SpawnAgent") {
        const command = parsed.data.command;
        const identity = {
          agentId: command.agentId,
          executionGeneration: command.executionGeneration,
          spawnIncarnationId: command.spawnIncarnationId,
          turnEpoch: 0,
        };
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "AgentSpawned",
              ...identity,
              pid: 4242,
              streamEpoch,
              stateSequence: ++stateSequence,
            }),
          ),
        );
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "AgentStateChanged",
              ...identity,
              state: { newState: "idle" },
              streamEpoch,
              stateSequence: ++stateSequence,
            }),
          ),
        );
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.send(
      JSON.stringify(
        signalEnvelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          ...runtime,
          connectionId,
          instanceId: TEST_RUNTIME_INSTANCE_ID,
          version: "test",
          capabilities: [],
          availableAdapters: ADAPTERS,
        }),
      ),
    );
    await ws.waitForAdmission();
    const snapshotId = crypto.randomUUID();
    ws.send(
      JSON.stringify(
        signalEnvelope(
          activeAgentsSignal(
            owners.map((owner) => ({
              agentId: String(owner.agentId),
              executionGeneration: owner.executionGeneration,
              spawnIncarnationId: owner.spawnIncarnationId,
              turnEpoch: owner.turnEpoch,
              state: owner.state,
              pid: owner.pid,
            })),
            connectionId,
            { streamEpoch, stateSequenceHighWater: 0 },
          ),
          snapshotId,
        ),
      ),
    );
    await waitFor(() => rig.server.idle().then(() => true), { timeout: 30_000 });
    await settle();
    const session = must(
      localReadySessions().find((s) => s.runtimeId === runtime.runtimeId),
      "local ready session after handshake",
    );
    return { ws, session, completed, streamEpoch };
  }

  async function settle(): Promise<void> {
    for (let round = 0; round < 50; round++) {
      const before = rig.trace.queries.length;
      await rig.server.settle();
      await flushBackgroundWork();
      if (rig.trace.queries.length === before) return;
    }
    throw new Error("background work did not quiesce");
  }

  /**
   * Drain the runtime's pending passes (handshake and snapshot demand) so the
   * measured pass starts from a settled runtime. Uses the same worker sequence.
   */
  async function runPass(
    session: ReturnType<typeof localReadySessions>[number],
    deps: Partial<RuntimePassDeps> = {},
  ) {
    const [wakeup] = await inSqlPhase("claim", () =>
      claimDueWakeups(rig.db, { localSessions: [session], limit: 1 }),
    );
    if (!wakeup) return null;
    const outcome = await inSqlPhase("pass", () =>
      runRuntimePass(wakeup, {
        ...deps,
        db: rig.db,
        beforeStage: async (index) => {
          setSqlPhase(`pass/${String(index)} ${must(STAGES[index - 1], "stage name")}`);
          await Promise.resolve();
        },
        afterStage: async () => {
          setSqlPhase("pass/boundary");
          await Promise.resolve();
        },
      }),
    );
    await inSqlPhase("complete", () =>
      completeWakeup(rig.db, wakeup.runtimeId, wakeup.leaseToken, {
        nextDueAt: outcome.nextDueAt,
        selfRearm: outcome.selfRearm,
        continuation: outcome.continuation,
        selfRearmWhenDue: true,
        failed: false,
      }),
    );
    return outcome;
  }

  /**
   * Run worker-shaped passes until two consecutive passes issue the same
   * statements: handshake and snapshot demand is settled and the next pass is
   * the steady state the budget measures.
   */
  async function quiescePasses(session: ReturnType<typeof localReadySessions>[number]) {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E_DB", "");
    let previous: string | null = null;
    try {
      for (let index = 0; index < 20; index++) {
        await requestDispatch(rig.db, session.runtimeId);
        rig.trace.start();
        const start = sqlMark(rig.trace);
        await runPass(session);
        await settle();
        rig.trace.stop();
        const fingerprint = sqlSlice(rig.trace, start)
          .queries.map((q) => normalizeSql(q.sql))
          .join("\n");
        if (fingerprint === previous) return;
        previous = fingerprint;
      }
      throw new Error("runtime passes did not reach a steady state");
    } finally {
      vi.unstubAllEnvs();
    }
  }

  function auditSlice(name: string, slice: SqlSlice) {
    const path = process.env.UNC_SQL_BUDGET_AUDIT;
    if (path) writeFileSync(`${path}.background-${name}.json`, JSON.stringify(slice));
  }

  /** One worker-shaped pass at the database clock with periodic dormancy enabled. */
  async function measurePass(
    fixture: SchedulerPassFixture,
    session: ReturnType<typeof localReadySessions>[number],
    agentCount: number,
  ) {
    await requestDispatch(rig.db, session.runtimeId);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E_DB", "");
    rig.trace.start();
    const start = sqlMark(rig.trace);
    let outcome: Awaited<ReturnType<typeof runPass>>;
    try {
      outcome = await runPass(session);
      await settle();
    } finally {
      rig.trace.stop();
      vi.unstubAllEnvs();
    }
    expect(outcome).not.toBeNull();
    const slice = sqlSlice(rig.trace, start);
    const bucket = (prefix: string) => ({
      queries: slice.queries.filter((q) => (q.label ?? "").startsWith(prefix)),
      checkouts: slice.checkouts.filter((c) => (c.label ?? "").startsWith(prefix)),
    });
    const buckets = {
      claim: bucket("claim"),
      pass: bucket("pass"),
      complete: bucket("complete"),
      settled: {
        queries: slice.queries.filter((q) => !/^(claim|pass|complete)/.test(q.label ?? "")),
        checkouts: slice.checkouts.filter((c) => !/^(claim|pass|complete)/.test(c.label ?? "")),
      },
      total: slice,
    };
    auditSlice(`pass-${fixture}`, slice);
    const caps = slice.queries.filter((q) =>
      /SELECT set_config\('lock_timeout',\s*CASE/.test(q.sql),
    );
    const freshVeto = fixture === "vetoedN1" || fixture === "vetoedN50";
    expect(caps).toHaveLength(freshVeto ? 2 : 1);
    expect(caps.map((q) => q.label)).toEqual([
      "pass",
      ...(freshVeto ? ["pass/2 slot-release+dormancy"] : []),
    ]);
    const label = `scheduler pass ${fixture}`;
    console.log(formatSqlReport(label, slice.queries, { checkouts: slice.checkouts }));
    assertCleanTransactions(label, slice.queries);
    const budgets = SCHEDULER_PASS_BUDGETS[fixture];
    for (const [name, b] of Object.entries(buckets))
      assertSqlBudget(
        `${label} ${name}`,
        b.queries,
        budgets[name as keyof typeof budgets],
        b.checkouts,
      );
    const stageKey = (query: { label?: string }) =>
      (query.label ?? "pass").replace(/^pass\/?/, "") || "entry";
    const stageQueries = new Map<string, typeof slice.queries>();
    for (const query of buckets.pass.queries) {
      const key = stageKey(query);
      stageQueries.set(key, [...(stageQueries.get(key) ?? []), query]);
    }
    const stageBudgets = SCHEDULER_PASS_STAGE_BUDGETS[fixture];
    for (const [key, queries] of stageQueries)
      assertSqlBudget(`${label} stage ${key}`, queries, stageBudgets[key]);
    const stages: PassBaseline["stages"] = Object.fromEntries(
      [...stageQueries].map(([key, queries]) => [key, pick(sqlCounts(queries))]),
    );
    passRows.push({
      fixture,
      agents: agentCount,
      buckets: Object.fromEntries(
        Object.entries(buckets).map(([name, b]) => [
          name,
          { ...pick(sqlCounts(b.queries)), checkouts: b.checkouts.length },
        ]),
      ),
      stages,
      duplicates: topDuplicatesCell(buckets.pass.queries),
    });
    console.log("SCHEDULER_PASS_SQL", JSON.stringify({ fixture, agentCount, stages }));
    return { slice, buckets, stages };
  }

  /** Closed demand accounting, including settled work, against approved gates. */
  async function measureDemand(
    fixture: string,
    session: ReturnType<typeof localReadySessions>[number],
  ) {
    await requestDispatch(rig.db, session.runtimeId);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MCP_SESSION_JWT_SECRET", "demand-fixture-secret-at-least-16-chars");
    vi.stubEnv("UNC_PUBLIC_URL", "http://127.0.0.1:3000");
    vi.stubEnv("E2E_DB", "");
    rig.measureOwners = true;
    rig.trace.start();
    const start = sqlMark(rig.trace);
    try {
      expect(
        await waitFor(() => runPass(session), { timeout: 5_000, interval: 50 }),
      ).not.toBeNull();
      await settle();
    } finally {
      rig.trace.stop();
      vi.unstubAllEnvs();
    }
    const slice = sqlSlice(rig.trace, start);
    rig.measureOwners = false;
    auditSlice(`demand-${fixture}`, slice);
    const ownerLabels = new Map<{ label?: string }, string | undefined>(
      [...slice.queries, ...slice.checkouts].map((entry) => [
        entry,
        entry.label?.split("|owner=")[1],
      ]),
    );
    for (const entry of [...slice.queries, ...slice.checkouts])
      entry.label = entry.label?.split("|owner=")[0];
    assertCleanTransactions(fixture, slice.queries);
    const labels = [...new Set(slice.queries.map((q) => q.label ?? "settled"))];
    const counts = (prefix?: string) => {
      const queries =
        prefix === undefined
          ? slice.queries
          : slice.queries.filter((q) => (q.label ?? "settled") === prefix);
      const checkouts =
        prefix === undefined
          ? slice.checkouts
          : slice.checkouts.filter((q) => (q.label ?? "settled") === prefix);
      return { ...pick(sqlCounts(queries)), checkouts: checkouts.length };
    };
    const ownerFor = (entry: { label?: string }, inTransaction = false) =>
      ownerLabels.get(entry) === "lifecycle"
        ? "lifecycle"
        : ownerLabels.get(entry) === "allocation" && inTransaction
          ? "allocationTx"
          : /pass\/[34] /.test(entry.label ?? "")
            ? "preparation"
            : "other";
    const owners: NonNullable<DemandBaseline["owners"]> = {};
    for (const owner of ["preparation", "allocationTx", "lifecycle", "other"]) {
      const queries = slice.queries.filter(
        (query) => ownerFor(query, query.transaction !== null) === owner,
      );
      owners[owner] = {
        ...pick(sqlCounts(queries)),
        checkouts: slice.checkouts.filter((checkout) => ownerFor(checkout) === owner).length,
      };
    }
    // A root allocation transaction checks out once; its autocommit prelude
    // remains preparation. Nested savepoints do not add checkouts.
    const allocationCheckouts = must(owners.allocationTx, "allocation").transactions;
    must(owners.allocationTx, "allocation").checkouts = allocationCheckouts;
    must(owners.preparation, "preparation").checkouts -= allocationCheckouts;
    const row: DemandBaseline = {
      fixture,
      owners,
      lifecycleInClaims: slice.queries.filter(
        (query) => query.label === "pass/3 claims" && ownerLabels.get(query) === "lifecycle",
      ).length,
      total: counts(),
      stages: Object.fromEntries(labels.map((label) => [label, counts(label)])),
      // The preflight selects both the dormant-owner array and the pending head.
      dispatchCapacityReads: slice.queries.filter(
        (q) =>
          (q.label ?? "").startsWith("pass/4 dispatch") &&
          q.sql.includes('AS "quotaBlocked"') &&
          q.sql.includes('AS "reservedCount"'),
      ).length,
      preflights: slice.queries.filter((q) =>
        q.sql.includes("ARRAY(SELECT d.task_id FROM task_states d"),
      ).length,
    };
    console.log("SCHEDULER_DEMAND_SQL", JSON.stringify(row));
    if (fixture === "mixedDrain49" || fixture === "mixedDrain99") {
      const caps = slice.queries.filter((q) =>
        /SELECT set_config\('lock_timeout',\s*CASE/.test(q.sql),
      );
      expect(caps).toHaveLength(3);
      expect(caps.filter((q) => q.label === "pass/1 maintenance")).toHaveLength(2);
      // Claim and final-send are independent mutable input-authority cuts.
      const readiness = slice.queries.filter(
        (q) => q.sql.startsWith("SELECT ((") && q.sql.trimEnd().endsWith("AS ready"),
      );
      expect(readiness).toHaveLength(2);
      expect(new Set(readiness.map((q) => q.transaction)).size).toBe(2);
      for (const [index, read] of readiness.entries()) {
        expect(read.label).toBe("pass/1 maintenance");
        expect(read.transaction).not.toBeNull();
        const transaction = slice.queries.filter((q) => q.transaction === read.transaction);
        const before = transaction.slice(0, transaction.indexOf(read));
        for (const [table, lock] of [
          ["runtimes", "for no key update"],
          ["tasks", "for no key update"],
          ["task_states", "for update"],
          ["agents", 'for update of "agents"'],
        ] as const)
          expect(
            before.some((q) => q.sql.includes(`from "${table}"`) && q.sql.includes(lock)),
          ).toBe(true);
        const pendingLock = transaction.findIndex(
          (q) =>
            q.sql.includes('from "pending_agent_inputs"') &&
            q.sql.includes('for update of "pending_agent_inputs"'),
        );
        expect(pendingLock).toBeGreaterThanOrEqual(0);
        if (index === 0) expect(transaction.indexOf(read)).toBeLessThan(pendingLock);
        else expect(transaction.indexOf(read)).toBeGreaterThan(pendingLock);
      }
      expect(
        slice.queries.filter(
          (q) => q.sql.includes("requested_pause_stop") || q.sql.includes("requested_pause_owner"),
        ),
      ).toEqual([]);

      // One batched pending-input claim update; both fenced claim transactions
      // and their journals remain in the raw 63/6/20 budget.
      expect(
        slice.queries.filter((q) =>
          q.sql.startsWith('update "pending_agent_inputs" set "dispatch_claimed_at"'),
        ),
      ).toHaveLength(1);
    }
    assertDemandBudget(row);
    if (fixture === "claimedStart") expect(row.lifecycleInClaims).toBe(57);
    // Historical observations remain independent of regression gates.
    const baseline = SCHEDULER_DEMAND_BASELINE[fixture];
    if (baseline) console.log("SCHEDULER_DEMAND_PREVIOUS", fixture, baseline.total);
    demandRows.push(row);
    console.log(formatSqlReport(fixture, slice.queries, { checkouts: slice.checkouts }));
    return row;
  }

  it("demand: ownerless claimed-row backstop", async () => {
    const { runtime, owners } = await seedLiveTasks(1, 0);
    const owner = must(owners[0], "claimed recipient");
    const { session } = await connectRuntime(runtime, owners);
    await quiescePasses(session);
    const id = ulid();
    const attempt = ulid();
    await rig.db.insert(pendingAgentInputs).values({
      id,
      taskId: owner.taskId,
      targetAgentId: owner.agentId,
      payload: "claimed notice",
      kind: "review_notice",
      dispatchClaimedAt: new Date(),
      deliveryAttemptId: attempt,
      sentSpawnIncarnationId: owner.spawnIncarnationId,
    });
    const row = await measureDemand("claimedRowBackstop", session);
    expect(row.preflights).toBe(1);
    expect(rig.sendInputs).toEqual([]);
    const [input] = await rig.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, id));
    expect(input?.deliveryAttemptId).toBe(attempt);
  }, 180_000);

  for (const blockedCount of [49, 99])
    it(`demand: mixed drain with ${String(blockedCount)} vetoed recipients`, async () => {
      const { runtime, owners } = await seedLiveTasks(1, blockedCount);
      const eligible = must(owners[0], "eligible");
      const blocked = owners.slice(1);
      await rig.db
        .update(agents)
        .set({
          state: "errored",
          pid: null,
          retryReason: "quota_exceeded",
          retryNotBefore: new Date(Date.now() + 3_600_000),
        })
        .where(
          inArray(
            agents.id,
            blocked.map((o) => o.agentId),
          ),
        );
      const { session } = await connectRuntime(runtime, [eligible]);
      await quiescePasses(session);
      for (const owner of owners)
        await rig.db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: owner.taskId,
          targetAgentId: owner.agentId,
          payload: "demand notice",
          kind: "review_notice",
        });
      await measureDemand(`mixedDrain${String(blockedCount)}`, session);
      expect(rig.sendInputs).toEqual([String(eligible.agentId)]);
      const rows = await rig.db
        .select()
        .from(pendingAgentInputs)
        .where(
          inArray(
            pendingAgentInputs.targetAgentId,
            blocked.map((o) => o.agentId),
          ),
        );
      expect(rows).toHaveLength(blockedCount);
      expect(rows.every((r) => r.dispatchClaimedAt === null)).toBe(true);
    }, 300_000);

  it("demand: ownerless and runtime drain overlap", async () => {
    const { runtime, owners } = await seedLiveTasks(1, 0);
    const owner = must(owners[0], "recipient");
    const { session } = await connectRuntime(runtime, owners);
    await quiescePasses(session);
    // A dreaming recipient retains ordinary input for its next ordinary turn.
    await rig.db
      .update(agents)
      .set({ dreamingRequestedAt: new Date() })
      .where(eq(agents.id, owner.agentId));
    await rig.db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId: owner.taskId,
      targetAgentId: owner.agentId,
      payload: "ordinary notice",
      kind: "review_notice",
    });
    const row = await measureDemand("overlappingDrains", session);
    expect(row.preflights).toBe(1);
    expect(rig.sendInputs).toEqual([]);
    const rows = await rig.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, owner.agentId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dispatchClaimedAt).toBeNull();
  }, 180_000);

  it.each([
    { busy: false, count: 33 },
    { busy: true, count: 33 },
    { busy: false, count: 161 },
  ])(
    "bounded recipient backlog continues without failure backoff (%j)",
    async ({ busy, count }) => {
      const { runtime, owners } = await seedLiveTasks(1, 0);
      const owner = must(owners[0], "recipient");
      const { session } = await connectRuntime(runtime, owners);
      await quiescePasses(session);
      const { drainLaneTestHooks } = await import("@/server/engine/pending-input-drain-lanes");
      const held = barrier(),
        release = barrier(),
        entered = barrier();
      const previousExit = drainLaneTestHooks.beforeLaneExit;
      const ensure = delivery.ensurePendingInputsDrainable;
      let pass: ReturnType<typeof runPass> | undefined;
      try {
        if (busy) {
          drainLaneTestHooks.beforeLaneExit = async (id) => {
            if (id === owner.agentId) {
              drainLaneTestHooks.beforeLaneExit = previousExit;
              held.release();
              await release.wait;
            }
          };
          await ensure(rig.db, owner.agentId);
          await held.wait;
        }
        const entries = vi
          .spyOn(delivery, "ensurePendingInputsDrainable")
          .mockImplementation((...args) => {
            entered.release();
            return ensure(...args);
          });
        const now = await dbNow();
        const texts = Array.from({ length: count }, (_, index) => `backlog FIFO ${index}`);
        await rig.db.insert(pendingAgentInputs).values(
          texts.map((payload, index) => ({
            id: ulid(),
            taskId: owner.taskId,
            targetAgentId: owner.agentId,
            payload,
            kind: "review_notice" as const,
            createdAt: new Date(now.getTime() + index),
          })),
        );
        await requestDispatch(rig.db, session.runtimeId);
        pass = waitFor(() => runPass(session), { timeout: 5000, interval: 50 });
        if (busy) {
          await Promise.race([
            entered.wait,
            pass.then(() => {
              throw new Error("ownerless drain did not wait for its lane");
            }),
          ]);
          release.release();
        }
        const prefixes = Array.from({ length: Math.ceil(count / 16) }, (_, index) =>
          Math.min(count, (index + 1) * 16),
        );
        let scheduledWaiting = 0;
        for (const [index, expectedFrames] of prefixes.entries()) {
          const outcome = must(await pass, "worker-shaped pass");
          await settle();
          expect(rig.inputTexts).toEqual(texts.slice(0, expectedFrames));
          expect(entries).toHaveBeenCalledTimes(index + 1);
          const remaining = await rig.db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.targetAgentId, owner.agentId),
                isNull(pendingAgentInputs.dispatchClaimedAt),
              ),
            );
          expect(remaining).toHaveLength(count - expectedFrames);
          expect(outcome.more).toBe(index < prefixes.length - 1);
          if (index < prefixes.length - 1) {
            expect(outcome.continuation).toBe(true);
            expect(outcome.selfRearm).toBe(true);
            const [wake] = await rig.db
              .select()
              .from(schedulerWakeups)
              .where(eq(schedulerWakeups.runtimeId, runtime.runtimeId));
            const delay = Math.max(
              0,
              must(wake?.dueAt, "durable drain follow-up").getTime() - (await dbNow()).getTime(),
            );
            scheduledWaiting += delay;
            expect(delay).toBe(0);
            expect(wake?.retryNotBefore).toBeNull();
            expect(wake?.attempts).toBe(0);
            // No producer wake: claim only the continuation persisted by completion.
            pass = waitFor(() => runPass(session), { timeout: 5000, interval: 50 });
          }
        }
        expect(new Set(rig.inputTexts).size).toBe(count);
        expect(scheduledWaiting).toBeLessThanOrEqual(1000 * prefixes.length);
        console.log("RECIPIENT_CONTINUATION", { count, passes: prefixes.length, scheduledWaiting });
      } finally {
        release.release();
        drainLaneTestHooks.beforeLaneExit = previousExit;
        if (pass) await Promise.allSettled([pass]);
      }
    },
    180_000,
  );

  it.each([64, 600])(
    "terminal-removal progress reaches the eligible tail behind %s stale notices within two passes",
    async (staleCount) => {
      const { runtime, owners } = await seedLiveTasks(1, 0);
      const owner = must(owners[0], "recipient");
      const { session } = await connectRuntime(runtime, owners);
      await quiescePasses(session);
      const entries = vi.spyOn(delivery, "ensurePendingInputsDrainable");
      const now = await dbNow();
      const ids = Array.from({ length: staleCount + 1 }, () => ulid());
      await rig.db.insert(pendingAgentInputs).values(
        ids.map((id, index) => ({
          id,
          taskId: owner.taskId,
          targetAgentId: owner.agentId,
          kind: "review_notice" as const,
          payload: index === staleCount ? "eligible tail" : "obsolete plan notice",
          notificationId: index === staleCount ? null : `plan-approval:missing-${index}`,
          createdAt: new Date(now.getTime() + index),
        })),
      );
      await requestDispatch(rig.db, runtime.runtimeId);
      let passes = 0;
      const delivered = () => rig.inputTexts.includes("eligible tail");
      while (!delivered() && passes < 2) {
        const outcome = must(await runPass(session), "durable recipient pass");
        passes++;
        await settle();
        expect(entries).toHaveBeenCalledTimes(passes);
        if (!delivered()) {
          expect(outcome.more).toBe(true);
          expect(outcome.continuation).toBe(true);
          const [wake] = await rig.db
            .select()
            .from(schedulerWakeups)
            .where(eq(schedulerWakeups.runtimeId, runtime.runtimeId));
          expect(wake?.attempts).toBe(0);
          expect(wake?.retryNotBefore).toBeNull();
          expect(must(wake?.dueAt, "removal follow-up").getTime()).toBeLessThanOrEqual(
            (await dbNow()).getTime(),
          );
        }
      }
      expect(rig.inputTexts).toEqual(["eligible tail"]);
      expect(
        await rig.db
          .select()
          .from(pendingAgentInputs)
          .where(inArray(pendingAgentInputs.id, ids.slice(0, -1))),
      ).toEqual([]);
      console.log("STALE_PREFIX_CONTINUATION", { staleCount, passes });
    },
    300_000,
  );

  it("recipient veto waits until retry is due and preserves the FIFO head", async () => {
    const { runtime, owners } = await seedLiveTasks(1, 0);
    const owner = must(owners[0], "recipient");
    const { session } = await connectRuntime(runtime, owners);
    await quiescePasses(session);
    const now = await dbNow();
    await rig.db
      .update(agents)
      .set({ retryNotBefore: new Date(now.getTime() + 3_600_000), retryReason: "quota_exceeded" })
      .where(eq(agents.id, owner.agentId));
    for (const [index, text] of ["first FIFO notice", "second FIFO notice"].entries())
      await rig.db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: owner.taskId,
        targetAgentId: owner.agentId,
        payload: text,
        kind: "review_notice",
        createdAt: new Date(now.getTime() + index),
      });
    const blocked = await measureDemand("retryVetoBeforeDue", session);
    expect(blocked.preflights).toBe(0);
    expect(rig.sendInputs).toEqual([]);
    await rig.db
      .update(agents)
      .set({ retryNotBefore: new Date(now.getTime() - 1000) })
      .where(eq(agents.id, owner.agentId));
    await measureDemand("retryVetoDue", session);
    expect(rig.inputTexts[0]).toContain("first FIFO notice");
    expect(rig.inputTexts[1]).toContain("second FIFO notice");
    const rows = await rig.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, owner.agentId));
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.dispatchClaimedAt !== null)).toBe(true);
  }, 180_000);

  it("recipient SQL veto preserves retired removal and dormant repair candidates", async () => {
    const { runtime, owners, fixtures } = await seedLiveTasks(1, 1);
    const retired = must(owners[1], "retired worker");
    const coordinator = must(owners[0], "coordinator");
    const { session } = await connectRuntime(runtime, [coordinator]);
    await quiescePasses(session);
    await rig.db
      .update(agents)
      .set({
        state: "errored",
        pid: null,
        intentionalStopAt: new Date(),
        stopReason: RETIRED_STOP_REASON,
        retryNotBefore: new Date(Date.now() + 3_600_000),
      })
      .where(eq(agents.id, retired.agentId));
    await rig.db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId: retired.taskId,
      targetAgentId: retired.agentId,
      payload: "retired notice",
      kind: "review_notice",
    });
    await measureDemand("retiredRecipientRepair", session);
    expect(
      await rig.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, retired.agentId)),
    ).toEqual([]);
    for (const [flags, expected] of [
      [{}, false],
      [{ stopReason: "manual_replacement:next" }, true],
      [{ errorType: "spawn_failed" }, true],
      [{ errorType: "repo_not_ready" }, true],
      [{ errorType: "code_target_spawn_refused" }, true],
      [{ state: "dreaming", pid: null }, true],
      [{ dreamingRequestedAt: new Date(), pid: null }, true],
      [{ dreamingRequestedAt: new Date() }, false],
      [
        {
          stopReason: RETIRED_STOP_REASON,
          intentionalStopAt: new Date(),
          errorType: "spawn_failed",
        },
        false,
      ],
      [{ validatorRecycleToken: "repair-token", errorType: "spawn_failed" }, false],
    ] satisfies [Partial<typeof agents.$inferInsert>, boolean][]) {
      await rig.db
        .update(agents)
        .set({
          state: "working",
          pid: 99,
          stopReason: null,
          errorType: null,
          intentionalStopAt: null,
          retryNotBefore: null,
          dreamingRequestedAt: null,
          validatorRecycleToken: null,
          validatorRecycleStopConfirmedAt: null,
          ...flags,
        })
        .where(eq(agents.id, retired.agentId));
      const candidates = await rig.db.execute<{ wait: boolean }>(sql`
        SELECT ${inputCapability.waitOnlyRecipientSql()} AS wait
        FROM ${agents} WHERE ${agents.id} = ${retired.agentId}
      `);
      expect(candidates.rows[0]?.wait, JSON.stringify(flags)).toBe(expected);
    }
    await rig.db
      .update(agents)
      .set({
        state: "errored",
        pid: null,
        stopReason: RETIRED_STOP_REASON,
        intentionalStopAt: new Date(),
        errorType: null,
        validatorRecycleToken: null,
        dreamingRequestedAt: null,
        retryNotBefore: new Date(Date.now() + 3_600_000),
      })
      .where(eq(agents.id, retired.agentId));
    const task = must(fixtures[0], "owner");
    await rig.db
      .update(taskStates)
      .set({ phase: "assess", assessMode: "dormant" })
      .where(eq(taskStates.taskId, task.taskId));
    await rig.db
      .update(agents)
      .set({ retryNotBefore: new Date(Date.now() + 3_600_000) })
      .where(eq(agents.id, coordinator.agentId));
    await rig.db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId: task.taskId,
      targetAgentId: coordinator.agentId,
      payload: "dormant notice",
      kind: "review_notice",
    });
    const candidates = await rig.db
      .select({ id: agents.id })
      .from(pendingAgentInputs)
      .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
      .where(sql`NOT ${inputCapability.waitOnlyRecipientSql()}`);
    expect(candidates.map((row) => row.id)).toContain(coordinator.agentId);
    const repaired = await measureDemand("dormantRecipientRepair", session);
    expect(repaired.preflights).toBeGreaterThan(0);
  }, 180_000);

  it("idle pass with one live agent", async () => {
    const { runtime, owners } = await seedLiveTasks(1, 0);
    const { session } = await connectRuntime(runtime, owners);
    await quiescePasses(session);
    const measured = await measurePass("idleN1", session, owners.length);
    expect(rig.sendInputs).toEqual([]);
    expect(measured.buckets.pass.queries.length).toBeGreaterThan(0);
  }, 180_000);

  it("idle pass with fifty live agents across ten tasks", async () => {
    const { runtime, owners } = await seedLiveTasks(10, 4);
    expect(owners).toHaveLength(50);
    const { session } = await connectRuntime(runtime, owners);
    await quiescePasses(session);
    await measurePass("idleN50", session, owners.length);
    expect(rig.sendInputs).toEqual([]);
  }, 300_000);

  /**
   * `taskCount` tasks; per task a working coordinator, a quota-delayed worker
   * holding an input, an idle-past-TTL worker with a live spawn request, and
   * `extraWorkers` working workers. Every candidate is refused.
   */
  async function vetoedPass(
    fixture: "vetoedN1" | "vetoedN50" | "vetoedWarmN1" | "vetoedWarmN50",
    taskCount: number,
    extraWorkers: number,
  ) {
    const warm = fixture.startsWith("vetoedWarm");
    const { fixtures, runtime, owners } = await seedLiveTasks(taskCount, 2 + extraWorkers);
    // Per task: worker-1 is in quota recovery (not live) and holds an input;
    // worker-2 is idle past the process TTL with a live spawn request.
    const blocked = fixtures.map((f) =>
      must(owners.filter((o) => o.taskId === f.taskId)[1], "blocked worker"),
    );
    const idleVetoed = fixtures.map((f) =>
      must(owners.filter((o) => o.taskId === f.taskId)[2], "idle worker"),
    );
    for (const owner of idleVetoed) owner.state = "idle";
    const live = owners.filter((o) => !blocked.includes(o));
    for (const owner of blocked)
      await rig.db
        .update(agents)
        .set({ state: "errored", pid: null })
        .where(eq(agents.id, owner.agentId));
    const { session } = await connectRuntime(runtime, live);
    await quiescePasses(session);

    const now = await dbNow();
    const blockedIds = blocked.map((o) => o.agentId);
    const idleIds = idleVetoed.map((o) => o.agentId);
    await rig.db
      .update(agents)
      .set({
        state: "errored",
        pid: null,
        retryReason: "quota_exceeded",
        retryNotBefore: new Date(now.getTime() + 3_600_000),
      })
      .where(inArray(agents.id, blockedIds));
    for (const owner of blocked)
      await rig.db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: owner.taskId,
        targetAgentId: owner.agentId,
        payload: "blocked recipient notice",
        kind: "review_notice",
      });
    await rig.db
      .update(agents)
      .set({ runtimeIdleSince: new Date(now.getTime() - 2 * IDLE_AGENT_PROCESS_TTL_MS) })
      .where(inArray(agents.id, idleIds));
    for (const owner of idleVetoed)
      await rig.db.transaction(async (tx) => {
        expect(
          await armAgentSpawnRepairInTransaction(tx, {
            taskId: owner.taskId,
            agentId: owner.agentId,
            executionGeneration: owner.executionGeneration,
          }),
        ).not.toBeNull();
      });
    await settle();
    // Quiet for longer than the dormancy TTL, with a working coordinator.
    await rig.db
      .update(tasks)
      .set({
        updatedAt: new Date(now.getTime() - 2 * DORMANCY_IDLE_TTL_MS),
        dormancyBlockedReason: null,
      })
      .where(
        inArray(
          tasks.id,
          fixtures.map((f) => f.taskId),
        ),
      );
    const taskIds = fixtures.map((f) => f.taskId);
    const readReasons = async () =>
      new Map(
        (
          await rig.db
            .select({ id: tasks.id, reason: tasks.dormancyBlockedReason })
            .from(tasks)
            .where(inArray(tasks.id, taskIds))
        ).map((row) => [row.id, row.reason]),
      );
    // Warm: one unmeasured pass records every refusal first.
    if (warm) {
      await plainPass(session);
      for (const reason of (await readReasons()).values()) expect(reason).not.toBeNull();
    }
    const reasonsBefore = await readReasons();
    const stopEffectsBefore = await runtimeStopEffects(idleIds);

    const capability = inputCapability.agentInputCapabilityForTask;
    // Keyed by spawn incarnation: the capability input carries no agent id.
    const decisions = new Map<string, string>();
    vi.spyOn(inputCapability, "agentInputCapabilityForTask").mockImplementation(
      async (db, agent, runtimeRow) => {
        const decided = await capability(db, agent, runtimeRow);
        if (agent.turnIncarnationId) decisions.set(agent.turnIncarnationId, decided.capability);
        return decided;
      },
    );
    const measured = await measurePass(fixture, session, owners.length);

    // Blocked recipients: vetoed in SQL, so never reached by a capability decision; row unclaimed.
    for (const owner of blocked) expect(decisions.has(owner.spawnIncarnationId)).toBe(false);
    const blockedRows = await rig.db.select().from(agents).where(inArray(agents.id, blockedIds));
    for (const row of blockedRows) {
      expect(automaticRecoveryRefusal(row, now)).toBe("quota_delay");
      expect(row.state).toBe("errored");
      expect(row.retryNotBefore?.getTime()).toBe(now.getTime() + 3_600_000);
    }
    const inputs = await rig.db
      .select()
      .from(pendingAgentInputs)
      .where(inArray(pendingAgentInputs.targetAgentId, blockedIds));
    expect(inputs).toHaveLength(blocked.length);
    for (const input of inputs) expect(input.dispatchClaimedAt).toBeNull();
    expect(rig.sendInputs).toEqual([]);

    // Idle-park vetoes: refused in SQL, so no candidate row and no locked recheck.
    const stage1 = measured.buckets.pass.queries.filter((q) =>
      (q.label ?? "").startsWith("pass/1 "),
    );
    // The maintenance probe carries the same veto; no sweep scan runs behind it.
    const candidateScans = stage1.filter(
      (q) =>
        q.sql.includes('"runtime_idle_since" <= ') &&
        /from "agents"/i.test(q.sql) &&
        !q.sql.includes("AS effects_at"),
    );
    expect(candidateScans.reduce((rows, q) => rows + (q.rowCount ?? 0), 0)).toBe(0);
    expect(await runtimeStopEffects(idleIds)).toEqual(stopEffectsBefore);
    const idleRows = await rig.db.select().from(agents).where(inArray(agents.id, idleIds));
    for (const row of idleRows) {
      expect(row.state).toBe("idle");
      expect(row.intentionalStopAt).toBeNull();
    }

    // Dormancy: every quiet task evaluated and refused with a recorded reason.
    const taskRows = await rig.db
      .select({
        id: tasks.id,
        reason: tasks.dormancyBlockedReason,
        parkedAt: tasks.dormancyStartedAt,
      })
      .from(tasks)
      .where(
        inArray(
          tasks.id,
          fixtures.map((f) => f.taskId),
        ),
      );
    for (const row of taskRows) {
      expect(row.reason).not.toBeNull();
      expect(row.parkedAt).toBeNull();
      if (warm) expect(row.reason).toBe(reasonsBefore.get(row.id));
    }
    const stage2 = measured.buckets.pass.queries.filter((q) =>
      (q.label ?? "").startsWith("pass/2 "),
    );
    // A recorded refusal costs nothing; first refusals are one batch write.
    const taskWrites = stage2.filter((q) => /^\s*update "tasks"/i.test(q.sql));
    expect(taskWrites).toHaveLength(warm ? 0 : 1);
    console.log(
      "SCHEDULER_VETOES",
      JSON.stringify({
        fixture,
        blocked: blocked.length,
        idleVetoed: idleIds.length,
        dormancy: taskRows.map((row) => row.reason),
      }),
    );
    return { fixtures, session, blocked, idleIds, decisions, reasons: readReasons };
  }

  /**
   * An unmeasured worker-shaped pass with periodic dormancy enabled. A pass
   * that re-armed itself backs the wakeup off briefly, so the claim retries.
   */
  async function plainPass(session: ReturnType<typeof localReadySessions>[number]) {
    await requestDispatch(rig.db, session.runtimeId);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E_DB", "");
    try {
      const outcome = await waitFor(() => runPass(session), { timeout: 5_000, interval: 100 });
      await settle();
      return outcome;
    } finally {
      vi.unstubAllEnvs();
    }
  }

  async function allRuntimeStops(agentIds: number[]) {
    return rig.db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.effectKind, "runtime_stop"),
          inArray(
            taskEffects.agentId,
            agentIds.map((id) => String(id)),
          ),
        ),
      );
  }

  it("vetoed pass, one task: one blocked recipient, idle-park veto and dormancy refusal", async () => {
    await vetoedPass("vetoedN1", 1, 0);
  }, 180_000);

  it("vetoed pass: blocked recipients, idle-park vetoes and dormancy refusals", async () => {
    await vetoedPass("vetoedN50", 10, 2);
    // First refusals for ten tasks cost at most twenty statements more than for one.
    const total = (fixture: SchedulerPassFixture) =>
      must(passRows.findLast((row) => row.fixture === fixture)?.buckets.total, fixture).statements;
    if (passRows.some((row) => row.fixture === "vetoedN1"))
      expect(total("vetoedN50") - total("vetoedN1")).toBeLessThanOrEqual(20);
  }, 300_000);

  it("warm vetoed pass, one task: every veto and refusal already recorded", async () => {
    const vetoed = await vetoedPass("vetoedWarmN1", 1, 0);
    const [blocked] = vetoed.blocked;
    const [fixture] = vetoed.fixtures;
    const idleId = must(vetoed.idleIds[0], "idle worker");
    if (!blocked || !fixture) throw new Error("vetoed fixture");

    // A second warm pass: still vetoed, refusal preserved.
    const reason = (await vetoed.reasons()).get(fixture.taskId);
    await plainPass(vetoed.session);
    expect(vetoed.decisions.has(blocked.spawnIncarnationId)).toBe(false);
    expect((await vetoed.reasons()).get(fixture.taskId)).toBe(reason);

    // The coordinator settles: its refusal no longer holds, so the quiet task is evaluated again.
    await rig.db.update(agents).set({ state: "idle" }).where(eq(agents.id, fixture.coordinator.id));
    await rig.db
      .update(tasks)
      .set({ updatedAt: new Date((await dbNow()).getTime() - 2 * DORMANCY_IDLE_TTL_MS) })
      .where(eq(tasks.id, fixture.taskId));
    await plainPass(vetoed.session);
    expect((await vetoed.reasons()).get(fixture.taskId)).not.toBe(reason);

    // Quota recovery due: the next pass reaches the recipient.
    await rig.db
      .update(agents)
      .set({ retryNotBefore: new Date((await dbNow()).getTime() - 1_000) })
      .where(eq(agents.id, blocked.agentId));
    await plainPass(vetoed.session);
    expect(vetoed.decisions.has(blocked.spawnIncarnationId)).toBe(true);

    // Spawn request settled: the next pass parks the idle worker.
    const stopsBefore = (await allRuntimeStops([idleId])).length;
    await rig.db
      .update(taskEffects)
      .set({ state: "dead" })
      .where(
        and(
          eq(taskEffects.effectKind, "agent_spawn_request"),
          eq(taskEffects.taskId, fixture.taskId),
        ),
      );
    await plainPass(vetoed.session);
    expect((await allRuntimeStops([idleId])).length).toBeGreaterThan(stopsBefore);
  }, 240_000);

  it("warm vetoed pass: recorded refusals cost no per-task statement", async () => {
    await vetoedPass("vetoedWarmN50", 10, 2);
  }, 300_000);

  it("dormancy refusal SQL records exactly what the per-task evaluation records", async () => {
    const first = await scaffoldTask(rig.db, { withoutLifecycle: true, withWorker: false });
    const live = await createTestRuntime(rig.db, {
      accountId: first.accountId,
    });
    const gone = await createTestRuntime(rig.db, {
      accountId: first.accountId,
    });
    const now = await dbNow();
    interface Worker {
      state: "idle" | "working" | "dreaming" | "errored" | "unknown";
      pid: number | null;
      runtime: string | null;
      dreaming?: boolean;
    }
    const matrix: { name: string; coordinator: Worker["state"]; workers: Worker[] }[] = [
      { name: "working", coordinator: "working", workers: [] },
      { name: "dreaming", coordinator: "dreaming", workers: [] },
      {
        name: "idle unreachable",
        coordinator: "idle",
        workers: [{ state: "idle", pid: 9001, runtime: gone.runtimeId }],
      },
      {
        name: "idle no runtime",
        coordinator: "idle",
        workers: [{ state: "idle", pid: null, runtime: null }],
      },
      {
        name: "idle connected beside working",
        coordinator: "working",
        workers: [{ state: "idle", pid: 9002, runtime: live.runtimeId }],
      },
      {
        name: "errored with and without pid",
        coordinator: "working",
        workers: [
          { state: "errored", pid: 9003, runtime: gone.runtimeId },
          { state: "errored", pid: null, runtime: live.runtimeId },
        ],
      },
      {
        name: "unknown wire",
        coordinator: "idle",
        workers: [{ state: "unknown", pid: 9004, runtime: live.runtimeId }],
      },
      {
        name: "dream in flight",
        coordinator: "working",
        workers: [{ state: "idle", pid: 9005, runtime: live.runtimeId, dreaming: true }],
      },
      {
        name: "agent limit",
        coordinator: "working",
        workers: Array.from({ length: 127 }, (_, index) => ({
          state: "working" as const,
          pid: 10_000 + index,
          runtime: live.runtimeId,
        })),
      },
    ];
    const taskIds = new Map<string, string>();
    for (const [index, row] of matrix.entries()) {
      const fixture =
        index === 0
          ? first
          : await scaffoldTask(rig.db, {
              accountId: first.accountId,
              userId: first.userId,
              withoutLifecycle: true,
              withWorker: false,
            });
      await rig.db
        .update(agents)
        .set({ state: row.coordinator, pid: 8000 + index, runtimeId: live.runtimeId })
        .where(eq(agents.id, fixture.coordinator.id));
      if (row.workers.length)
        await rig.db.insert(agents).values(
          row.workers.map((worker, workerIndex) => ({
            taskId: fixture.taskId,
            roleId: fixture.workerRoleId,
            state: worker.state,
            pid: worker.pid,
            runtimeId: worker.runtime,
            dreamingRequestedAt: worker.dreaming ? now : null,
            agentConfig: { type: "claude" as const, model: "opus" },
            worktreePath: `/worktrees/${fixture.taskId}/worker-${String(workerIndex + 1)}`,
            branchName: `worker-${String(workerIndex + 1)}`,
            wireName: `worker-${String(workerIndex + 1)}`,
            instanceIndex: workerIndex + 1,
          })),
        );
      await rig.db
        .update(tasks)
        .set({
          updatedAt: new Date(now.getTime() - 2 * DORMANCY_IDLE_TTL_MS),
          dormancyBlockedReason: null,
        })
        .where(eq(tasks.id, fixture.taskId));
      taskIds.set(row.name, fixture.taskId);
    }
    const connected = new Set([live.runtimeId]);
    const deps = {
      ...defaultDormancyDeps,
      now: () => now,
      isRuntimeConnected: (id: string) => connected.has(id),
    };
    const candidates = new Map(
      (
        await findRuntimeDormancyCandidates(rig.db, deps, {
          runtimeId: live.runtimeId,
          connectedRuntimeIds: [...connected],
        })
      ).map((row) => [row.taskId, row.refusal]),
    );
    const refusals: Record<string, string | null> = {};
    for (const [name, taskId] of taskIds) {
      expect(candidates.has(taskId)).toBe(true);
      const refusal = candidates.get(taskId) ?? null;
      refusals[name] = refusal;
      // Only the refusal branch is compared; any other branch may act or fail.
      const result = await runDormancySweepForTask(rig.db, taskId, deps).catch((error: Error) => {
        if (refusal !== null) throw error;
        return { phase: "skipped" as const, reason: "evaluation_failed" };
      });
      const [recorded] = await rig.db
        .select({ reason: tasks.dormancyBlockedReason })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      const refused = result.reason === "agent_busy" || result.reason === "agent_unreachable";
      expect({ name, refusal }).toEqual({ name, refusal: refused ? recorded?.reason : null });
    }
    expect(refusals).toEqual({
      working: "agent_busy: coordinator=working",
      dreaming: "agent_busy: coordinator=dreaming",
      "idle unreachable": "agent_unreachable: worker-1=idle (no connected runtime)",
      "idle no runtime": "agent_unreachable: worker-1=idle (no connected runtime)",
      "idle connected beside working": "agent_busy: coordinator=working",
      "errored with and without pid":
        "agent_busy: coordinator=working, worker-1=errored (no connected runtime)",
      "unknown wire": null,
      "dream in flight": null,
      "agent limit": null,
    });
  }, 180_000);

  it("vetoes recorded dormancy refusals before the candidate page limit", async () => {
    const first = await scaffoldTask(rig.db, { withoutLifecycle: true, withWorker: false });
    const live = await createTestRuntime(rig.db, {
      accountId: first.accountId,
    });
    const now = await dbNow();
    const busy = "agent_busy: coordinator=working";
    // Five recorded refusals, then one changed refusal whose id sorts after all of them.
    const ids: string[] = [];
    for (let index = 0; index < 6; index++) {
      const fixture =
        index === 0
          ? first
          : await scaffoldTask(rig.db, {
              accountId: first.accountId,
              userId: first.userId,
              withoutLifecycle: true,
              withWorker: false,
            });
      await rig.db
        .update(agents)
        .set({ state: "working", pid: 8100 + index, runtimeId: live.runtimeId })
        .where(eq(agents.id, fixture.coordinator.id));
      await rig.db
        .update(tasks)
        .set({
          updatedAt: new Date(now.getTime() - 2 * DORMANCY_IDLE_TTL_MS),
          dormancyBlockedReason: index < 5 ? busy : "agent_busy: coordinator=idle",
        })
        .where(eq(tasks.id, fixture.taskId));
      ids.push(fixture.taskId);
    }
    const changed = must(ids.at(-1), "changed task");
    expect([...ids].sort().at(-1)).toBe(changed);
    const connected = [live.runtimeId];
    const deps = {
      ...defaultDormancyDeps,
      now: () => now,
      isRuntimeConnected: (id: string) => connected.includes(id),
    };
    const scope = { runtimeId: live.runtimeId, connectedRuntimeIds: connected };
    // A page of two still reaches the changed task past the five recorded ones.
    expect(await findRuntimeDormancyCandidates(rig.db, deps, { ...scope, limit: 2 })).toEqual([
      { taskId: changed, refusal: busy },
    ]);
    await runDormancySweep(rig.db, deps, {
      runtimeId: live.runtimeId,
      connectedRuntimeIds: new Set(connected),
    });
    expect(
      (
        await rig.db
          .select({ id: tasks.id, reason: tasks.dormancyBlockedReason })
          .from(tasks)
          .where(inArray(tasks.id, ids))
      ).map((row) => row.reason),
    ).toEqual(ids.map(() => busy));
    expect(await findRuntimeDormancyCandidates(rig.db, deps, scope)).toEqual([]);
  }, 120_000);

  /* ── background due jobs ── */

  interface BatchSlice extends SqlSlice {
    label: string;
  }

  /**
   * Drain `jobName` one item per batch at `now`, each batch joined until quiet
   * (post-commit work included). The final empty poll is its own batch.
   */
  async function drainMeasured(
    jobName: string,
    now: Date,
    label: () => string,
    maxBatches = 200,
  ): Promise<BatchSlice[]> {
    const unregister = registerSchedulerDueWorkJobs(rig.db, {
      includeRetention: true,
      includeBackgroundRefresh: true,
    });
    const batches: BatchSlice[] = [];
    rig.trace.start();
    try {
      for (let index = 0; index < maxBatches; index++) {
        const mark = sqlMark(rig.trace);
        const result = await inSqlPhase(jobName, () =>
          runDueWorkJobBatch(rig.db, jobName, { now, limit: 1 }),
        );
        await settle();
        if (result.errors.length) throw new AggregateError(result.errors, `${jobName} failed`);
        batches.push({
          label: result.claimed === 0 ? "empty poll" : label(),
          ...sqlSlice(rig.trace, mark),
        });
        if (result.claimed === 0) return batches;
      }
    } finally {
      rig.trace.stop();
      unregister();
    }
    throw new Error(`${jobName} did not drain`);
  }

  /** Socket-free effects drained without measurement (fixture setup). */
  async function drainEffectsUnmeasured() {
    const batch = await drainDueJob(rig.db, "socket-free-effects");
    if (batch.errors.length) throw new AggregateError(batch.errors, "setup effects failed");
    await settle();
  }

  /** Label each socket-free batch by the claimed effect: kind, or `db_repair:<prefix>`. */
  function labelClaimedEffects() {
    const run = dispatcher.runSocketFreeEffects;
    let last = "unclaimed";
    vi.spyOn(dispatcher, "runSocketFreeEffects").mockImplementation(async (db, deps = {}) => {
      const effect = deps.claimedEffects?.[0];
      if (effect) last = effectLabel(effect.effectKind, effect.payload);
      return run(db, deps);
    });
    return () => last;
  }

  async function pendingEffectLabels(): Promise<string[]> {
    const rows = await rig.db
      .select({ kind: taskEffects.effectKind, payload: taskEffects.payload })
      .from(taskEffects)
      .where(inArray(taskEffects.state, ["pending", "leased"]));
    return rows.map((row) => effectLabel(row.kind, row.payload)).sort();
  }

  function recordJob(
    fixture: BackgroundJobFixture,
    batches: readonly BatchSlice[],
    run: readonly BatchSlice[],
    units: Record<string, number>,
    note = "",
    armed: JobBaseline["armed"] = [],
  ) {
    const label = `background ${fixture}`;
    const total = {
      queries: batches.flatMap((b) => b.queries),
      checkouts: batches.flatMap((b) => b.checkouts),
    };
    const runSlice = {
      queries: run.flatMap((b) => b.queries),
      checkouts: run.flatMap((b) => b.checkouts),
    };
    auditSlice(`job-${fixture}`, total);
    console.log(formatSqlReport(label, total.queries, { checkouts: total.checkouts }));
    assertCleanTransactions(label, total.queries);
    const budget = BACKGROUND_JOB_BUDGETS[fixture];
    const graphStatements =
      fixture === "memoryGraphRefresh"
        ? { run: 26, total: 33 }
        : fixture === "memoryGraphRefreshBatch32"
          ? { run: 223, total: 230 }
          : null;
    // Only the live-token lease-expiry UPDATE is time-dependent; no other SQL is excluded.
    const isGraphRenewal = (q: SqlQuery) =>
      /^UPDATE "memory_graph_work" SET "claim_until" = greatest\("memory_graph_work"\."claim_until",/i.test(
        q.sql.trim().replace(/\s+/g, " "),
      ) && /RETURNING "memory_graph_work"\."project_id" AS id$/i.test(q.sql.trim());
    let budgetRun = runSlice.queries;
    let budgetTotal = total.queries;
    if (graphStatements) {
      const renewals = runSlice.queries.filter(isGraphRenewal);
      const elapsed =
        Math.max(...runSlice.queries.map((q) => q.completedAt ?? q.issuedAt)) -
        Math.min(...runSlice.queries.map((q) => q.issuedAt));
      expect(renewals.length).toBeGreaterThanOrEqual(1); // Mandatory initial lease renewal.
      expect(renewals.length).toBeLessThanOrEqual(
        1 + Math.floor(elapsed / MEMORY_GRAPH_RENEW_INTERVAL_MS),
      );
      expect(total.queries.filter(isGraphRenewal)).toEqual(renewals);
      budgetRun = runSlice.queries.filter((q) => !isGraphRenewal(q));
      budgetTotal = total.queries.filter((q) => !isGraphRenewal(q));
      expect(budgetRun, `${fixture} deterministic refresh statements`).toHaveLength(
        graphStatements.run,
      );
      expect(budgetTotal, `${fixture} deterministic through-quiet statements`).toHaveLength(
        graphStatements.total,
      );
      console.log("graph exact SQL budget", {
        fixture,
        run: budgetRun.length,
        total: budgetTotal.length,
        initialRenewals: 1,
        additionalRenewals: renewals.length - 1,
      });
    }
    assertSqlBudget(`${label} run`, budgetRun, budget.run, runSlice.checkouts);
    assertSqlBudget(`${label} total`, budgetTotal, budget.total, total.checkouts);
    const row: JobBaseline = {
      fixture,
      batches: batches.map((b) => ({
        label: b.label,
        ...pick(sqlCounts(b.queries)),
        checkouts: b.checkouts.length,
      })),
      run: { ...pick(sqlCounts(runSlice.queries)), checkouts: runSlice.checkouts.length },
      total: { ...pick(sqlCounts(total.queries)), checkouts: total.checkouts.length },
      units,
      note,
      armed,
      duplicates: topDuplicatesCell(total.queries),
    };
    jobRows.push(row);
    console.log("BACKGROUND_JOB_SQL", JSON.stringify(row));
    return row;
  }

  const maxBatch = (batches: readonly BatchSlice[]) =>
    batches.reduce((a, b) => (b.queries.length > a.queries.length ? b : a));

  async function retentionDrain(fixture: BackgroundJobFixture, taskIds: string[]) {
    for (const id of taskIds) await armForTest(rig.db, taskDataRetentionColumns, id);
    const batches = await drainMeasured("task-data-retention", RETENTION_NOW, () => "run");
    expect(
      await rig.db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.id, taskIds)),
    ).toEqual([]);
    const runs = batches.filter((b) => b.label === "run");
    const queries = runs.flatMap((b) => b.queries);
    // Every full group inspection locks the group's Results once.
    const inspections = queries.filter((q) => sqlTarget(q.sql) === "select…lock task_results");
    const enrollment = queries.filter((q) => q.sql.includes("FOR UPDATE OF g NOWAIT"));
    expect(enrollment, "one guard enrollment").toHaveLength(1);
    const byTransaction = new Map<number, SqlQuery[]>();
    for (const q of queries) {
      if (q.transaction === null) continue;
      const batch = byTransaction.get(q.transaction);
      if (batch) batch.push(q);
      else byTransaction.set(q.transaction, [q]);
    }
    // The deletion transaction holds every member lock; report its span.
    const deletion = must(
      queries.find((q) => sqlTarget(q.sql) === "delete tasks")?.transaction,
      "final deletion transaction",
    );
    const span = (transaction: number) => {
      const tx = must(byTransaction.get(transaction), "traced transaction");
      return Math.max(...tx.map((q) => q.issuedAt)) - Math.min(...tx.map((q) => q.issuedAt));
    };
    const n = taskIds.length;
    const cap = queries.filter((q) => q.sql === "SELECT set_config('lock_timeout', '2000', true)");
    const projectChecks = queries.filter(
      (q) =>
        q.sql.startsWith(
          'select "id", "account_id", "canvas_deletion_started_at", "task_data_retention_days" from "projects"',
        ) && q.sql.endsWith("for share"),
    );
    // Only the final deletion registers aggregate (account) evidence.
    expect(cap, "one aggregate cap, on the deletion root").toHaveLength(1);
    expect(projectChecks, "retention never locks the project FOR SHARE").toEqual([]);
    expect(
      queries.filter(
        (q) =>
          q.sql.startsWith('select "id", "deletion_started_at" from "accounts"') &&
          q.sql.endsWith("for share"),
      ),
      "deletion account authority recheck",
    ).toHaveLength(1);
    expect(
      queries.filter((q) => q.sql === "SELECT set_config('statement_timeout', '300000', true)"),
      "deletion-only long statement allowance",
    ).toHaveLength(1);
    const finalCards = queries.filter((q) => q.sql.includes("WITH card_input ("));
    expect(finalCards, "only batched delete markers for agents with no workspace").toHaveLength(1);
    expect(queries.filter((q) => /^update "agents" /i.test(q.sql))).toEqual([]);
    expect(
      finalCards.filter((q) => q.transaction === deletion),
      "all delete cursors share the final statement",
    ).toHaveLength(1);
    const holdMs = span(deletion);
    // Full inspections are confined to enrollment and final deletion. Each
    // cleanup gate instead locks the two exact ownership rows, locks the
    // witness without waiting, then renews on a separate fresh snapshot.
    expect(inspections.map((q) => q.transaction)).toEqual([enrollment[0]?.transaction, deletion]);
    const witnessProbes = queries.filter(
      (q) =>
        q.sql.includes("SELECT owner_id FROM task_retention_cleanup_witnesses") &&
        q.sql.includes("FOR SHARE NOWAIT"),
    );
    const gates = [
      ...new Set(witnessProbes.map((q) => must(q.transaction, "cleanup gate transaction"))),
    ];
    // These archived fixtures have one agent and no connected runtime:
    // gate poll-guardrail cleanup, workspace inspection and uploads.
    expect(witnessProbes, "one witness probe per cleanup gate").toHaveLength(3 * n);
    expect(gates, "one transaction per cleanup gate").toHaveLength(witnessProbes.length);
    for (const transaction of gates) {
      const gate = must(byTransaction.get(transaction), "traced cleanup gate");
      expect(gate.map((q) => q.kind)).toEqual([
        "begin",
        "statement",
        "statement",
        "statement",
        "commit",
      ]);
      const statements = gate.filter((q) => q.kind === "statement");
      expect(statements.map((q) => q.rowCount)).toEqual([1, 1, 1]);
      expect(statements.map((q) => q.sql.trim())).toEqual([
        expect.stringMatching(
          /^WITH owner_lease AS MATERIALIZED[\s\S]*FOR NO KEY UPDATE[\s\S]*FROM task_retention_claims c[\s\S]*FOR SHARE NOWAIT/,
        ),
        expect.stringMatching(
          /^SELECT owner_id FROM task_retention_cleanup_witnesses[\s\S]*FOR SHARE NOWAIT$/,
        ),
        expect.stringMatching(
          /^WITH fence AS MATERIALIZED[\s\S]*task_retention_cleanup_witnesses w[\s\S]*NOT w\.dirty AND w\.expires_at > fence\.checked_at/,
        ),
      ]);
    }
    const gateMs = Math.max(0, ...gates.map(span));
    recordJob(
      fixture,
      batches,
      [maxBatch(batches)],
      { tasks: taskIds.length, runs: runs.length },
      `full inspections ${String(inspections.length)}; deletion tx ${holdMs.toFixed(0)} ms; ` +
        `gates ${String(gates.length)}, longest ${gateMs.toFixed(0)} ms`,
    );
  }

  it("task-data retention: one archived task to completion", async () => {
    const task = await seedArchivedRetentionTask(rig.db);
    await retentionDrain("retentionGroup1", [task.taskId]);
  }, 180_000);

  async function archivedGoalGroup(size: number) {
    const goal = await seedArchivedRetentionTask(rig.db);
    await rig.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    const ids = [goal.taskId];
    for (let index = 2; index <= size; index++) {
      const child = await seedArchivedRetentionTask(rig.db, "completed", {
        accountId: goal.accountId,
        userId: goal.userId,
        taskNumber: index,
        taskSlug: `retention-child-${String(index)}`,
      });
      await updateTaskPolicy(rig.db, child.taskId, {
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
      });
      ids.push(child.taskId);
    }
    return ids;
  }

  it("task-data retention: a closed goal with nine archived children to completion", async () => {
    await retentionDrain("retentionGroup10", await archivedGoalGroup(10));
  }, 180_000);

  it("task-data retention: a closed goal with 49 archived children to completion", async () => {
    await retentionDrain("retentionGroup50", await archivedGoalGroup(50));
  }, 600_000);

  it("memory-graph refresh: one dirty memory to completion", async () => {
    const f = await scaffoldTask(rig.db, { withWorker: false });
    const corpus = await seedSyntheticCorpus(rig.db, {
      projectId: f.projectId,
      memories: 64,
      chunksPerMemory: 8,
    });
    await graph.buildChunkNeighborGraph(rig.db, f.projectId);
    await clearChunkGraphRefresh(rig.db, f.projectId, {
      claim: await readChunkGraphClaim(rig.db, f.projectId),
    });
    const dirty = must(corpus.memoryIds[0], "dirty memory");
    const now = await dbNow();
    await rig.db.transaction(async (tx) => {
      await recordMemoryGraphDirty(tx, f.projectId, [dirty]);
      await armMemoryGraphWork(tx, f.projectId, { now });
    });
    const refresh = graph.refreshChunkNeighborGraph;
    const results: Awaited<ReturnType<typeof refresh>>[] = [];
    vi.spyOn(graph, "refreshChunkNeighborGraph").mockImplementation(async (...args) => {
      const result = await refresh(...args);
      results.push(result);
      return result;
    });
    const batches = await drainMeasured(
      "memory-graph-refresh",
      new Date(now.getTime() + 60_000),
      () => "refresh",
    );
    const result = must(results[0], "graph refresh");
    expect(results).toHaveLength(1);
    expect(await readChunkGraphClaim(rig.db, f.projectId)).toEqual([]);
    const run = batches.filter((b) => b.label === "refresh");
    const statements = run.reduce((n, b) => n + b.queries.length, 0);
    expect(result.chunks).toBe(8);
    // Fresh vector discovery must not run separately from the batched edge write.
    // Relational LATERAL probes in the scheduler claim are not graph discovery.
    expect(
      run
        .flatMap((b) => b.queries)
        .filter(
          ({ sql }) =>
            sql.includes("CROSS JOIN LATERAL") &&
            sql.includes("memory_chunks") &&
            sql.includes("<=>") &&
            !sql.includes("WITH edges"),
        ),
    ).toEqual([]);
    recordJob(
      "memoryGraphRefresh",
      batches,
      run,
      {
        dirtyMemories: 1,
        dirtyChunks: corpus.chunkCount / corpus.memoryIds.length,
        expandedSources: result.chunks,
        edges: result.edges,
        corpusChunks: corpus.chunkCount,
      },
      `SQL per rewritten source ${(statements / result.chunks).toFixed(2)}, per edge ${(statements / Math.max(1, result.edges)).toFixed(3)}`,
    );
  }, 300_000);

  it("memory-graph refresh: prod-shaped re-chunk of one memory per cluster to completion", async () => {
    const f = await scaffoldTask(rig.db, { withWorker: false });
    const fixture = await seedMemoryGraphRefreshFixture(rig.db, f.projectId);
    const dirty = await readChunkGraphClaim(rig.db, f.projectId);
    const dirtyChunks = await rig.db
      .select({ id: memoryChunks.id })
      .from(memoryChunks)
      .where(
        inArray(
          memoryChunks.memoryId,
          dirty.map((row) => row.memoryId),
        ),
      );
    // The re-chunk cascaded edges away from sources it did not dirty.
    const short = await shortUndirtiedChunkIds(rig.db, f.projectId);
    expect(short.length).toBeGreaterThan(0);
    const now = await dbNow();
    await armMemoryGraphWork(rig.db, f.projectId, { now });
    const refresh = graph.refreshChunkNeighborGraph;
    const results: Awaited<ReturnType<typeof refresh>>[] = [];
    vi.spyOn(graph, "refreshChunkNeighborGraph").mockImplementation(async (...args) => {
      const result = await refresh(...args);
      results.push(result);
      return result;
    });
    const batches = await drainMeasured(
      "memory-graph-refresh",
      new Date(now.getTime() + 60_000),
      () => "refresh",
    );
    const result = must(results[0], "graph refresh");
    expect(results).toHaveLength(1);
    expect(await readChunkGraphClaim(rig.db, f.projectId)).toEqual([]);
    const run = batches.filter((b) => b.label === "refresh");
    const statements = run.reduce((n, b) => n + b.queries.length, 0);
    const freshOnly = await freshOnlyExpansion(fixture.freshChunkIds, [
      ...dirtyChunks.map((c) => c.id),
      ...short,
    ]);
    expect(result.chunks).toBe(freshOnly);
    recordJob(
      "memoryGraphRefreshBatch32",
      batches,
      run,
      {
        dirtyMemories: dirty.length,
        dirtyChunks: dirtyChunks.length,
        freshChunks: fixture.freshChunkIds.length,
        expandedSources: result.chunks,
        sourceBatches: Math.ceil(result.chunks / 32),
        edges: result.edges,
        corpusChunks: fixture.corpus.chunkCount,
      },
      `re-chunked ${String(fixture.rechunkedMemoryIds.length)} memories (one per cluster) leave ${String(short.length)} short chunks for the project scan; SQL per 32-source batch ${(statements / Math.ceil(result.chunks / 32)).toFixed(2)}, per dirty memory ${(statements / dirty.length).toFixed(2)}; fresh-chunk-only expansion rewrites ${String(freshOnly)} sources`,
    );
  }, 600_000);

  /**
   * Sources a fresh-chunk-only expansion would rewrite: the given chunks (dirty
   * and initially short), plus the stored out-neighbours of the fresh chunks
   * only. Read off the refreshed graph, so it is exactly what the ANN expansion
   * of those chunks returned.
   */
  async function freshOnlyExpansion(fresh: string[], sourceIds: string[]): Promise<number> {
    if (fresh.length === 0) return new Set(sourceIds).size;
    const rows = await rig.db
      .selectDistinct({ id: memoryChunkNeighbors.neighborChunkId })
      .from(memoryChunkNeighbors)
      .where(inArray(memoryChunkNeighbors.chunkId, fresh));
    return new Set([...sourceIds, ...rows.map((row) => row.id)]).size;
  }

  /** Drain socket-free effects to completion; `target` names the pinned effect's batch. */
  /** Attribute agent-input delivery to its own `delivery` SQL phase. */
  function phaseDelivery() {
    const deliver = delivery.deliverOrQueueToAgent;
    vi.spyOn(delivery, "deliverOrQueueToAgent").mockImplementation((...args) =>
      inSqlPhase("delivery", () => deliver(...args)),
    );
  }

  const isDeliverySql = (label: string | undefined) => /(^|\/)delivery(\/|$)/.test(label ?? "");

  /**
   * `checkouts`: the run takes at most two pool checkouts beyond its
   * transactions; with `nonDelivery`, that slice must, and the run may exceed
   * it only through delivery, reported in the note. `nonDelivery`: the run
   * minus its `delivery` phase, pinned separately. `pauseAuthorityReads` opts
   * only the exact exit/spawn contracts into one separately owned advisory checkout.
   */
  async function effectDrain(
    fixture: BackgroundJobFixture,
    target: string,
    gates: {
      checkouts?: boolean;
      nonDelivery?: keyof typeof BACKGROUND_JOB_SLICE_BUDGETS;
      pauseAuthorityReads?: 1 | 2;
    } = {},
  ) {
    const label = labelClaimedEffects();
    const batches = await drainMeasured("socket-free-effects", await dbNow(), label);
    const run = batches.filter((b) => b.label === target);
    expect(run).toHaveLength(1);
    const runQueries = run.flatMap((b) => b.queries);
    const runCheckouts = run.flatMap((b) => b.checkouts);
    const runTransactions = sqlCounts(runQueries).transactions;
    // Only these two socket-free handlers own an extra advisory pause checkout.
    const pauseCheckout = gates.pauseAuthorityReads === undefined ? 0 : 1;
    if (gates.pauseAuthorityReads !== undefined) {
      expect([fixture, target]).toEqual(
        gates.pauseAuthorityReads === 2
          ? ["effectRuntimeAgentExit", "db_repair:runtime_agent_exit"]
          : ["effectAgentSpawnRequest", "agent_spawn_request"],
      );
      const pauseReads = runQueries.filter(
        (q) => q.sql.startsWith("SELECT (") && q.sql.includes("WITH RECURSIVE applicable"),
      );
      expect(pauseReads).toHaveLength(gates.pauseAuthorityReads);
      const advisory = must(
        pauseReads.find((q) => q.transaction === null),
        "advisory pause check",
      );
      expect(pauseReads.filter((q) => q.transaction === null)).toHaveLength(1);
      if (gates.pauseAuthorityReads === 2) {
        const locked = must(
          pauseReads.find((q) => q.transaction !== null),
          "locked exit pause check",
        );
        const commit = must(
          runQueries.find((q) => q.kind === "commit" && q.transaction === locked.transaction),
          "exit owner completion",
        );
        expect(runQueries.indexOf(advisory)).toBeGreaterThan(runQueries.indexOf(commit));
      } else {
        expect(runQueries.indexOf(advisory)).toBeLessThan(
          runQueries.findIndex((q) => q.kind === "begin"),
        );
      }
    }
    const checkoutOverhead = 2 + pauseCheckout;

    let sliceNote = pauseCheckout ? "; one independently fenced advisory pause checkout" : "";
    let nonDeliveryWithinCheckouts = false;
    if (gates.nonDelivery) {
      const kept = runQueries.filter((q) => !isDeliverySql(q.label));
      const keptCheckouts = runCheckouts.filter((c) => !isDeliverySql(c.label));
      const delivered = sqlCounts(runQueries.filter((q) => isDeliverySql(q.label)));
      expect(delivered.statements).toBeGreaterThan(0);
      assertSqlBudget(
        `background ${gates.nonDelivery}`,
        kept,
        BACKGROUND_JOB_SLICE_BUDGETS[gates.nonDelivery],
        keptCheckouts,
      );
      const nonDelivery = sqlCounts(kept);
      if (gates.checkouts)
        expect(keptCheckouts.length).toBeLessThanOrEqual(
          nonDelivery.transactions + checkoutOverhead,
        );
      nonDeliveryWithinCheckouts =
        keptCheckouts.length <= nonDelivery.transactions + checkoutOverhead;
      sliceNote = `; non-delivery ${String(nonDelivery.statements)} / ${String(nonDelivery.transactions)} · ${String(keptCheckouts.length)}, delivery ${String(delivered.statements)} / ${String(delivered.transactions)} · ${String(runCheckouts.length - keptCheckouts.length)}`;
    }
    if (gates.checkouts) {
      const excess = runCheckouts.length - (runTransactions + checkoutOverhead);
      // After the exact advisory pause checkout, only delivery may exceed the base overhead.
      if (excess > 0) {
        expect(nonDeliveryWithinCheckouts).toBe(true);
        sliceNote += `; run checkouts exceed the owned non-delivery overhead by ${String(excess)}, all in delivery`;
      }
    }
    const effects = batches.filter((b) => b.label !== "empty poll");
    const pending = await pendingEffectLabels();
    const settled = await rig.db
      .select({
        kind: taskEffects.effectKind,
        payload: taskEffects.payload,
        state: taskEffects.state,
        error: taskEffects.lastError,
      })
      .from(taskEffects);
    const armed = settled
      .filter((e) => e.state === "pending" || e.state === "leased")
      .map((e) => ({ effect: effectLabel(e.kind, e.payload), state: e.state }))
      .sort((a, b) => a.effect.localeCompare(b.effect));
    expect(
      settled
        .filter((e) => effectLabel(e.kind, e.payload) === target)
        .map((e) => ({ state: e.state, error: e.error })),
    ).toEqual([{ state: "succeeded", error: null }]);
    recordJob(
      fixture,
      batches,
      run,
      { effects: effects.length },
      `drained: ${effects.map((b) => b.label).join(", ")}; left for other lanes: ${pending.join(", ") || "none"}${sliceNote}`,
      armed,
    );
    return { batches, pending };
  }

  it("socket-free effects: runtime agent-exit follow-up to completion", async () => {
    const { runtime, owners } = await seedLiveTasks(1, 1);
    const { ws, completed, streamEpoch } = await connectRuntime(runtime, owners);
    await drainEffectsUnmeasured();
    const worker = must(owners[1], "worker");
    const signalId = crypto.randomUUID();
    ws.send(
      JSON.stringify(
        signalEnvelope(
          {
            type: "AgentExited",
            agentId: String(worker.agentId),
            executionGeneration: worker.executionGeneration,
            spawnIncarnationId: worker.spawnIncarnationId,
            streamEpoch,
            stateSequence: 1,
            exitCode: 0,
            signal: null,
            exitReason: "stopped",
          },
          signalId,
        ),
      ),
    );
    await waitFor(() => completed.has(signalId), { timeout: 30_000 });
    await settle();
    expect(await pendingEffectLabels()).toContain("db_repair:runtime_agent_exit");
    await effectDrain("effectRuntimeAgentExit", "db_repair:runtime_agent_exit", {
      checkouts: true,
      pauseAuthorityReads: 2,
    });
    expect(await pendingEffectLabels()).not.toContain("db_repair:runtime_agent_exit");
  }, 180_000);

  it("socket-free effects: agent spawn request to completion", async () => {
    const { fixtures, runtime, owners } = await seedLiveTasks(1, 1);
    await connectRuntime(runtime, owners);
    await drainEffectsUnmeasured();
    const worker = must(owners[1], "worker");
    await rig.db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, worker.agentId));
    // The request spawns only for an undelivered input.
    const queuedInputId = ulid();
    await rig.db.insert(pendingAgentInputs).values({
      id: queuedInputId,
      taskId: worker.taskId,
      targetAgentId: worker.agentId,
      payload: "input waiting for the stopped worker",
      kind: "review_notice",
    });
    await rig.db.transaction(async (tx) => {
      expect(
        await armAgentSpawnRepairInTransaction(tx, {
          taskId: must(fixtures[0], "task").taskId,
          agentId: worker.agentId,
          executionGeneration: worker.executionGeneration,
        }),
      ).not.toBeNull();
    });
    await settle();
    expect(await pendingEffectLabels()).toContain("agent_spawn_request");
    const [request] = await rig.db
      .select({ payload: taskEffects.payload })
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "agent_spawn_request"));
    expect(must(request, "spawn request").payload).toMatchObject({ purpose: "pending_input" });
    const { pending } = await effectDrain("effectAgentSpawnRequest", "agent_spawn_request", {
      checkouts: true,
      pauseAuthorityReads: 1,
    });
    expect(pending).toEqual(["runtime_spawn"]);
    // The input stays queued, unclaimed, for the spawned process to drain.
    const [queued] = await rig.db
      .select({ claimedAt: pendingAgentInputs.dispatchClaimedAt })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, queuedInputId));
    expect(must(queued, "queued input").claimedAt).toBeNull();
    expect(rig.sendInputs).toEqual([]);
  }, 180_000);

  it("socket-free effects: dropped goal Result review notice to completion", async () => {
    const goal = await scaffoldTask(rig.db, {
      withWorker: false,
      taskNumber: 1,
      taskSlug: "goal-1",
      coordinatorState: "working",
    });
    await updateTaskPolicy(rig.db, goal.taskId, { kind: "goal" });
    const child = await scaffoldTask(rig.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskNumber: 2,
      taskSlug: "child-1",
      coordinatorState: "working",
    });
    await updateTaskPolicy(rig.db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      validationEffort: "off",
    });
    const { fixtureExecution } = await import("../helpers/fixtures");
    await rig.db
      .update(agents)
      .set(await fixtureExecution(rig.db, child.taskId))
      .where(eq(agents.id, child.coordinator.id));
    // A retired goalie drops the notice; the producer arms its retry effect.
    await rig.db
      .update(agents)
      .set({
        state: "unknown",
        pid: null,
        intentionalStopAt: new Date(),
        stopReason: RETIRED_STOP_REASON,
      })
      .where(eq(agents.id, goal.coordinator.id));
    const submitted = await commitResultSubmission(rig.db, {
      taskId: child.taskId,
      projectId: goal.projectId,
      coordinatorAgentId: child.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "goal-child-submit", summary: "Child Result", include: [] },
      repository: {
        kind: "goal_child_snapshot",
        branch: "b1",
        headSha: "a".repeat(40),
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { source: "test" },
      },
    });
    const reviewKey = goalResultReviewRepairKey(child.taskId, submitted.attemptId);
    const [retry] = await rig.db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(sql`${taskEffects.payload}->>'repairKey' = ${reviewKey}`);
    const retryId = must(retry, "goal Result review retry").id;
    // Settle the submission's own effects with the review held back.
    await rig.db
      .update(taskEffects)
      .set({ availableAt: dbNowPlus(sql`interval '1 hour'`) })
      .where(eq(taskEffects.id, retryId));
    await drainEffectsUnmeasured();
    await rig.db
      .update(agents)
      .set({ state: "working", intentionalStopAt: null, stopReason: null })
      .where(eq(agents.id, goal.coordinator.id));
    await rig.db
      .update(taskEffects)
      .set({ availableAt: sqlDbNow() })
      .where(eq(taskEffects.id, retryId));
    phaseDelivery();
    await effectDrain("effectGoalResultReview", "db_repair:goal_result_review", {
      checkouts: true,
      nonDelivery: "effectGoalResultReviewNonDelivery",
    });
    const inputs = await rig.db
      .select({ notificationId: pendingAgentInputs.notificationId })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, goal.coordinator.id));
    expect(inputs.map((i) => i.notificationId)).toContain(
      `goal-result-review:${submitted.attemptId}`,
    );
  }, 180_000);

  async function runtimeStopEffects(agentIds: number[]) {
    return rig.db
      .select({ id: taskEffects.id, state: taskEffects.state })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.effectKind, "runtime_stop"),
          inArray(
            taskEffects.agentId,
            agentIds.map((id) => String(id)),
          ),
          isNull(taskEffects.dispatchedAt),
        ),
      )
      .orderBy(taskEffects.id);
  }
});

/** Effect kind, or `db_repair:<repair prefix>` for the shared repair kind. */
function effectLabel(kind: string, payload: TaskEffectPayload): string {
  if (kind !== "db_repair") return kind;
  const parsed = dbRepairPayloadSchema.safeParse(payload);
  const key = parsed.success ? parsed.data.repairKey : "";
  return `db_repair:${key.split(":", 1)[0] ?? ""}`;
}

function pick(counts: ReturnType<typeof sqlCounts>) {
  return { statements: counts.statements, transactions: counts.transactions };
}

function schedulerPassMarkdown(rows: PassBaseline[]): string {
  const groups = new Map<SchedulerPassFixture, PassBaseline[]>();
  for (const row of rows) groups.set(row.fixture, [...(groups.get(row.fixture) ?? []), row]);
  const cell = (list: PassBaseline[], bucket: string) => {
    const values = list.map((row) => must(row.buckets[bucket], bucket));
    return `${valueRange(values.map((v) => v.statements))} / ${valueRange(values.map((v) => v.transactions))} · ${valueRange(values.map((v) => v.checkouts))}`;
  };
  const lines = [
    "## Scheduler runtime pass",
    "",
    "Generated by `background-sql-budget.postgres.test.ts`. One worker-shaped pass on the database",
    "clock (`claimDueWakeups` → `runRuntimePass` → `completeWakeup`, then post-commit work joined until",
    "quiet as `settled`) over a runtime connected through the real handshake, with periodic dormancy",
    "enabled. Cells are `statements / transactions · checkouts`, `min–max` over the runs.",
    "Budgets: `SCHEDULER_PASS_BUDGETS`.",
    "",
    "| fixture | live agents | runs | claim | pass | complete | settled | total |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const [fixture, list] of groups) {
    const head = must(list.at(-1), "pass group");
    lines.push(
      `| ${fixture} | ${String(head.agents)} | ${String(list.length)} | ${["claim", "pass", "complete", "settled", "total"].map((b) => cell(list, b)).join(" | ")} |`,
    );
  }
  const n1 = groups.get("idleN1")?.at(-1);
  const n50 = groups.get("idleN50")?.at(-1);
  if (n1 && n50) {
    const a = must(n1.buckets.total, "N=1 total");
    const b = must(n50.buckets.total, "N=50 total");
    const extra = n50.agents - n1.agents;
    lines.push(
      "",
      "### Idle pass growth, N=1 → N=50 (pinned equal in `SCHEDULER_PASS_BUDGETS`)",
      "",
      "| | N=1 | N=50 | growth | per extra agent |",
      "|---|---|---|---|---|",
      `| statements | ${String(a.statements)} | ${String(b.statements)} | +${String(b.statements - a.statements)} | ${((b.statements - a.statements) / extra).toFixed(2)} |`,
      `| transactions | ${String(a.transactions)} | ${String(b.transactions)} | +${String(b.transactions - a.transactions)} | ${((b.transactions - a.transactions) / extra).toFixed(2)} |`,
    );
  }
  const growthPair = (from: string, to: string) => {
    const a = groups.get(from as SchedulerPassFixture)?.at(-1);
    const b = groups.get(to as SchedulerPassFixture)?.at(-1);
    return a && b ? { a, b } : null;
  };
  const idle = growthPair("idleN1", "idleN50");
  const vetoed = growthPair("vetoedN1", "vetoedN50");
  const warm = growthPair("vetoedWarmN1", "vetoedWarmN50");
  if (idle && vetoed) {
    const counts = (row: PassBaseline, stage: string) =>
      stage === "total"
        ? must(row.buckets.total, "total")
        : (row.stages[stage] ?? { statements: 0, transactions: 0 });
    const cells = (pair: { a: PassBaseline; b: PassBaseline }, stage: string) => {
      const a = counts(pair.a, stage);
      const b = counts(pair.b, stage);
      const delta = (x: number) => (x >= 0 ? `+${String(x)}` : String(x));
      return [
        `${String(a.statements)} / ${String(a.transactions)}`,
        `${String(b.statements)} / ${String(b.transactions)}`,
        `${delta(b.statements - a.statements)} / ${delta(b.transactions - a.transactions)}`,
      ];
    };
    const stages = [
      ...new Set(
        [idle, vetoed, warm].flatMap((pair) =>
          pair ? [pair.a, pair.b].flatMap((row) => Object.keys(row.stages)) : [],
        ),
      ),
    ].sort();
    lines.push(
      "",
      "### Growth by stage, N=1 → N=50 (statements / transactions, last run; first-refusal vetoed growth gated at +20 statements)",
      "",
      `Idle: ${String(idle.a.agents)} → ${String(idle.b.agents)} agents. Vetoed: ${String(vetoed.a.agents)} → ${String(vetoed.b.agents)} agents, 1 → 10 tasks, each task holding one blocked recipient, one idle-park veto and one first dormancy refusal. Warm: the same seeds after one pass recorded every refusal.`,
      "",
      `| stage | idle N=1 | idle N=50 | idle growth | vetoed N=1 | vetoed N=50 | vetoed growth |${warm ? " warm N=1 | warm N=50 | warm growth |" : ""}`,
      `|---|---|---|---|---|---|---|${warm ? "---|---|---|" : ""}`,
      ...[...stages, "total"].map(
        (stage) =>
          `| ${stage} | ${[...cells(idle, stage), ...cells(vetoed, stage), ...(warm ? cells(warm, stage) : [])].join(" | ")} |`,
      ),
    );
  }
  lines.push(
    "",
    "### Pass statements by stage (last run)",
    "",
    "`entry` is the pass fence and the connected-runtime read. Each stage is pinned in `SCHEDULER_PASS_STAGE_BUDGETS` (statements / transactions, 0 rollbacks).",
    "",
    `| stage | ${[...groups.keys()].join(" | ")} |`,
    `|---|${[...groups.keys()].map(() => "---").join("|")}|`,
  );
  const stageNames = [
    ...new Set(
      [...groups.values()].flatMap((list) => Object.keys(must(list.at(-1), "row").stages)),
    ),
  ].sort();
  for (const stage of stageNames)
    lines.push(
      `| ${stage} | ${[...groups.values()]
        .map((list) => {
          const s = must(list.at(-1), "row").stages[stage];
          return s ? `${String(s.statements)} / ${String(s.transactions)}` : "—";
        })
        .join(" | ")} |`,
    );
  lines.push("", "| fixture | top duplicates (pass, last run) |", "|---|---|");
  for (const [fixture, list] of groups)
    lines.push(`| ${fixture} | ${must(list.at(-1), "row").duplicates} |`);
  return lines.join("\n");
}

/** Row names in `SQL_BUDGETS.md`; the budget key is noted where they differ. */
const JOB_TITLES: Partial<Record<BackgroundJobFixture, string>> = {
  effectAgentSpawnRequest: "agent_spawn_request (pending_input: queued input, no live socket)",
};
const jobTitle = (fixture: BackgroundJobFixture) => JOB_TITLES[fixture] ?? fixture;

function backgroundJobsMarkdown(rows: JobBaseline[]): string {
  const groups = new Map<BackgroundJobFixture, JobBaseline[]>();
  for (const row of rows) groups.set(row.fixture, [...(groups.get(row.fixture) ?? []), row]);
  const cell = (values: { statements: number; transactions: number; checkouts: number }[]) =>
    `${valueRange(values.map((v) => v.statements))} / ${valueRange(values.map((v) => v.transactions))} · ${valueRange(values.map((v) => v.checkouts))}`;
  const lines = [
    "## Background due jobs",
    "",
    "Generated by `background-sql-budget.postgres.test.ts`. Each job drained to completion through",
    "`runDueWorkJobBatch` one item per batch, each batch joined until quiet; the final empty poll is",
    "counted in `total`. `run` is the pinned batch: the costliest retention batch, the graph refresh,",
    "or the produced effect's own batch. Cells are `statements / transactions · checkouts`, `min–max`",
    "over the runs. Budgets: `BACKGROUND_JOB_BUDGETS`.",
    "",
    "| fixture | runs | run | total | units (last run) | per unit (total statements, last run) |",
    "|---|---|---|---|---|---|",
  ];
  for (const [fixture, list] of groups) {
    const last = must(list.at(-1), "job row");
    const units = Object.entries(last.units)
      .map(([name, n]) => `${name} ${String(n)}`)
      .join(", ");
    const per = Object.entries(last.units)
      .filter(([, n]) => n > 0)
      .map(([name, n]) => `${(last.total.statements / n).toFixed(1)}/${name.replace(/s$/, "")}`)
      .join(", ");
    lines.push(
      `| ${jobTitle(fixture)} | ${String(list.length)} | ${cell(list.map((r) => r.run))} | ${cell(list.map((r) => r.total))} | ${units} | ${per} |`,
    );
  }
  lines.push("", "| fixture | batches (last run) | notes |", "|---|---|---|");
  for (const [fixture, list] of groups) {
    const last = must(list.at(-1), "job row");
    const key = JOB_TITLES[fixture] ? `budget key \`${fixture}\`; ` : "";
    lines.push(
      `| ${jobTitle(fixture)} | ${last.batches.map((b) => `${b.label} ${String(b.statements)}/${String(b.transactions)}`).join("; ")} | ${key}${last.note || "—"} |`,
    );
  }
  const armed = [...groups].flatMap(([fixture, list]) =>
    must(list.at(-1), "job row").armed.map((a) => ({ fixture, ...a })),
  );
  if (armed.length)
    lines.push(
      "",
      "Runtime-lane effects a drain armed, left for a runtime socket (report-only: not executed, not budgeted here):",
      "",
      "| fixture | effect | state |",
      "|---|---|---|",
      ...armed.map((a) => `| ${jobTitle(a.fixture)} | ${a.effect} | ${a.state} |`),
    );
  lines.push("", "| fixture | top duplicates (total, last run) |", "|---|---|");
  for (const [fixture, list] of groups)
    lines.push(`| ${jobTitle(fixture)} | ${must(list.at(-1), "row").duplicates} |`);
  lines.push(
    "",
    "Memory stage apply outlier: 11,773 statements (prod `socket-free-effects` max; memory_chunks/memory_connections deletes), measured at the Result-accept `accepted/settled` checkpoint.",
  );
  return lines.join("\n");
}

interface DemandBaseline {
  lifecycleInClaims?: number;
  owners?: Record<string, { statements: number; transactions: number; checkouts: number }>;
  fixture: string;
  total: { statements: number; transactions: number; checkouts: number };
  stages: Record<string, { statements: number; transactions: number; checkouts: number }>;
  preflights: number;
  dispatchCapacityReads: number;
}

function assertDemandBudget(row: DemandBaseline): void {
  const budget = SCHEDULER_DEMAND_BUDGETS[row.fixture];
  if (!budget) {
    expect(row.fixture).toMatch(
      /^(tenTasksCapacity3Pass[2-5]|retryVetoBeforeDue|retryVetoDue|retiredRecipientRepair|dormantRecipientRepair)$/,
    );
    return; // Every additional pass is charged to the ToCapacity gate.
  }
  const assertCounts = (
    name: string,
    actual: DemandBaseline["total"],
    limit: readonly number[],
  ) => {
    for (const [index, key] of (["statements", "transactions", "checkouts"] as const).entries())
      expect(actual[key], `${row.fixture} ${name} ${key}`).toBeLessThanOrEqual(
        must(limit[index], key),
      );
  };
  assertCounts("total", row.total, budget.total);
  if (budget.stage)
    assertCounts(
      budget.stage.name,
      must(row.stages[budget.stage.name], "measured stage"),
      budget.stage.counts,
    );
}

function schedulerDemandMarkdown(rows: DemandBaseline[]): string {
  const lines = [
    "## Scheduler demand: measured baseline → optimized gates",
    "",
    "Real PostgreSQL; per-owner reference and batched candidate configurations. Cells: statements / transactions / checkouts. Preflights count recipient entry SELECTs, including empty FIFO heads. Every driver statement, including settled post-commit work, is counted.",
    "",
    "The existing-claim gate is the 450 total / 150 claims-stage target: 110 of the claims-stage statements belong to first-start lifecycle.",
    "",
    "| scenario | old total | measured total | regression gate |",
    "|---|---|---|---|",
    ...rows.map(
      (row) =>
        `| ${row.fixture} | ${SCHEDULER_DEMAND_BASELINE[row.fixture]?.total.join(" / ") ?? "—"} | ${Object.values(row.total).join(" / ")} | ${SCHEDULER_DEMAND_BUDGETS[row.fixture]?.total.join(" / ") ?? "charged to ToCapacity"} |`,
    ),
    "",
    "Per-owner cost includes settled lifecycle work; allocationTx covers allocation-owned transaction statements, including claim-card publication (autocommit eligibility prelude belongs to preparation). Other includes wakeup/maintenance and runtime signal/ACK follow-up. Owner columns sum to the measured total.",
    "",
    "| scenario | owner | statements / tx / checkouts |",
    "|---|---|---|",
    ...rows.flatMap((row) =>
      Object.entries(row.owners ?? {}).map(
        ([owner, counts]) => `| ${row.fixture} | ${owner} | ${Object.values(counts).join(" / ")} |`,
      ),
    ),
    "",
    "| scenario | stage | statements / tx / checkouts | recipient entries (scope) | capacity reads (dispatch) |",
    "|---|---|---|---|---|",
  ];
  for (const row of rows)
    for (const [stage, c] of Object.entries({ ...row.stages, total: row.total }))
      lines.push(
        `| ${row.fixture} | ${stage} | ${String(c.statements)} / ${String(c.transactions)} / ${String(c.checkouts)} | ${String(row.preflights)} | ${String(row.dispatchCapacityReads)} |`,
      );
  return lines.join("\n") + "\n";
}
